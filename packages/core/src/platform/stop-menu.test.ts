import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readControlState, resolveControlMode } from "./hud-settings.js";
import { type StopMenuProcess, startStopMenu } from "./stop-menu.js";
import { StopSwitch } from "./stop-switch.js";

const nativeDirectory = fileURLToPath(new URL("../../native/", import.meta.url));
let scratch: string | undefined;
let binary: string;
let probeBinary: string;
let probeCompiled: { exitCode: number; stdout: string; stderr: string };

async function run(
	command: readonly string[],
	env: Record<string, string> = {},
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
	const child = Bun.spawn([...command], { stdout: "pipe", stderr: "pipe", env: { ...process.env, ...env } });
	const [exitCode, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	return { exitCode, stdout, stderr };
}

beforeAll(async () => {
	scratch = await mkdtemp(join(tmpdir(), "stop-menu-"));
	binary = join(scratch, "cursor-overlay-stop");
	// The menu-stop probe is a second build of cursor-overlay.m; both builds run at once instead of one after the other.
	const probe = join(scratch, "probe.m");
	await Bun.write(
		probe,
		`#import <Cocoa/Cocoa.h>\n#define main CursorOverlayMain\n#include "${join(nativeDirectory, "cursor-overlay.m")}"\n#undef main\nint main(int argc, char **argv){@autoreleasepool{ControlMenuTarget *menu = [ControlMenuTarget new];if (argc > 1 && strcmp(argv[1], "takeover") == 0) [menu takeControl:nil]; else [menu pauseAgents:nil];}return 0;}\n`,
	);
	probeBinary = join(scratch, "probe");
	const [compiled, probeBuild] = await Promise.all([
		run([
			"clang",
			"-fobjc-arc",
			"-Wall",
			"-Werror",
			join(nativeDirectory, "test/cursor-overlay-stop.m"),
			"-framework",
			"Cocoa",
			"-o",
			binary,
		]),
		run(["clang", "-fobjc-arc", probe, "-framework", "Cocoa", "-o", probeBinary]),
	]);
	probeCompiled = probeBuild;
	expect(compiled).toEqual({ exitCode: 0, stdout: "", stderr: "" });
}, 60_000);

afterAll(async () => {
	if (scratch !== undefined) await rm(scratch, { recursive: true, force: true });
});

/** Each step of the harness: the files' state after it, the top-level actions offered, and the Hide Bottom HUD check. */
function menuSteps(stdout: string): {
	step: string;
	actions: string[];
	hudHiddenChecked: boolean;
}[] {
	return stdout
		.split("== ")
		.filter((section) => section.length > 0)
		.map((section) => {
			const [step = "", ...lines] = section.trimEnd().split("\n");
			return {
				step,
				actions: lines
					.filter((line) => !line.startsWith(" ") && line.includes("|on") && line !== "Settings|on")
					.map((line) => line.split("|")[0] ?? ""),
				hudHiddenChecked: lines.includes("  Hide Bottom HUD|on|checked"),
			};
		});
}

describe("#given the menu bar control #when the person pauses, takes control and hides the HUD #then every agent's StopSwitch and the control files follow", () => {
	it("offers the action that fits who has control after each click, and the files agree", async () => {
		if (scratch === undefined) throw new Error("missing scratch directory");
		const stateDir = join(scratch, "state");

		const result = await run([binary, "menu"], { OPENCUA_STATE_DIR: stateDir });

		expect({ exitCode: result.exitCode, stderr: result.stderr }).toEqual({ exitCode: 0, stderr: "" });
		const buddy = ["Open Buddy Panel", "Lasso…", "Voice Input", "Companion Cursor", "Buddy Settings…"];
		expect(menuSteps(result.stdout)).toEqual([
			{ step: "initial", actions: ["Pause Agents", "Take Control", ...buddy], hudHiddenChecked: false },
			{
				step: "after Pause Agents (stop engaged, control paused, hudHidden no)",
				actions: ["Resume Agents", "Take Control", ...buddy],
				hudHiddenChecked: false,
			},
			{
				step: "after Resume Agents (stop clear, control agent, hudHidden no)",
				actions: ["Pause Agents", "Take Control", ...buddy],
				hudHiddenChecked: false,
			},
			{
				step: "after Take Control (stop engaged, control user-takeover, hudHidden no)",
				actions: ["Resume Agents", "Give Control Back", ...buddy],
				hudHiddenChecked: false,
			},
			{
				step: "after Give Control Back (stop clear, control agent, hudHidden no)",
				actions: ["Pause Agents", "Take Control", ...buddy],
				hudHiddenChecked: false,
			},
			{
				step: "after Hide Bottom HUD (stop clear, control agent, hudHidden yes)",
				actions: ["Pause Agents", "Take Control", ...buddy],
				hudHiddenChecked: true,
			},
			{
				step: "after Hide Bottom HUD (stop clear, control agent, hudHidden no)",
				actions: ["Pause Agents", "Take Control", ...buddy],
				hudHiddenChecked: false,
			},
		]);
		expect(new StopSwitch(stateDir).status()).toEqual({ stopped: false });
	});

	it("writes a pause and a takeover that the TypeScript side reads back as a menu stop of that kind", async () => {
		if (scratch === undefined) throw new Error("missing scratch directory");
		expect(probeCompiled.exitCode).toBe(0);
		const rows = [
			["pause", "paused", "paused from the menu bar"],
			["takeover", "user-takeover", "the person took control from the menu bar"],
		] as const;
		for (const [action, mode, reason] of rows) {
			const stateDir = join(scratch, `state-${action}`);

			expect((await run([probeBinary, action], { OPENCUA_STATE_DIR: stateDir })).exitCode).toBe(0);

			const status = new StopSwitch(stateDir).status();
			expect(status).toMatchObject({ stopped: true, source: "menu", reason });
			expect([action, resolveControlMode(readControlState(stateDir), status.stopped)]).toEqual([action, mode]);
		}
	}, 60_000);
});

describe("#given a server process #when it starts the stop menu #then the helper is tied to that process", () => {
	it("launches status-only mode with the parent pid and kills it on stop", () => {
		const calls: { command: string; args: readonly string[] }[] = [];
		let killed = 0;
		const child: StopMenuProcess = {
			on: () => child,
			kill: () => {
				killed += 1;
				return true;
			},
		};

		const parents = realpathSync(mkdtempSync(join(tmpdir(), "opencua-stop-parents-")));
		writeFileSync(join(parents, "4242-111"), "");
		writeFileSync(join(parents, "5151-222"), "");
		const menu = startStopMenu(
			(command, args) => {
				calls.push({ command, args });
				return child;
			},
			"/fixture/cursor-overlay",
			4242,
			parents,
		);
		menu?.stop();

		expect(calls).toEqual([{ command: "/fixture/cursor-overlay", args: ["--status-only", "--parent", "4242"] }]);
		expect(killed).toBe(1);
		// Only this server's registration goes, so another server's menu stays.
		expect(readdirSync(parents)).toEqual(["5151-222"]);
		rmSync(parents, { recursive: true, force: true });
		expect(startStopMenu(() => child, null)).toBeUndefined();
	});
});

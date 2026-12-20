import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
		`#import <Cocoa/Cocoa.h>\n#define main CursorOverlayMain\n#include "${join(nativeDirectory, "cursor-overlay.m")}"\n#undef main\nint main(int argc, char **argv){@autoreleasepool{ControlMenuTarget *menu = [ControlMenuTarget new];if (argc > 1 && strcmp(argv[1], "pause") != 0) [menu takeControl:nil]; else [menu pauseAgents:nil];if (argc > 1 && strcmp(argv[1], "giveback") == 0) [menu giveControlBack:nil];}return 0;}\n`,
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

/** Each step of the harness: the files' state after it, who has control, the top-level actions offered, and the Hide Bottom HUD check. */
function menuSteps(stdout: string): {
	step: string;
	status: string;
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
				status: (lines[0] ?? "").split("|")[0] ?? "",
				actions: lines
					.filter((line) => !line.startsWith(" ") && line.includes("|on") && !line.endsWith("|submenu"))
					.map((line) => line.split("|")[0] ?? ""),
				hudHiddenChecked: lines.includes("  Hide Bottom HUD|on|checked"),
			};
		});
}

describe("#given the menu bar control #when the person pauses, takes control and hides the HUD #then every agent's StopSwitch and the control files follow", () => {
	it("offers the action that fits who has control after each click, and the files agree", async () => {
		if (scratch === undefined) throw new Error("missing scratch directory");
		const stateDir = join(scratch, "state");

		const result = await run([binary, "menu"], { OPENCUA_STATE_DIR: stateDir, OPENCUA_UI_LANG: "en" });

		expect({ exitCode: result.exitCode, stderr: result.stderr }).toEqual({ exitCode: 0, stderr: "" });
		const buddy = ["Open Buddy Panel", "Lasso…", "Voice Input", "Companion Cursor", "Buddy Settings…"];
		// The status line is plain text; its symbol is the item's template image, never an emoji in the title.
		const agents = "Agents may act";
		const paused = "Agents paused";
		const takeover = "Your turn · agents stopped";
		const agentActions = ["Pause Agents", "Take Control", ...buddy];
		const pausedActions = ["Resume Agents", "Take Control", ...buddy];
		// A takeover ends only by giving control back: Resume Agents is not offered beside it.
		const takeoverActions = ["Give Control Back", ...buddy];
		expect(menuSteps(result.stdout)).toEqual([
			{ step: "initial", status: agents, actions: agentActions, hudHiddenChecked: false },
			{
				step: "after Pause Agents (stop engaged, control paused, hudHidden no)",
				status: paused,
				actions: pausedActions,
				hudHiddenChecked: false,
			},
			{
				step: "after Resume Agents (stop clear, control agent, hudHidden no)",
				status: agents,
				actions: agentActions,
				hudHiddenChecked: false,
			},
			{
				step: "after Take Control (stop engaged, control user-takeover, hudHidden no)",
				status: takeover,
				actions: takeoverActions,
				hudHiddenChecked: false,
			},
			{
				step: "after Give Control Back (stop clear, control agent, hudHidden no)",
				status: agents,
				actions: agentActions,
				hudHiddenChecked: false,
			},
			{
				step: "after Pause Agents (stop engaged, control paused, hudHidden no)",
				status: paused,
				actions: pausedActions,
				hudHiddenChecked: false,
			},
			{
				step: "after Take Control (stop engaged, control user-takeover, hudHidden no)",
				status: takeover,
				actions: takeoverActions,
				hudHiddenChecked: false,
			},
			{
				step: "after Give Control Back (stop clear, control agent, hudHidden no)",
				status: agents,
				actions: agentActions,
				hudHiddenChecked: false,
			},
			{
				step: "after Hide Bottom HUD (stop clear, control agent, hudHidden yes)",
				status: agents,
				actions: agentActions,
				hudHiddenChecked: true,
			},
			{
				step: "after Hide Bottom HUD (stop clear, control agent, hudHidden no)",
				status: agents,
				actions: agentActions,
				hudHiddenChecked: false,
			},
		]);
		expect(result.stdout).toContain("More Buddy Tools|on|submenu\n  Dictate|on\n  Run Agent|on\n  Clear Notes|on\n");
		expect(result.stdout.trimEnd().endsWith("---\nKeyboard stop: Control+Option+Command|off")).toBe(true);
		expect(new StopSwitch(stateDir).status()).toEqual({ stopped: false });
	});

	it("speaks Korean and shows an unverified agent as awaiting verification, never done", async () => {
		if (scratch === undefined) throw new Error("missing scratch directory");
		const stateDir = join(scratch, "state-ko");
		mkdirSync(join(stateDir, "hud"), { recursive: true });
		const awaiting = { agent: "Claude", state: "awaiting_verification", text: "Saved the report" };
		writeFileSync(
			join(stateDir, "hud", "current.json"),
			JSON.stringify({ ...awaiting, harness: "Claude", activeAgents: [awaiting] }),
		);

		const result = await run([binary, "menu"], { OPENCUA_STATE_DIR: stateDir, OPENCUA_UI_LANG: "ko" });

		expect({ exitCode: result.exitCode, stderr: result.stderr }).toEqual({ exitCode: 0, stderr: "" });
		const buddy = ["Buddy 패널 열기", "올가미…", "음성 입력", "Buddy 포인터", "Buddy 설정…"];
		const [initial, paused, , takeover] = menuSteps(result.stdout);
		expect([initial?.status, initial?.actions]).toEqual([
			"Claude 제어 중",
			["에이전트 일시정지", "제어권 가져오기", ...buddy],
		]);
		expect([paused?.status, paused?.actions]).toEqual([
			"에이전트 일시정지",
			["에이전트 재개", "제어권 가져오기", ...buddy],
		]);
		expect([takeover?.status, takeover?.actions]).toEqual(["내 차례 · 에이전트 멈춤", ["제어권 돌려주기", ...buddy]]);
		expect(result.stdout).toContain("\n   Claude · 확인 대기|off\n");
		expect(result.stdout).not.toMatch(/[●⏸✋]/u);
		expect(result.stdout).toContain(
			"더 많은 Buddy 도구|on|submenu\n  받아쓰기|on\n  작업 맡기기|on\n  메모 지우기|on\n",
		);
		expect(result.stdout).not.toContain("Saved the report");
		expect(new StopSwitch(stateDir).status()).toEqual({ stopped: false });
	});

	it("writes a pause, a takeover and a give-back that the TypeScript side reads back with the menu's reason", async () => {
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
		const stateDir = join(scratch, "state-giveback");

		expect((await run([probeBinary, "giveback"], { OPENCUA_STATE_DIR: stateDir })).exitCode).toBe(0);

		const status = new StopSwitch(stateDir).status();
		expect(status).toEqual({ stopped: false });
		expect(readControlState(stateDir)).toMatchObject({
			mode: "agent",
			reason: "the person gave control back from the menu bar",
		});
		expect(resolveControlMode(readControlState(stateDir), status.stopped)).toBe("agent");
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

import { afterEach, beforeEach, expect, it, mock } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MacOSHostComputerOptions } from "@opencua/core";
import { AppApprovalStore } from "@opencua/core/light";
import { Command } from "commander";
import { DEFAULT_SETTINGS, saveSettings } from "./settings.js";

const APP = { bundleId: "com.example.buddy", pid: 123 };
const built: MacOSHostComputerOptions[] = [];

const core = { ...(await import("@opencua/core")) };
/** Records how it was built and ends the command at its first read: no overlay, no input. */
class RecordingComputer {
	constructor(options: MacOSHostComputerOptions) {
		built.push(options);
	}
	async getAppState(): Promise<never> {
		throw new Error("fixture has no window");
	}
	async close(): Promise<void> {}
}
mock.module("@opencua/core", () => ({ ...core, MacOSHostComputer: RecordingComputer }));

const { registerBuddyActionCommand } = await import("./buddy-action.js");

const KEYS = ["OPENCUA_HOME", "OPENCUA_CURSOR", "OPENCUA_CURSOR_MOTION"] as const;
const original = KEYS.map((key) => [key, process.env[key]] as const);
let home: string;

beforeEach(() => {
	built.length = 0;
	home = mkdtempSync(join(tmpdir(), "opencua-buddy-motion-"));
	process.env["OPENCUA_HOME"] = home;
	process.env["OPENCUA_CURSOR"] = "on";
	Reflect.deleteProperty(process.env, "OPENCUA_CURSOR_MOTION");
	saveSettings(join(home, "config.json"), { ...DEFAULT_SETTINGS, cursorMotion: { style: "classic" } });
});

afterEach(() => {
	for (const [key, value] of original) {
		if (value === undefined) Reflect.deleteProperty(process.env, key);
		else process.env[key] = value;
	}
	rmSync(home, { recursive: true, force: true });
});

async function build(...globalArgs: string[]): Promise<MacOSHostComputerOptions | undefined> {
	const program = new Command().exitOverride().option("--json").option("--no-cursor");
	registerBuddyActionCommand(program, {
		runningApps: async () => [APP],
		stop: { status: () => ({ stopped: false }) },
		approval: new AppApprovalStore([APP.bundleId]),
	});
	const args = ["--json", ...globalArgs, "buddy-action", APP.bundleId, "Run", "Complete"];
	await expect(program.parseAsync(args, { from: "user" })).rejects.toThrow("fixture has no window");
	return built[0];
}

it("draws a replay's cursor with the saved motion", async () => {
	const options = await build();

	expect(options?.cursorMotion).toEqual({ style: "classic" });
	expect(options?.overlay).toBeUndefined();
});

it("lets OPENCUA_CURSOR_MOTION=off override the saved motion", async () => {
	process.env["OPENCUA_CURSOR_MOTION"] = "off";

	expect((await build())?.cursorMotion).toBeNull();
});

it.each([
	["--no-cursor", ["--no-cursor"], "on"],
	["OPENCUA_CURSOR=off", [], "off"],
] as const)("draws no cursor under %s, whatever motion is saved", async (_name, globalArgs, cursor) => {
	process.env["OPENCUA_CURSOR"] = cursor;

	const options = await build(...globalArgs);

	expect(options?.overlay).toBe(core.NOOP_POINTER_OVERLAY);
	expect(options).not.toHaveProperty("cursorMotion");
});

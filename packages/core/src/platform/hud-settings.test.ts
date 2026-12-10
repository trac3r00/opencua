import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type ControlMode,
	type ControlState,
	type HarnessId,
	detectHarnessName,
	readControlState,
	readHudSettings,
	resolveControlMode,
	writeControlState,
	writeHudSettings,
} from "./hud-settings.js";

let stateDir = "";
afterEach(() => {
	if (stateDir !== "") rmSync(stateDir, { recursive: true, force: true });
	stateDir = "";
});

function freshStateDir(): string {
	stateDir = mkdtempSync(join(tmpdir(), "hud-settings-"));
	return stateDir;
}

describe("HUD settings #given a state folder", () => {
	it("#when nothing was saved #then the pill shows and the menu bar names the harness", () => {
		expect(readHudSettings(freshStateDir())).toEqual({ hudHidden: false, showHarnessInMenubar: true });
	});

	it("#when a setting is saved over a config with other keys #then those keys survive and the setting reads back", () => {
		const dir = freshStateDir();
		writeFileSync(join(dir, "config.json"), JSON.stringify({ theme: "dark", showHarnessInMenubar: false }));
		const saved = writeHudSettings(dir, { hudHidden: true, buddyShortcut: "ctrl+opt+space" });
		expect(saved).toEqual({ hudHidden: true, showHarnessInMenubar: false, buddyShortcut: "ctrl+opt+space" });
		expect(readHudSettings(dir)).toEqual(saved);
		expect(JSON.parse(readFileSync(join(dir, "config.json"), "utf8"))).toMatchObject({ theme: "dark" });
	});

	it("#when config.json is not a JSON object #then saving refuses instead of overwriting it", () => {
		const dir = freshStateDir();
		writeFileSync(join(dir, "config.json"), "{half");
		expect(() => writeHudSettings(dir, { hudHidden: true })).toThrow();
		expect(readFileSync(join(dir, "config.json"), "utf8")).toBe("{half");
		expect(readHudSettings(dir).hudHidden).toBe(false);
	});
});

describe("control state #given a state folder", () => {
	it("#when none was recorded or the file is unreadable #then the agents have control", () => {
		const dir = freshStateDir();
		expect(readControlState(dir).mode).toBe("agent");
		writeControlState(dir, { mode: "paused", updatedAt: "2026-12-10T00:00:00.000Z" });
		writeFileSync(join(dir, "hud", "control.json"), '{"mode":"asleep","updatedAt":"x"}');
		expect(readControlState(dir).mode).toBe("agent");
	});

	it("#when a takeover is recorded #then it reads back whole from hud/control.json", () => {
		const dir = freshStateDir();
		const state: ControlState = {
			mode: "user-takeover",
			activeHarness: "Codex",
			updatedAt: "2026-12-10T00:00:00.000Z",
			reason: "the person took control",
		};
		writeControlState(dir, state);
		expect(readControlState(dir)).toEqual(state);
	});

	it("#when the stop switch and the recorded mode disagree #then the stop switch decides who has control", () => {
		const rows: readonly (readonly [ControlMode, boolean, ControlMode])[] = [
			["agent", false, "agent"],
			["paused", false, "agent"],
			["user-takeover", false, "agent"],
			["agent", true, "paused"],
			["paused", true, "paused"],
			["user-takeover", true, "user-takeover"],
		];
		for (const [recorded, stopped, expected] of rows) {
			expect([recorded, stopped, resolveControlMode({ mode: recorded, updatedAt: "" }, stopped)]).toEqual([
				recorded,
				stopped,
				expected,
			]);
		}
	});
});

describe("detectHarnessName #given the name an agent reports", () => {
	it("#when it names a known harness in any spelling #then that harness is recognized", () => {
		const rows: readonly (readonly [string, HarnessId, string])[] = [
			["Claude", "claude", "Claude"],
			["Claude Code", "claude", "Claude"],
			["agent-claude-code", "claude", "Claude"],
			["Codex", "codex", "Codex"],
			["codex-cli", "codex", "Codex"],
			["OmO", "omo", "OmO"],
			["oh-my-opencode", "omo", "OmO"],
			["Bop", "bop", "Bop"],
			["hermes agent", "hermes", "Hermes"],
		];
		for (const [raw, id, displayName] of rows) {
			const harness = detectHarnessName(raw);
			expect([raw, harness.id, harness.displayName]).toEqual([raw, id, displayName]);
		}
	});

	it("#when it names no known harness #then it is a custom harness under its own trimmed name", () => {
		expect(detectHarnessName("  My   Release Bot ")).toEqual({
			id: "custom",
			displayName: "My Release Bot",
			badge: "MRB",
		});
		expect(detectHarnessName("OpenCUA").id).toBe("custom");
		expect(detectHarnessName("Bopper").id).toBe("custom");
		expect(detectHarnessName("").displayName).toBe("Agent");
	});
});

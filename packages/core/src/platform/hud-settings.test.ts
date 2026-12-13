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
	resolveCursorFollow,
	resolveHudPlacement,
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
	it("round trips Buddy UI language and tour completion independently of speech settings", () => {
		const dir = freshStateDir();
		for (const language of ["auto", "en", "ko"] as const) {
			writeHudSettings(dir, { buddyUiLanguage: language, buddyTourCompleted: true });
			expect(readHudSettings(dir)).toMatchObject({ buddyUiLanguage: language, buddyTourCompleted: true });
			writeHudSettings(dir, { buddyTourCompleted: false });
			expect(readHudSettings(dir)).toMatchObject({ buddyUiLanguage: language, buddyTourCompleted: false });
		}
	});

	it("drops unsupported UI languages and non-boolean tour values", () => {
		const dir = freshStateDir();
		writeFileSync(join(dir, "config.json"), JSON.stringify({ buddyUiLanguage: "ko-KR", buddyTourCompleted: "true" }));
		expect(readHudSettings(dir)).toEqual({ hudHidden: false, showHarnessInMenubar: true });
	});

	it("preserves explicit answer streaming choices and ignores non-boolean values", () => {
		const dir = freshStateDir();
		for (const buddyStreamAnswers of [false, true]) {
			writeHudSettings(dir, { buddyStreamAnswers });
			expect(readHudSettings(dir).buddyStreamAnswers).toBe(buddyStreamAnswers);
		}
		writeFileSync(join(dir, "config.json"), JSON.stringify({ buddyStreamAnswers: "false" }));
		expect(readHudSettings(dir).buddyStreamAnswers).toBeUndefined();
	});

	it("#when saving a speech voice #then it round trips and an empty name restores auto", () => {
		const dir = freshStateDir();
		writeHudSettings(dir, { buddyTtsVoice: "Flo" });
		expect(readHudSettings(dir).buddyTtsVoice).toBe("Flo");
		writeHudSettings(dir, { buddyTtsVoice: "" });
		expect(readHudSettings(dir).buddyTtsVoice).toBeUndefined();
	});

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
	it("#when Hex is the saved voice provider #then it reads back and an unknown provider is dropped", () => {
		const dir = freshStateDir();
		writeFileSync(join(dir, "config.json"), JSON.stringify({ buddyVoiceProvider: "hex" }));
		expect(readHudSettings(dir).buddyVoiceProvider).toBe("hex");
		writeFileSync(join(dir, "config.json"), JSON.stringify({ buddyVoiceProvider: "hexx" }));
		expect(readHudSettings(dir).buddyVoiceProvider).toBeUndefined();
	});

	it("#when notch placement and cursor-follow settings are saved #then they persist and resolve cleanly", () => {
		const dir = freshStateDir();
		expect(resolveHudPlacement(readHudSettings(dir))).toBe("bottom");
		expect(resolveCursorFollow(readHudSettings(dir))).toBe(false);

		const saved = writeHudSettings(dir, {
			hudPlacement: "notch",
			cursorFollow: true,
			cursorFollowSide: "left",
		});
		expect(saved.hudPlacement).toBe("notch");
		expect(saved.cursorFollow).toBe(true);
		expect(saved.cursorFollowSide).toBe("left");
		expect(resolveHudPlacement(readHudSettings(dir))).toBe("notch");
		expect(resolveCursorFollow(readHudSettings(dir))).toBe(true);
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
			["OpenClaw", "openclaw", "OpenClaw"],
			["open-claw-bot", "openclaw", "OpenClaw"],
			["Grok", "grok", "Grok Bot"],
			["Grok Bot", "grok", "Grok Bot"],
			["grokbot", "grok", "Grok Bot"],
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

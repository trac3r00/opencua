import { describe, expect, it } from "bun:test";
import { TYPING_INTENT, keyPressIntent } from "./macos-keycodes.js";

describe("#given a key press #when the keyboard cue names it #then chords read as keycaps and typed characters are never shown", () => {
	it("reads a chord as its modifiers in menu order and its key", () => {
		expect(keyPressIntent("s", ["cmd"])).toBe("⌘S");
		expect(keyPressIntent("Z", ["command", "shift"])).toBe("⇧⌘Z");
		expect(keyPressIntent("4", ["cmd", "shift", "ctrl", "option"])).toBe("⌃⌥⇧⌘4");
		expect(keyPressIntent("left", ["alt"])).toBe("⌥←");
	});

	it("names a key that types no character by its keycap", () => {
		expect(keyPressIntent("Return")).toBe("Return");
		expect(keyPressIntent("escape")).toBe("Esc");
		expect(keyPressIntent("tab", ["shift"])).toBe("⇧Tab");
		expect(keyPressIntent("f5")).toBe("F5");
		expect(keyPressIntent("Page Down")).toBe("Page Down");
	});

	it("calls a character key with no Command, Control or Option typing, whichever character it is", () => {
		for (const key of ["a", "Z", "7", ";", "/"]) {
			expect(keyPressIntent(key)).toBe(TYPING_INTENT);
			expect(keyPressIntent(key, ["shift"])).toBe(TYPING_INTENT);
		}
	});
});

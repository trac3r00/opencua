import type { KeyOptions } from "../types/index.js";
import {
	K_CG_EVENT_FLAG_MASK_ALTERNATE,
	K_CG_EVENT_FLAG_MASK_COMMAND,
	K_CG_EVENT_FLAG_MASK_CONTROL,
	K_CG_EVENT_FLAG_MASK_SHIFT,
} from "./macos-ffi/coregraphics-types.js";

const VIRTUAL_KEY_CODES = new Map<string, number>([
	["a", 0],
	["s", 1],
	["d", 2],
	["f", 3],
	["h", 4],
	["g", 5],
	["z", 6],
	["x", 7],
	["c", 8],
	["v", 9],
	["b", 11],
	["q", 12],
	["w", 13],
	["e", 14],
	["r", 15],
	["y", 16],
	["t", 17],
	["1", 18],
	["2", 19],
	["3", 20],
	["4", 21],
	["6", 22],
	["5", 23],
	["=", 24],
	["9", 25],
	["7", 26],
	["-", 27],
	["8", 28],
	["0", 29],
	["]", 30],
	["o", 31],
	["u", 32],
	["[", 33],
	["i", 34],
	["p", 35],
	["return", 36],
	["enter", 36],
	["l", 37],
	["j", 38],
	["'", 39],
	["k", 40],
	[";", 41],
	["\\", 42],
	[",", 43],
	["/", 44],
	["n", 45],
	["m", 46],
	[".", 47],
	["tab", 48],
	["space", 49],
	[" ", 49],
	["grave", 50],
	["`", 50],
	["delete", 51],
	["backspace", 51],
	["escape", 53],
	["esc", 53],
	["command", 55],
	["cmd", 55],
	["meta", 55],
	["shift", 56],
	["capslock", 57],
	["option", 58],
	["alt", 58],
	["control", 59],
	["ctrl", 59],
	["rightshift", 60],
	["rightoption", 61],
	["rightalt", 61],
	["rightcontrol", 62],
	["rightctrl", 62],
	["fn", 63],
	["f17", 64],
	["f5", 96],
	["f6", 97],
	["f7", 98],
	["f3", 99],
	["f8", 100],
	["f9", 101],
	["f11", 103],
	["f13", 105],
	["f16", 106],
	["f14", 107],
	["f10", 109],
	["f12", 111],
	["f15", 113],
	["help", 114],
	["home", 115],
	["pageup", 116],
	["forwarddelete", 117],
	["f4", 118],
	["end", 119],
	["f2", 120],
	["pagedown", 121],
	["f1", 122],
	["left", 123],
	["arrowleft", 123],
	["right", 124],
	["arrowright", 124],
	["down", 125],
	["arrowdown", 125],
	["up", 126],
	["arrowup", 126],
]);

export function virtualKeyCodeFor(key: string): number {
	const normalizedKey = normalizeKey(key);
	const keyCode = VIRTUAL_KEY_CODES.get(normalizedKey);
	if (keyCode === undefined) {
		throw new Error(`unsupported key: ${key}`);
	}
	return keyCode;
}

export function modifierFlags(modifiers: NonNullable<KeyOptions["modifiers"]>): number {
	let flags = 0;
	for (const modifier of modifiers) {
		switch (modifier) {
			case "command":
			case "cmd":
				flags |= K_CG_EVENT_FLAG_MASK_COMMAND;
				break;
			case "option":
			case "alt":
				flags |= K_CG_EVENT_FLAG_MASK_ALTERNATE;
				break;
			case "control":
			case "ctrl":
				flags |= K_CG_EVENT_FLAG_MASK_CONTROL;
				break;
			case "shift":
				flags |= K_CG_EVENT_FLAG_MASK_SHIFT;
				break;
		}
	}
	return flags;
}

/** What typing is called on the keyboard cue; the typed text itself is never shown. */
export const TYPING_INTENT = "Typing";

const KEY_CAPS = new Map<string, string>([
	["return", "Return"],
	["enter", "Return"],
	["tab", "Tab"],
	["space", "Space"],
	[" ", "Space"],
	["delete", "Delete"],
	["backspace", "Delete"],
	["forwarddelete", "Forward Delete"],
	["escape", "Esc"],
	["esc", "Esc"],
	["left", "←"],
	["arrowleft", "←"],
	["right", "→"],
	["arrowright", "→"],
	["up", "↑"],
	["arrowup", "↑"],
	["down", "↓"],
	["arrowdown", "↓"],
	["home", "Home"],
	["end", "End"],
	["pageup", "Page Up"],
	["pagedown", "Page Down"],
]);

/**
 * What a key press does, as the keyboard cue names it: its keycaps with the modifiers in menu order ("⌘S", "⇧⌘Z",
 * "Return", "F5"). A character key with no Command, Control or Option held is typing and reads "Typing": a text typed
 * one key at a time (a password) must not be spelled out beside the cursor.
 */
export function keyPressIntent(key: string, modifiers: NonNullable<KeyOptions["modifiers"]> = []): string {
	const normalized = normalizeKey(key);
	const flags = modifierFlags(modifiers);
	const chord =
		(flags & (K_CG_EVENT_FLAG_MASK_COMMAND | K_CG_EVENT_FLAG_MASK_CONTROL | K_CG_EVENT_FLAG_MASK_ALTERNATE)) !== 0;
	const cap =
		KEY_CAPS.get(normalized) ??
		(normalized.length > 1 ? `${normalized.charAt(0).toUpperCase()}${normalized.slice(1)}` : undefined);
	if (cap === undefined && !chord) {
		return TYPING_INTENT;
	}
	const held = [
		[K_CG_EVENT_FLAG_MASK_CONTROL, "⌃"],
		[K_CG_EVENT_FLAG_MASK_ALTERNATE, "⌥"],
		[K_CG_EVENT_FLAG_MASK_SHIFT, "⇧"],
		[K_CG_EVENT_FLAG_MASK_COMMAND, "⌘"],
	] as const;
	return `${held.map(([mask, symbol]) => ((flags & mask) !== 0 ? symbol : "")).join("")}${cap ?? normalized.toUpperCase()}`;
}

function normalizeKey(key: string): string {
	const trimmed = key.trim();
	if (trimmed === "" && key.includes(" ")) {
		return " ";
	}
	return trimmed.length === 1 ? trimmed.toLowerCase() : trimmed.toLowerCase().replaceAll(" ", "");
}

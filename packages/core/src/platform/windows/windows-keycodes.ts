import type { KeyModifierName } from "../../types/index.js";

export interface WindowsKeySpec {
	readonly vk: number;
	readonly extended?: boolean;
}

export interface WindowsChordSpec {
	readonly key: WindowsKeySpec;
	readonly modifiers: readonly number[];
}

export const VK_BACK = 0x08;
export const VK_TAB = 0x09;
export const VK_RETURN = 0x0d;
export const VK_SHIFT = 0x10;
export const VK_CONTROL = 0x11;
export const VK_MENU = 0x12;
export const VK_PAUSE = 0x13;
export const VK_CAPITAL = 0x14;
export const VK_ESCAPE = 0x1b;
export const VK_SPACE = 0x20;
export const VK_PRIOR = 0x21;
export const VK_NEXT = 0x22;
export const VK_END = 0x23;
export const VK_HOME = 0x24;
export const VK_LEFT = 0x25;
export const VK_UP = 0x26;
export const VK_RIGHT = 0x27;
export const VK_DOWN = 0x28;
export const VK_SNAPSHOT = 0x2c;
export const VK_INSERT = 0x2d;
export const VK_DELETE = 0x2e;
export const VK_LWIN = 0x5b;

const NAMED_KEYS: Readonly<Record<string, WindowsKeySpec>> = {
	backspace: { vk: VK_BACK },
	delete: { vk: VK_DELETE, extended: true },
	del: { vk: VK_DELETE, extended: true },
	forwarddelete: { vk: VK_DELETE, extended: true },
	tab: { vk: VK_TAB },
	enter: { vk: VK_RETURN },
	return: { vk: VK_RETURN },
	shift: { vk: VK_SHIFT },
	control: { vk: VK_CONTROL },
	ctrl: { vk: VK_CONTROL },
	alt: { vk: VK_MENU },
	option: { vk: VK_MENU },
	opt: { vk: VK_MENU },
	command: { vk: VK_LWIN, extended: true },
	cmd: { vk: VK_LWIN, extended: true },
	win: { vk: VK_LWIN, extended: true },
	meta: { vk: VK_LWIN, extended: true },
	super: { vk: VK_LWIN, extended: true },
	pause: { vk: VK_PAUSE },
	capslock: { vk: VK_CAPITAL },
	escape: { vk: VK_ESCAPE },
	esc: { vk: VK_ESCAPE },
	space: { vk: VK_SPACE },
	spacebar: { vk: VK_SPACE },
	pageup: { vk: VK_PRIOR, extended: true },
	pgup: { vk: VK_PRIOR, extended: true },
	pagedown: { vk: VK_NEXT, extended: true },
	pgdn: { vk: VK_NEXT, extended: true },
	end: { vk: VK_END, extended: true },
	home: { vk: VK_HOME, extended: true },
	left: { vk: VK_LEFT, extended: true },
	arrowleft: { vk: VK_LEFT, extended: true },
	up: { vk: VK_UP, extended: true },
	arrowup: { vk: VK_UP, extended: true },
	right: { vk: VK_RIGHT, extended: true },
	arrowright: { vk: VK_RIGHT, extended: true },
	down: { vk: VK_DOWN, extended: true },
	arrowdown: { vk: VK_DOWN, extended: true },
	printscreen: { vk: VK_SNAPSHOT, extended: true },
	insert: { vk: VK_INSERT, extended: true },
	ins: { vk: VK_INSERT, extended: true },
	";": { vk: 0xba },
	semicolon: { vk: 0xba },
	"=": { vk: 0xbb },
	equal: { vk: 0xbb },
	equals: { vk: 0xbb },
	",": { vk: 0xbc },
	comma: { vk: 0xbc },
	"-": { vk: 0xbd },
	minus: { vk: 0xbd },
	".": { vk: 0xbe },
	period: { vk: 0xbe },
	"/": { vk: 0xbf },
	slash: { vk: 0xbf },
	"`": { vk: 0xc0 },
	grave: { vk: 0xc0 },
	backtick: { vk: 0xc0 },
	"[": { vk: 0xdb },
	bracketleft: { vk: 0xdb },
	"\\": { vk: 0xdc },
	backslash: { vk: 0xdc },
	"]": { vk: 0xdd },
	bracketright: { vk: 0xdd },
	"'": { vk: 0xde },
	quote: { vk: 0xde },
	apostrophe: { vk: 0xde },
};

const MODIFIER_VK: Readonly<Record<string, number>> = {
	ctrl: VK_CONTROL,
	control: VK_CONTROL,
	alt: VK_MENU,
	opt: VK_MENU,
	option: VK_MENU,
	shift: VK_SHIFT,
	cmd: VK_LWIN,
	command: VK_LWIN,
	win: VK_LWIN,
	meta: VK_LWIN,
	super: VK_LWIN,
};

export function resolveWindowsModifierVk(modifier: KeyModifierName | string): number {
	const vk = MODIFIER_VK[modifier.trim().toLowerCase()];
	if (vk === undefined) {
		throw new Error(`Unsupported Windows key modifier: ${modifier}`);
	}
	return vk;
}

export function resolveWindowsKey(key: string): WindowsKeySpec {
	const trimmed = key.trim();
	if (trimmed.length === 0) {
		throw new Error("Key must be a non-empty string");
	}
	const lower = trimmed.toLowerCase();
	const named = NAMED_KEYS[lower];
	if (named !== undefined) {
		return named;
	}
	if (/^[a-z]$/.test(lower)) {
		return { vk: lower.toUpperCase().charCodeAt(0) };
	}
	if (/^[0-9]$/.test(lower)) {
		return { vk: lower.charCodeAt(0) };
	}
	const fnMatch = /^f([1-9]|1[0-9]|2[0-4])$/.exec(lower);
	if (fnMatch !== null) {
		const num = Number(fnMatch[1]);
		return { vk: 0x6f + num };
	}
	throw new Error(`Unsupported Windows key: ${key}`);
}

export function parseWindowsKeyChord(chord: string, extraModifiers?: ReadonlyArray<KeyModifierName>): WindowsChordSpec {
	const parts = chord
		.split("+")
		.map((part) => part.trim())
		.filter((part) => part.length > 0);
	if (parts.length === 0) {
		throw new Error("Key chord must be non-empty");
	}
	const modifierSet = new Set<number>();
	if (extraModifiers !== undefined) {
		for (const mod of extraModifiers) {
			modifierSet.add(resolveWindowsModifierVk(mod));
		}
	}
	const keyPart = parts[parts.length - 1];
	if (keyPart === undefined) {
		throw new Error("Key chord must contain a key");
	}
	for (let index = 0; index < parts.length - 1; index += 1) {
		const part = parts[index];
		if (part !== undefined) {
			modifierSet.add(resolveWindowsModifierVk(part));
		}
	}
	return {
		key: resolveWindowsKey(keyPart),
		modifiers: [...modifierSet],
	};
}

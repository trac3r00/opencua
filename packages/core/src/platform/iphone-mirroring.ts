import type { AXTreeElement } from "../accessibility/types.js";
import { virtualKeyCodeFor } from "./macos-keycodes.js";

export const IPHONE_MIRRORING_BUNDLE_ID = "com.apple.ScreenContinuity";
export const IPHONE_MIRRORING_APP_NAME = "iPhone Mirroring";

export type IphoneMirroringConnectionState =
	| "connected"
	| "connecting"
	| "not_found"
	| "timed_out"
	| "paused"
	| "in_use"
	| "needs_unlock"
	| "needs_auth"
	| "disconnected"
	| "error"
	| "no_window"
	| "unknown";

export interface IphoneMirroringRetryButton {
	readonly id: number;
	readonly label: string;
}

export interface IphoneMirroringStatus {
	readonly state: IphoneMirroringConnectionState;
	readonly connected: boolean;
	readonly device?: string;
	readonly model?: string;
	readonly message?: readonly string[];
	readonly retryButton?: IphoneMirroringRetryButton;
}

export interface ClassifyIphoneMirroringOptions {
	readonly hasWindow?: boolean;
	readonly homeScreenMenuEnabled?: boolean;
}

export type HidKeystrokeStep =
	| {
			readonly kind: "key";
			readonly key: string;
			readonly keyCode: number;
			readonly shift: boolean;
	  }
	| {
			readonly kind: "unicode";
			readonly text: string;
	  };

const RETRY_BUTTON_LABELS: ReadonlySet<string> = new Set(["try again", "connect", "resume"]);

const WINDOW_CHROME_ROLES: ReadonlySet<string> = new Set([
	"AXWindow",
	"AXToolbar",
	"AXMenuBar",
	"AXMenuBarItem",
	"AXMenu",
	"AXMenuItem",
	"AXGroup",
	"AXSplitGroup",
	"AXScrollArea",
]);

const WINDOW_CHROME_BUTTON_LABELS: ReadonlySet<string> = new Set([
	"close",
	"minimize",
	"zoom",
	"full screen",
	"enter full screen",
	"exit full screen",
]);

const STATE_MARKERS: ReadonlyArray<readonly [string, IphoneMirroringConnectionState]> = [
	["iphone not found", "not_found"],
	["timed out", "timed_out"],
	["connection paused", "paused"],
	["connecting to", "connecting"],
	["iphone in use", "in_use"],
	["touch id", "needs_auth"],
	["mac login", "needs_auth"],
	["password", "needs_auth"],
	["lock your iphone", "needs_unlock"],
	["is locked", "needs_unlock"],
	["unlock", "needs_unlock"],
	["mirroring ended", "disconnected"],
	["connection interrupted", "disconnected"],
	["disconnected", "disconnected"],
	["unable", "error"],
];

const SHIFTED_US_CHARACTERS: Readonly<Record<string, string>> = {
	"!": "1",
	"@": "2",
	"#": "3",
	$: "4",
	"%": "5",
	"^": "6",
	"&": "7",
	"*": "8",
	"(": "9",
	")": "0",
	_: "-",
	"+": "=",
	":": ";",
	'"': "'",
	"<": ",",
	">": ".",
	"?": "/",
	"~": "`",
	"{": "[",
	"}": "]",
	"|": "\\",
};

export function isIphoneMirroringBundle(bundleId: string | undefined): boolean {
	return bundleId !== undefined && bundleId.toLowerCase() === IPHONE_MIRRORING_BUNDLE_ID.toLowerCase();
}

function trimmedText(value: string | null | undefined): string | undefined {
	if (value === null || value === undefined) return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

function isWindowChromeButton(element: AXTreeElement): boolean {
	if (element.role !== "AXButton") return false;
	const label = trimmedText(element.label);
	return label === undefined || WINDOW_CHROME_BUTTON_LABELS.has(label.toLowerCase());
}

function extractQuotedDevice(text: string): string | undefined {
	const curlyStart = text.indexOf("\u201c");
	if (curlyStart !== -1) {
		const curlyEnd = text.indexOf("\u201d", curlyStart + 1);
		if (curlyEnd > curlyStart + 1) {
			return text.slice(curlyStart + 1, curlyEnd).trim() || undefined;
		}
	}
	const asciiStart = text.indexOf('"');
	if (asciiStart !== -1) {
		const asciiEnd = text.indexOf('"', asciiStart + 1);
		if (asciiEnd > asciiStart + 1) {
			return text.slice(asciiStart + 1, asciiEnd).trim() || undefined;
		}
	}
	return undefined;
}

export function classifyIphoneMirroringState(
	elements: readonly AXTreeElement[],
	options: ClassifyIphoneMirroringOptions = {},
): IphoneMirroringStatus {
	const texts: string[] = [];
	let retryButton: IphoneMirroringRetryButton | undefined;
	let hasInterstitialContent = false;

	for (const element of elements) {
		if (element.role === "AXStaticText") {
			const text = trimmedText(element.value) ?? trimmedText(element.label);
			if (text !== undefined) {
				texts.push(text);
				hasInterstitialContent = true;
			}
			continue;
		}
		if (element.role === "AXButton") {
			if (isWindowChromeButton(element)) continue;
			const label = trimmedText(element.label);
			if (label !== undefined) {
				hasInterstitialContent = true;
				if (retryButton === undefined && RETRY_BUTTON_LABELS.has(label.toLowerCase())) {
					retryButton = { id: element.id, label };
				}
			}
			continue;
		}
		if (element.role === "AXTextField" || element.role === "AXSecureTextField") {
			hasInterstitialContent = true;
			continue;
		}
		if (!WINDOW_CHROME_ROLES.has(element.role) && element.role !== "AXImage") {
			const label = trimmedText(element.label) ?? trimmedText(element.value);
			if (label !== undefined) {
				hasInterstitialContent = true;
			}
		}
	}

	let state: IphoneMirroringConnectionState;
	if (options.homeScreenMenuEnabled === true) {
		state = "connected";
	} else if (options.hasWindow === false) {
		state = "no_window";
	} else {
		const joined = texts.join(" ").toLowerCase();
		const matched = STATE_MARKERS.find(([needle]) => joined.includes(needle))?.[1];
		if (matched !== undefined) {
			state = matched;
		} else if (options.homeScreenMenuEnabled === false) {
			state = "unknown";
		} else if (!hasInterstitialContent) {
			state = "connected";
		} else {
			state = "unknown";
		}
	}

	let device: string | undefined;
	let model: string | undefined;
	for (let index = 0; index < texts.length; index += 1) {
		const text = texts[index];
		if (text === undefined) continue;
		if (model === undefined && text.toLowerCase() === "connecting to") {
			const next = texts[index + 1];
			if (next !== undefined) {
				model = next;
			}
		}
		if (device === undefined) {
			device = extractQuotedDevice(text);
		}
	}

	const message = texts.filter((text) => text !== model && text.toLowerCase() !== "connecting to");
	return {
		state,
		connected: state === "connected",
		...(device === undefined ? {} : { device }),
		...(model === undefined ? {} : { model }),
		...(message.length === 0 ? {} : { message }),
		...(retryButton === undefined ? {} : { retryButton }),
	};
}

function hidKeyForCharacter(
	character: string,
): { readonly key: string; readonly keyCode: number; readonly shift: boolean } | undefined {
	if (character === "\n") {
		return { key: "return", keyCode: virtualKeyCodeFor("return"), shift: false };
	}
	if (character === "\t") {
		return { key: "tab", keyCode: virtualKeyCodeFor("tab"), shift: false };
	}
	if (character === " ") {
		return { key: "space", keyCode: virtualKeyCodeFor("space"), shift: false };
	}
	const code = character.charCodeAt(0);
	if (character.length === 1 && code >= 65 && code <= 90) {
		const lower = character.toLowerCase();
		return { key: lower, keyCode: virtualKeyCodeFor(lower), shift: true };
	}
	const shiftedBase = SHIFTED_US_CHARACTERS[character];
	if (shiftedBase !== undefined) {
		return { key: shiftedBase, keyCode: virtualKeyCodeFor(shiftedBase), shift: true };
	}
	if (character.length === 1 && code >= 33 && code <= 126) {
		try {
			return { key: character, keyCode: virtualKeyCodeFor(character), shift: false };
		} catch {
			return undefined;
		}
	}
	return undefined;
}

export function planHidKeystrokes(text: string): readonly HidKeystrokeStep[] {
	const steps: HidKeystrokeStep[] = [];
	const normalized = text.replace(/\r\n?/g, "\n");
	let pendingUnicode = "";

	const flushUnicode = (): void => {
		if (pendingUnicode.length > 0) {
			steps.push({ kind: "unicode", text: pendingUnicode });
			pendingUnicode = "";
		}
	};

	for (const character of Array.from(normalized)) {
		const mapped = hidKeyForCharacter(character);
		if (mapped !== undefined) {
			flushUnicode();
			steps.push({ kind: "key", ...mapped });
		} else {
			pendingUnicode += character;
		}
	}
	flushUnicode();
	return steps;
}

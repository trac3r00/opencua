import { type ListedWindow, listWindows } from "./macos-ffi/window-list.js";
import { matchPromptShells } from "./macos-ffi/window-shell.js";

/**
 * What the dialog asks for: a permission, a password or Touch ID, or an answer to an alert. An agent may
 * read and cancel a password window, never fill it (see isPasswordPromptHost). UserNotificationCenter shows both alerts and permission requests
 * (Local Network, Microphone, Automation), and its window does not say which: its text does.
 */
export type SystemPromptKind = "permission" | "authentication" | "system-alert";

/** A dialog macOS itself put on screen, over every app. */
export interface SystemPrompt {
	readonly windowId: number;
	readonly ownerPid: number;
	readonly owner: string;
	readonly title: string;
	readonly kind: SystemPromptKind;
	readonly bounds: ListedWindow["bounds"];
}

/**
 * System agents that put a dialog in front of every app: the Accessibility / Screen Recording
 * request, password and Touch ID sheets, and alerts such as "downloaded from the internet". None
 * of them belongs to the app being driven, so an app observation never shows them, yet they can
 * block input or a capture until the person answers. These agents have no localized display name,
 * so their window-server owner name is the executable name matched here.
 */
const SYSTEM_PROMPT_OWNERS: ReadonlyMap<string, SystemPromptKind> = new Map([
	["universalAccessAuthWarn", "permission"],
	["CoreLocationAgent", "permission"],
	["AuthorizationPromptService", "permission"],
	["SecurityAgent", "authentication"],
	["coreautha", "authentication"],
	["UserNotificationCenter", "system-alert"],
	["CoreServicesUIAgent", "system-alert"],
]);

export function isSystemPromptOwner(ownerName: string): boolean {
	return SYSTEM_PROMPT_OWNERS.has(ownerName);
}

/** A window this small is a placeholder the agent keeps around, not a dialog anyone can see. */
const MIN_PROMPT_EDGE = 20;

export function classifySystemPrompts(windows: readonly ListedWindow[]): readonly SystemPrompt[] {
	const prompts: SystemPrompt[] = [];
	for (const window of windows) {
		const kind = SYSTEM_PROMPT_OWNERS.get(window.ownerName);
		if (kind === undefined || window.bounds.width < MIN_PROMPT_EDGE || window.bounds.height < MIN_PROMPT_EDGE) {
			continue;
		}
		prompts.push({
			windowId: window.id,
			ownerPid: window.ownerPid,
			owner: window.ownerName,
			title: window.title,
			kind,
			bounds: window.bounds,
		});
	}
	return prompts;
}

let windowSource: (() => readonly ListedWindow[] | undefined) | undefined;

/** Test seam: production reads the live window server; a test pins the windows it reasons about. */
export function setSystemPromptWindowSourceForTesting(
	source: (() => readonly ListedWindow[] | undefined) | undefined,
): void {
	windowSource = source;
}

/** System dialogs on screen right now; an unreadable window list is reported as none rather than failing. */
export function currentSystemPrompts(): readonly SystemPrompt[] {
	const windows = windowSource === undefined ? listWindows({ onScreenOnly: true }) : windowSource();
	const prompts = windows === undefined ? [] : classifySystemPrompts(windows);
	if (windowSource === undefined) matchPromptShells(prompts);
	return prompts;
}

import type { Rect } from "../../types/index.js";
import { type ListedWindow, listWindows } from "./window-list.js";

/**
 * macOS 27 shows an alert, an app's own or a permission request, as two windows: a glass shell, which is the one on
 * screen, and centred in it the window that holds the text and buttons, which the WindowServer calls off screen.
 * Accessibility and an app's own events name the inner window; listings, captures and hit tests name the shell.
 * OpenCUA knows such a pair by the shell, and names the inner window only where an event is handed to the app.
 */
interface Content {
	readonly id: number;
	readonly margin: number;
}

/** Measured at 75 points on macOS 27.2; a wider frame around a window is some other window. */
const MAX_SHELL_MARGIN = 120;
/** How long a window is taken to have no shell: an alert that is still opening gets its shell a moment later. */
const NO_SHELL_MILLISECONDS = 250;

const shellByContent = new Map<number, number>();
const contentByShell = new Map<number, Content>();
const withoutShellUntil = new Map<number, number>();

function marginAround(inner: Rect, outer: Rect): number | undefined {
	const left = inner.x - outer.x;
	const top = inner.y - outer.y;
	const right = outer.width - inner.width - left;
	const bottom = outer.height - inner.height - top;
	const even = left === top && left === right && left === bottom;
	return even && left > 0 && left <= MAX_SHELL_MARGIN ? left : undefined;
}

export function findShell(
	contentId: number,
	windows: readonly ListedWindow[],
): { readonly id: number; readonly margin: number } | undefined {
	const content = windows.find((window) => window.id === contentId);
	if (content === undefined || content.onScreen !== false) return undefined;
	for (const window of windows) {
		if (window.onScreen !== true || window.ownerPid !== content.ownerPid || window.layer !== content.layer) continue;
		const margin = marginAround(content.bounds, window.bounds);
		if (margin !== undefined) return { id: window.id, margin };
	}
	return undefined;
}

/** How long a prompt is looked at for a second window inside it; one that has none by then never gets one. */
const PROMPT_CONTENT_MILLISECONDS = 3_000;
const promptFirstSeen = new Map<number, number>();

/** Pair each prompt on screen with the window inside it, so an event reaches its buttons before any walk of it. */
export function matchPromptShells(prompts: readonly { readonly windowId: number }[]): void {
	const now = Date.now();
	const unpaired = prompts.filter(({ windowId }) => {
		const seen = promptFirstSeen.get(windowId) ?? now;
		promptFirstSeen.set(windowId, seen);
		return !contentByShell.has(windowId) && now - seen < PROMPT_CONTENT_MILLISECONDS;
	});
	const windows = unpaired.length === 0 ? undefined : listWindows({ onScreenOnly: false });
	for (const { windowId } of unpaired) {
		const inside = (windows ?? []).filter((window) => findShell(window.id, windows ?? [])?.id === windowId);
		const [content] = inside;
		if (content !== undefined && inside.length === 1) drawnWindowId(content.id);
	}
}

export function drawnWindowId(windowId: number): number {
	const known = shellByContent.get(windowId);
	if (known !== undefined) return known;
	const now = Date.now();
	if ((withoutShellUntil.get(windowId) ?? 0) > now) return windowId;
	const windows = listWindows({ onScreenOnly: false }) ?? [];
	const shell = findShell(windowId, windows);
	if (shell === undefined) {
		const drawnItself = windows.some((window) => window.id === windowId && window.onScreen === true);
		withoutShellUntil.set(windowId, drawnItself ? Number.POSITIVE_INFINITY : now + NO_SHELL_MILLISECONDS);
		return windowId;
	}
	withoutShellUntil.delete(windowId);
	shellByContent.set(windowId, shell.id);
	contentByShell.set(shell.id, { id: windowId, margin: shell.margin });
	return shell.id;
}

export function eventWindow<T extends { readonly id: number; readonly bounds: Rect }>(window: T): T {
	const content = contentByShell.get(window.id);
	if (content === undefined) return window;
	const { x, y, width, height } = window.bounds;
	const { margin } = content;
	return {
		...window,
		id: content.id,
		bounds: { x: x + margin, y: y + margin, width: width - 2 * margin, height: height - 2 * margin },
	};
}

export function eventWindowId(windowId: number): number {
	return contentByShell.get(windowId)?.id ?? windowId;
}

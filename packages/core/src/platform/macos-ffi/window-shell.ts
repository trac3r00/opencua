import type { Rect } from "../../types/index.js";
import { type ListedWindow, listWindows } from "./window-list.js";

/**
 * macOS 27 shows an alert, an app's own or a permission request, as two windows: a glass shell, which is the one on
 * screen, and centred in it the window that holds the text and buttons, which the WindowServer calls off screen.
 * Accessibility and an app's own events name the inner window; listings, captures and hit tests name the shell.
 * OpenCUA knows such a pair by the shell, and names the inner window only where an event is handed to the app.
 */
interface Pair {
	readonly contentId: number;
	readonly shellId: number;
	readonly margin: number;
}

/** Measured at 75 points on macOS 27.2; a wider frame around a window is some other window. */
const MAX_SHELL_MARGIN = 120;
/**
 * How long a pair, or an undrawn window's lack of one, is believed before a listing is asked again: an alert that is
 * still opening gets its shell a moment later, and AppKit shows a closed alert's window again in another shell.
 */
const PAIRING_MILLISECONDS = 250;
/**
 * The same for a window that is drawn itself, as nearly every window a walk meets is. One listing renews them all, so
 * walks pay for at most one in this time however many windows and elements they read.
 */
const DRAWN_ITSELF_MILLISECONDS = 5_000;

const pairByContent = new Map<number, Pair>();
const pairByShell = new Map<number, Pair>();
const withoutShellUntil = new Map<number, number>();
let pairsCheckedUntil = 0;

function forget(pair: Pair | undefined): void {
	if (pair === undefined) return;
	pairByContent.delete(pair.contentId);
	pairByShell.delete(pair.shellId);
}

function remember(contentId: number, shell: { readonly id: number; readonly margin: number }): Pair {
	forget(pairByContent.get(contentId));
	forget(pairByShell.get(shell.id));
	const pair = { contentId, shellId: shell.id, margin: shell.margin };
	pairByContent.set(contentId, pair);
	pairByShell.set(shell.id, pair);
	withoutShellUntil.delete(contentId);
	return pair;
}

/**
 * Hold everything remembered against a listing. A pair whose shell is not drawn now (its Space is not shown, its app is
 * hidden) stands while both windows exist; one whose window closed, or whose content is drawn itself, does not.
 */
function renew(windows: readonly ListedWindow[], now: number): void {
	const listed = new Map(windows.map((window) => [window.id, window]));
	for (const pair of [...pairByContent.values()]) {
		const shell = findShell(pair.contentId, windows);
		if (shell !== undefined) {
			remember(pair.contentId, shell);
			continue;
		}
		const content = listed.get(pair.contentId);
		const owner = listed.get(pair.shellId)?.ownerPid;
		if (content === undefined || content.onScreen === true || content.ownerPid !== owner) forget(pair);
	}
	pairsCheckedUntil = now + PAIRING_MILLISECONDS;
	for (const [id, until] of withoutShellUntil) {
		const window = listed.get(id);
		if (window === undefined) withoutShellUntil.delete(id);
		else if (window.onScreen === true) withoutShellUntil.set(id, now + DRAWN_ITSELF_MILLISECONDS);
		else withoutShellUntil.set(id, Math.min(until, now + PAIRING_MILLISECONDS));
	}
}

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

/** Pair a shell with the one window inside it; undefined when it has none, or several that could be it. */
function pairInside(shellId: number, windows: readonly ListedWindow[]): Pair | undefined {
	const owner = windows.find((window) => window.id === shellId)?.ownerPid;
	const inside = windows.flatMap((window) => {
		const shell = window.ownerPid === owner ? findShell(window.id, windows) : undefined;
		return shell?.id === shellId ? [{ contentId: window.id, shell }] : [];
	});
	const [only] = inside;
	return only !== undefined && inside.length === 1 ? remember(only.contentId, only.shell) : undefined;
}

/** How long a prompt is looked at for a second window inside it; one that has none by then never gets one. */
const PROMPT_CONTENT_MILLISECONDS = 3_000;
const promptFirstSeen = new Map<number, number>();

/** Pair each prompt on screen with the window inside it, so an event reaches its buttons before any walk of it. */
export function matchPromptShells(prompts: readonly { readonly windowId: number }[]): void {
	const now = Date.now();
	for (const windowId of promptFirstSeen.keys()) {
		if (!prompts.some((prompt) => prompt.windowId === windowId)) promptFirstSeen.delete(windowId);
	}
	const unpaired = prompts.filter(({ windowId }) => {
		const seen = promptFirstSeen.get(windowId) ?? now;
		promptFirstSeen.set(windowId, seen);
		return !pairByShell.has(windowId) && now - seen < PROMPT_CONTENT_MILLISECONDS;
	});
	const windows = unpaired.length === 0 ? undefined : listWindows({ onScreenOnly: false });
	if (windows === undefined) return;
	renew(windows, now);
	for (const { windowId } of unpaired) pairInside(windowId, windows);
}

export function drawnWindowId(windowId: number): number {
	const now = Date.now();
	const known = pairByContent.get(windowId);
	if (known !== undefined && now < pairsCheckedUntil) return known.shellId;
	if (known === undefined && (withoutShellUntil.get(windowId) ?? 0) > now) return windowId;
	const windows = listWindows({ onScreenOnly: false });
	if (windows === undefined) {
		if (known === undefined) withoutShellUntil.set(windowId, now + PAIRING_MILLISECONDS);
		else pairsCheckedUntil = now + PAIRING_MILLISECONDS;
		return known?.shellId ?? windowId;
	}
	renew(windows, now);
	const renewed = pairByContent.get(windowId);
	if (renewed !== undefined) return renewed.shellId;
	const shell = findShell(windowId, windows);
	if (shell !== undefined) return remember(windowId, shell).shellId;
	const drawnItself = windows.some((window) => window.id === windowId && window.onScreen === true);
	withoutShellUntil.set(windowId, now + (drawnItself ? DRAWN_ITSELF_MILLISECONDS : PAIRING_MILLISECONDS));
	return windowId;
}

/** The pair a shell stands for now. A window that was never a shell, as nearly all are, costs one lookup. */
function pairOfShell(shellId: number): Pair | undefined {
	const known = pairByShell.get(shellId);
	const now = Date.now();
	if (known === undefined || now < pairsCheckedUntil) return known;
	const windows = listWindows({ onScreenOnly: false });
	if (windows === undefined) {
		pairsCheckedUntil = now + PAIRING_MILLISECONDS;
		return known;
	}
	renew(windows, now);
	return pairByShell.get(shellId) ?? pairInside(shellId, windows);
}

export function eventWindow<T extends { readonly id: number; readonly bounds: Rect }>(window: T): T {
	const pair = pairOfShell(window.id);
	if (pair === undefined) return window;
	const { x, y, width, height } = window.bounds;
	const { contentId, margin } = pair;
	return {
		...window,
		id: contentId,
		bounds: { x: x + margin, y: y + margin, width: width - 2 * margin, height: height - 2 * margin },
	};
}

export function eventWindowId(windowId: number): number {
	return pairOfShell(windowId)?.contentId ?? windowId;
}

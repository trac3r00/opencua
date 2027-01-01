import { execFileSync } from "node:child_process";
import { currentCursorIdentity } from "../computer/cursor-scope.js";
import {
	InputInterrupted,
	type InputScope,
	assertInputMayContinue,
	currentInputScope,
} from "../computer/input-scope.js";
import { assertScreenUnlocked } from "../computer/lock-guard.js";
import { markHoldMilliseconds, taskHoldMilliseconds } from "../computer/task-hold.js";
import { ToolFailure } from "../computer/tool-failure.js";
import { type VirtualPointer, VirtualPointerSet } from "../computer/virtual-pointer.js";
import {
	LEASE_HOLDER_ENV,
	leaseHolderFromEnvironment,
	parseLeaseHolder,
	readLeases,
} from "../computer/window-lease.js";
import type {
	DragOptions,
	InputDelivery,
	KeyModifierName,
	KeyOptions,
	PinchOptions,
	Point,
	Rect,
	ScrollOptions,
} from "../types/index.js";
import { type AppTurnOptions, AppTurns, type InputTurnKeeper } from "./app-turn.js";
import { hasCursorLanes } from "./cursor-lanes.js";
import { CursorKeyedObservations } from "./cursor-observations.js";
import { DropGuard } from "./drop-guard.js";
import { hostOfHelperWindow } from "./field-editor-host.js";
import { humanCurvePoint, pinchEventPlan } from "./human-motion.js";
import { isIphoneMirroringBundle, planHidKeystrokes } from "./iphone-mirroring.js";
import { readRealCursorPosition } from "./macos-cursor.js";
import {
	focusWindowInApp,
	focusedCaretFrame,
	focusedElementFrame,
	focusedElementInWebArea,
	focusedWindowIdForPid,
	focusedWindowIdsForObservationPid,
	focusedWindowIsModal,
	focusedWindowShowsFilePanel,
	panelWindowsForPid,
	raiseWindowInApp,
	webContentAtScreenPoint,
	windowIdsAtScreenPoint,
	windowTitlesForPid,
} from "./macos-ffi/accessibility.js";
import { K_CG_EVENT_FLAG_MASK_SHIFT } from "./macos-ffi/coregraphics-types.js";
import {
	type MouseButton,
	postKeyboardEvent,
	postMouseEvent,
	postPinchEvent,
	postScrollEvent,
	postUnicodeText,
} from "./macos-ffi/coregraphics.js";
import { cursorBackgroundCuesEnabled } from "./macos-ffi/cursor-background-cues.js";
import { NOOP_POINTER_OVERLAY, type PointerOverlay, type ScrollDirection } from "./macos-ffi/cursor-overlay.js";
import { onlineDisplayBounds } from "./macos-ffi/display-list.js";
import { filePanelServicePid, filePanelServiceWindowOrder, serviceClientPid } from "./macos-ffi/file-panel-service.js";
import { isScreenLocked } from "./macos-ffi/lock-screen.js";
import { dragPasteboardChangeCount } from "./macos-ffi/pasteboard.js";
import { type DisplaySleepAssertion, NOOP_DISPLAY_SLEEP } from "./macos-ffi/power.js";
import { processStartTime } from "./macos-ffi/process-info.js";
import {
	type SkyLightTargetWindow,
	focusGuardFor,
	frontProcessSerialNumber,
	setProcessAppActive,
	windowAtScreenPoint,
} from "./macos-ffi/skylight.js";
import { listOnscreenWindows, listWindows } from "./macos-ffi/window-list.js";
import { selectedListItemNames } from "./macos-ffi/window-text-field.js";
import {
	activateApplication,
	applicationIsHidden,
	findRunningApplication,
	runningBundleId,
} from "./macos-ffi/workspace.js";
import { startFocusStealWatch } from "./macos-focus-watch.js";
import { dragSteps, pointerTravelDuration, scrollEventPlan } from "./macos-input-drag.js";
import { pointerModifierFlags, withHeldModifiers } from "./macos-input-modifiers.js";
import {
	type DragCheckpoint,
	type MousePost,
	type ScreenLayout,
	postActivationPrimer,
	postClick,
	postDoubleClick,
	postDragSequence,
	primerPosition,
} from "./macos-input-pointer.js";
import { TYPING_INTENT, keyPressIntent, modifierFlags, virtualKeyCodeFor } from "./macos-keycodes.js";
import { openWindowsForTargeting } from "./macos-open-windows.js";
import { gestureFocusSettleMilliseconds } from "./macos-targeted-gesture.js";
import { selectAccessibilityTargetWindow } from "./macos-window-target-fallback.js";
import type { MacOSWindowInfo } from "./macos-window-target.js";
import { resolveTargetWindow, toTargetWindow, visibleWindowsForPid } from "./macos-window-target.js";
import { isOwnedSurfacePid } from "./owned-surfaces.js";
import { resolveStateDir } from "./stop-switch.js";
import { humanBaseForText, humanCharacterDelay, humanKeyHoldDelay, typingRhythm } from "./typing-rhythm.js";
import { type RaisedSurface, editorClosedForPerson, readUserPresence, userPresentWouldRaise } from "./user-presence.js";
import { windowMinimizedState } from "./window-minimized.js";

/**
 * On-screen window ids in the WindowServer's front-to-back order. A window that is minimized or
 * on another space is absent, so using this list is what stops targeted input from being routed
 * to a window the caller cannot see.
 */
let onscreenWindowIdsSource: () => readonly number[] | undefined = () =>
	listOnscreenWindows()?.map((window) => window.id);

export function currentOnscreenWindowIds(): readonly number[] | undefined {
	return onscreenWindowIdsSource();
}

let caretFrameSource: (pid: number) => Rect | undefined = focusedCaretFrame;

/** Test seam for where the text caret is; production asks the app over accessibility. */
export function setCaretFrameSourceForTesting(source: ((pid: number) => Rect | undefined) | undefined): void {
	caretFrameSource = source ?? focusedCaretFrame;
}

let focusedFrameSource: (pid: number) => Rect | undefined = focusedElementFrame;

/** Test seam for where the app's focused element is; production asks the app over accessibility. */
export function setFocusedFrameSourceForTesting(source: ((pid: number) => Rect | undefined) | undefined): void {
	focusedFrameSource = source ?? focusedElementFrame;
}

/**
 * Where the keys for `keyboardPid` act, for the keyboard cue: the text caret, else the middle of the focused element,
 * else the middle of `window`, the window the keys go to. A caret or element outside that window is another window's
 * and is not used. Undefined when the app names no focus and no window is known.
 */
function keyboardAnchor(keyboardPid: number | undefined, window: SkyLightTargetWindow | undefined): Point | undefined {
	const inWindow = (point: Point): boolean => window === undefined || containsPoint(window, point);
	if (keyboardPid !== undefined) {
		try {
			const caret = caretFrameSource(keyboardPid);
			if (caret !== undefined && inWindow({ x: caret.x, y: caret.y + caret.height / 2 })) {
				return { x: caret.x, y: caret.y + caret.height / 2 };
			}
			const focused = focusedFrameSource(keyboardPid);
			if (focused !== undefined && focused.width > 0 && focused.height > 0) {
				const middle = { x: focused.x + focused.width / 2, y: focused.y + focused.height / 2 };
				if (inWindow(middle)) return middle;
			}
		} catch {
			// Display only: the keys go out whether or not the app answers where its focus is, and the cue shows on the window.
		}
	}
	if (window === undefined) return undefined;
	return { x: window.bounds.x + window.bounds.width / 2, y: window.bounds.y + window.bounds.height / 2 };
}

export function setOnscreenWindowIdsSourceForTesting(source: () => readonly number[] | undefined): void {
	onscreenWindowIdsSource = source;
}

let appHiddenSource: (pid: number) => boolean = applicationIsHidden;

/** Test seam for whether the person hid an app; production asks AppKit. */
export function setAppHiddenSourceForTesting(source: (pid: number) => boolean): void {
	appHiddenSource = source;
}

const PID_BUNDLE_CACHE_MAX = 128;
const pidBundleIdCache = new Map<number, string | null>();
let pidBundleIdResolver: (pid: number) => string | undefined = (pid) => {
	try {
		return findRunningApplication(pid)?.bundleId;
	} catch {
		return undefined;
	}
};

export function setPidBundleIdResolverForTesting(resolver: ((pid: number) => string | undefined) | undefined): void {
	pidBundleIdCache.clear();
	pidBundleIdResolver =
		resolver ??
		((pid) => {
			try {
				return findRunningApplication(pid)?.bundleId;
			} catch {
				return undefined;
			}
		});
}

function resolveBundleIdForPid(pid: number | undefined): string | undefined {
	if (pid === undefined) return undefined;
	const cached = pidBundleIdCache.get(pid);
	if (cached !== undefined) {
		return cached === null ? undefined : cached;
	}
	const resolved = pidBundleIdResolver(pid);
	if (pidBundleIdCache.size >= PID_BUNDLE_CACHE_MAX) {
		const oldest = pidBundleIdCache.keys().next().value;
		if (oldest !== undefined) pidBundleIdCache.delete(oldest);
	}
	pidBundleIdCache.set(pid, resolved ?? null);
	return resolved;
}

/** Whether the person hid the app (Cmd-H), through the same source input refusals read. */
export function appIsHidden(pid: number): boolean {
	return appHiddenSource(pid);
}

/**
 * A window of an app the person hid is on no display although its Space is the current one, so it is refused as
 * what it is, with the way out, instead of as a window on another Space.
 */
function refuseIfAppHidden(pid: number, action: string): void {
	if (appHiddenSource(pid)) {
		throw new Error(
			`${action} input refused: app hidden (Cmd-H). Read the same window by id without showing it. Keys and window commands must wait until the app is visible again; do not click its Dock icon.`,
		);
	}
}

/**
 * Keyboard events posted to a process go to its key window, not to the window they name, so with
 * two documents open the observed window must already be the app's focused window. AXRaise and
 * Window menu selection can bring a window over the person's work, even without app activation.
 */
let keyboardWindowFocuser: (pid: number, windowId: number) => Promise<void> = async (pid, windowId) => {
	const focusedId = focusedWindowIdForPid(pid);
	if (focusedId === windowId || focusedWindowIsModal(pid)) {
		return;
	}
	if (focusedId !== undefined && !(await isUntitledHelperWindow(pid, focusedId))) {
		throw new Error("keyboard target is not the app's focused window; refusing to raise it over the user's work");
	}
};

type WindowFocus = ReturnType<typeof focusedWindowIdsForObservationPid>;

/**
 * Whether `windowId` is the app's focused window or one a focused sheet hangs from: the window or sheet it is attached
 * to, or the window at the bottom of a chain of sheets. Keys for any of them go to the sheet on top, as a person's do.
 * A call that observed a Save sheet is such a caller while Go to Folder is open on that sheet: its Return was refused
 * as another window's while only the document under both was counted.
 */
function inFocusChain(focus: WindowFocus, windowId: number): boolean {
	return (
		focus.focusedWindowId === windowId ||
		focus.sheetOwnerWindowId === windowId ||
		focus.sheetRootWindowId === windowId
	);
}

/**
 * Whether the app's focused window takes the keys of `windowId`: it is that window, or a sheet attached to it (a Save
 * sheet, an alert, Go to Folder on a Save sheet), which is part of the window the caller observed.
 */
function focusTakesKeysFor(pid: number, windowId: number): boolean {
	return focusedWindowIdForPid(pid) === windowId || inFocusChain(focusedWindowIdsForObservationPid(pid), windowId);
}

/**
 * A field editor holding an app's keys while the app reports no focused window at all. Finder edits a file name in a
 * text field that is an untitled window over the row, with no window of the app above it in accessibility (no
 * AXWindow, its parent is the app), and has no focused window meanwhile: every key posted to the app goes into it,
 * whichever window the caller observed.
 */
interface FieldEditor {
	readonly editorId: number;
	/** The app window it is drawn over (see hostOfHelperWindow); undefined when the stacking does not tell. */
	readonly hostId: number | undefined;
}

/** The field editor holding the keys of `pid` now, if one does. */
async function fieldEditorOf(pid: number): Promise<FieldEditor | undefined> {
	if (focusedWindowIdForPid(pid) !== undefined) {
		return undefined;
	}
	const editorId = focusedWindowIdsForObservationPid(pid).focusedElementWindowId;
	if (editorId === undefined) {
		return undefined;
	}
	const windows = await openWindowsForTargeting();
	const editor = windows.find((window) => window.id === editorId);
	// A titled window is a window of the app, not an editor over one; a window no longer listed has closed.
	if (editor === undefined || editor.title || windowTitlesForPid(pid).get(editorId)) {
		return undefined;
	}
	return { editorId, hostId: hostOfHelperWindow(pid, editor, windows, currentOnscreenWindowIds()) };
}

/**
 * Keys refused before any was posted because the app's keyboard focus is not the observed window's to type into;
 * `evidence` names the window holding the focus and, when known, the session it belongs to.
 */
function keysNotSent(message: string, evidence?: Readonly<Record<string, unknown>>): ToolFailure {
	return new ToolFailure(message, {
		code: "KEY_FOCUS_NOT_OWNED",
		delivery: "not_sent",
		retry: "safe",
		hint: "Nothing was sent: keys posted to the app would not have gone to the observed window. Observe the app again, then retry.",
		...(evidence === undefined ? {} : { evidence }),
	});
}

const FOREIGN_EDITOR_REFUSAL =
	"keyboard input refused: an inline editor is open in this window that this session did not open (the person or another session started that edit), so keys would go into their edit. Nothing was sent. Click a row of this window to end that edit, observe, then start your own (select the row and press Return, or File > Rename)";
const CLOSED_EDITOR_REFUSAL =
	"keyboard input refused: the inline editor this session opened in this window is no longer open. Another window of the app took the keys since (another session's input or the person's), which ended the edit and kept what was typed until then. Nothing was sent; observe the window again before typing";

/** The window of an app holding its keyboard focus instead of another: the window itself, or the one its focused sheet is on. */
export interface KeyFocusHolder {
	readonly windowId: number;
	/** Present when the focus is in a sheet, a dialog or an app-modal window: its role and title, and whether it is modal for the whole app. */
	readonly dialog?: { readonly role: string; readonly title?: string; readonly appModal?: true };
}

/**
 * A dialog or file panel of `pid` open as a window of its own, other than `windowId`, as a refusal names it first:
 * while one is open an app can keep the commands of its other windows disabled, which is then the cause, not the
 * app being in the background. Undefined when the app has none open.
 */
export function describePanelInTheWay(pid: number, windowId: number): string | undefined {
	const panel = panelWindowsForPid(pid).find((open) => open.windowId !== windowId);
	if (panel === undefined) {
		return undefined;
	}
	const owner = windowSessionOwner(pid, panel.windowId);
	return `window ${panel.windowId}${panel.title ? ` ("${panel.title}")` : ""} is open in this app${
		owner === undefined ? "" : ` and belongs to another session ("${owner}")`
	}: ${
		panel.appModal
			? "a dialog that is modal for the whole app, so no window command runs until it closes"
			: "a panel that can keep the commands of the app's other windows disabled while it is open"
	}`;
}

/** Whether window `windowId` of `pid` is a Save or Open panel standing as a window of its own. */
export function isFilePanelWindow(pid: number, windowId: number): boolean {
	return panelWindowsForPid(pid).some((panel) => panel.windowId === windowId && panel.filePanel === true);
}

/**
 * Whether an inline name editor holds the keys of `pid` now: the app names no focused window while its focused element
 * lies in a window (Finder's rename field is an untitled window of its own over the row).
 */
function nameEditorHoldsKeys(pid: number): boolean {
	const focus = focusedWindowIdsForObservationPid(pid);
	return focus.focusedWindowId === undefined && focus.focusedElementWindowId !== undefined;
}

let nameEditorOpen: (pid: number) => boolean = nameEditorHoldsKeys;

export function setNameEditorOpenSourceForTesting(source: ((pid: number) => boolean) | undefined): void {
	nameEditorOpen = source ?? nameEditorHoldsKeys;
}

/** A panel standing alone that is not modal for its app: other windows of the app take keys while it is open. */
function isNonModalPanel(dialog: KeyFocusHolder["dialog"]): boolean {
	return dialog?.role === "AXWindow" && dialog.appModal !== true;
}

/**
 * Which other window of `pid` holds the keyboard focus that `windowId` would need; undefined when `windowId` (or a sheet
 * of it) has the focus, or the focus cannot be read.
 */
export function keyFocusElsewhere(pid: number, windowId: number): KeyFocusHolder | undefined {
	const focus = focusedWindowIdsForObservationPid(pid);
	const holder = focus.sheetRootWindowId ?? focus.sheetOwnerWindowId ?? focus.focusedWindowId;
	if (holder === undefined || inFocusChain(focus, windowId)) {
		return undefined;
	}
	return focus.dialog === undefined ? { windowId: holder } : { windowId: holder, dialog: focus.dialog };
}

/**
 * Whether the keys of `pid` are provably not `windowId`'s: another window (or a sheet of one) holds the focus, or, while
 * the app names no focused window, its focused element lies in a window of its own that is not `windowId` (an inline
 * name editor, Finder's, over a row of any window; it may be this caller's own, see holdsKeysFor). False when the app
 * names no focus at all: an app behind the person's often has none until it is told it is active.
 */
export function keysHeldElsewhere(pid: number, windowId: number): boolean {
	const focus = focusedWindowIdsForObservationPid(pid);
	const holder = focus.sheetRootWindowId ?? focus.sheetOwnerWindowId ?? focus.focusedWindowId;
	if (holder !== undefined) {
		return !inFocusChain(focus, windowId);
	}
	return focus.focusedElementWindowId !== undefined && focus.focusedElementWindowId !== windowId;
}

/**
 * An untitled focused window is a helper of the target's own interaction (Finder's rename field editor, a popover);
 * raising the target over it, or naming the target key, would end that interaction. Only another document window
 * takes the keys away from the target. The WindowServer hides every title from a process without Screen Recording,
 * so accessibility names the window when the listing does not.
 */
async function isUntitledHelperWindow(pid: number, windowId: number, of?: SkyLightTargetWindow): Promise<boolean> {
	const listed = (await openWindowsForTargeting()).find((window) => window.id === windowId);
	if (listed?.title || windowTitlesForPid(pid).get(windowId)) {
		return false;
	}
	// Asked for one window, a helper belongs to it only when it lies inside that window, as a rename field or a
	// popover does; an untitled popup over another of the app's windows (a browser extension's) is not its own.
	// A focused window that is no longer listed has closed: it holds nothing of the target's.
	return of === undefined || (listed !== undefined && containsRect(of.bounds, listed.bounds));
}

function rectContains(rect: Rect, point: Point): boolean {
	return point.x >= rect.x && point.y >= rect.y && point.x < rect.x + rect.width && point.y < rect.y + rect.height;
}

function sameRect(left: Rect, right: Rect): boolean {
	return left.x === right.x && left.y === right.y && left.width === right.width && left.height === right.height;
}

function containsRect(outer: Rect, inner: Rect): boolean {
	return (
		inner.x >= outer.x &&
		inner.y >= outer.y &&
		inner.x + inner.width <= outer.x + outer.width &&
		inner.y + inner.height <= outer.y + outer.height
	);
}

/**
 * Some apps activate themselves in response to background input (Finder's Go to Folder panel), which
 * would pull the person out of the app they are using. A watcher sends the person's app back
 * (polling every few milliseconds, off this thread; see macos-focus-watch.ts). A third app coming
 * forward is left alone.
 */
let focusStealWatcher: (window: SkyLightTargetWindow) => void = (window) => {
	const guard = focusGuardFor(window);
	if (guard !== null) {
		startFocusStealWatch(guard);
	}
};

/** The same focus guard for accessibility presses, which can activate an app just as keys can. */
export function guardAgainstFocusSteal(window: SkyLightTargetWindow): void {
	focusStealWatcher(window);
}

export function setFocusStealWatcherForTesting(watcher: (window: SkyLightTargetWindow) => void): void {
	focusStealWatcher = watcher;
}

/**
 * Whether the app's focused window is AppKit's Save or Open panel. Accessibility names it (a sheet or panel window
 * labelled so, or a window hosting the panel service's view), or the service's own panel window lies in front of every
 * window of the app, or the app's focused window is modal while that service window shows behind it.
 */
export function filePanelFocused(pid: number): boolean {
	const service = filePanelServicePid(pid);
	if (focusedWindowShowsFilePanel(pid, service)) {
		return true;
	}
	if (service === undefined) {
		return false;
	}
	const order = filePanelServiceWindowOrder(pid, service);
	return order === "front" || (order === "behind" && focusedWindowIsModal(pid));
}

/** Polls (each one focus-settle period) for the panel service to make the panel in the app's focus its key window. */
const PANEL_SERVICE_KEY_POLLS = 12;
/** Reads in a row, one focus-settle period apart, that must find the service's key window on the observed panel. */
const PANEL_SERVICE_KEY_READS = 2;

/**
 * Which panel the service of `pid` would hand keys to. One service process draws every Save and Open panel of its app,
 * each in a window of the service's lying exactly over the app's panel window, and keys posted to the service go to
 * the service's key window. `own` when the app's focus is the observed window `windowId` or a sheet on it (any window
 * when the call observed none), the service's key window lies over exactly that focused window, and no other window
 * of the app lies at that very place (`ambiguous` names one that does: the service's key window could be its panel).
 * `other` when the service's key window lies elsewhere or the app's focus is not the observed window's, `none` when the
 * app's focus is no panel (the keys are the app's), and `unknown` when the app or the service names no focused window
 * or the listing does not hold them.
 */
type PanelServiceKeys =
	| { readonly kind: "own" | "other" | "none" | "unknown" }
	| { readonly kind: "ambiguous"; readonly windowId: number };

function panelServiceKeyWindow(pid: number, service: number, windowId: number | undefined): PanelServiceKeys {
	const focus = focusedWindowIdsForObservationPid(pid);
	const appFocus = focus.focusedWindowId;
	if (appFocus === undefined) {
		return { kind: "unknown" };
	}
	if (windowId !== undefined && !inFocusChain(focus, windowId)) {
		return { kind: "other" };
	}
	if (!focusedWindowShowsFilePanel(pid, service)) {
		return { kind: "none" };
	}
	const serviceFocus = focusedWindowIdForPid(service);
	if (serviceFocus === undefined) {
		return { kind: "unknown" };
	}
	const listed = listWindows({ onScreenOnly: false });
	const panel = listed?.find((window) => window.id === serviceFocus)?.bounds;
	const focused = listed?.find((window) => window.id === appFocus)?.bounds;
	if (panel === undefined || focused === undefined) {
		return { kind: "unknown" };
	}
	if (!sameRect(panel, focused)) {
		return { kind: "other" };
	}
	const twin = listed?.find(
		(window) =>
			window.ownerPid === pid &&
			window.id !== appFocus &&
			window.onScreen !== false &&
			sameRect(window.bounds, panel),
	);
	return twin === undefined ? { kind: "own" } : { kind: "ambiguous", windowId: twin.id };
}

/** Why keys for a panel were refused, by what the service's key window was found to be at the last read. */
function panelKeysRefusal(keys: PanelServiceKeys): string {
	switch (keys.kind) {
		case "ambiguous":
			return `keyboard input refused: the app's Save and Open panels share one service process, and window ${keys.windowId} of the app lies at the very place of the observed panel, so the service's key window could be that one's (another session's, or the person's). Keys posted now could go into it, so nothing was sent; retry when it is closed or moved, or call ask_user.`;
		case "unknown":
			return "keyboard input refused: the app's Save and Open panels share one service process, and which panel it would hand keys to cannot be read now (the app or the service names no key window), so nothing proves they would reach the observed panel; nothing was sent. Observe the app again, then retry, or call ask_user.";
		default:
			return "keyboard input refused: the app's Save and Open panels share one service process, and its key window is another panel than the one on the observed window (another session's, or the person's). Keys posted now would go into that panel, so nothing was sent. set_value still fills a field of the observed panel (it writes that field, not the service's key window); for Return, Escape or a shortcut, retry when that panel is closed, or call ask_user.";
	}
}

/**
 * Keys for an open Save or Open panel go to the panel's service process, the only place they are received; everything
 * else goes to the app itself. The caller has made the observed window `windowId` key and let go of any claim that the
 * app is active first (telling the app it is not active can move the service's key window), so the keys go to the
 * service only once it has been read, PANEL_SERVICE_KEY_READS times in a row, to hand them to the panel on that window
 * (see panelServiceKeyWindow); it follows the app's focus a moment after the app (polled, bounded). Where the app or the
 * service names no key window, the observed panel is named key (see namePanelKey) and read again. Anything else is
 * refused, never posted to: keys sent to the service land in whichever panel is its key window, and keys for a window
 * sent to an app that names no key window land nowhere anyone can tell. `background` is background delivery, and
 * `activation` whether it may tell an app behind the person's it is active (see backgroundActivationEnabled).
 */
let keyboardPidResolver: (
	pid: number,
	windowId: number | undefined,
	background: boolean,
	activation: boolean,
) => number | Promise<number> = async (pid, windowId, background, activation) => {
	const panel = filePanelFocused(pid) || (background && (await namedFocusAfterNamingKey(pid, windowId)));
	if (!panel) {
		return pid;
	}
	const service = filePanelServicePid(pid);
	if (service === undefined) {
		return pid;
	}
	const poll = Math.max(1, gestureFocusSettleMilliseconds());
	let keys: PanelServiceKeys = { kind: "unknown" };
	let ownReads = 0;
	let named = false;
	for (let attempt = 0; attempt <= PANEL_SERVICE_KEY_POLLS; attempt += 1) {
		keys = panelServiceKeyWindow(pid, service, windowId);
		if (keys.kind === "none") {
			return pid;
		}
		ownReads = keys.kind === "own" ? ownReads + 1 : 0;
		if (ownReads >= PANEL_SERVICE_KEY_READS) {
			return service;
		}
		if (keys.kind === "unknown" && !named && background) {
			named = namePanelKey(pid, service, windowId, activation);
		}
		await delayMilliseconds(poll);
	}
	throw keysNotSent(panelKeysRefusal(keys));
};

/**
 * Where the app names no focus at all while a call is bound to window `windowId`, keys posted to the app would go
 * nowhere anyone can tell: the window is named key through accessibility (AXMain and AXFocused: no activation, no
 * raise) and the focus read again. True when a file panel holds the app's focus afterwards (its service takes the keys);
 * false when the app names a focus that is no file panel (the keys are the app's, as they were before), or when the call
 * observed no window. Refused, with nothing sent, when the app names no focus even then.
 */
async function namedFocusAfterNamingKey(pid: number, windowId: number | undefined): Promise<boolean> {
	if (
		windowId === undefined ||
		focusedWindowIdForPid(pid) !== undefined ||
		focusedWindowIdsForObservationPid(pid).focusedElementWindowId !== undefined
	) {
		return false;
	}
	focusWindowInApp(pid, windowId);
	const poll = Math.max(1, gestureFocusSettleMilliseconds());
	for (let attempt = 0; attempt <= PANEL_SERVICE_KEY_POLLS; attempt += 1) {
		if (filePanelFocused(pid)) {
			return true;
		}
		if (focusedWindowIdForPid(pid) !== undefined) {
			return false;
		}
		await delayMilliseconds(poll);
	}
	throw keysNotSent(
		`keyboard input refused: the app names no key window, not even after window ${windowId} was named key through accessibility, so nothing shows where keys posted to it would go; nothing was sent. Observe the window again, then retry, or call ask_user.`,
	);
}

/**
 * Name the observed panel key where the app or its panel service names no key window. In the app, the window the call
 * observed is made main and key through accessibility (AXMain and AXFocused: no activation, no raise). The service has
 * no window accessibility can name, and names a key window only once its app has been active: measured with a TextEdit
 * Open panel behind the person's app, it named none until TextEdit was told it is active with the panel key, named the
 * panel's own service window at once, and kept it after TextEdit was told otherwise. So, when `activation` allows, the
 * app is told it is active for the panel and at once told otherwise, with nothing sent between: nothing can open or
 * close meanwhile, so nothing comes up over the person's front app. True when anything was named.
 */
function namePanelKey(pid: number, service: number, windowId: number | undefined, activation: boolean): boolean {
	let named = false;
	if (windowId !== undefined && focusedWindowIdForPid(pid) === undefined) {
		named = focusWindowInApp(pid, windowId);
	}
	const panel = focusedWindowIdForPid(pid);
	if (!activation || panel === undefined || focusedWindowIdForPid(service) !== undefined) {
		return named;
	}
	const bounds = listWindows({ onScreenOnly: false })?.find((window) => window.id === panel)?.bounds;
	const guard = bounds === undefined ? null : focusGuardFor({ id: panel, bounds });
	if (guard === null || !setProcessAppActive(guard.targetPsn, panel, true)) {
		return named;
	}
	if (frontProcessSerialNumber()?.equals(guard.targetPsn) !== true) {
		setProcessAppActive(guard.targetPsn, panel, false);
	}
	return true;
}

/** The target app is not frontmost (so WebKit refuses the paste) and its focused element is in a web page. */
let backgroundPasteTarget: (pid: number, window: SkyLightTargetWindow) => boolean = (pid, window) =>
	focusGuardFor(window) !== null && focusedElementInWebArea(pid);
let clipboardText: () => string | undefined = () => {
	try {
		return execFileSync("pbpaste", [], { encoding: "utf8", timeout: 2000 });
	} catch {
		return undefined;
	}
};

export function setBackgroundPasteForTesting(
	target: (pid: number, window: SkyLightTargetWindow) => boolean,
	text: () => string | undefined,
): void {
	backgroundPasteTarget = target;
	clipboardText = text;
}

export function setKeyboardPidResolverForTesting(
	resolver: (pid: number, windowId: number | undefined) => number | Promise<number>,
): void {
	keyboardPidResolver = resolver;
}

export function setKeyboardWindowFocuserForTesting(focuser: (pid: number, windowId: number) => Promise<void>): void {
	keyboardWindowFocuser = focuser;
}

/** The name this process's input turns carry: its lease holder, else its cursor id, when the environment names one. */
function turnSession(): string | undefined {
	return parseLeaseHolder(process.env[LEASE_HOLDER_ENV]?.trim() || process.env["OPENCUA_CURSOR_ID"] || "");
}

/** The window holding an app's keyboard focus, for a refusal of input that waited for the app's turn. */
function describeAppFocus(pid: number): string | undefined {
	// Window id 0 is no window (kCGNullWindowID), so whichever window holds the focus is "elsewhere".
	const holder = keyFocusElsewhere(pid, 0);
	return holder === undefined ? undefined : describeFocusHolder(pid, holder);
}

function hostAppTurns(options: AppTurnOptions = {}): AppTurns {
	return new AppTurns({
		identify: processStartTime,
		session: turnSession,
		describeFocus: describeAppFocus,
		...options,
	});
}

/** The input turns every opencua process on this Mac takes on the apps it drives behind the person's (see AppTurns). */
let appTurns = hostAppTurns();

/** Test seam: where the turn queues live, their clock and which processes run; undefined restores the host's own. */
export function setAppTurnsForTesting(options: AppTurnOptions | undefined): void {
	appTurns = hostAppTurns(options);
}

/** The session holding window `windowId` of `pid` under a live window lease other than this process's own, if any. */
function leasedWindowHolder(pid: number, windowId: number): string | undefined {
	const own = leaseHolderFromEnvironment();
	const now = Date.now();
	return readLeases(resolveStateDir()).find(
		(lease) =>
			lease.target.pid === pid &&
			lease.target.windowId === windowId &&
			lease.holder !== own &&
			Date.parse(lease.expiresAt) > now,
	)?.holder;
}

let windowSessionOwner: (pid: number, windowId: number) => string | undefined = leasedWindowHolder;

export function setWindowSessionOwnerForTesting(
	source: ((pid: number, windowId: number) => string | undefined) | undefined,
): void {
	windowSessionOwner = source ?? leasedWindowHolder;
}

/**
 * The windows containing the element an app shows at a screen point, innermost first: how a pointer event bound to
 * an observed window tells a sheet of that window (which takes the event) from another window covering it.
 */
let pointWindowIds: (pid: number, position: Point) => readonly number[] | undefined = (pid, position) =>
	windowIdsAtScreenPoint(pid, position.x, position.y);

export function setPointWindowIdsForTesting(
	source: (pid: number, position: Point) => readonly number[] | undefined,
): void {
	pointWindowIds = source;
}

/** A window on screen as the WindowServer lists it, of any app. */
export interface ScreenWindow {
	readonly id: number;
	readonly ownerPid: number;
	readonly ownerName: string;
	readonly title: string;
	readonly bounds: Rect;
}

/**
 * The window a drop at `point` lands on, as the WindowServer hit-tests it: the front window there that takes events,
 * of any app (windows that let clicks through, as overlays and the Dock's full-screen layers do, are passed over). A
 * drag goes down in the window it is sent to, but drag and drop hands the drop to whatever window is on top at its
 * screen point (another session's Finder window of the same place and size took a drop meant for the window behind
 * it). Undefined when the WindowServer does not answer.
 */
const windowServerDropWindow = (point: Point): ScreenWindow | undefined => {
	const id = windowAtScreenPoint(point);
	return id === undefined ? undefined : listWindows({ onScreenOnly: true })?.find((window) => window.id === id);
};
let dropWindowAt: (point: Point) => ScreenWindow | undefined = windowServerDropWindow;

/** Test seam for the WindowServer's hit test of a drop point; undefined restores the WindowServer's own. */
export function setDropWindowAtForTesting(source: ((point: Point) => ScreenWindow | undefined) | undefined): void {
	dropWindowAt = source ?? windowServerDropWindow;
}

/**
 * Refuse, before anything is sent, a drag whose `end` (its start or its drop) would land on a window other than
 * `window` (the observed window, or the sheet of it at that point): another app's or another window of this app on top
 * there. The panel service's own window, drawn exactly over the app's panel, is that panel. A window not on the current
 * Space cannot be dropped on at all: the drop lands at the screen point where the person is.
 */
function assertDragEndReaches(
	pid: number,
	window: SkyLightTargetWindow,
	point: Point,
	end: "start" | "drop",
	/** The drag draws a stroke, which a window over it takes no part in; true says one lies there (see DropGuard). */
	stroke: boolean,
): boolean {
	const where = `(${Math.round(point.x)}, ${Math.round(point.y)})`;
	const onscreen = currentOnscreenWindowIds();
	if (onscreen !== undefined && !onscreen.includes(window.id)) {
		throw new ToolFailure(
			`drag refused: the observed window ${window.id} is not on the screen shown now (another Space, or ordered out), and drag and drop lands at the ${end} point ${where} on the screen shown now; nothing was sent`,
			{
				code: "TARGET_COVERED",
				delivery: "not_sent",
				retry: "safe",
				hint: "Nothing was sent. Use the app's own commands to move items, or ask the person to bring the window to their Space.",
			},
		);
	}
	const on = dropWindowAt(point);
	if (on === undefined || on.id === window.id) {
		return false;
	}
	if (sameRect(on.bounds, window.bounds) && serviceClientPid(on.ownerPid) === pid) {
		return false;
	}
	if (stroke) return true;
	const title = on.title === "" ? "" : ` ("${on.title}")`;
	throw new ToolFailure(
		`drag refused: its ${end} point ${where} lies under window ${on.id} of ${on.ownerName}${title}, in front of the observed window ${window.id} there. Drag and drop hands the ${end === "drop" ? "drop" : "drag"} to the window on top at that point, not to the window the drag is sent to, so nothing was sent`,
		{
			code: "TARGET_COVERED",
			delivery: "not_sent",
			retry: "safe",
			hint: "Nothing was sent. Another window covers that point of the observed window (another session's, or the person's): to draw a stroke there give the drag waypoints; to drag and drop use only points where the observed window is on top, or move the items with the app's own commands (Finder: Edit > Copy, then Edit > Move Item Here in the destination), then observe again.",
			evidence: { point, end, covering: { window_id: on.id, app: on.ownerName, pid: on.ownerPid } },
		},
	);
}

const ESCAPE_KEY_CODE = 53;
/** How long the app takes to end a drag and drop on Escape, before the button is let go. */
const DRAG_CANCEL_MILLISECONDS = 60;
let dragsBegunSource: () => number = dragPasteboardChangeCount;
const appDrawsStrokesAt = (pid: number, point: Point): boolean =>
	runningBundleId(pid) !== "com.apple.finder" && webContentAtScreenPoint(pid, point.x, point.y) === false;
let drawsStrokesAt = appDrawsStrokesAt;

/** Test seam: how many drags and drops have begun, and whether a point draws; undefined restores the system's own. */
export function setStrokeSourcesForTesting(
	dragsBegun: (() => number) | undefined,
	draws: ((pid: number, point: Point) => boolean) | undefined,
): void {
	dragsBegunSource = dragsBegun ?? dragPasteboardChangeCount;
	drawsStrokesAt = draws ?? appDrawsStrokesAt;
}

/**
 * Every display and on-screen window, read when an app is told it is active so that its activation primer lands clear
 * of all of them; undefined when either list cannot be read. Desktop elements (wallpaper, desktop icons) are left out
 * of the window list, and they lie on the displays, which are in it.
 */
let screenLayoutSource: () => ScreenLayout | undefined = () => {
	const displays = onlineDisplayBounds();
	const windows = listWindows()?.map((window) => window.bounds);
	return displays === undefined || windows === undefined ? undefined : { displays, windows };
};

export function setScreenLayoutSourceForTesting(source: () => ScreenLayout | undefined): void {
	screenLayoutSource = source;
}

/** The displays' bounds in screen points; undefined when they cannot be read. */
let displayBoundsSource: () => readonly Rect[] | undefined = onlineDisplayBounds;

export function setDisplayBoundsSourceForTesting(source: () => readonly Rect[] | undefined): void {
	displayBoundsSource = source;
}

/** How many focus-settle intervals attended delivery waits for a raised window to become key: 40 x 25 ms by default. */
const ATTENDED_FOREGROUND_POLLS = 40;
/** Polls (each one focus-settle period) for an app behind the person's to report a window it was told is key. */
const KEY_WINDOW_BEHIND_POLLS = 40;
/** Polls between repeated namings of the window, while the app has not reported it key. */
const KEY_WINDOW_RENAME_POLLS = 4;
/** Polls an app is given to follow the naming before accessibility also makes the window main and key. */
const KEY_WINDOW_ACCESSIBILITY_POLLS = 12;

/** Logged when an app was told it is active but no point is provably clear for its primer click. */
const PRIMER_SKIPPED_MESSAGE =
	"opencua: activation primer skipped: the display and window layout could not be read, so no point outside all of them is known; a first-mouse app (Finder) may spend the next background click on activating its window\n";

/**
 * Background activation (see MacOSInputController.activateBehind) is on unless OPENCUA_BACKGROUND_ACTIVATION turns it
 * off (off, 0, false, no).
 */
export function backgroundActivationEnabled(environment: NodeJS.ProcessEnv = process.env): boolean {
	const value = environment["OPENCUA_BACKGROUND_ACTIVATION"]?.trim().toLowerCase();
	return !(value === "off" || value === "0" || value === "false" || value === "no");
}

/** Re-exported for callers that import the delivery mode beside the input controller. */
export type { InputDelivery };

/**
 * Inter-character delay for typeText. Posting keystrokes back-to-back outruns the
 * target app's event loop and drops characters; the default paces each keystroke.
 * OPENCUA_TYPE_CHARACTER_DELAY_MS raises or lowers it (0 posts every character
 * back-to-back, which known-fast apps tolerate but slower ones drop).
 */
export function typeCharacterDelayMilliseconds(environment: NodeJS.ProcessEnv = process.env): number {
	const raw = environment["OPENCUA_TYPE_CHARACTER_DELAY_MS"]?.trim();
	if (raw === undefined || raw.length === 0) {
		return TYPE_CHARACTER_DELAY_MS_DEFAULT;
	}
	const value = Number(raw);
	if (!Number.isInteger(value) || value < 0) {
		return TYPE_CHARACTER_DELAY_MS_DEFAULT;
	}
	return value;
}

const TYPE_CHARACTER_DELAY_MS_DEFAULT = 4;
/** While typing, the drawn cursor re-reads the caret after a newline and every this many characters. */
const CARET_FOLLOW_INTERVAL = 24;
/** While typing for an observed window, the app's keyboard focus is read again every this many characters. */
const KEY_FOCUS_RECHECK_INTERVAL = 8;
/** How long after a turn a field editor may still appear as that turn's own: 15 polls, 100 ms apart. */
const LATE_FIELD_EDITOR_POLLS = 15;
const LATE_FIELD_EDITOR_POLL_MILLISECONDS = 100;

/** How often a held key checks whether its call was stopped, so a long hold is released soon after a stop. */
const HOLD_CHECK_MILLISECONDS = 50;

/**
 * Whom one input call is for, and whether it may go on, fixed when the call starts (see beginCall) and handed down to
 * every event it posts. Nothing another call does changes it, so calls for different apps that overlap never post to
 * each other's app.
 */
interface InputCall {
	readonly pid: number | undefined;
	/** The observed window the call is bound to: its input reaches that window or is refused. */
	readonly windowId: number | undefined;
	readonly scope: InputScope | undefined;
}

/** Posting can throw during cleanup. A failed first post is ambiguous; a later failure cannot undo earlier posts. */
class GestureDelivery {
	private attempted = false;
	private sent = 0;

	begin(): void {
		this.attempted = true;
	}

	posted(): void {
		this.sent++;
	}

	failed(gesture: string, error: unknown): never {
		if (!this.attempted) throw error;
		const fields = {
			code: error instanceof InputInterrupted ? "INPUT_INTERRUPTED" : "GESTURE_DELIVERY_FAILED",
			delivery: this.sent > 0 ? "sent" : "unknown",
			retry: "unsafe",
			hint: "Some events may have reached the app. Observe the window and verify the effect before retrying.",
			evidence: { posted: this.sent, cause: error instanceof Error ? error.message : String(error) },
		} as const;
		// GuardedSession recognizes cancellation by class, even after a partial dispatch.
		if (error instanceof InputInterrupted) throw new InputInterrupted(error.message, fields);
		throw new ToolFailure(`${gesture} stopped after input started. Check the app before repeating.`, fields);
	}
}

/**
 * The task's hold (see task-hold.ts): how long the task's idle-sleep hold lasts without another call, and the bound on
 * an app kept told it is active for a menu the session opened (see MacOSInputController.menuHolds). No other call
 * leaves an app told it is active once it has ended.
 */
export const BACKGROUND_ACTIVATION_IDLE_MILLISECONDS = taskHoldMilliseconds();

/** How long the border and drawn cursor stay on a driven window after the last call (see task-hold.ts). */
export const MARK_IDLE_MILLISECONDS = markHoldMilliseconds();

/**
 * What a window command shows over the person's front app while its app is told it is active (see withWindowCommand):
 * nothing that outlasts its press ("command"), else a window it opens in its press, a menu kept open for the call that
 * picks from it, or an inline name editor kept open until it commits.
 */
export type WindowCommandShows = "command" | RaisedSurface;

/** How often the person's presence is read while an app is kept told active between calls (see watchPresence). */
export const USER_PRESENCE_WATCH_MILLISECONDS = 250;

export class MacOSInputController {
	private closed = false;
	/** The app input goes to when no input scope names one: the constructor's, or setTarget's. */
	private defaultTargetPid: number | undefined;
	/** The window each app's input last went to (or its observation named), by pid. */
	private readonly targetWindowsByPid = new Map<number, SkyLightTargetWindow>();
	private readonly keyboardInputAt = new Map<number, number>();
	/**
	 * Apps behind the person's that this controller told they are active, by pid, to be told otherwise when the last
	 * input call on them ends. An app that believes it is active orders every window it opens to the very front and,
	 * when one closes, makes its next window key and front: over the person's app, which really is in front. So the
	 * belief lasts only while the input that needs it goes out.
	 *
	 * Known limitation: the hold is per process. Another OpenCUA process driving the same app keeps its own map, so its
	 * release can tell the app it is inactive while a call of this one is still in flight.
	 */
	private readonly activations = new Map<number, { readonly window: SkyLightTargetWindow; readonly psn: Buffer }>();
	/** The field editor of each app that one of this controller's own input turns opened (see FieldEditor). */
	private readonly ownFieldEditors = new Map<number, FieldEditor>();
	/** The field editor each app showed when the turn this controller holds on it began; null when it showed none. */
	private readonly turnFieldEditors = new Map<number, FieldEditor | null>();
	/** An own field editor found closed when a turn began: something outside this controller's turns ended that edit. */
	private readonly closedFieldEditors = new Map<number, FieldEditor>();
	/**
	 * Apps whose last turn ended a moment ago with no field editor showing: an app opens one a moment after the input
	 * that asks for it (Finder's File > New Folder makes the folder first), so one appearing within this short watch is
	 * still that turn's doing.
	 */
	private readonly lateFieldEditorWatches = new Map<number, NodeJS.Timeout>();
	/**
	 * Input calls in flight on each pid. While any runs, the app's release waits: it comes when the last one ends, so
	 * neither a long call nor an overlapping call on the same app has the app told inactive under it.
	 */
	private readonly activationHolders = new Map<number, number>();
	/**
	 * Apps whose last window command opened a menu through accessibility. A menu exists only while its app is active,
	 * so that one command leaves the app told so until the next call on it ends (picking the item), bounded by the
	 * task's hold.
	 */
	private readonly menuHolds = new Set<number>();
	/**
	 * Apps whose last window command asked for an inline name editor (Finder's File > Rename, New Folder). The editor
	 * opens a moment after the command and ends, committing the name it holds, as soon as its app stops being active, so the app
	 * stays told active past the command, and past each later call that leaves the editor open (typing the name), until
	 * a call ends with no editor open (Return committed it) or the task's hold runs out.
	 */
	private readonly editorHolds = new Set<number>();
	/**
	 * Apps on which a call took a path that can bring a window over the person's front app, allowed because they were
	 * away (see user-presence.ts); the reply of the action says so (see takeUserAway).
	 */
	private readonly awayRaises = new Set<number>();
	/**
	 * Apps whose editor hold was let go because the person came back, with the window the editor was drawn over when
	 * known: the next keys for that window are refused once, since the editor they were meant for has closed.
	 */
	private readonly editorsClosedForPerson = new Map<number, number | undefined>();
	/** Reads the person's presence while an app is kept told active between calls (see watchPresence). */
	private presenceWatch: NodeJS.Timeout | undefined;
	/** The pid each call's keys go to, resolved once per call (see keyboardPidResolver). */
	private readonly keyboardPids = new WeakMap<InputCall, Promise<number | undefined>>();
	private readonly activationReleaseTimers = new Map<number, NodeJS.Timeout>();
	/** Ends the task once no call has touched it for the task's hold: the idle-sleep hold and marked windows go. */
	private taskIdleTimer: NodeJS.Timeout | undefined;
	/** Apps whose window this controller marked while driving it, cleared when the task ends or the marks go idle. */
	private readonly markedPids = new Set<number>();
	/** Takes the marks down once no call has come for MARK_IDLE_MILLISECONDS; the task's other holds stay. */
	private markIdleTimer: NodeJS.Timeout | undefined;
	/**
	 * Registered on process exit while any app is held: a process that ends (a server turns termination
	 * signals into an exit) still tells every app it told it is active otherwise, synchronously on the way out.
	 */
	private readonly releaseOnExit = (): void => {
		for (const pid of [...this.activations.keys()]) {
			this.releaseActivation(pid);
		}
	};
	private exitHookRegistered = false;
	private readonly overlay: PointerOverlay;
	/** Built on first use: reading where the person's pointer is costs a WindowServer round trip (about 50 ms the first time). */
	private processPointerSet: VirtualPointerSet | undefined;
	/** Where every virtual pointer starts: the person's pointer when the first one was needed. */
	private seed: Point | undefined;
	private readonly pointersByIdentity = new Map<string, VirtualPointerSet>();
	private readonly isLocked: () => boolean;
	private readonly displaySleep: DisplaySleepAssertion;
	private globalGestureChain: Promise<void> = Promise.resolve();
	private readonly appGestureChains = new Map<number | string, Promise<void>>();
	/** Glides started ahead of their click, by pid: where each is heading and when it gets there. */
	private readonly aims = new CursorKeyedObservations<{ readonly point: Point; readonly arrival: Promise<void> }>(
		hasCursorLanes,
	);
	private readonly delivery: InputDelivery;
	/** Whether background delivery may tell an app behind the person's that it is active (see activateBehind). */
	private readonly backgroundActivation: boolean;
	private readonly backgroundCues: boolean;

	constructor(
		targetPid?: number,
		overlay: PointerOverlay = NOOP_POINTER_OVERLAY,
		isLocked: () => boolean = isScreenLocked,
		displaySleep: DisplaySleepAssertion = NOOP_DISPLAY_SLEEP,
		delivery: InputDelivery = "background",
		backgroundActivation: boolean = backgroundActivationEnabled(),
		private readonly cursorMotionEnabled = false,
	) {
		this.delivery = delivery;
		this.backgroundActivation = backgroundActivation;
		this.backgroundCues = cursorBackgroundCuesEnabled();
		this.overlay = overlay;
		this.isLocked = isLocked;
		this.displaySleep = displaySleep;
		this.setTarget(targetPid);
	}

	private pointerSeed(): Point {
		this.seed ??= readRealCursorPosition();
		return this.seed;
	}

	private get processPointers(): VirtualPointerSet {
		this.processPointerSet ??= new VirtualPointerSet(this.pointerSeed());
		return this.processPointerSet;
	}

	private get pointers(): VirtualPointerSet {
		const identity = currentCursorIdentity();
		if (identity === undefined) {
			return this.processPointers;
		}
		let pointers = this.pointersByIdentity.get(identity);
		if (pointers === undefined) {
			pointers = new VirtualPointerSet(this.pointerSeed());
			this.pointersByIdentity.set(identity, pointers);
		}
		return pointers;
	}

	private beforeInput(): void {
		this.assertOpen();
		// Behind the lock screen macOS drops synthetic input, so input would report success for nothing delivered. A task
		// keeps the display on (touchTask), so idle never locks it mid-task; a lock the person chose stops input here.
		assertScreenUnlocked(this.isLocked());
		this.touchTask();
	}

	/**
	 * A call of the task (an action, or an observation between actions) happened: the display stays on, and an app
	 * kept told it is active for an open menu keeps that for another full task hold.
	 */
	touchTask(): void {
		if (this.closed) return;
		if (this.markedPids.size > 0) this.armMarkIdle();
		this.displaySleep.acquire();
		// With nothing held (no sleep hold, no app told active) the task's end has nothing to let go of.
		if (this.displaySleep !== NOOP_DISPLAY_SLEEP || this.activations.size > 0) this.armTaskIdle();
		for (const pid of this.activations.keys()) {
			this.scheduleActivationRelease(pid);
		}
	}

	/** The task's idle period starts over; it ends the task only once no input call is in flight. */
	private armTaskIdle(): void {
		if (this.taskIdleTimer !== undefined) clearTimeout(this.taskIdleTimer);
		this.taskIdleTimer = setTimeout(() => {
			this.taskIdleTimer = undefined;
			if (this.activationHolders.size > 0) {
				this.armTaskIdle();
				return;
			}
			this.endTask();
		}, BACKGROUND_ACTIVATION_IDLE_MILLISECONDS);
		this.taskIdleTimer.unref();
	}

	/**
	 * The task ended: every app told it is active is told otherwise (unless the person brought it forward), the marks
	 * on the windows it worked in go, and the display may idle off again. The controller stays usable for the next task.
	 */
	endTask(): void {
		if (this.taskIdleTimer !== undefined) clearTimeout(this.taskIdleTimer);
		this.taskIdleTimer = undefined;
		for (const pid of [...this.activations.keys()]) {
			if (this.activationHolders.has(pid)) continue;
			this.releaseActivationOf(pid);
		}
		this.hideMarks();
		this.displaySleep.release();
	}

	/** The mark hold starts over; once it runs out with no call in flight, the marks go and nothing else is released. */
	private armMarkIdle(): void {
		if (this.markIdleTimer !== undefined) clearTimeout(this.markIdleTimer);
		this.markIdleTimer = setTimeout(() => {
			this.markIdleTimer = undefined;
			// A call still in flight keeps the marks; when it ends, dropActivationHold starts the hold again.
			if (this.closed || this.activationHolders.size > 0) return;
			this.hideMarks();
		}, MARK_IDLE_MILLISECONDS);
		this.markIdleTimer.unref?.();
	}

	/** The border and drawn cursor of every window this controller marked go off the person's screen. */
	private hideMarks(): void {
		if (this.markIdleTimer !== undefined) clearTimeout(this.markIdleTimer);
		this.markIdleTimer = undefined;
		for (const pid of this.markedPids) {
			this.overlay.hide(pid);
		}
		this.markedPids.clear();
	}

	private get isBackground(): boolean {
		return this.delivery === "background";
	}

	/**
	 * Start one input call: whom it is for is read here, once. The input scope of the calling async flow names the app
	 * (and the observed window) of the dispatch it belongs to; without a scope the default target applies. Background
	 * delivery may only use routes that leave the user's session alone, so a call with no target app at all is refused
	 * with the action named: untargeted events would take over the person's cursor and frontmost app.
	 */
	private beginCall(action: string): InputCall {
		const scope = currentInputScope();
		const pid = scope?.target?.pid ?? this.defaultTargetPid;
		if (this.isBackground && pid === undefined) {
			throw new Error(
				`background delivery cannot ${action} without a target app: global input would take over the cursor and focus`,
			);
		}
		const call: InputCall = { pid, windowId: scope?.target?.windowId, scope };
		this.checkpoint(call);
		return call;
	}

	/** Stops the call (InputInterrupted) once its scope says input must stop: the stop switch, a client cancel. */
	private checkpoint(call: InputCall): void {
		this.assertOpen();
		assertInputMayContinue(call.scope);
	}

	private assertOpen(): void {
		if (this.closed) {
			throw new InputInterrupted("input controller is closed");
		}
	}

	/**
	 * The last check before an event leaves. Under background delivery an event with no target app is never posted,
	 * whatever path led to it: it would go through the session-wide HID tap to the app in front of the person.
	 */
	private assertDeliverable(pid: number | undefined): void {
		if (pid === undefined && this.isBackground) {
			throw new Error(
				"background delivery refused an event with no target app: it would reach the app in front of the person",
			);
		}
	}

	/** Attended delivery posts through the global HID tap, under the real pointer; an owned surface keeps its own route. */
	private postsGlobally(pid: number | undefined): boolean {
		return !this.isBackground && (pid === undefined || !isOwnedSurfacePid(pid));
	}

	/** The pid an event is posted to: none (the HID tap) under attended delivery. */
	private routedPid(pid: number | undefined): number | undefined {
		return this.postsGlobally(pid) ? undefined : pid;
	}

	/**
	 * The HID tap reaches the app in front, so attended delivery activates the target app and raises the target window
	 * before its input, and refuses the input when the app did not come forward: it would reach another app.
	 */
	private async bringForward(pid: number, window: SkyLightTargetWindow): Promise<void> {
		if (!this.postsGlobally(pid)) return;
		if (focusGuardFor(window) === null && focusedWindowIdForPid(pid) === window.id) return;
		activateApplication(pid);
		raiseWindowInApp(pid, window.id);
		// A click on a window that is not yet key is spent making it key (an app without first-mouse ignores it), so input
		// waits, bounded, until the app is in front and the window is its focused one. An app in front whose focus never
		// reports that window (a sheet, a helper window) still gets the input: that click is then what makes it key.
		const poll = Math.max(1, gestureFocusSettleMilliseconds());
		for (let attempt = 0; attempt < ATTENDED_FOREGROUND_POLLS; attempt += 1) {
			await delayMilliseconds(poll);
			if (focusGuardFor(window) === null && focusedWindowIdForPid(pid) === window.id) {
				return;
			}
		}
		if (focusGuardFor(window) !== null) {
			throw new Error(`attended delivery could not bring app ${pid} to the front; input refused`);
		}
	}

	/**
	 * Hold modifier keys across one pointer gesture, to the same process and window the pointer events
	 * go to: flagsChanged key events before it, the flags handed to the gesture to stamp on every
	 * mouse or wheel event, and the keys released afterwards even when the gesture throws. Posting is
	 * per process under a target, so the person's own keyboard state is never touched.
	 *
	 * An app behind the person's swallows a click (the system spends it on activating the window, so a
	 * plain click selects nothing) and does not extend a selection on a command-click either, so in
	 * background delivery a click, double click or drag first has the target app told it is active (see
	 * activateBehind). Wheel events scroll a background app without that, so a scroll asks for it only
	 * when it carries modifiers.
	 */
	private async holdModifiers<T>(
		call: InputCall,
		modifiers: ReadonlyArray<KeyModifierName> | undefined,
		targetWindow: SkyLightTargetWindow | undefined,
		activation: "pointer" | "wheel",
		gesture: (flags: number | undefined) => Promise<T>,
		beforeModifiers?: () => Promise<void>,
	): Promise<T> {
		// Read first: an unknown modifier name is refused here, before anything is posted.
		const modified = pointerModifierFlags(modifiers) !== 0;
		const pid = call.pid;
		if (
			this.isBackground &&
			targetWindow !== undefined &&
			!currentOnscreenWindowIds()?.includes(targetWindow.id) &&
			modified
		) {
			throw new Error("modified pointer input refused for an off-Space window; activation priming is unavailable");
		}
		const holder = pid !== undefined && targetWindow !== undefined ? pid : undefined;
		if (holder !== undefined) {
			this.holdActivation(holder);
			this.closedFieldEditors.delete(holder);
		}
		try {
			if (
				holder !== undefined &&
				targetWindow !== undefined &&
				(activation === "pointer" || modified) &&
				(!this.isBackground || currentOnscreenWindowIds()?.includes(targetWindow.id) === true)
			) {
				await this.activateBehind(holder, targetWindow);
			}
			if (modified && beforeModifiers !== undefined) await beforeModifiers();
			return await this.postWithHeldModifiers(call, modifiers, targetWindow, gesture);
		} finally {
			if (holder !== undefined) this.dropActivationHold(holder);
		}
	}

	/**
	 * Tell the app owning `window`, which sits behind the person's app, that it is active with `window` as
	 * its key window: no front-process change, no raise, nothing told to the person's app. An app that
	 * believes it is active takes the first click of a gesture instead of spending it on activating the
	 * window, reads modifier flags off a click, and enables its window commands (Save, New Folder). The
	 * first click after the activation is still spent on it, so a primer click at a point inside no display and no
	 * window absorbs it; when no such point can be proven (the layout cannot be read) the primer is skipped and that is
	 * logged, and the gesture's first click may then be spent on the activation.
	 *
	 * The app stays told only until the last input call on it ends (see dropActivationHold): while it believes it is
	 * active it orders every window, sheet and panel it opens to the very front, over the person's app. An app held for
	 * another of its windows is told again, naming this one. True when this controller holds the app active afterwards.
	 * Never done with background activation turned off (OPENCUA_BACKGROUND_ACTIVATION=off), which avoids the release's
	 * autosave (see releaseActivation) at the cost of the clicks and window commands above.
	 */
	private async activateBehind(pid: number, window: SkyLightTargetWindow, primer = true): Promise<boolean> {
		// Notification hosts are nonactivating accessory apps, not document windows.
		// Priming and later deactivating them can dismiss the hosted banner.
		// An owned surface takes the first click without activation, and activating it would touch the person's focus.
		if (!this.isBackground || !this.backgroundActivation || window.layer === 21 || isOwnedSurfacePid(pid)) {
			return false;
		}
		this.cancelActivationRelease(pid);
		const held = this.activations.get(pid);
		// A hold names the window the app was told is key, but the app moves its key window on its own (a popup or
		// another window opened by the last action), so the hold is reused only while the app does not report a
		// different focused window.
		const focusedId = held?.window.id === window.id ? focusedWindowIdForPid(pid) : undefined;
		if (held?.window.id === window.id && (focusedId === undefined || focusedId === window.id)) {
			return true;
		}
		const guard = focusGuardFor(window);
		if (guard === null || !setProcessAppActive(guard.targetPsn, window.id, true)) {
			// Frontmost already (there is nothing to tell it), or out of reach: an earlier hold stays as it was.
			return held !== undefined;
		}
		this.activations.set(pid, { window, psn: guard.targetPsn });
		this.syncExitHook();
		focusStealWatcher(window);
		if (!primer) {
			return true;
		}
		const primerPoint = primerPosition(screenLayoutSource());
		if (primerPoint === undefined) {
			process.stderr.write(PRIMER_SKIPPED_MESSAGE);
		} else {
			await postActivationPrimer(this.mousePostFor(pid), window, primerPoint);
		}
		return true;
	}

	/**
	 * Keys and window commands go to an app's key window, and an app behind the person's moves its key window on its
	 * own: a popup or second window opened by the previous action takes it. Under background delivery the observed
	 * window is named key to its app with the same per-process record activateBehind sends (no raise, the person's
	 * front app and focus untouched), then accessibility is polled, bounded, until it reports that window (Chromium
	 * applies it asynchronously). Where the app must not or cannot be told so (the person is at the Mac: see
	 * mayNameKey; background activation is off; the record is refused), and once more when it has not followed after
	 * KEY_WINDOW_ACCESSIBILITY_POLLS, accessibility makes the
	 * window main and key instead (AXMain and AXFocused on the window: no activation, no raise). Nothing is done for the
	 * person's own front app (its key window is where they type), an app-modal dialog, or an untitled helper window of
	 * the target's own interaction; the callers' checks still decide.
	 *
	 * A sheet is modal for its own window only. The bound window's own sheet already takes its keys. A sheet on another
	 * window (another agent's Save panel) is switched away from like that window itself: the sheet stays attached, and
	 * its owner's next action makes that window key again, which hands the keys back to the sheet. Agents take turns on
	 * an app (keepAppTurns), so the switch never lands in the middle of the other agent's action.
	 */
	private async keyWindowBehind(pid: number, window: SkyLightTargetWindow): Promise<void> {
		if (!this.isBackground || isOwnedSurfacePid(pid)) {
			return;
		}
		const focusedId = focusedWindowIdForPid(pid);
		// Unknown focus is left to the callers' checks unless the call is bound to this very window, which they
		// would refuse anyway.
		const bound = currentInputScope()?.target?.windowId === window.id;
		if (focusedId === window.id || (focusedId === undefined && !bound)) {
			return;
		}
		// An editor over this very window is left as it is: naming the window key ends the edit, so a rename would be
		// committed before the key arrives and Return would start a second one. Whether its keys are this session's to
		// send is takeKeyFocus's check. An editor over another window is switched away from like that window itself.
		if (focusedId === undefined && (await fieldEditorOf(pid))?.hostId === window.id) {
			return;
		}
		if (focusedWindowIsModal(pid)) {
			const focus = bound ? focusedWindowIdsForObservationPid(pid) : undefined;
			const sheetOwner = focus?.sheetRootWindowId ?? focus?.sheetOwnerWindowId;
			// An Open panel standing alone is not modal (an app shows two side by side): it is switched away from like
			// any other window of the app. A dialog that is modal for the whole app keeps the keys whatever is named.
			const otherPanel = sheetOwner === undefined && isNonModalPanel(focus?.dialog);
			if (!otherPanel && (sheetOwner === undefined || (focus !== undefined && inFocusChain(focus, window.id)))) {
				return;
			}
		} else if (focusedId !== undefined && (await isUntitledHelperWindow(pid, focusedId, window))) {
			return;
		}
		const guard = focusGuardFor(window);
		if (guard === null) {
			return;
		}
		// The key window it has now is told it lost focus first, as a person's click on another of the app's windows
		// does. Measured on TextEdit with two documents behind the person's app: once the app holds one window key, the
		// first naming of another is usually dropped and a repeat lands (10 of 10 switches, about 200 ms each), so the
		// names are sent again while waiting for accessibility to report the window.
		const name = (current: number | undefined): boolean => {
			if (current !== undefined) {
				setProcessAppActive(guard.targetPsn, current, false);
			}
			if (!setProcessAppActive(guard.targetPsn, window.id, true)) {
				return false;
			}
			this.activations.set(pid, { window, psn: guard.targetPsn });
			this.syncExitHook();
			return true;
		};
		const named = this.backgroundActivation && this.mayNameKey(pid) && name(focusedId);
		if (!named && !focusWindowInApp(pid, window.id)) {
			return;
		}
		focusStealWatcher(window);
		const poll = Math.max(1, gestureFocusSettleMilliseconds());
		for (let attempt = 1; attempt <= KEY_WINDOW_BEHIND_POLLS; attempt += 1) {
			await delayMilliseconds(poll);
			if (focusTakesKeysFor(pid, window.id)) {
				return;
			}
			if (named && attempt === KEY_WINDOW_ACCESSIBILITY_POLLS) {
				// Told it is not active first: AppKit carries out AXMain and AXFocused as makeKeyAndOrderFront, which in
				// an app that believes it is active orders the window over the person's app. The next naming tells it
				// again.
				this.releaseActivation(pid);
				focusWindowInApp(pid, window.id);
			} else if (named && attempt % KEY_WINDOW_RENAME_POLLS === 0) {
				name(focusedWindowIdForPid(pid));
			}
		}
	}

	/** An input call on `pid` starts: the app's release waits until every call on it has ended. */
	private holdActivation(pid: number): void {
		this.activationHolders.set(pid, (this.activationHolders.get(pid) ?? 0) + 1);
		this.cancelActivationRelease(pid);
	}

	/**
	 * An input call on `pid` ended, thrown or not. When it was the last one in flight the app is told at once that it
	 * is not active: what the call set off (a sheet arriving, a window closing) is then ordered as an inactive app's,
	 * behind the person's app. Only a call that opened a menu leaves the app told active, for the call that picks from
	 * it (see menuHolds), and one that leaves an inline name editor open (see editorHolds), each only while the person
	 * is away: once they are back the app is told at once, and the editor closes, committing the name it holds. Such a call keeps
	 * the app's input turn as long as it keeps the app told active (see AppTurns.keep): another agent's call in between
	 * would make its own window key, end the edit, and claim the app back and forth with this one.
	 */
	private dropActivationHold(pid: number): void {
		const remaining = (this.activationHolders.get(pid) ?? 1) - 1;
		if (remaining > 0) {
			this.activationHolders.set(pid, remaining);
			return;
		}
		this.activationHolders.delete(pid);
		if (!this.closed && this.taskIdleTimer !== undefined) this.armTaskIdle();
		// A long call (typing a page) counts as activity to its last key: the marks' hold starts when it ends.
		if (!this.closed && this.markedPids.size > 0) this.armMarkIdle();
		const kept =
			(this.menuHolds.delete(pid) && this.activations.has(pid)) ||
			(this.editorHolds.has(pid) && this.activations.has(pid) && nameEditorOpen(pid));
		if (kept && !readUserPresence().present) {
			this.scheduleActivationRelease(pid);
			this.watchPresence();
			appTurns.keep(pid);
			return;
		}
		if (kept) {
			this.noteEditorClosedForPerson(pid);
		}
		this.releaseActivationOf(pid);
	}

	/**
	 * Tell app `pid` now that it is not active, whatever still holds it: for an action that opens or closes its windows
	 * and needs no active app (a window's close button, an accessibility press, a panel's chord).
	 */
	releaseActivationOf(pid: number): void {
		this.cancelActivationRelease(pid);
		this.menuHolds.delete(pid);
		this.editorHolds.delete(pid);
		this.releaseActivation(pid);
	}

	/**
	 * Run `work` (an accessibility press) as an input call on `pid` that tells the app nothing: when it ends the app is
	 * released like after any call, which ends a menu kept open for the press that picks from it.
	 */
	async inInputCall<T>(pid: number, work: () => Promise<T>): Promise<T> {
		this.holdActivation(pid);
		try {
			return await work();
		} finally {
			this.dropActivationHold(pid);
		}
	}

	private cancelActivationRelease(pid: number): void {
		const timer = this.activationReleaseTimers.get(pid);
		if (timer !== undefined) {
			clearTimeout(timer);
			this.activationReleaseTimers.delete(pid);
		}
	}

	private scheduleActivationRelease(pid: number): void {
		this.cancelActivationRelease(pid);
		if (this.activationHolders.has(pid)) {
			return;
		}
		const timer = setTimeout(() => {
			this.activationReleaseTimers.delete(pid);
			this.releaseActivation(pid);
		}, BACKGROUND_ACTIVATION_IDLE_MILLISECONDS);
		timer.unref();
		this.activationReleaseTimers.set(pid, timer);
	}

	/**
	 * Tell a held app it is no longer active, unless the person brought it forward meanwhile: then it
	 * really is the active app, and telling it otherwise would take that from them. Addressed by process,
	 * so it still lands after the window it was activated with has closed.
	 *
	 * This is the deactivation event AppKit gets when a person switches away from the app, and the app reacts the same
	 * way: -[NSApplication _handleDeactivateEvent:] posts NSApplicationWillResignActiveNotification before anything else,
	 * and NSDocumentController autosaves every document of a class that autosaves in place (TextEdit, Preview, Pages),
	 * so another document of the app with unsaved changes is written to its file. No narrower release exists: the
	 * window named does not matter, the event autosaves even an app that is not active, and without it the app goes on
	 * believing it is active (AXFrontmost) behind the person's. Only not activating avoids it (backgroundActivation).
	 */
	private releaseActivation(pid: number): void {
		appTurns.letGo(pid);
		const held = this.activations.get(pid);
		if (held === undefined) {
			return;
		}
		this.activations.delete(pid);
		this.syncExitHook();
		if (frontProcessSerialNumber()?.equals(held.psn) !== true) {
			setProcessAppActive(held.psn, held.window.id, false);
		}
	}

	/** The exit hook is registered exactly while some app is held. */
	private syncExitHook(): void {
		const wanted = this.activations.size > 0;
		if (wanted && !this.exitHookRegistered) {
			process.on("exit", this.releaseOnExit);
		} else if (!wanted && this.exitHookRegistered) {
			process.off("exit", this.releaseOnExit);
		}
		this.exitHookRegistered = wanted;
	}

	/** Mouse events for `pid`, whichever app the controller is aimed at right now. */
	private mousePostFor(pid: number): MousePost {
		return async (kind, position, button, clickState, targetWindow, flags) => {
			postMouseEvent({ kind, position, button, clickState, targetPid: pid, targetWindow, flags });
		};
	}

	/**
	 * Run a window command (a menu item, a key equivalent) meant for `window` of app `pid`. A window command
	 * acts on the app's key window, so `window` is first made the app's focused window inside its own app.
	 * macOS validates window commands against their app being active, so under background delivery an app
	 * behind the person's is told it is active with `window` as its key window (see activateBehind) before
	 * `command` runs, when `wantsActivation()` says the command can use that (and always while this
	 * controller already holds the app); the person's own frontmost app is told nothing. `command` learns
	 * whether the app is held active. The hold ends the moment `command` returns, pressed or failed, so what the
	 * command sets off afterwards is ordered as an inactive app's, behind the person's app. A sheet or panel is not
	 * that: it opens inside the press, and an app told it is active orders it, with the window it is attached to,
	 * over the person's app, so a command that opens one is sent with the app told nothing while they are at the Mac
	 * (see panelStaysBehind). `shows` says what the command brings over the
	 * person's front app while its app is told so (see WindowCommandShows). A menu closes when its app stops being
	 * active, so the hold then lasts until the next call on the app ends; an inline name editor keeps it while the editor
	 * stays open (see editorHolds). Anything shown that way comes up over the person's front app, so while they are at
	 * the Mac such a command is refused before it is sent (see requireAwayToShow).
	 */
	async withWindowCommand<T>(
		pid: number,
		window: SkyLightTargetWindow,
		wantsActivation: () => boolean,
		command: (held: boolean) => Promise<T>,
		shows: WindowCommandShows = "command",
	): Promise<T> {
		this.beforeInput();
		// What the command shows comes up over the person's front app: whether it may is decided before anything is sent.
		this.requireAwayToShow(pid, window, shows);
		// A command is no key meant for an editor that was open: the next keys follow what the command leaves.
		this.closedFieldEditors.delete(pid);
		this.editorsClosedForPerson.delete(pid);
		// Held from here on: making the window key can already tell the app it is active (keyWindowBehind), and a
		// refusal after that must not leave it told so.
		this.holdActivation(pid);
		try {
			const held = await this.activateForWindowCommand(pid, window, wantsActivation);
			const result = await command(held);
			if ((shows === "menu" || shows === "editor") && this.activations.has(pid)) {
				this.menuHolds.add(pid);
				if (shows === "editor") this.editorHolds.add(pid);
			}
			return result;
		} finally {
			this.dropActivationHold(pid);
		}
	}

	/** Make `window` the key window of its app for a window command and tell the app it is active when asked to. */
	private async activateForWindowCommand(
		pid: number,
		window: SkyLightTargetWindow,
		wantsActivation: () => boolean,
	): Promise<boolean> {
		if (this.isBackground && !currentOnscreenWindowIds()?.includes(window.id)) {
			refuseIfAppHidden(pid, "window command");
			const target = await this.windowByIdForPid(pid, window.id, undefined, true);
			if (target !== undefined) {
				await this.keyWindowBehind(pid, target);
			}
			if (target === undefined || focusedWindowIdForPid(pid) !== window.id) {
				throw new Error("off-Space command target is unavailable or is not the app's verified focused window");
			}
			focusStealWatcher(target);
			// Window commands of an app behind the person's read disabled until it is told it is active. The window is
			// not on screen, so no click follows that a primer would absorb: the app is only told, never raised.
			return (this.activations.has(pid) || wantsActivation()) && (await this.activateBehind(pid, target, false));
		}
		await this.takeKeyFocus(
			pid,
			window,
			currentInputScope()?.target?.windowId !== undefined,
			"observed command target is not the verified focused window; input refused",
		);
		const activate = this.activations.has(pid) || (this.isBackground && wantsActivation());
		// No primer: no click follows a command, and a primer is a mouse-down on this window in an app that believes it
		// is active, which AppKit answers by ordering the window front (File > Save left the document over the person's
		// app).
		return activate ? await this.activateBehind(pid, window, false) : false;
	}

	/**
	 * Have `window` take its app's keys: keyWindowBehind makes it the key window of an app behind the person's, then
	 * keyboardWindowFocuser's check and, for a `bound` call, that the focus is that window or a sheet of it decide. A
	 * refusal names the window that holds the focus instead (and, from a window lease, the session it belongs to) and
	 * says why it was left there: the app is the person's own front app, whose key window is never touched; an app-modal
	 * dialog takes every key of its app until it closes; or the app did not make the window key. Nothing waits here for
	 * another agent's window or sheet: agents wait their turn on the app before this runs (keepAppTurns).
	 */
	private async takeKeyFocus(
		pid: number,
		window: SkyLightTargetWindow,
		bound: boolean,
		refusal: string,
	): Promise<void> {
		await this.keyWindowBehind(pid, window);
		let failure: Error;
		let editor: FieldEditor | undefined;
		try {
			await keyboardWindowFocuser(pid, window.id);
			if (bound && focusTakesKeysFor(pid, window.id)) {
				return;
			}
			editor = await fieldEditorOf(pid);
			if (editor === undefined ? !bound : this.ownsFieldEditor(pid, window.id, editor)) {
				return;
			}
			failure = keysNotSent(editor?.hostId === window.id ? FOREIGN_EDITOR_REFUSAL : refusal);
		} catch (error) {
			if (!(error instanceof Error)) throw error;
			failure = error;
		}
		if (editor !== undefined && editor.hostId !== window.id && this.isBackground) {
			throw keysNotSent(
				`${failure.message}: ${describeEditorHolder(pid, editor)}. Keys posted to the app would go into that edit, so nothing was sent; retry when it has ended, or call ask_user.`,
			);
		}
		const holder = this.isBackground ? keyFocusElsewhere(pid, window.id) : undefined;
		if (holder === undefined) {
			throw failure;
		}
		let reason = "The app did not make the bound window key; retry, or call ask_user.";
		if (focusGuardFor(window) === null) {
			reason =
				"The app is the person's front app, so its key window is left as they have it; observe that window, or call ask_user.";
		} else if (holder.dialog !== undefined && holder.dialog.role !== "AXSheet" && !isNonModalPanel(holder.dialog)) {
			reason =
				"That dialog is modal for the whole app, so no other window takes keys until it closes; retry then, or call ask_user.";
		} else if (holder.dialog !== undefined && holder.dialog.role !== "AXSheet") {
			reason =
				"That panel is not modal for the app, yet the app kept the keys on it instead of the bound window; retry, or call ask_user.";
		}
		const session = windowSessionOwner(pid, holder.windowId);
		throw keysNotSent(`${failure.message}: ${describeFocusHolder(pid, holder)}. ${reason}`, {
			focus_window_id: holder.windowId,
			...(session === undefined ? {} : { focus_session: session }),
		});
	}

	/**
	 * Input turns for one caller of this controller (see AppTurns): one action, batch or script at a time sends input to
	 * an app behind the person's, so making its own window key (keyWindowBehind) never cuts into another agent's typing.
	 * Attended delivery sends everything through the app in front, one input at a time already, and an owned surface
	 * merges its cursors' input itself, so neither takes turns.
	 */
	keepAppTurns(): InputTurnKeeper {
		const keeper = appTurns.keeper({
			taken: (pid) => this.beginFieldEditorWatch(pid),
			leaving: (pid) => this.endFieldEditorWatch(pid),
		});
		return {
			turn: (pid, work, signal) =>
				this.isBackground && !isOwnedSurfacePid(pid) ? keeper.turn(pid, work, signal) : work(),
			release: () => keeper.release(),
		};
	}

	/**
	 * A turn on `pid` is this controller's from here on: no other agent's input reaches the app until it is let go, so a
	 * field editor that appears meanwhile was opened by this controller's own input. An editor of its own that is gone
	 * now was ended between its turns, by something that was not its input.
	 */
	private async beginFieldEditorWatch(pid: number): Promise<void> {
		const shown = await fieldEditorOf(pid).catch(() => undefined);
		this.turnFieldEditors.set(pid, shown ?? null);
		if (this.stopLateFieldEditorWatch(pid) && shown !== undefined) {
			this.ownFieldEditors.set(pid, shown);
		}
		const own = this.ownFieldEditors.get(pid);
		if (own !== undefined && shown?.editorId !== own.editorId) {
			this.ownFieldEditors.delete(pid);
			this.closedFieldEditors.set(pid, own);
		}
	}

	/** The turn on `pid` ends: the editor it leaves open is remembered as this controller's when the turn opened it. */
	private async endFieldEditorWatch(pid: number): Promise<void> {
		const before = this.turnFieldEditors.get(pid);
		this.turnFieldEditors.delete(pid);
		this.closedFieldEditors.delete(pid);
		const shown = await fieldEditorOf(pid).catch(() => undefined);
		if (shown === undefined) {
			this.ownFieldEditors.delete(pid);
			this.watchForLateFieldEditor(pid);
		} else if (before !== undefined && this.ownsFieldEditor(pid, shown.hostId, shown, before)) {
			this.ownFieldEditors.set(pid, shown);
		} else {
			this.ownFieldEditors.delete(pid);
		}
	}

	/** Watch `pid`, bounded, for a field editor that the turn just ended still opens; it is remembered as this controller's. */
	private watchForLateFieldEditor(pid: number, polls = LATE_FIELD_EDITOR_POLLS): void {
		this.stopLateFieldEditorWatch(pid);
		if (this.closed || polls <= 0) {
			return;
		}
		const timer = setTimeout(() => {
			void fieldEditorOf(pid)
				.catch(() => undefined)
				.then((shown) => {
					// A turn that began meanwhile stopped this watch and read the editor itself (beginFieldEditorWatch).
					if (this.lateFieldEditorWatches.get(pid) !== timer) {
						return;
					}
					this.lateFieldEditorWatches.delete(pid);
					if (shown === undefined) {
						this.watchForLateFieldEditor(pid, polls - 1);
					} else {
						this.ownFieldEditors.set(pid, shown);
					}
				});
		}, LATE_FIELD_EDITOR_POLL_MILLISECONDS);
		timer.unref();
		this.lateFieldEditorWatches.set(pid, timer);
	}

	/** True when a watch for a late field editor of `pid` was still running. */
	private stopLateFieldEditorWatch(pid: number): boolean {
		const timer = this.lateFieldEditorWatches.get(pid);
		if (timer === undefined) {
			return false;
		}
		clearTimeout(timer);
		this.lateFieldEditorWatches.delete(pid);
		return true;
	}

	/**
	 * Whether the keys `editor` holds are this controller's to send for window `windowId`: the editor is drawn over that
	 * window, and this controller's input opened it (it was remembered so when an earlier turn ended, or it was not there
	 * when the running turn began). A caller that takes no turns (attended delivery, an owned surface) has no other
	 * agent's input to tell its own from, so the window alone decides there.
	 */
	private ownsFieldEditor(
		pid: number,
		windowId: number | undefined,
		editor: FieldEditor,
		before: FieldEditor | null | undefined = this.turnFieldEditors.get(pid),
	): boolean {
		if (editor.hostId === undefined || editor.hostId !== windowId) {
			return false;
		}
		if (before === undefined) {
			return true;
		}
		return (
			this.ownFieldEditors.get(pid)?.editorId === editor.editorId ||
			before?.editorId !== editor.editorId ||
			before.hostId !== editor.hostId
		);
	}

	/**
	 * Whether the keyboard focus of `pid` is `windowId`'s now: the window, a sheet of it, or a field editor of it that
	 * this controller opened. Read only: nothing is made key. An accessibility write to "the focused element" asks this
	 * first, since that element is wherever the app's keys go, not where the caller observed.
	 */
	async holdsKeysFor(pid: number, windowId: number): Promise<boolean> {
		if (focusTakesKeysFor(pid, windowId)) {
			return true;
		}
		const editor = await fieldEditorOf(pid);
		return editor !== undefined && this.ownsFieldEditor(pid, windowId, editor);
	}

	/** Whether this controller holds `pid` told it is active, so the app's own AXFrontmost is not the person's doing. */
	holdsActivation(pid: number): boolean {
		return this.activations.has(pid);
	}

	/**
	 * Whether a call on `pid` took a path that can bring a window over the person's front app since this was last asked,
	 * allowed because they were away (see user-presence.ts). Asking clears it, so an action's reply says it once.
	 */
	takeUserAway(pid: number): boolean {
		return this.awayRaises.delete(pid);
	}

	/**
	 * Whether telling the app of `window` it is active could bring anything over the person's front app: background
	 * delivery with background activation on, for an app behind theirs (the conditions activateBehind acts under).
	 */
	private claimCanRaise(pid: number, window: SkyLightTargetWindow): boolean {
		return (
			this.isBackground &&
			this.backgroundActivation &&
			window.layer !== 21 &&
			!isOwnedSurfacePid(pid) &&
			focusGuardFor(window) !== null
		);
	}

	/**
	 * A window command that shows something over the person's front app (see WindowCommandShows) runs only while they
	 * are away, read right before it is sent: while they are at the Mac it is refused (USER_PRESENT_WOULD_RAISE) with
	 * nothing sent, else noted for the reply. withWindowCommand asks itself; a caller that writes to the app through
	 * accessibility before the command (making its window main, scrolling an element into view) asks first, so that a
	 * refusal leaves the app as it was.
	 */
	requireAwayToShow(pid: number, window: SkyLightTargetWindow, shows: WindowCommandShows): void {
		if (shows === "command" || !this.claimCanRaise(pid, window)) {
			return;
		}
		const presence = readUserPresence();
		if (presence.present) {
			throw userPresentWouldRaise(shows === "menu" ? "Opening the menu" : "The window command", presence, shows);
		}
		this.awayRaises.add(pid);
	}

	/**
	 * Whether a command for `window` that opens a sheet or panel (Save…, Export…, Print…) has to go out with its app
	 * told nothing: the person is at the Mac, and an app told it is active orders the sheet, and the window it is
	 * attached to, over their front app (see claimCanRaise). While they are away the app is told, as for any command
	 * that shows a window (see requireAwayToShow).
	 */
	panelStaysBehind(pid: number, window: SkyLightTargetWindow): boolean {
		return this.claimCanRaise(pid, window) && readUserPresence().present;
	}

	/**
	 * Whether keys for `window` may tell its app it is active (see requireSessionWindow). Web and WebView content drops
	 * keys otherwise, so there they may. A native window takes keys without it, and an app told it is active orders
	 * whatever the keys open or close (Return, Escape, a shortcut) over the person's front app, so while the person is at
	 * the Mac its keys go without; while they are away the app is told, as before, and the reply says so.
	 */
	private keysMayClaim(pid: number, window: SkyLightTargetWindow): boolean {
		if (!this.claimCanRaise(pid, window)) {
			return true;
		}
		if (!readUserPresence().present) {
			this.awayRaises.add(pid);
			return true;
		}
		return focusedElementInWebArea(pid);
	}

	/**
	 * Whether keyWindowBehind may name a window key with the record that tells its app it is active: the app stays told
	 * so for the rest of the call, and whatever it opens meanwhile comes up over the person's front app. While they are at
	 * the Mac accessibility makes the window key instead; while they are away the record is used, and noted.
	 */
	private mayNameKey(pid: number): boolean {
		if (readUserPresence().present) {
			return false;
		}
		this.awayRaises.add(pid);
		return true;
	}

	/**
	 * While an app is kept told active between calls (a menu or an inline editor opened while the person was away), their
	 * presence is read every USER_PRESENCE_WATCH_MILLISECONDS: once they are back, every such app not inside a call is
	 * told inactive at once. One inside a call is told when that call ends (see dropActivationHold).
	 */
	private watchPresence(): void {
		if (this.presenceWatch !== undefined || this.closed) {
			return;
		}
		this.presenceWatch = setInterval(() => {
			const kept = [...this.activations.keys()].filter((pid) => !this.activationHolders.has(pid));
			if (kept.length === 0) {
				this.stopPresenceWatch();
				return;
			}
			if (!readUserPresence().present) {
				return;
			}
			for (const pid of kept) {
				this.noteEditorClosedForPerson(pid);
				this.releaseActivationOf(pid);
			}
		}, USER_PRESENCE_WATCH_MILLISECONDS);
		this.presenceWatch.unref();
	}

	private stopPresenceWatch(): void {
		if (this.presenceWatch !== undefined) {
			clearInterval(this.presenceWatch);
			this.presenceWatch = undefined;
		}
	}

	/** An editor hold on `pid` is let go because the person came back: the next keys for its window are refused once. */
	private noteEditorClosedForPerson(pid: number): void {
		if (this.editorHolds.has(pid)) {
			this.editorsClosedForPerson.set(pid, this.ownFieldEditors.get(pid)?.hostId);
		}
	}

	/** Keys hold the app's activation for the whole call, every key of it: the app is told otherwise when it ends. */
	private async keepingActivation<T>(call: InputCall, work: () => Promise<T>): Promise<T> {
		const pid = call.pid;
		if (pid !== undefined) this.holdActivation(pid);
		try {
			return await work();
		} finally {
			if (pid !== undefined) this.dropActivationHold(pid);
		}
	}

	private async postWithHeldModifiers<T>(
		call: InputCall,
		modifiers: ReadonlyArray<KeyModifierName> | undefined,
		targetWindow: SkyLightTargetWindow | undefined,
		gesture: (flags: number | undefined) => Promise<T>,
	): Promise<T> {
		return await withHeldModifiers(
			modifiers,
			(keyCode, keyDown, flags) => {
				this.assertDeliverable(call.pid);
				postKeyboardEvent({
					keyCode,
					keyDown,
					flags,
					text: undefined,
					targetPid: this.routedPid(call.pid),
					targetWindow,
					flagsChanged: true,
				});
			},
			gesture,
		);
	}

	private serialize<T>(pid: number | undefined, run: () => Promise<T>): Promise<T> {
		const appLane = this.isBackground && pid !== undefined;
		// An owned surface merges its cursors' input itself, so each cursor there gets its own gesture chain.
		const identity = currentCursorIdentity();
		const lane = pid !== undefined && identity !== undefined && isOwnedSurfacePid(pid) ? `${pid}:${identity}` : pid;
		const previous =
			appLane && lane !== undefined
				? (this.appGestureChains.get(lane) ?? Promise.resolve())
				: this.globalGestureChain;
		const result = previous.then(run, run);
		const next = result.then(
			() => undefined,
			() => undefined,
		);
		if (appLane && lane !== undefined) {
			this.appGestureChains.set(lane, next);
			void next.then(() => {
				if (this.appGestureChains.get(lane) === next) {
					this.appGestureChains.delete(lane);
				}
			});
		} else {
			this.globalGestureChain = next;
		}
		return result;
	}

	/** The default target: where input goes when no input scope names an app (see beginCall). */
	setTarget(pid?: number): void {
		if (pid !== undefined && (!Number.isSafeInteger(pid) || pid <= 0)) {
			throw new Error("target pid must be a positive integer");
		}
		this.defaultTargetPid = pid;
	}

	/** `everySpace` hands over the app's windows on every Space when the caller may already have read them. */
	async rememberTargetWindow(
		pid: number,
		windowId?: number,
		windows?: readonly MacOSWindowInfo[],
		everySpace?: () => Promise<readonly MacOSWindowInfo[]>,
	): Promise<SkyLightTargetWindow | undefined> {
		if (!Number.isSafeInteger(pid) || pid <= 0) {
			throw new Error("target pid must be a positive integer");
		}
		let targetWindow: SkyLightTargetWindow | undefined;
		if (windowId === undefined) {
			targetWindow = await this.visibleWindowForPid(pid, undefined, windows);
		} else {
			targetWindow = await this.windowByIdForPid(pid, windowId, windows, this.isBackground, everySpace);
		}
		if (targetWindow !== undefined) {
			this.targetWindowsByPid.set(pid, targetWindow);
		}
		return targetWindow;
	}

	/** Snapshot before queuing: a later window lookup must not replace the bounds the caller observed. */
	private observedGestureWindow(call: InputCall): SkyLightTargetWindow | undefined {
		if (!this.isBackground || call.pid === undefined || call.windowId === undefined) return undefined;
		const remembered = this.targetWindowsByPid.get(call.pid);
		return remembered?.id === call.windowId ? remembered : undefined;
	}

	/** A point still being inside is not enough: after a move the same point addresses different content. */
	private async gestureWindow(
		call: InputCall,
		position: Point,
		expected: SkyLightTargetWindow | undefined,
	): Promise<SkyLightTargetWindow | undefined> {
		const window = await this.pointerWindow(call, position);
		this.requirePointerWindow(call, window);
		if (
			window !== undefined &&
			(!rectContains(window.bounds, position) ||
				(expected !== undefined && (window.id !== expected.id || !sameRect(window.bounds, expected.bounds))))
		) {
			throw new ToolFailure("Gesture refused: the target window changed or the point is outside it.", {
				code: "STALE_TARGET",
				delivery: "not_sent",
				retry: "safe",
				hint: "Observe the window again and choose a point inside its current bounds.",
			});
		}
		this.checkpoint(call);
		assertScreenUnlocked(this.isLocked());
		return window;
	}

	async move(position: Point): Promise<void> {
		const call = this.beginCall("move the pointer");
		const observed = this.observedGestureWindow(call);
		const delivery = new GestureDelivery();
		await this.serialize(call.pid, async () => {
			this.beforeInput();
			const window = await this.gestureWindow(call, position, observed);
			const previous = this.pointerFor(call.pid).position();
			// An app-targeted path starts inside that window, never through another app or display.
			let from = previous;
			if (window !== undefined) {
				from = {
					x: Math.max(window.bounds.x, Math.min(window.bounds.x + window.bounds.width - 1, previous.x)),
					y: Math.max(window.bounds.y, Math.min(window.bounds.y + window.bounds.height - 1, previous.y)),
				};
			}
			const duration = pointerTravelDuration(from, position);
			const steps = dragSteps(duration);
			this.pointerCue(call.pid);
			for (let step = 1; step <= steps; step += 1) {
				if (window !== undefined) await this.gestureWindow(call, position, window);
				this.checkpoint(call);
				// Rounding the last sub-pixel point can put it on the exclusive right or bottom edge.
				const at =
					step === steps ? position : humanCurvePoint(from, position, step / steps, { bounds: window?.bounds });
				delivery.begin();
				await this.mousePost(call)("move", at, "left", undefined, window);
				delivery.posted();
				this.trackPointer(at, call.pid);
				if (step < steps) {
					await delayMilliseconds(duration / steps);
				}
			}
		}).catch((error: unknown) => delivery.failed("hover", error));
	}

	private async postMove(call: InputCall, position: Point): Promise<void> {
		await this.mousePost(call)("move", position, "left", undefined, await this.pointerWindow(call, position));
		this.markPointer(position, call.pid);
	}

	/** Expand the lease's hover into already-paced travel, after its saved cursor snapshot. */
	private clickPost(call: InputCall): MousePost {
		const post = this.mousePost(call);
		if (this.isBackground || !this.cursorMotionEnabled) {
			return post;
		}
		return async (kind, position, button, clickState, window, flags) => {
			const from = this.pointerFor(call.pid).position();
			if (kind === "move" && Math.hypot(position.x - from.x, position.y - from.y) > 8) {
				const duration = pointerTravelDuration(from, position);
				const steps = dragSteps(duration);
				const started = performance.now();
				for (let step = 1; step <= steps; step += 1) {
					const remaining = started + (duration * step) / steps - performance.now();
					if (remaining > 0) await delayMilliseconds(Math.ceil(remaining));
					this.checkpoint(call);
					const at = humanCurvePoint(from, position, step / steps, { bounds: window?.bounds });
					await post("move", at, button, clickState, window, flags);
					this.trackPointer(at, call.pid);
				}
				return;
			}
			await post(kind, position, button, clickState, window, flags);
		};
	}

	async click(
		position: Point,
		button: MouseButton = "left",
		modifiers?: ReadonlyArray<KeyModifierName>,
	): Promise<void> {
		const call = this.beginCall("click");
		await this.serialize(call.pid, async () => {
			this.beforeInput();
			const targetWindow = await this.pointerWindow(call, position);
			this.requirePointerWindow(call, targetWindow);
			if (button === "right" && call.pid !== undefined && targetWindow !== undefined) {
				// A right click opens a context menu, and a menu shows only while its app is told it is active, over the
				// person's front app: whether it may is decided before anything is drawn or sent, as for AXShowMenu.
				this.requireAwayToShow(call.pid, targetWindow, "menu");
			}
			this.frameWindow(call.pid, targetWindow);
			// Read after waiting for the gesture before this one and for the window lookup: nothing goes down once stopped.
			this.checkpoint(call);
			const post = this.clickPost(call);
			if (call.pid !== undefined && targetWindow !== undefined) await this.bringForward(call.pid, targetWindow);
			await this.holdModifiers(call, modifiers, targetWindow, "pointer", async (flags) => {
				if (call.pid === undefined) {
					this.pointerCue(call.pid);
					await post("move", position, "left", undefined, targetWindow);
					await postClick(post, position, button, 1, targetWindow, flags);
					this.markPointer(position);
				} else if (targetWindow !== undefined) {
					if (this.isBackground || isOwnedSurfacePid(call.pid)) {
						await this.glidePointer(position, call.pid);
						await postClick(post, position, button, 1, targetWindow, flags);
						this.showPointer(position, true, call.pid);
						return;
					}
					this.pointerCue(call.pid);
					await post("move", position, "left", undefined, targetWindow);
					await postClick(post, position, button, 1, targetWindow, flags);
					this.markPointer(position, call.pid);
				}
			});
		});
	}

	async doubleClick(position: Point, modifiers?: ReadonlyArray<KeyModifierName>): Promise<void> {
		const call = this.beginCall("double click");
		await this.serialize(call.pid, async () => {
			this.beforeInput();
			const targetWindow = await this.pointerWindow(call, position);
			this.requirePointerWindow(call, targetWindow);
			this.frameWindow(call.pid, targetWindow);
			this.checkpoint(call);
			const post = this.clickPost(call);
			if (call.pid !== undefined && targetWindow !== undefined) await this.bringForward(call.pid, targetWindow);
			await this.holdModifiers(call, modifiers, targetWindow, "pointer", async (flags) => {
				if (call.pid === undefined) {
					this.pointerCue(call.pid);
					await post("move", position, "left", undefined, targetWindow);
					await postDoubleClick(post, position, targetWindow, flags);
					this.markPointer(position);
				} else if (targetWindow !== undefined) {
					if (this.isBackground || isOwnedSurfacePid(call.pid)) {
						await this.glidePointer(position, call.pid);
						await postDoubleClick(post, position, targetWindow, flags);
						this.showPointer(position, true, call.pid);
						return;
					}
					this.pointerCue(call.pid);
					await post("move", position, "left", undefined, targetWindow);
					await postDoubleClick(post, position, targetWindow, flags);
					this.markPointer(position, call.pid);
				}
			});
		});
	}

	async typeText(text: string): Promise<void> {
		const call = this.beginCall("type");
		await this.keepingActivation(call, () => this.postText(call, text));
	}

	private async postText(call: InputCall, text: string): Promise<void> {
		this.beforeInput();
		const targetWindow = await this.requireSessionWindow(call, "keyboard");
		const keyboardPid = await this.keyboardPid(call);
		this.frameWindow(call.pid, targetWindow);
		// The keyboard cue goes to the line being typed on first, the way a person looks at where they type.
		await this.cueKeyboard(TYPING_INTENT, call.pid, keyboardPid, targetWindow, true);
		// Pace keystrokes: posting characters back-to-back outruns the target app's
		// event processing and drops characters ("https://example.com" -> "https://e").
		// A small inter-character delay lets each keystroke be consumed before the next,
		// so a single delivery per char is reliable (no drops) without doubling.
		const pacing = typeCharacterDelayMilliseconds();
		const rhythm = typingRhythm();
		const isIphoneMirroring = isIphoneMirroringBundle(resolveBundleIdForPid(keyboardPid ?? call.pid));
		if (isIphoneMirroring) {
			const steps = planHidKeystrokes(text);
			const humanBase = humanBaseForText(steps.length, pacing);
			const routed = this.routedPid(keyboardPid);
			const shiftKeyCode = virtualKeyCodeFor("shift");
			const fastTestPacing = process.env["OPENCUA_GESTURE_HOVER_MS"] === "1";
			for (let i = 0; i < steps.length; i++) {
				const step = steps[i];
				if (step === undefined) continue;
				this.checkpoint(call);
				if (i > 0 && i % KEY_FOCUS_RECHECK_INTERVAL === 0) {
					await this.assertKeysStillHeld(
						call,
						targetWindow,
						`after ${i} of ${steps.length} characters`,
						keyboardPid,
					);
				}
				this.assertDeliverable(keyboardPid);
				if (step.kind === "key") {
					const hold =
						rhythm === "human" && !fastTestPacing
							? humanKeyHoldDelay(step.key, humanBase, Math.random, pacing)
							: 0;
					const keyFlags = step.shift ? K_CG_EVENT_FLAG_MASK_SHIFT : 0;
					if (step.shift) {
						postKeyboardEvent({
							keyCode: shiftKeyCode,
							keyDown: true,
							flags: K_CG_EVENT_FLAG_MASK_SHIFT,
							text: undefined,
							targetPid: routed,
							targetWindow,
						});
					}
					try {
						postKeyboardEvent({
							keyCode: step.keyCode,
							keyDown: true,
							flags: keyFlags,
							text: undefined,
							targetPid: routed,
							targetWindow,
						});
						if (hold > 0) await delayMilliseconds(hold);
						postKeyboardEvent({
							keyCode: step.keyCode,
							keyDown: false,
							flags: keyFlags,
							text: undefined,
							targetPid: routed,
							targetWindow,
						});
					} finally {
						if (step.shift) {
							postKeyboardEvent({
								keyCode: shiftKeyCode,
								keyDown: false,
								flags: 0,
								text: undefined,
								targetPid: routed,
								targetWindow,
							});
						}
					}
				} else {
					for (const segment of Array.from(step.text)) {
						this.checkpoint(call);
						this.assertDeliverable(keyboardPid);
						postUnicodeText(segment, routed, targetWindow);
					}
				}
				if (!this.isBackground || this.backgroundCues) this.overlay.keyPress?.(call.pid);
				this.noteKeyboardInput(call.pid);
				if (pacing > 0 && i < steps.length - 1) {
					await delayMilliseconds(pacing);
				}
			}
			return;
		}
		const segments = Array.from(text);
		const humanBase = humanBaseForText(segments.length, pacing);
		for (let i = 0; i < segments.length; i++) {
			const segment = segments[i];
			if (segment === undefined) {
				continue;
			}
			// Read before every character, so a stop or a cancel ends a long text part-way rather than after it.
			this.checkpoint(call);
			if (i > 0 && i % KEY_FOCUS_RECHECK_INTERVAL === 0) {
				await this.assertKeysStillHeld(
					call,
					targetWindow,
					`after ${i} of ${segments.length} characters`,
					keyboardPid,
				);
			}
			this.assertDeliverable(keyboardPid);
			const fastTestPacing = process.env["OPENCUA_GESTURE_HOVER_MS"] === "1";
			const hold =
				rhythm === "human" && !fastTestPacing ? humanKeyHoldDelay(segment, humanBase, Math.random, pacing) : 0;
			if (hold > 0) {
				const routed = this.routedPid(keyboardPid);
				postKeyboardEvent({ keyCode: 0, keyDown: true, flags: 0, text: segment, targetPid: routed, targetWindow });
				await delayMilliseconds(hold);
				postKeyboardEvent({
					keyCode: 0,
					keyDown: false,
					flags: 0,
					text: undefined,
					targetPid: routed,
					targetWindow,
				});
			} else {
				postUnicodeText(segment, this.routedPid(keyboardPid), targetWindow);
			}
			if (!this.isBackground || this.backgroundCues) this.overlay.keyPress?.(call.pid);
			this.noteKeyboardInput(call.pid);
			const next = segments[i + 1];
			// The wait after this character is the transition into the next one.
			const delay =
				rhythm === "human" && next !== undefined
					? humanCharacterDelay(segment, next, humanBase, Math.random, pacing)
					: pacing;
			if (segment === "\n" || (i + 1) % CARET_FOLLOW_INTERVAL === 0) {
				this.followCaret(keyboardPid, call.pid);
			}
			if (delay > 0 && i < segments.length - 1) {
				await delayMilliseconds(delay);
			}
		}
	}

	async pressKey(key: string, options?: KeyOptions): Promise<void> {
		const call = this.beginCall("press keys");
		await this.keepingActivation(call, () => this.postKey(call, key, options));
	}

	private async postKey(call: InputCall, key: string, options?: KeyOptions): Promise<void> {
		this.beforeInput();
		if (await this.pasteAsTyping(call, key, options)) {
			return;
		}
		const keyCode = virtualKeyCodeFor(key);
		const flags = modifierFlags(options?.modifiers ?? []);
		const targetWindow = await this.requireSessionWindow(call, "keyboard");
		const keyboardPid = await this.keyboardPid(call);
		this.frameWindow(call.pid, targetWindow);
		// Read before the key goes out: the key itself can move the focus (Tab) or close what holds it (Return).
		await this.cueKeyboard(keyPressIntent(key, options?.modifiers), call.pid, keyboardPid, targetWindow, false);
		this.checkpoint(call);
		this.assertDeliverable(keyboardPid);
		const routed = this.routedPid(keyboardPid);
		const isIphoneMirroring = isIphoneMirroringBundle(resolveBundleIdForPid(keyboardPid ?? call.pid));
		const postKeyEvents = async (effectiveFlags: number): Promise<void> => {
			postKeyboardEvent({
				keyCode,
				keyDown: true,
				flags: effectiveFlags,
				text: undefined,
				targetPid: routed,
				targetWindow,
			});
			if (!this.isBackground || this.backgroundCues) this.overlay.keyPress?.(call.pid);
			try {
				const pacing = typeCharacterDelayMilliseconds();
				const holdMs =
					options?.holdMilliseconds ??
					(typingRhythm() === "human" && pacing > 4
						? humanKeyHoldDelay(key, humanBaseForText(1, pacing), Math.random, pacing)
						: undefined);
				if (holdMs !== undefined && holdMs > 0) {
					await this.holdKey(call, holdMs);
				}
			} finally {
				postKeyboardEvent({
					keyCode,
					keyDown: false,
					flags: effectiveFlags,
					text: undefined,
					targetPid: routed,
					targetWindow,
				});
				this.noteKeyboardInput(call.pid);
			}
		};
		if (isIphoneMirroring && (options?.modifiers?.length ?? 0) > 0) {
			await withHeldModifiers(
				options?.modifiers,
				(modKeyCode, keyDown, modFlags) => {
					postKeyboardEvent({
						keyCode: modKeyCode,
						keyDown,
						flags: modFlags,
						text: undefined,
						targetPid: routed,
						targetWindow,
					});
				},
				async (heldFlags) => postKeyEvents(heldFlags ?? flags),
			);
		} else {
			await postKeyEvents(flags);
		}
	}

	/** Wait out a key hold in short slices, ending it early (InputInterrupted) once the call is stopped. */
	private async holdKey(call: InputCall, milliseconds: number): Promise<void> {
		for (let left = milliseconds; left > 0; left -= HOLD_CHECK_MILLISECONDS) {
			await delayMilliseconds(Math.min(left, HOLD_CHECK_MILLISECONDS));
			this.checkpoint(call);
		}
	}

	/**
	 * Run `work` with keyboard input aimed at the observed window, without posting a key for that: an accessibility
	 * action that stands in for a key (Select All on the focused field) must act on that window's focused element,
	 * not on whichever window of the app happened to be focused. The app is told for the aim what keys tell it (see
	 * requireSessionWindow), and that lasts through `work` and ends with it. `intent` is what the keyboard cue says
	 * the keys do (see keyPressIntent).
	 */
	async withKeyboardTarget<T>(work: () => Promise<T>, intent: string): Promise<T> {
		const call = this.beginCall("press keys");
		return await this.keepingActivation(call, async () => {
			this.beforeInput();
			const targetWindow = await this.requireSessionWindow(call, "keyboard");
			this.frameWindow(call.pid, targetWindow);
			await this.cueKeyboard(intent, call.pid, await this.keyboardPid(call), targetWindow, false);
			return await work();
		});
	}

	/**
	 * The app keyboard and pointer input of the calling async flow is aimed at, if any: its input scope's target, else
	 * the default target.
	 */
	get currentTargetPid(): number | undefined {
		return currentInputScope()?.target?.pid ?? this.defaultTargetPid;
	}

	/** When keys or a menu equivalent last ran, so an accessibility write can wait until they were handled. */
	lastKeyboardInputAt(pid: number): number | undefined {
		return this.keyboardInputAt.get(pid);
	}

	noteKeyboardInput(pid: number | undefined): void {
		if (pid !== undefined) {
			this.keyboardInputAt.set(pid, performance.now());
		}
		if (!this.isBackground || this.backgroundCues) {
			this.overlay.setMode("keyboard", pid);
		}
	}

	async scroll(options: ScrollOptions): Promise<void> {
		const call = this.beginCall("scroll");
		this.beforeInput();
		const amount = Math.max(0, Math.trunc(Math.abs(options.amount)));
		const targetWindow = await this.requireSessionWindow(call, "scroll");
		let position: Point;
		if (options.position !== undefined) {
			position = options.position;
		} else if (targetWindow !== undefined) {
			position = {
				x: targetWindow.bounds.x + targetWindow.bounds.width / 2,
				y: targetWindow.bounds.y + targetWindow.bounds.height / 2,
			};
		} else {
			position = this.pointerFor(call.pid).position();
		}
		if (options.position !== undefined) {
			await this.pointerWindow(call, position);
		}
		this.showScrollPointer(position, call.pid, options.direction);
		const unit: Record<ScrollOptions["direction"], [number, number]> = {
			up: [0, 1],
			down: [0, -1],
			left: [-1, 0],
			right: [1, 0],
		};
		const [ux, uy] = unit[options.direction];
		const plan = scrollEventPlan(amount);
		if (this.postsGlobally(call.pid)) {
			// A HID wheel event scrolls the window under the real pointer, so the pointer goes there first.
			await this.mousePost(call)("move", position, "left", undefined, targetWindow);
		}
		await this.holdModifiers(call, options.modifiers, targetWindow, "wheel", async (flags) => {
			const started = performance.now();
			for (const [index, d] of plan.entries()) {
				const remaining = started + 14 * index - performance.now();
				if (remaining > 0) {
					await delayMilliseconds(Math.ceil(remaining));
				}
				this.checkpoint(call);
				this.assertDeliverable(call.pid);
				postScrollEvent({
					deltaX: d * ux,
					deltaY: d * uy,
					targetPid: this.routedPid(call.pid),
					targetWindow,
					flags,
					position: options.position ?? (targetWindow === undefined ? undefined : position),
				});
			}
		});
	}

	async pinch(options: PinchOptions): Promise<void> {
		const plan = pinchEventPlan(options.scale, options.duration);
		if (plan.length === 0) {
			throw new ToolFailure("Pinch scale is too close to 1 to send a magnification event.", {
				code: "INVALID_ARGUMENT",
				delivery: "not_sent",
				retry: "safe",
				hint: "Choose a scale meaningfully above or below 1.",
			});
		}
		const call = this.beginCall("pinch");
		const observed = this.observedGestureWindow(call);
		const delivery = new GestureDelivery();
		await this.serialize(call.pid, async () => {
			this.beforeInput();
			const targetWindow = observed ?? (await this.requireSessionWindow(call, "pinch"));
			const position: Point =
				options.position ??
				(targetWindow !== undefined
					? {
							x: targetWindow.bounds.x + targetWindow.bounds.width / 2,
							y: targetWindow.bounds.y + targetWindow.bounds.height / 2,
						}
					: this.pointerFor(call.pid).position());
			await this.gestureWindow(call, position, targetWindow);
			await this.glidePointer(position, call.pid);
			const beforeModifiers = async (): Promise<void> => {
				await this.gestureWindow(call, position, targetWindow);
				delivery.begin();
			};
			if (this.postsGlobally(call.pid) || options.modifiers?.length) {
				await this.gestureWindow(call, position, targetWindow);
			}
			if (this.postsGlobally(call.pid)) {
				delivery.begin();
				await this.mousePost(call)("move", position, "left", undefined, targetWindow);
				delivery.posted();
			}
			const duration = options.duration ?? (process.env["OPENCUA_GESTURE_HOVER_MS"] === "1" ? 0 : 260);
			const magnify = async (flags: number | undefined): Promise<void> => {
				const started = performance.now();
				for (const [index, step] of plan.entries()) {
					if (index > 0 && duration > 0) {
						const remaining = started + (duration * index) / plan.length - performance.now();
						if (remaining > 0) {
							await delayMilliseconds(Math.ceil(remaining));
						}
					}
					await this.gestureWindow(call, position, targetWindow);
					this.checkpoint(call);
					this.assertDeliverable(call.pid);
					delivery.begin();
					postPinchEvent({
						magnification: step.magnification,
						phase: step.phase,
						targetPid: this.routedPid(call.pid),
						targetWindow,
						flags,
						position,
					});
					delivery.posted();
				}
			};
			await this.holdModifiers(call, options.modifiers, targetWindow, "wheel", magnify, beforeModifiers);
		}).catch((error: unknown) => delivery.failed("pinch", error));
	}

	async drag(options: DragOptions): Promise<void> {
		if (options.duration !== undefined) {
			dragSteps(options.duration);
		}
		const call = this.beginCall("drag");
		await this.serialize(call.pid, async () => {
			this.beforeInput();
			const targetWindow = await this.pointerWindow(call, options.from);
			this.requirePointerWindow(call, targetWindow);
			if (
				targetWindow !== undefined &&
				options.waypoints?.some((waypoint) => !containsPoint(targetWindow, waypoint))
			) {
				throw new Error("drag waypoint is outside the target window; observe the destination window first");
			}
			let guard: DropGuard | undefined;
			let covered = false;
			let at = options.from;
			const dropWindow = await this.pointerWindow(call, options.to);
			if (targetWindow !== undefined && !containsPoint(targetWindow, options.to)) {
				throw new Error("drag destination is outside the target window; observe the destination window first");
			}
			if (this.isBackground && call.pid !== undefined && call.windowId !== undefined && targetWindow !== undefined) {
				const stroke = (options.waypoints?.length ?? 0) > 0 && drawsStrokesAt(call.pid, options.from);
				covered = [
					assertDragEndReaches(call.pid, targetWindow, options.from, "start", stroke),
					assertDragEndReaches(call.pid, dropWindow ?? targetWindow, options.to, "drop", stroke),
				].includes(true);
			}
			this.checkpoint(call);
			this.showDragPointer(options.from, call.pid);
			const mousePost = this.mousePost(call);
			const post: MousePost = async (kind, position, button, clickState, window, flags) => {
				await mousePost(kind, position, button, clickState, window, flags);
				at = position;
				if (kind === "drag" || kind === "up") {
					this.trackPointer(position, call.pid);
				}
			};
			const checkpoint: DragCheckpoint = async (releasing) => {
				this.checkpoint(call);
				if (!covered) return;
				await guard?.check(at, releasing);
				this.checkpoint(call);
			};
			const cancelDrag = async (): Promise<void> => {
				await guard?.cancel();
			};
			if (call.pid !== undefined && targetWindow !== undefined) await this.bringForward(call.pid, targetWindow);
			await this.holdModifiers(call, options.modifiers, targetWindow, "pointer", async (flags) => {
				if (call.pid === undefined) {
					await this.postMove(call, options.from);
				} else {
					if (targetWindow === undefined) return;
					if (this.isBackground || isOwnedSurfacePid(call.pid)) this.showPointer(options.from, false, call.pid);
					else await this.postMove(call, options.from);
					guard = this.dropGuard(call.pid, targetWindow, options.from);
				}
				await postDragSequence(post, options, targetWindow, flags, checkpoint, cancelDrag);
			});
		});
	}

	/** Escape goes to the target's own process, never to the HID tap, which hands it to whichever app is in front. */
	private dropGuard(pid: number, targetWindow: SkyLightTargetWindow, start: Point): DropGuard {
		const sendEscape = (keyDown: boolean): void =>
			postKeyboardEvent({
				keyCode: ESCAPE_KEY_CODE,
				keyDown,
				flags: 0,
				text: undefined,
				targetPid: pid,
				targetWindow,
			});
		return new DropGuard(start, {
			dragsBegun: dragsBegunSource,
			sleep: delayMilliseconds,
			cancelDrag: async () => {
				sendEscape(true);
				sendEscape(false);
				await delayMilliseconds(DRAG_CANCEL_MILLISECONDS);
			},
		});
	}

	getCursorPosition(): Point {
		return this.pointerFor(this.currentTargetPid).position();
	}

	close(): void {
		if (this.closed) {
			return;
		}
		this.closed = true;
		if (this.taskIdleTimer !== undefined) clearTimeout(this.taskIdleTimer);
		this.taskIdleTimer = undefined;
		if (this.markIdleTimer !== undefined) clearTimeout(this.markIdleTimer);
		this.markIdleTimer = undefined;
		for (const timer of this.activationReleaseTimers.values()) {
			clearTimeout(timer);
		}
		this.activationReleaseTimers.clear();
		this.stopPresenceWatch();
		for (const pid of [...this.lateFieldEditorWatches.keys()]) {
			this.stopLateFieldEditorWatch(pid);
		}
		for (const pid of [...this.activations.keys()]) {
			this.releaseActivation(pid);
		}
		this.displaySleep.release();
		this.overlay.close();
	}

	/** The drawn cursor is the pointer again before a pointer action moves it: it may still be the keyboard cue. */
	private pointerCue(pid: number | undefined): void {
		if (!this.isBackground || this.backgroundCues) this.overlay.setMode("pointer", pid);
	}

	/** The cursor went somewhere else since it was aimed: a glide to that aim has to travel again. */
	private dropAim(pid: number | undefined): void {
		if (pid !== undefined) this.aims.delete(pid);
	}

	private markPointer(position: Point, pid = this.currentTargetPid): void {
		this.dropAim(pid);
		this.pointerFor(pid).moveTo(position);
		if (!this.isBackground || this.backgroundCues) {
			this.overlay.set(position, pid);
		}
	}

	private pointerFor(pid: number | undefined): VirtualPointer {
		return pid === undefined ? this.pointers.forPid(0) : this.pointers.forPid(pid);
	}

	private trackPointer(position: Point, pid = this.currentTargetPid): void {
		this.dropAim(pid);
		this.pointerFor(pid).moveTo(position);
		if (this.isBackground && !this.backgroundCues) {
			return;
		}
		if (this.overlay.track === undefined) {
			this.overlay.set(position, pid, true);
		} else {
			this.overlay.track(position, pid);
		}
	}

	holdsMark(pid: number): boolean {
		return this.markedPids.has(pid);
	}

	private frameWindow(pid: number | undefined, window: SkyLightTargetWindow | undefined): void {
		if (this.closed || this.overlay === NOOP_POINTER_OVERLAY) return;
		if (pid === undefined || window === undefined || (this.isBackground && !this.backgroundCues)) return;
		this.markedPids.add(pid);
		this.armMarkIdle();
		this.overlay.frame?.(window.bounds, pid, window.id);
	}

	/**
	 * Start the drawn cursor toward `position` now, like a hand that moves while the eyes still check: the target
	 * read and the safety checks then run during the flight, and the click that follows waits only for what is left
	 * of it. Nothing is sent to the app; only the drawn cursor moves.
	 */
	aimPointer(position: Point, pid: number): void {
		if (!this.isBackground) return;
		const current = this.aims.get(pid);
		if (current !== undefined && Math.hypot(current.point.x - position.x, current.point.y - position.y) < 2) return;
		this.aims.set(pid, { point: position, arrival: this.glidePointer(position, pid).catch(() => undefined) });
	}

	/**
	 * Move the drawn cursor to `position` and wait until it is there, so the input that follows lands under it the
	 * way a person's click follows their hand. Without a drawn cursor only the logical pointer moves.
	 */
	async glidePointer(position: Point, pid: number | undefined): Promise<void> {
		const aim = pid === undefined ? undefined : this.aims.get(pid);
		if (pid !== undefined && aim !== undefined) {
			this.aims.delete(pid);
			if (Math.hypot(aim.point.x - position.x, aim.point.y - position.y) < 2) {
				await aim.arrival;
				return;
			}
		}
		const pointer = this.pointerFor(pid);
		const from = pointer.position();
		pointer.moveTo(position);
		if (this.isBackground && !this.backgroundCues) return;
		this.overlay.setMode("pointer", pid);
		if (this.overlay.glide === undefined) {
			this.overlay.set(position, pid);
			return;
		}
		await this.overlay.glide(position, from, pid);
	}

	/**
	 * Take the session's own cursor to a control of the menu bar, the Dock or a system panel and wait until it is there.
	 * That cursor is drawn over every window, since no app window holds the control: its caller hides it afterwards.
	 */
	async glideScreenPointer(position: Point): Promise<void> {
		await this.glidePointer(position, undefined);
		if (!this.isBackground || this.backgroundCues) this.overlay.setMode("click", undefined);
	}

	hideScreenPointer(): void {
		this.overlay.hide();
	}

	/** Keep the keyboard cue up with the text caret while typing. */
	private followCaret(keyboardPid: number | undefined, pid: number | undefined): void {
		if (keyboardPid === undefined || (this.isBackground && !this.backgroundCues)) return;
		const caret = caretFrameSource(keyboardPid);
		if (caret === undefined) return;
		const position = { x: caret.x, y: caret.y + caret.height / 2 };
		this.moveCueTo(position, pid);
		this.overlay.set(position, pid);
	}

	showScrollPointer(position: Point, pid = this.currentTargetPid, direction?: ScrollDirection): void {
		if (!this.isBackground || this.backgroundCues) {
			if (direction !== undefined && this.overlay.setScrollMode !== undefined) {
				this.overlay.setScrollMode(direction, pid);
			} else {
				this.overlay.setMode("scroll", pid);
			}
		}
		this.markPointer(position, pid);
	}

	private showDragPointer(position: Point, pid: number | undefined): void {
		if (this.isBackground && !this.backgroundCues) return;
		this.overlay.setMode("drag", pid);
		this.markPointer(position, pid);
	}

	/**
	 * Show where the agent is acting with the drawn overlay dot, and ripple it for a press. Background
	 * delivery updates the drawn marker only when background cues are enabled (see
	 * OPENCUA_CURSOR_BACKGROUND_CUES); otherwise it updates the logical pointer model silently.
	 */
	showPointer(position: Point, press: boolean, pid = this.currentTargetPid): void {
		if (this.isBackground && !this.backgroundCues) {
			this.pointerFor(pid).moveTo(position);
			return;
		}
		this.overlay.setMode("pointer", pid);
		this.markPointer(position, pid);
		if (press) {
			this.overlay.setMode("click", pid);
		}
	}

	showThinking(): void {
		if (!this.isBackground) {
			this.overlay.setMode("thinking", this.currentTargetPid);
		}
	}

	/**
	 * Show the keyboard acting for the calling flow's app, in either delivery mode: the drawn cursor becomes the
	 * keyboard cue, labelled with `intent` (what the keyboard does: "Typing", "Paste"). `focus` takes it to the app's
	 * text caret or focused element, for a write that went to the focus; `here` leaves it where the cursor is, for a
	 * command whose field is not known to be the focused one.
	 */
	showKeyboard(intent: string, where: "focus" | "here" = "here"): void {
		if (this.isBackground && !this.backgroundCues) return;
		const pid = this.currentTargetPid;
		const move = this.aimKeyboard(intent, pid, where === "focus" ? keyboardAnchor(pid, undefined) : undefined);
		if (move !== undefined) this.overlay.set(move.to, pid);
	}

	/** Take the keyboard cue to `position` and wait until it is there, as glidePointer does for a press. */
	async glideKeyboard(intent: string, position: Point, pid: number | undefined): Promise<void> {
		if (this.isBackground && !this.backgroundCues) return;
		await this.moveKeyboard(pid, this.aimKeyboard(intent, pid, position), true);
	}

	/**
	 * Show the keyboard acting where the keys of a call go (see keyboardAnchor). `wait` holds the keys until the cue is
	 * there; a key press does not wait, since the cue is on its way while the key is handled.
	 */
	private async cueKeyboard(
		intent: string,
		pid: number | undefined,
		keyboardPid: number | undefined,
		window: SkyLightTargetWindow | undefined,
		wait: boolean,
	): Promise<void> {
		if (this.isBackground && !this.backgroundCues) return;
		await this.moveKeyboard(pid, this.aimKeyboard(intent, pid, keyboardAnchor(keyboardPid, window)), wait);
	}

	/**
	 * Turn the drawn cursor into the keyboard cue, before it moves, so no arrow travels for a key action, and say where
	 * it goes. It never goes back to where the pointer last was: with no anchor it stays where it is, except under
	 * attended delivery to no app, whose keys go wherever the real pointer and the person's focus are. A cue not drawn
	 * yet appears at its anchor instead of flying in from the person's pointer.
	 */
	private aimKeyboard(
		intent: string,
		pid: number | undefined,
		anchor: Point | undefined,
	): { readonly from: Point; readonly to: Point } | undefined {
		if (this.overlay.setKeyboardMode === undefined) this.overlay.setMode("keyboard", pid);
		else this.overlay.setKeyboardMode(intent, pid);
		const pointer = this.pointerFor(pid);
		if (anchor === undefined) {
			return this.postsGlobally(pid) ? { from: pointer.position(), to: pointer.position() } : undefined;
		}
		const from = pointer.isVisible() ? pointer.position() : anchor;
		this.moveCueTo(anchor, pid);
		return { from, to: anchor };
	}

	/**
	 * The keyboard cue is drawn at `position`. The pointer model goes with it only where the drawn cursor is all the
	 * pointer there is; under attended delivery it stands for the real pointer, which keys do not move.
	 */
	private moveCueTo(position: Point, pid: number | undefined): void {
		if (!this.postsGlobally(pid)) this.pointerFor(pid).moveTo(position);
	}

	private async moveKeyboard(
		pid: number | undefined,
		move: { readonly from: Point; readonly to: Point } | undefined,
		wait: boolean,
	): Promise<void> {
		if (move === undefined) return;
		if (wait && this.overlay.glide !== undefined) await this.overlay.glide(move.to, move.from, pid);
		else this.overlay.set(move.to, pid);
	}

	/** Mouse events of one call, addressed to its app; with no app they would take the HID tap (see assertDeliverable). */
	private mousePost(call: InputCall): MousePost {
		return async (kind, position, button, clickState, targetWindow, flags) => {
			this.assertDeliverable(call.pid);
			if (this.postsGlobally(call.pid)) {
				// A plain HID event at screen coordinates: it moves the real pointer and reaches the window under it.
				postMouseEvent({
					kind,
					position,
					button,
					clickState,
					targetPid: undefined,
					targetWindow: undefined,
					flags,
				});
				return;
			}
			postMouseEvent({ kind, position, button, clickState, targetPid: call.pid, targetWindow, flags });
		};
	}

	/**
	 * The window a pointer event at `position` goes to. A call bound to an observed window addresses that window by its
	 * id, also where another window of the same app covers the point, because the coordinates came from that window's
	 * observation; only a sheet or popover of the observed window covering the point takes the event instead, since its
	 * controls are part of what was observed. A bound window that is no longer on screen, or a point outside it, refuses
	 * the input. An unbound call takes the app's window under the point.
	 */
	private async pointerWindow(call: InputCall, position: Point): Promise<SkyLightTargetWindow | undefined> {
		// A point on no display (a hidden app's window parked far off screen) is nowhere a person could click.
		const displays = displayBoundsSource();
		if (
			displays !== undefined &&
			displays.length > 0 &&
			!displays.some((display) => rectContains(display, position))
		) {
			throw new ToolFailure(
				`pointer input refused: (${Math.round(position.x)}, ${Math.round(position.y)}) is outside every display; nothing was sent. Press the control through accessibility, or bring its window on screen and observe again`,
				{
					code: "TARGET_OFFSCREEN",
					delivery: "not_sent",
					retry: "safe",
					hint: "Nothing was sent. Press the control through accessibility, or bring its window on screen and observe again.",
				},
			);
		}
		const pid = call.pid;
		if (pid === undefined) {
			return undefined;
		}
		if (call.windowId === undefined) {
			const targetWindow = await this.visibleWindowForPid(pid, position);
			if (targetWindow !== undefined) {
				this.targetWindowsByPid.set(pid, targetWindow);
			}
			return targetWindow;
		}
		const windows = await openWindowsForTargeting();
		const bound = await this.boundWindow(pid, call.windowId, "pointer", windows);
		if (!containsPoint(bound, position)) {
			throw new Error(
				`pointer input refused: (${Math.round(position.x)}, ${Math.round(position.y)}) is outside the observed window ${bound.id}; observe the app again`,
			);
		}
		if (!currentOnscreenWindowIds()?.includes(bound.id)) {
			this.targetWindowsByPid.set(pid, bound);
			return bound;
		}
		const covering = frontmostWindowAt(windows, pid, position);
		const hosted =
			covering !== undefined &&
			covering.id !== bound.id &&
			isHostedBy(pointWindowIds(pid, position), covering.id, bound.id);
		const targetWindow = hosted ? covering : bound;
		this.targetWindowsByPid.set(pid, targetWindow);
		return targetWindow;
	}

	/** The observed window a call is bound to, as the WindowServer shows it now; refused when it is not on screen. */
	private async boundWindow(
		pid: number,
		windowId: number,
		action: "pointer" | "keyboard" | "scroll" | "pinch",
		windows?: readonly MacOSWindowInfo[],
	): Promise<SkyLightTargetWindow> {
		// An observed window on another Space stays the target in both modes: background input reaches it per process, and
		// attended input raises it (bringForward) first. A minimized window, or one whose state is unknown, is still refused.
		const targetWindow = await this.windowByIdForPid(pid, windowId, windows, true);
		if (targetWindow === undefined) {
			throw new Error(
				`${action} input refused: the observed window ${windowId} is unavailable on this Space for this app, is minimized, or its minimized state is unknown; observe the app again`,
			);
		}
		return targetWindow;
	}

	private async visibleWindowForPid(
		pid: number,
		position?: Point,
		windows?: readonly MacOSWindowInfo[],
	): Promise<SkyLightTargetWindow | undefined> {
		const list = windows ?? (await openWindowsForTargeting());
		const resolution = resolveTargetWindow(list, pid, currentOnscreenWindowIds(), position);
		if (resolution.kind === "resolved") {
			return resolution.window;
		}
		return await selectAccessibilityTargetWindow(list, pid, position);
	}

	private async windowByIdForPid(
		pid: number,
		windowId: number,
		windows?: readonly MacOSWindowInfo[],
		allowOffscreen = false,
		everySpace: () => Promise<readonly MacOSWindowInfo[]> = () =>
			openWindowsForTargeting(undefined, { includeOffscreen: true, ownerPid: pid }),
	): Promise<SkyLightTargetWindow | undefined> {
		const onscreenIds = currentOnscreenWindowIds();
		const currentList = windows ?? (await openWindowsForTargeting());
		const currentResolution = resolveTargetWindow(currentList, pid, onscreenIds, undefined, windowId);
		if (currentResolution.kind === "resolved") {
			return currentResolution.window;
		}
		if (!allowOffscreen || onscreenIds === undefined) {
			return undefined;
		}
		const resolution = resolveTargetWindow(await everySpace(), pid, onscreenIds, undefined, windowId, {
			allowOffscreen: true,
			requireDrawnEvidence: true,
		});
		if (resolution.kind !== "resolved") return undefined;
		return onscreenIds.includes(windowId) || windowMinimizedState(pid, windowId) === false
			? resolution.window
			: undefined;
	}

	private requirePointerWindow(call: InputCall, targetWindow: SkyLightTargetWindow | undefined): void {
		if (call.pid !== undefined && targetWindow === undefined) {
			throw new Error("targeted pointer input requires get_app_state or a visible target window");
		}
	}

	/**
	 * WebKit pastes only for the active app, so Cmd+V into a web page of an app in the background does
	 * nothing and Edit > Paste is disabled. Background delivery types the clipboard's plain text there
	 * instead: the same text lands and the person's app keeps focus. Anything else is a real key press.
	 */
	private async pasteAsTyping(call: InputCall, key: string, options?: KeyOptions): Promise<boolean> {
		const modifiers = options?.modifiers ?? [];
		const isPaste =
			key.toLowerCase() === "v" && modifiers.length === 1 && ["cmd", "command"].includes(modifiers[0] ?? "");
		if (!isPaste || !this.isBackground || call.pid === undefined) {
			return false;
		}
		const targetWindow = await this.requireSessionWindow(call, "keyboard");
		if (targetWindow === undefined || !backgroundPasteTarget(call.pid, targetWindow)) {
			return false;
		}
		const text = clipboardText();
		if (text === undefined || text.length === 0) {
			return false;
		}
		await this.postText(call, text);
		return true;
	}

	private keyboardPid(call: InputCall): Promise<number | undefined> {
		let resolved = this.keyboardPids.get(call);
		if (resolved === undefined) {
			resolved =
				// An owned surface shows no file panel and names no key window: its keys go to the surface process itself.
				call.pid === undefined || isOwnedSurfacePid(call.pid)
					? Promise.resolve(call.pid)
					: Promise.resolve(
							keyboardPidResolver(
								call.pid,
								call.windowId,
								this.isBackground,
								this.isBackground && this.backgroundActivation,
							),
						);
			this.keyboardPids.set(call, resolved);
		}
		return resolved;
	}

	/**
	 * A long text goes out over seconds, and the app can move its keys meanwhile on its own (a dialog it opens, a window
	 * the person clicks): the rest of the text is sent only while the keys are still the observed window's.
	 */
	private async assertKeysStillHeld(
		call: InputCall,
		window: SkyLightTargetWindow | undefined,
		sent: string,
		keyboardPid: number | undefined,
	): Promise<void> {
		if (!this.isBackground || call.pid === undefined || call.windowId === undefined || window === undefined) {
			return;
		}
		// An owned surface never held its app's keys to begin with (see requireSessionWindow).
		if (isOwnedSurfacePid(call.pid)) {
			return;
		}
		// Text for a panel goes to its service, whose key window can move to another panel of the app on its own.
		const panelMoved =
			keyboardPid !== undefined &&
			keyboardPid !== call.pid &&
			panelServiceKeyWindow(call.pid, keyboardPid, window.id).kind !== "own";
		if (!panelMoved && (await this.holdsKeysFor(call.pid, window.id))) {
			return;
		}
		const holder = keyFocusElsewhere(call.pid, window.id);
		const where = panelMoved
			? "the panel service's key window moved off the observed panel (to another panel of the app)"
			: `the app's keyboard focus left the observed window${holder === undefined ? "" : ` (${describeFocusHolder(call.pid, holder)})`}`;
		throw new ToolFailure(
			`keyboard input stopped ${sent}: ${where}, so the rest was not sent. Observe the app again to see what was typed.`,
			{
				code: "KEY_FOCUS_LOST",
				delivery: "sent",
				retry: "unsafe",
				hint: "Part of the text was typed before the app's keyboard focus left the observed window. Observe the app, check what arrived, and type only the rest.",
			},
		);
	}

	/**
	 * The window keyboard and wheel input of a call goes to its observed window, else the window the app's input last
	 * went to, else its front window.
	 */
	private async requireSessionWindow(
		call: InputCall,
		action: "keyboard" | "scroll" | "pinch",
	): Promise<SkyLightTargetWindow | undefined> {
		const pid = call.pid;
		if (pid === undefined) {
			return undefined;
		}
		let targetWindow: SkyLightTargetWindow | undefined;
		if (call.windowId !== undefined) {
			targetWindow = await this.boundWindow(pid, call.windowId, action);
		} else {
			const remembered = this.targetWindowsByPid.get(pid);
			if (remembered === undefined) {
				targetWindow = await this.visibleWindowForPid(pid);
			} else if (currentOnscreenWindowIds()?.includes(remembered.id)) {
				targetWindow = remembered;
			} else if (this.isBackground) {
				targetWindow = await this.windowByIdForPid(pid, remembered.id, undefined, true);
			}
			if (remembered !== undefined && targetWindow === undefined) {
				refuseIfAppHidden(pid, action);
				throw new Error(
					`${action} input refused: the remembered window ${remembered.id} is unavailable on this Space, is minimized, or its minimized state is unknown`,
				);
			}
		}
		if (targetWindow === undefined) {
			throw new Error(
				`targeted ${action} input requires get_app_state, a visible target window, or a prior pointer action`,
			);
		}
		this.targetWindowsByPid.set(pid, targetWindow);
		// An owned surface is one window that is never its app's key or focused window, by design: nothing of the
		// person's is in that process for keys to stray into, so they go to it as its pointer input does, with no key
		// window made, no app told it is active and nothing raised.
		if (isOwnedSurfacePid(pid)) {
			return targetWindow;
		}
		if (action === "keyboard") {
			if (this.isBackground && !currentOnscreenWindowIds()?.includes(targetWindow.id)) {
				await this.keyWindowBehind(pid, targetWindow);
				refuseIfAppHidden(pid, action);
				if (focusedWindowIdForPid(pid) !== targetWindow.id) {
					throw new Error(
						"keyboard input refused for an off-Space observed window: it must already be the app's verified focused window",
					);
				}
				focusStealWatcher(targetWindow);
				return targetWindow;
			}
			if (this.isBackground) {
				focusStealWatcher(targetWindow);
			}
			// Keys meant for an editor this controller left open would act on the window's list instead once that editor
			// is gone (type-select, a second rename), so the first keys after it was ended from outside are refused once.
			const closedForPerson = this.editorsClosedForPerson.get(pid);
			if (
				this.editorsClosedForPerson.has(pid) &&
				(closedForPerson === undefined || closedForPerson === targetWindow.id)
			) {
				this.editorsClosedForPerson.delete(pid);
				this.closedFieldEditors.delete(pid);
				// The item it was renaming is still the selected one of the window the editor was over.
				throw editorClosedForPerson(selectedListItemNames(pid, closedForPerson ?? targetWindow.id)?.[0]);
			}
			const closed = this.closedFieldEditors.get(pid);
			this.closedFieldEditors.delete(pid);
			if (closed?.hostId === targetWindow.id) {
				throw keysNotSent(CLOSED_EDITOR_REFUSAL);
			}
			await this.takeKeyFocus(
				pid,
				targetWindow,
				call.windowId !== undefined,
				"observed keyboard target is not the verified focused window; input refused",
			);
			const toPanel = (await this.keyboardPid(call)) !== pid;
			if (toPanel || focusedWindowIsModal(pid)) {
				// Keys for a sheet, a dialog or a Save or Open panel (whose service process takes them) reach it with the
				// app not told it is active, and they are what opens and closes such windows (Return, Escape, Go to
				// Folder): an app told it is active orders what they open, and the window a closing sheet hands back to,
				// over the person's app. Any earlier claim is let go before they are posted.
				this.releaseActivationOf(pid);
				if (toPanel) {
					// Letting go can move the panel service's key window, so where the keys go is read again after it.
					this.keyboardPids.delete(call);
				}
			} else if ((await fieldEditorOf(pid))?.hostId !== targetWindow.id && this.keysMayClaim(pid, targetWindow)) {
				// Web and WebView content drops keys unless its app believes it is active with this window key, so the
				// app is told so (without a raise or a primer click) until the call posting them ends, as for clicks.
				// Not while an editor of the window's own holds the keys: naming the window key would end that edit.
				await this.activateBehind(pid, targetWindow, false);
			}
		}
		await this.bringForward(pid, targetWindow);
		return targetWindow;
	}
}

/** A field editor over another window of the app, as a refusal names it: the window it edits in, and whose that is. */
function describeEditorHolder(pid: number, editor: FieldEditor): string {
	if (editor.hostId === undefined) {
		return `an inline editor (window ${editor.editorId}) that belongs to no window this session can tell holds the app's keyboard focus`;
	}
	const title = windowTitlesForPid(pid).get(editor.hostId);
	const owner = windowSessionOwner(pid, editor.hostId);
	return `an inline editor (window ${editor.editorId}) open in window ${editor.hostId}${title ? ` ("${title}")` : ""} holds the app's keyboard focus${
		owner === undefined ? "" : `; it belongs to another session ("${owner}")`
	}`;
}

function describeFocusHolder(pid: number, holder: KeyFocusHolder): string {
	const title = windowTitlesForPid(pid).get(holder.windowId);
	const owner = windowSessionOwner(pid, holder.windowId);
	const dialog =
		holder.dialog === undefined
			? ""
			: ` with an ${holder.dialog.role}${holder.dialog.title ? ` ("${holder.dialog.title}")` : ""} open`;
	return `window ${holder.windowId}${title ? ` ("${title}")` : ""} holds the app's keyboard focus${dialog}${
		owner === undefined ? "" : `; it belongs to another session ("${owner}")`
	}`;
}

function containsPoint(window: SkyLightTargetWindow, position: Point): boolean {
	const { x, y, width, height } = window.bounds;
	return position.x >= x && position.x <= x + width && position.y >= y && position.y <= y + height;
}

/** The app's frontmost on-screen window containing `position`, by the WindowServer's front-to-back order. */
function frontmostWindowAt(
	windows: readonly MacOSWindowInfo[],
	pid: number,
	position: Point,
): SkyLightTargetWindow | undefined {
	const order = currentOnscreenWindowIds();
	if (order === undefined) {
		return undefined;
	}
	const depth = new Map(order.map((id, index) => [id, index] as const));
	const front = visibleWindowsForPid(windows, pid)
		.map(toTargetWindow)
		.filter((window) => depth.has(window.id) && containsPoint(window, position))
		.sort((left, right) => (depth.get(left.id) ?? 0) - (depth.get(right.id) ?? 0))[0];
	return front;
}

/**
 * Whether the window covering a point is a sheet or popover of the observed window: the element the app shows there
 * lies in the covering window (innermost) and, further out, in the observed one.
 */
function isHostedBy(windowIds: readonly number[] | undefined, coveringId: number, boundId: number): boolean {
	return windowIds !== undefined && windowIds[0] === coveringId && windowIds.includes(boundId);
}

function delayMilliseconds(milliseconds: number): Promise<void> {
	return new Promise((resolve) => {
		setTimeout(resolve, milliseconds);
	});
}

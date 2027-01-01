import { execFile } from "node:child_process";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { classifyContentKind } from "../accessibility/content-kind.js";
import { observedActionName } from "../accessibility/custom-actions.js";
import {
	diffAxTreeChanges,
	diffAxTreeChangesById,
	diffAxTreesByKey,
	summarizeAxTreeChanges,
} from "../accessibility/diff.js";
import { menuBarPathOf } from "../accessibility/menu-path.js";
import { normalizeAxTree } from "../accessibility/normalize.js";
import type { AXTreeElement, AppInfo, AppState, DisplayInfo } from "../accessibility/types.js";
import type { OcrTextEntry, WindowInventoryEntry } from "../accessibility/types.js";
import { resolveAppInstructions } from "../app-instructions/index.js";
import { resolveDisplayMetadata } from "../computer/display-metadata.js";
import type { InputObservation, PreflightOptions, PreflightResult } from "../computer/guarded-interface.js";
import { setAttendedHostDelivery } from "../computer/host-interaction-policy.js";
import { currentInputScope } from "../computer/input-scope.js";
import type { ComputerInterface, ElementHit, ScreenshotResult, WindowTextRead } from "../computer/interface.js";
import { assertScreenUnlocked } from "../computer/lock-guard.js";
import { ToolFailure, appNotRunning, windowNotAccessible } from "../computer/tool-failure.js";
import {
	type ScreenshotViewport,
	resolveWindowScreenshotSize,
	screenRectToScreenshot,
	screenshotViewportKey,
	storedScreenshotViewport,
} from "../computer/viewport.js";
import { markSecretContents, namesSecret, secretFrames, tellsOfContent, unreadTexts } from "../knowledge/privacy.js";
import type { AppApprovalStore } from "../permission/app-approval.js";
import { blockedUrl, browserUrlScript, isBrowserBundle } from "../permission/url-blocklist.js";
import type {
	AppStateOptions,
	DragOptions,
	KeyOptions,
	PinchOptions,
	Point,
	PointerOptions,
	Rect,
	ScreenshotOptions,
	ScrollOptions,
	SelectTextOptions,
} from "../types/index.js";
import { type RunningAppInfo, collectAppUsage, findRunningApp, getRunningMacOSApps } from "./app-list.js";
import type { InputTurnKeeper } from "./app-turn.js";
import { UnansweredAccessibility, appNotAnswering } from "./ax-unanswered.js";
import { CaptureMaskedError } from "./capture-mask.js";
import { ClipboardOwnership, clipboardUseOfChord, clipboardUseOfMenuPath } from "./clipboard-ownership.js";
import { hasCursorLanes } from "./cursor-lanes.js";
import { CursorKeyedObservations } from "./cursor-observations.js";
import { displayOverlaps, overlapIsAmbiguous } from "./display-placement.js";
import { execFileStdout, execFileStdoutBuffer } from "./exec-util.js";
import { hostOfHelperWindow } from "./field-editor-host.js";
import { parseImageDimensions, sniffImageMimeType } from "./image-format.js";
import { InputLock } from "./input-lock.js";
import { classifyIphoneMirroringState, isIphoneMirroringBundle } from "./iphone-mirroring.js";
import { type KeyboardFenceClock, PendingWrites, awaitKeyboardFence } from "./keyboard-fence.js";
import { isPasswordPromptHost, isSystemPromptHost } from "./macos-call-helpers.js";
import {
	accessibilitySnapshotPids,
	appFocusInWebArea,
	currentObservationKey,
	elementFrameByIndex,
	emptyFocusedSavePanelName,
	extractAccessibilityTree,
	filePanelDefaultButtonByIndex,
	filePanelRowByIndex,
	focusWebAreaOfElement,
	focusedWindowIdsForObservationPid,
	focusedWindowIsModal,
	goToFolderPathFieldByIndex,
	isAccessibilityWindow,
	isWebElementByIndex,
	performActionByIndex,
	pressElementAtScreenPoint,
	raiseWindowInApp,
	readAccessibilityTree,
	rebaselineObservedElement,
	releaseAccessibilitySnapshot,
	releaseSnapshotsForExitedPids,
	relocatedElementFrame,
	rowTextFieldByIndex,
	savePanelNameFieldFocused,
	scrollToVisibleByIndex,
	setValueByIndex,
	sheetOwnersForPid,
	typeIntoFocusedAXElement,
	windowDocumentPath,
	windowMinimizedForPid,
	windowTitlesForPid,
} from "./macos-ffi/accessibility.js";
import type { AccessibilityTreeOptions } from "./macos-ffi/accessibility.js";
import { elementHitAtPoint } from "./macos-ffi/ax-hit-test.js";
import { createAxEventWaiter, waitForAxQuiet, watchAxEvents } from "./macos-ffi/ax-observer.js";
import { isAxMessagingTimeout } from "./macos-ffi/ax-timeout.js";
import { cursorBackgroundCuesEnabled } from "./macos-ffi/cursor-background-cues.js";
import {
	type CursorMotionConfig,
	cursorMotionFromEnvironment,
	parseCursorMotion,
} from "./macos-ffi/cursor-motion-config.js";
import { NOOP_POINTER_OVERLAY, type PointerOverlay, createCursorOverlay } from "./macos-ffi/cursor-overlay.js";
import { onlineDisplayInfo } from "./macos-ffi/display-list.js";
import { serviceClientPid } from "./macos-ffi/file-panel-service.js";
import { isScreenLocked } from "./macos-ffi/lock-screen.js";
import {
	type ClipboardReadResult,
	type ClipboardWriteInput,
	type ClipboardWriteResult,
	pasteboardChangeCount,
	readClipboard,
	writeClipboard,
} from "./macos-ffi/pasteboard.js";
import { type DisplaySleepAssertion, createDisplaySleepAssertion } from "./macos-ffi/power.js";
import { processStartTime } from "./macos-ffi/process-info.js";
import {
	assertWindowCaptureNotMasked,
	captureDisplayImage,
	captureDisplayRegionImage,
	captureWindowImageAsync,
	coverImageRegions,
	getMainDisplayId,
	getMainDisplayLogicalSize,
	getMainDisplayNativePixelSize,
	screenCaptureAllowed,
} from "./macos-ffi/screenshot.js";
import {
	replaceSelectionInFocusedTextElement,
	selectAllInFocusedTextElement,
	selectTextByIndex,
	selectedTextOfFocusedElement,
} from "./macos-ffi/select-text.js";
import type { SkyLightTargetWindow } from "./macos-ffi/skylight.js";
import { recognizeTextInImage } from "./macos-ffi/vision.js";
import { hostsWebPages } from "./macos-ffi/web-content.js";
import { refreshWindowListSnapshot, withWindowListSnapshot } from "./macos-ffi/window-list-snapshot.js";
import {
	selectedListItemNames,
	windowFocusIsListSelection,
	withWindowTextField,
} from "./macos-ffi/window-text-field.js";
import { activateApplication } from "./macos-ffi/workspace.js";
import { frontmostPid } from "./macos-frontmost.js";
import { MacOSInputController } from "./macos-input.js";
import type { InputDelivery, WindowCommandShows } from "./macos-input.js";
import {
	appIsHidden,
	currentOnscreenWindowIds,
	describePanelInTheWay,
	filePanelFocused,
	guardAgainstFocusSteal,
	isFilePanelWindow,
	keyFocusElsewhere,
	keysHeldElsewhere,
} from "./macos-input.js";
import { TYPING_INTENT, keyPressIntent } from "./macos-keycodes.js";
import {
	type BackgroundKeyPlan,
	type InvokeMenuOptions,
	type InvokeMenuResult,
	type WindowMenuRunner,
	closeWindowByButton,
	commandChordMask,
	ensureMainWindow,
	findMenuKeyEquivalent,
	invokeMenu,
	invokeWindowMenu,
	menuCommandClosesWindow,
	menuCommandIsWindowIndependent,
	normalizeMenuPath,
	planBackgroundKeyEquivalent,
	pressMenuItem,
	waitForKeyEquivalentEnabled,
	windowCommandShows,
} from "./macos-menu.js";
import { type OpenUrlReport, openUrlInApp, openableUrl } from "./macos-open-url.js";
import { observedWindowForPid, openWindowsForTargeting } from "./macos-open-windows.js";
import { waitForTypingPause } from "./macos-physical-intent.js";
import { readScreenStack } from "./macos-top-level-windows.js";
import type { WindowAction, WindowStateController } from "./macos-window-state.js";
import { selectAccessibilityTargetWindow } from "./macos-window-target-fallback.js";
import { resolveTargetWindow, toTargetWindow, visibleWindowsForPid } from "./macos-window-target.js";
import type { MacOSWindowInfo } from "./macos-window-target.js";
import { ObservedElementIds } from "./observed-element-ids.js";
import { resolveOcrCrop } from "./ocr-region.js";
import { isOwnedSurfacePid, surfaceAudioState } from "./owned-surfaces.js";
import { isPathLike, savePanelPathRefused } from "./save-panel-name.js";
import { staleFilePanels } from "./stale-file-panels.js";
import { currentSystemPrompts } from "./system-prompts.js";
import { TextReader } from "./text-reader.js";
import { settleWebFocus } from "./web-focus-settle.js";
import type { WindowClaims } from "./window-claims.js";
import {
	type EditCommand,
	type TextClipboard,
	type WindowEditReport,
	editCommandForChord,
	editCommandForMenuPath,
	runWindowEditCommand,
} from "./window-edit.js";
import {
	offscreenWindowState,
	windowMinimizedState,
	windowOnHiddenSpace,
	windowSpacePlacement,
} from "./window-minimized.js";
import type { ScreenStack } from "./window-stacking.js";

/** How long a background web click waits for the page to take keyboard focus, and how often it looks. */
const WEB_FOCUS_SETTLE_LIMIT_MILLISECONDS = 400;
const WEB_FOCUS_POLL_MILLISECONDS = 15;
const execFileAsync = promisify(execFile);

const FINDER_DESKTOP_BOUNDS_TIMEOUT_MILLISECONDS = 2_000;
const SYSTEM_PROFILER_TIMEOUT_MILLISECONDS = 10_000;
const SCREENSHOT_TIMEOUT_MILLISECONDS = 10_000;
const SCREENSHOT_QUALITY = 72;
/** How long an image of a window whose page did not reach accessibility waits to have its text checked. */
const TEXT_CHECK_MILLISECONDS = 2_000;
const SCREENSHOT_MAX_BUFFER_BYTES = 100 * 1024 * 1024;
const DEFAULT_APP_STATE_SETTLE_MILLISECONDS = 300;
const WINDOW_APPEAR_WAIT_MILLISECONDS = 3_000;
const WINDOW_APPEAR_POLL_MILLISECONDS = 150;
/** How long a window's close button press is given to take the window off the screen (see closeWithoutActivation). */
const WINDOW_CLOSE_WAIT_MILLISECONDS = 3_000;
const WINDOW_CLOSE_POLL_MILLISECONDS = 40;
/** How long a Copy's pasteboard write is waited for after the command answered (~300 ms; see copyingFrom). */
const COPY_SETTLE_POLLS = 10;
const COPY_SETTLE_POLL_MILLISECONDS = 30;
/** How long a window read as on a hidden Space is given before that is read again (see stillOnHiddenSpace). */
const SPACE_RECHECK_MILLISECONDS = 250;

/**
 * Whether window `windowId` is still on a Space no display shows, read again a moment after the first read said so,
 * from a fresh listing: a window that has just opened, closed or moved reads as on no shown Space for a moment, and
 * refusing it then as on another Space contradicted list_windows, which read it on the current one.
 */
async function stillOnHiddenSpace(windowId: number): Promise<boolean> {
	await new Promise((resolve) => setTimeout(resolve, SPACE_RECHECK_MILLISECONDS));
	refreshWindowListSnapshot();
	if ((await openWindowsForTargeting()).some((window) => window.id === windowId)) {
		return false;
	}
	return windowOnHiddenSpace(windowId) === true;
}
/** An app started this recently is still launching: its first window gets the full wait above. */
const WINDOW_APPEAR_LAUNCH_MILLISECONDS = 15_000;
/** The wait for a window of an app that has been running a while (a command it was sent may be opening one). */
const SETTLED_APP_WINDOW_WAIT_MILLISECONDS = 600;
/** kCGNullWindowID: the window id of an observation of an app that has no window. */
const NO_WINDOW_ID = 0;
const NO_WINDOW_BOUNDS = { x: 0, y: 0, width: 0, height: 0 };
const WINDOWLESS_INPUT_DETAIL =
	"the app had no window when observed, so only menu commands (invoke_menu, a script's menu()) can use this observation; open a window, then observe again";

/** Whether `pid` started less than `milliseconds` ago; an unknown start counts as recent (the longer wait). */
function startedWithin(pid: number, milliseconds: number): boolean {
	const started = processStartTime(pid);
	if (started === undefined) return true;
	return Date.now() - Number(started) * 1000 < milliseconds;
}
const SPACE_SLIDE_POLL_MILLISECONDS = 50;
const SPACE_SLIDE_WAIT_MILLISECONDS = 1_000;
/** How long an Edit command waits for the focused field of an app just told it is active: 10 x 30 ms. */
const EDIT_FOCUS_POLLS = 10;
const EDIT_FOCUS_POLL_MILLISECONDS = 30;
/** The Command chord of each Edit command, which names the app's own item for it (Finder's "Copy 2 Items"). */
const EDIT_COMMAND_KEYS: Readonly<Record<EditCommand, string>> = { Copy: "c", Cut: "x", Paste: "v", "Select All": "a" };
const PASTEBOARD_TEXT: TextClipboard = {
	read: () => readClipboard().text,
	write: (text) => writeClipboard({ type: "text", text }),
};
const KEYBOARD_FENCE_CLOCK: KeyboardFenceClock = {
	now: () => performance.now(),
	sleep: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
};
/** The element a walk of one part of a window starts from, in that walk's own numbering. */
const SUBTREE_ROOT = 0;
/** Interval between accessibility-tree polls while waiting for the UI to settle. */
const UI_SETTLE_POLL_MILLISECONDS = 40;
/** How long, and how often, a surface's window is walked again until its page is in the tree (see awaitSurfacePage). */
const SURFACE_PAGE_WAIT_MILLISECONDS = 1_500;
const SURFACE_PAGE_POLL_MILLISECONDS = 75;
/** How long accessibility must stay silent before the event-driven settle call returns. */
const AX_SETTLE_QUIET_MILLISECONDS = 60;
/** How often, and how many times, a scrolled-into-view element's frame is re-read until it holds still. */
const SCROLL_SETTLE_POLL_MILLISECONDS = 25;
/**
 * How long the border an observation alone drew stays up. A read the agent acts on within this time hands the border to
 * the task's input, which holds it between steps (see task-hold.ts); a read nothing follows releases it after this,
 * instead of after the whole task hold. Back-to-back calls of one flow land well inside it, so the border does not
 * blink between them.
 */
export const OBSERVATION_FRAME_GRACE_MILLISECONDS = 5_000;
const SCROLL_SETTLE_MAX_POLLS = 12;
/** Element budget for settle polls: enough to see the visible tree change, far cheaper to walk. */
const SETTLE_SIGNATURE_MAX_ELEMENTS = 250;

export interface MacOSHostComputerOptions {
	display?: number;
	defaultTargetPid?: number;
	overlay?: PointerOverlay;
	/** Omit to use OPENCUA_CURSOR_MOTION; null keeps the original native glide. */
	readonly cursorMotion?: CursorMotionConfig | null | undefined;
	appApproval?: AppApprovalStore;
	urlBlocklist?: readonly string[];
	/**
	 * "background" (the default): input reaches the target app per process (SLEventPostToPid) without changing the
	 * frontmost app, raising windows or moving the pointer. "attended" is the opt-in direct mode: the target app is
	 * activated and raised, and input goes through the global HID tap under the real, moving pointer.
	 */
	delivery?: InputDelivery;
	/** Reports whether the Mac is locked. Defaults to the console session's lock flag. */
	isLocked?: () => boolean;
	/** Keeps the Mac from idle sleep while a task runs; an IOKit PreventUserIdleSystemSleep assertion by default. */
	displaySleep?: DisplaySleepAssertion;
	/**
	 * Who holds each window across opencua processes (see WindowClaims). A window another session holds is read without
	 * being marked: its border is drawn by the session that holds it, in that session's color only.
	 */
	windowClaims?: Pick<WindowClaims, "holderOf">;
	/**
	 * Answer with element ids that stay with their element across reads of a window (see StableElementIds), for a
	 * process that holds a session: an id from an earlier read still names its element, and one whose element is gone or
	 * relabelled is refused. Off (the default), an id is the element's position in the latest walk, which a later process
	 * can find again: what a one-shot CLI command needs.
	 */
	stableElementIds?: boolean;
}

export class MacOSHostComputer implements ComputerInterface {
	readonly capabilities: ComputerInterface["capabilities"] = Object.freeze({
		supportsScreenshot: true,
		supportsInput: true,
		supportsAccessibility: true,
		supportsClipboard: true,
	});

	private readonly input: MacOSInputController;
	private readonly inputLock = new InputLock();
	private readonly clipboard = new ClipboardOwnership(pasteboardChangeCount);
	private readonly unansweredAccessibility = new UnansweredAccessibility();
	private readonly lastViewportByPid = new Map<number, ScreenshotViewport>();
	private readonly viewportByWindow = new Map<string, ScreenshotViewport>();
	private readonly pendingWrites = new PendingWrites(watchAxEvents, KEYBOARD_FENCE_CLOCK);
	/** Each app's latest tree, per cursor where cursors have lanes, like the element ids it describes. */
	private readonly lastAxTreeByPid = new CursorKeyedObservations<{
		readonly elements: AXTreeElement[];
		readonly truncated: boolean;
		readonly walkKey: string;
		readonly walkScopeKey?: string;
	}>(hasCursorLanes);
	/** What each app's latest walk showed, a probe's included: the ids a read of one part is chosen by are its ids. */
	/** Windows a page was waited for in (see lateWindowTree). */
	private readonly awaitedWindows = new Set<number>();
	private readonly textReader = new TextReader();
	/** Windows whose last image showed no page accessibility did not tell of; for reads that take no image of their own. */
	private readonly checkedWindows = new Set<number>();
	private readonly latestElementsByPid = new CursorKeyedObservations<readonly AXTreeElement[]>(hasCursorLanes);
	/** The element whose edit the latest value write to each app began, until it is asked for (see takeBegunEdit). */
	private readonly begunEdits = new CursorKeyedObservations<number>(hasCursorLanes);
	/** The keys the latest value write to each app left to be typed, until they are asked for (see takeValueKeys). */
	private readonly valueKeys = new CursorKeyedObservations<string>(hasCursorLanes);
	private readonly observedAxPids = new Set<number>();
	private windowStates?: WindowStateController;
	private readonly appApproval: AppApprovalStore | undefined;
	readonly delivery: InputDelivery;
	private readonly urlBlocklist: readonly string[];
	private readonly overlay: PointerOverlay;
	private readonly displayId: number | undefined;
	private readonly highlightedApps = new Set<number>();
	/** Apps whose window an observation marked, unmarked when the task ends. */
	private readonly framedPids = new Set<number>();
	/** The pending release of each border an observation alone drew (see OBSERVATION_FRAME_GRACE_MILLISECONDS). */
	private readonly observationFrameReleases = new Map<number, ReturnType<typeof setTimeout>>();
	private readonly inputObservations = new CursorKeyedObservations<InputObservation>(hasCursorLanes);
	/** The ids elements are observed under, when they outlive a walk (see MacOSHostComputerOptions.stableElementIds). */
	private readonly elementIds: ObservedElementIds | undefined;
	private observationGeneration = 0;
	private readonly isLocked: () => boolean;
	private readonly heldWindows: Pick<WindowClaims, "holderOf"> | undefined;

	constructor(options: MacOSHostComputerOptions = {}) {
		if (options.delivery === "attended") setAttendedHostDelivery(true);
		this.appApproval = options.appApproval;
		this.heldWindows = options.windowClaims;
		this.elementIds = options.stableElementIds === true ? new ObservedElementIds(hasCursorLanes) : undefined;
		this.delivery = options.delivery ?? "background";
		this.urlBlocklist = options.urlBlocklist ?? [];
		const cursorMotion =
			options.cursorMotion !== undefined ? parseCursorMotion(options.cursorMotion) : cursorMotionFromEnvironment();
		const cursorTravelEnabled = cursorMotion !== undefined;
		// The agent's drawn cursor is on by default (OPENCUA_CURSOR=off hides it); it shows where each action lands.
		this.overlay =
			options.overlay ??
			(this.delivery === "background" && !cursorBackgroundCuesEnabled()
				? NOOP_POINTER_OVERLAY
				: agentCursorEnabled()
					? createCursorOverlay(undefined, options.cursorMotion)
					: NOOP_POINTER_OVERLAY);
		this.isLocked = options.isLocked ?? isScreenLocked;
		this.input = new MacOSInputController(
			options.defaultTargetPid,
			this.overlay,
			this.isLocked,
			options.displaySleep ?? createDisplaySleepAssertion(),
			this.delivery,
			// Background activation (no raise, front app unchanged) follows OPENCUA_BACKGROUND_ACTIVATION; on by default.
			undefined,
			cursorTravelEnabled,
		);
		this.displayId = options.display;
	}

	setTarget(pid?: number): void {
		this.input.setTarget(pid);
	}

	async rememberTargetWindow(pid: number): Promise<void> {
		await this.input.rememberTargetWindow(pid);
	}

	keepInputTurns(): InputTurnKeeper {
		return this.input.keepAppTurns();
	}

	/** Every window drawn now, front to back, with the app in front (see raisedOverPerson). */
	screenStack(): ScreenStack | undefined {
		return readScreenStack();
	}

	/** Whether an action on `pid` took a path that can bring a window over the person's app, as they were away. */
	takeUserAway(pid: number): boolean {
		return this.input.takeUserAway(pid);
	}

	/** The task ended: release what it held (apps told active, window marks, the idle-sleep hold). */
	endTask(): void {
		this.windowStates?.clear();
		this.pendingWrites.clear();
		this.input.endTask();
		this.cancelObservationFrameReleases();
		for (const pid of this.framedPids) {
			this.overlay.hide(pid);
		}
		this.framedPids.clear();
		this.highlightedApps.clear();
	}

	/**
	 * A border an observation drew belongs to that read, not to a task. Unless input of the task marks the window within
	 * the grace (the input controller then holds the border between steps), it is taken down, with whatever else of this
	 * app the overlay shows.
	 */
	private releaseObservationFrameLater(pid: number): void {
		clearTimeout(this.observationFrameReleases.get(pid));
		const release = setTimeout(() => {
			this.observationFrameReleases.delete(pid);
			if (this.input.holdsMark(pid)) return;
			this.framedPids.delete(pid);
			this.overlay.hide(pid);
		}, OBSERVATION_FRAME_GRACE_MILLISECONDS);
		release.unref?.();
		this.observationFrameReleases.set(pid, release);
	}

	private cancelObservationFrameReleases(): void {
		for (const release of this.observationFrameReleases.values()) clearTimeout(release);
		this.observationFrameReleases.clear();
	}

	/**
	 * Outline the part of an app's window the agent reads or acts in (global logical points), inside the border this
	 * session draws on that window. A window this session does not mark (held by another session, cues off, a window it
	 * never read) gets none, so the outline never outlives or strays from its border.
	 */
	showReadingRegion(targetPid: number, frame: Rect): void {
		if (this.overlay.region === undefined) return;
		if (!this.framedPids.has(targetPid) && !this.input.holdsMark(targetPid)) return;
		const window = this.lastViewportByPid.get(targetPid)?.windowBounds;
		const region = window === undefined ? frame : intersectRect(frame, window);
		if (region === undefined || !(region.width > 0 && region.height > 0)) return;
		this.overlay.region(region, targetPid);
	}

	async screenshot(options?: ScreenshotOptions): Promise<ScreenshotResult> {
		return this.captureScreenshot(options);
	}

	private async captureScreenshot(options?: ScreenshotOptions, windowId?: number): Promise<ScreenshotResult> {
		assertScreenCaptureAllowed();
		return await this.captureAllowedScreenshot(options, windowId);
	}

	/** The capture behind captureScreenshot, for callers that have just checked Screen Recording themselves. */
	private async captureAllowedScreenshot(options?: ScreenshotOptions, windowId?: number): Promise<ScreenshotResult> {
		const size = options?.targetSize ?? (await this.getScreenSize());
		if (options?.region !== undefined) {
			if (windowId !== undefined) {
				throw new Error("region capture cannot be combined with a window target; capture the window instead");
			}
			const region = captureDisplayRegionImage(
				this.displayId ?? getMainDisplayId(),
				options.region,
				size.width,
				size.height,
				options.format ?? "png",
				options.quality ?? SCREENSHOT_QUALITY,
			);
			return {
				data: region.data,
				mimeType: sniffImageMimeType(region.data),
				width: region.width,
				height: region.height,
			};
		}
		const data = await captureMacOSScreenshot(
			size,
			windowId,
			options?.format ?? "png",
			options?.quality ?? SCREENSHOT_QUALITY,
			this.displayId,
		);
		const dimensions = parseImageDimensions(data);
		return {
			data,
			mimeType: sniffImageMimeType(data),
			width: dimensions.width,
			height: dimensions.height,
		};
	}

	async move(position: Point): Promise<void> {
		await this.pointerBurst(() => this.input.move(position));
	}

	async click(position: Point, options?: PointerOptions): Promise<void> {
		await this.pointerBurst(() => this.input.click(position, "left", options?.modifiers), options?.modifiers);
	}

	async rightClick(position: Point, options?: PointerOptions): Promise<void> {
		await this.sendInput(() => this.input.click(position, "right", options?.modifiers));
	}

	async middleClick(position: Point, options?: PointerOptions): Promise<void> {
		await this.sendInput(() => this.input.click(position, "middle", options?.modifiers));
	}

	async doubleClick(position: Point, options?: PointerOptions): Promise<void> {
		await this.pointerBurst(() => this.input.doubleClick(position, options?.modifiers), options?.modifiers);
	}

	/** A password goes from the person to macOS: no agent text or key reaches a window that asks for one. */
	private refusePasswordPrompt(pid: number | undefined): void {
		if (pid === undefined || !isPasswordPromptHost(this.inputObservations.get(pid)?.bundleId)) return;
		throw new ToolFailure("This window asks for a password, which only the person at the Mac enters.", {
			code: "PASSWORD_PROMPT",
			delivery: "not_sent",
			retry: "never",
			hint: "Nothing was sent. Tell the person which app asks and what for (read the window's text) and let them enter it, or press Cancel.",
		});
	}

	async type(text: string): Promise<void> {
		this.refusePasswordPrompt(this.input.currentTargetPid);
		// A lone slash or tilde in a Save panel's name field opens Go to Folder; a path typed there is saved as one name.
		const pid = this.input.currentTargetPid;
		if (pid !== undefined && text !== "/" && text !== "~" && isPathLike(text) && savePanelNameFieldFocused(pid)) {
			throw savePanelPathRefused("type_text", text);
		}
		await this.emptySaveNameForGoToFolder(pid, text);
		await this.sendInput(() => this.input.typeText(text));
	}

	/**
	 * A lone slash opens Go to Folder from a Save panel's name field only while that field is empty: after a name it
	 * joins the name ("bench-sentence/" was read back in recorded runs, and no sheet opened). So the name is emptied
	 * before the slash goes out, and the slash does what it is sent for; the name is given again once the folder is
	 * chosen, which is the order the refusal of a path names. A tilde is left alone: a file name can hold one.
	 */
	private async emptySaveNameForGoToFolder(pid: number | undefined, text: string): Promise<void> {
		if (pid === undefined || text !== "/") return;
		if (emptyFocusedSavePanelName(pid, this.inputWindowId(pid))) {
			this.pendingWrites.note(pid);
			await this.pendingWrites.settle(pid);
		}
	}

	async key(key: string, options?: KeyOptions): Promise<void> {
		this.refusePasswordPrompt(this.input.currentTargetPid);
		const modifiers = options?.modifiers ?? [];
		await this.clipboard.guard(clipboardUseOfChord(key, modifiers), [...modifiers, key].join("+"), () =>
			this.pressChord(key, options),
		);
	}

	/** Whether the clipboard has held a write of this session's: a paste before any is of the person's or another agent's. */
	clipboardWrittenBySession(): boolean {
		return this.clipboard.wroteClipboard;
	}

	writeClipboard(input: ClipboardWriteInput): ClipboardWriteResult {
		return this.clipboard.noteWrite(() => writeClipboard(input));
	}

	readClipboard(options?: { readonly includeImage?: boolean }): ClipboardReadResult {
		return readClipboard(undefined, options);
	}

	/** The pasteboard's change count: it moves whenever anything is written to the clipboard, by any app. */
	clipboardChangeCount(): number {
		return pasteboardChangeCount();
	}

	private async pressChord(key: string, options: KeyOptions | undefined): Promise<void> {
		const pid = this.input.currentTargetPid;
		await this.pendingWrites.settle(pid);
		const modifiers = options?.modifiers ?? [];
		if (this.delivery === "background" && pid !== undefined && commandChordMask(modifiers) !== undefined) {
			await this.assertBackgroundFinderCommand(pid, { key, modifiers });
			const edit = editCommandForChord(key, modifiers);
			if (edit !== undefined) {
				const bound = await this.boundWindowEdit(pid, edit);
				if (bound === "list-selection") {
					await this.pressWindowMenu(pid, this.editItemPath(pid, edit, ["Edit", edit]), {}, undefined);
					return;
				}
				if (bound !== undefined) {
					return;
				}
			}
			// Aimed at the observed window, whose app is told it is active only while this chord is carried out (and
			// not at all for a sheet, a dialog or a file panel: see MacOSInputController.withKeyboardTarget).
			await this.input.withKeyboardTarget(
				() => this.pressBackgroundChord(pid, key, options),
				keyPressIntent(key, modifiers),
			);
			return;
		}
		if (modifiers.length === 0) {
			await this.emptySaveNameForGoToFolder(pid, key);
		}
		await this.input.pressKey(key, options);
	}

	/** A Command chord for an app behind the person's, with keyboard input aimed at the observed window. */
	private async pressBackgroundChord(pid: number, key: string, options: KeyOptions | undefined): Promise<void> {
		const modifiers = options?.modifiers ?? [];
		// A file panel owns its shortcuts. Looking up the app menu first turns
		// Go to Folder into commands such as Keynote's disabled Find Previous. A panel the call observed takes them as keys
		// even while the app names no key window: the keys make it key first, or are refused.
		const observed = this.editWindowId(pid);
		if (filePanelFocused(pid) || (observed !== undefined && isFilePanelWindow(pid, observed))) {
			await this.input.pressKey(key, options);
			return;
		}
		// Select All in a native text field is done on the field itself, which has taken effect when
		// this returns: text typed next always replaces the selection instead of racing a posted key.
		if (commandChordMask(modifiers) === 0 && key.toLowerCase() === "a" && this.selectAllInTextField(pid)) {
			return;
		}
		const item = findMenuKeyEquivalent(pid, key, modifiers);
		const plan = planBackgroundKeyEquivalent({
			frontmost: isPersonsFrontApp(pid),
			key,
			modifiers,
			item,
		});
		const chord = { key, modifiers };
		if (plan.kind === "keys" && item !== undefined) {
			// The chord runs a menu command as posted keys: that command acts on the main window.
			await this.ensureCommandWindowMain(pid);
		}
		if (plan.kind === "refuse" && item !== undefined) {
			await this.pressKeyEquivalent(pid, chord, item.path, plan.message);
			this.input.noteKeyboardInput(pid);
			return;
		}
		if (await this.runBackgroundKeyPlan(pid, plan, chord)) {
			if (plan.kind === "menu") {
				this.input.noteKeyboardInput(pid);
			}
			return;
		}
		await this.input.pressKey(key, options);
	}

	/** Open `url` in the running app `targetPid` belongs to, in the background; see {@link openUrlInApp}. */
	async openUrl(targetPid: number, url: string): Promise<OpenUrlReport> {
		const app = await findRunningApp(targetPid);
		if (app === undefined) {
			throw appNotRunning(`No running app matched pid ${targetPid}`);
		}
		return await openUrlInApp(app, url, {
			blocklist: this.urlBlocklist,
			...(this.delivery === "background" ? { typingPause: () => waitForTypingPause() } : {}),
		});
	}

	/** Throws when `url` is not an absolute URL or this host's blocklist covers it; opens nothing. */
	assertUrlAllowed(url: string): void {
		openableUrl(url, this.urlBlocklist);
	}

	/**
	 * Invoke a menu path. Edit > Select All, Copy, Cut and Paste are done on the focused native text
	 * field through accessibility: AppKit validates those items only while their menu is shown, so
	 * their AXEnabled flag says "disabled" even when the command would run, and pressing the item in a
	 * background app does nothing. Every other path is pressed as a menu item, for the window the app
	 * was last observed in: a menu command acts on the app's key window, and an app in the background is
	 * told it is active when that is what keeps the command disabled (see invokeWindowMenu).
	 */
	async invokeMenu(
		targetPid: number,
		path: readonly string[],
		options: InvokeMenuOptions = {},
	): Promise<InvokeMenuResult> {
		const normalized = normalizeMenuPath(path);
		const use = clipboardUseOfMenuPath(normalized);
		await this.pendingWrites.settle(targetPid);
		return await this.clipboard.guard(use, normalized.join(" > "), () =>
			use === "write"
				? this.copyingFrom(targetPid, () => this.runMenuCommand(targetPid, normalized, options))
				: this.runMenuCommand(targetPid, normalized, options),
		);
	}

	/**
	 * Run a command that writes the clipboard (Copy, Cut) and say whose selection it copied (see InvokeMenuResult.copied):
	 * what the window it is for had selected is read before it runs, and the clipboard after.
	 */
	private async copyingFrom(pid: number, run: () => Promise<InvokeMenuResult>): Promise<InvokeMenuResult> {
		const selection = await this.editSelection(pid);
		const before = pasteboardChangeCount();
		const result = await run();
		// Finder writes the pasteboard a moment after its Copy answered (read live): the write is waited for, bounded.
		for (let poll = 0; poll < COPY_SETTLE_POLLS && pasteboardChangeCount() === before; poll += 1) {
			await new Promise((resolve) => setTimeout(resolve, COPY_SETTLE_POLL_MILLISECONDS));
		}
		if (selection === undefined || pasteboardChangeCount() === before) {
			return result;
		}
		return { ...result, copied: holdsSelection(readClipboard(), selection) ? "bound_window" : "other_window" };
	}

	/**
	 * What the window this call's Edit command is for has selected: the items of its focused list (Finder's files), else
	 * the selected text of the field the command copies from (the focused one while the window holds the keys, else the
	 * window's own). Undefined when no window is bound or nothing there reads as selected.
	 */
	private async editSelection(pid: number): Promise<WindowSelection | undefined> {
		const windowId = this.editWindowId(pid);
		if (windowId === undefined) {
			return undefined;
		}
		const items = selectedListItemNames(pid, windowId);
		if (items !== undefined) {
			return items.length === 0 ? undefined : { items };
		}
		const text = (await this.keysNotForEditWindow(pid))
			? withWindowTextField(pid, windowId, (field) => field.selectedText())
			: selectedTextOfFocusedElement(pid);
		return text === undefined || text.length === 0 ? undefined : { text };
	}

	private async runMenuCommand(
		targetPid: number,
		normalized: readonly string[],
		options: InvokeMenuOptions,
	): Promise<InvokeMenuResult> {
		await this.assertBackgroundFinderCommand(targetPid, { path: normalized });
		// An app-level observation is bound to no window, so a command that acts on the key window would act on whichever
		// window that is (the person's, another agent's): only a command the app runs for itself goes out on it.
		if (
			this.inputObservations.get(targetPid)?.windowless === true &&
			focusedWindowIdsForObservationPid(targetPid).focusedWindowId !== undefined &&
			!menuCommandIsWindowIndependent(targetPid, normalized)
		) {
			throw new Error(
				`${normalized.join(" > ")} acts on the app's key window, and this observation is app-level, bound to no window; nothing was pressed. Observe the window it is for (get_app_state with window_id) and invoke it with that token.`,
			);
		}
		const edit = editCommandForMenuPath(normalized);
		if (edit !== undefined) {
			const bound = await this.boundWindowEdit(targetPid, edit);
			if (bound === "list-selection") {
				const item = this.editItemPath(targetPid, edit, normalized);
				return await this.pressWindowMenu(targetPid, item, options, undefined);
			}
			if (bound !== undefined) {
				return { resolvedPath: normalized, action: "accessibility", edit: bound };
			}
		}
		const command = normalized.length === 2 && normalized[0] === "Edit" ? normalized[1] : undefined;
		if (command !== undefined) {
			const done = await this.editCommandOnTextField(targetPid, command);
			if (done) {
				this.input.showKeyboard(command);
				return { resolvedPath: normalized, action: "accessibility" };
			}
		}
		return await this.pressWindowMenu(targetPid, normalized, options, command);
	}

	/** The app's own item for an Edit command, the one its Command chord names; `fallback` when the app has none. */
	private editItemPath(pid: number, edit: EditCommand, fallback: readonly string[]): readonly string[] {
		return findMenuKeyEquivalent(pid, EDIT_COMMAND_KEYS[edit], ["cmd"])?.path ?? fallback;
	}

	/**
	 * Press `normalized` as a menu item for the window the app was last observed in. `command` is the Edit command whose
	 * text-field route is tried again once a background app is told it is active; undefined presses the item only.
	 */
	private async pressWindowMenu(
		targetPid: number,
		normalized: readonly string[],
		options: InvokeMenuOptions,
		command: string | undefined,
	): Promise<InvokeMenuResult> {
		const window = this.observedWindow(targetPid);
		let result: InvokeMenuResult;
		const chosen = options.index === undefined ? undefined : options;
		// Nothing an earlier call left (a menu the session opened) keeps the app told it is active into this command:
		// what the command opens or closes is ordered as an inactive app's, behind the person's app.
		if (this.delivery === "background") {
			this.input.releaseActivationOf(targetPid);
		}
		// A command the app runs whichever window is key (File > New, its own menu) needs no window made key or main
		// first, so it is pressed for the app; with a window observed, the person's front app is still guarded.
		const appCommand = window !== undefined && menuCommandIsWindowIndependent(targetPid, normalized);
		if (appCommand && window !== undefined && this.delivery === "background") {
			guardAgainstFocusSteal(window);
		}
		if (
			window !== undefined &&
			!appCommand &&
			command === undefined &&
			(await this.closeWithoutActivation(targetPid, normalized, window))
		) {
			result = { resolvedPath: normalized, action: "AXPress" };
		} else if (window === undefined || appCommand) {
			result =
				chosen === undefined
					? await invokeMenu(targetPid, normalized)
					: await invokeMenu(targetPid, normalized, undefined, chosen);
		} else {
			const claim = this.commandClaim(targetPid, window, normalized);
			const runWindowCommand: WindowMenuRunner = async (disabled, run) => {
				// Whether what it shows may come up over the person's app is decided before anything reaches the app.
				this.input.requireAwayToShow(targetPid, window, claim.shows);
				// Made main before the app is told it is active: an accessibility write that makes a window main or key
				// orders it front in an app that believes it is active, over the person's app.
				await this.ensureCommandWindowMain(targetPid, window);
				return await this.input.withWindowCommand(
					targetPid,
					window,
					claim.untold ? () => false : command === undefined ? disabled : () => true,
					async (held) => {
						// An app behind the person's has no key window, so its focused field answers only once it is told
						// it is active; the Edit item itself stays disabled, since AppKit validates it only while shown.
						if (held && command !== undefined && (await this.editCommandOnceFocused(targetPid, command))) {
							this.input.showKeyboard(command);
							return { resolvedPath: normalized, action: "accessibility" };
						}
						return await run(held, () => this.requireAwayToOpenPanel(targetPid, window, normalized));
					},
					claim.shows,
				);
			};
			try {
				result =
					chosen === undefined
						? await invokeWindowMenu(targetPid, normalized, runWindowCommand)
						: await invokeWindowMenu(targetPid, normalized, runWindowCommand, undefined, chosen);
			} catch (error) {
				throw error instanceof Error && error.message.includes("is disabled")
					? this.disabledCommandRefusal(targetPid, window, claim.untold, error)
					: error;
			}
		}
		this.input.noteKeyboardInput(targetPid);
		return result;
	}

	/**
	 * What a window command shows over the person's front app while its app is told it is active (see
	 * windowCommandShows): Finder's File > Rename and New Folder keep it told so while their inline name editor stays
	 * open, and a command that shows anything runs that way only while the person is away (see
	 * MacOSInputController.withWindowCommand). Background delivery is the one that tells an app behind theirs so.
	 */
	private commandShows(pid: number, path: readonly string[]): "command" | "window" | "editor" | "panel" {
		return this.delivery === "background"
			? windowCommandShows(pid, path, this.inputObservations.get(pid)?.bundleId)
			: "command";
	}

	/**
	 * How a window command for `window` goes out: what it shows over the person's front app while its app is told it is
	 * active (see commandShows), or `untold`, with the app told nothing. A command that opens a sheet or panel is one or
	 * the other. With the person at the Mac it goes out untold, so the sheet opens behind their app, and is pressed only
	 * when its item reads enabled that way (see disabledCommandRefusal). With them away its app is told, and it shows a
	 * window.
	 */
	private commandClaim(
		pid: number,
		window: SkyLightTargetWindow,
		path: readonly string[],
	): { readonly shows: WindowCommandShows; readonly untold: boolean } {
		const shows = this.commandShows(pid, path);
		if (shows !== "panel") {
			return { shows, untold: false };
		}
		const untold = this.input.panelStaysBehind(pid, window);
		return { shows: untold ? "command" : "window", untold };
	}

	/**
	 * Asked with the app held active, right before the press. Told so, the app re-validated its menu, and the title it
	 * shows now can end with an ellipsis where the one read before did not (TextEdit's Save is "Save…" for a document
	 * never saved, whatever its menu last showed for another one). The press would then open a sheet over the person's
	 * front app, so the command is refused as one that shows a window while they are at the Mac, with nothing pressed.
	 */
	private requireAwayToOpenPanel(pid: number, window: SkyLightTargetWindow, path: readonly string[]): void {
		if (this.commandShows(pid, path) === "panel") {
			this.input.requireAwayToShow(pid, window, "window");
		}
	}

	private async assertBackgroundFinderCommand(
		pid: number,
		command: {
			readonly key?: string;
			readonly modifiers?: readonly string[];
			readonly path?: readonly string[];
		},
	): Promise<void> {
		if (this.delivery !== "background" || isPersonsFrontApp(pid)) {
			return;
		}
		const chord =
			command.key?.toLowerCase() === "g" &&
			commandChordMask(command.modifiers ?? []) === commandChordMask(["shift", "cmd"]);
		if (!chord && command.path === undefined) {
			return;
		}
		const bundleId = this.inputObservations.get(pid)?.bundleId ?? (await findRunningApp(pid))?.bundleId;
		if (bundleId !== "com.apple.finder") {
			return;
		}
		const path = command.path;
		if (!chord && path !== undefined) {
			const equivalent = findMenuKeyEquivalent(pid, "g", ["shift", "cmd"])?.path;
			const matched =
				equivalent?.length === path.length && equivalent.every((segment, index) => segment === path[index]);
			const named =
				path.length === 2 && path[0] === "Go" && (path[1] === "Go to Folder…" || path[1] === "Go to Folder...");
			if (!matched && !named) {
				return;
			}
		}
		throw new Error(
			"Background command refused: Finder Go to Folder activates Finder and changes the person's front app. No key or menu action was sent. Call ask_user if the person needs to perform this command.",
		);
	}

	/**
	 * A window's own close (File > Close, its chord) run in the background by pressing the window's close button with its
	 * app told it is not active (see closeWindowByButton): an app that believes it is active makes its next window key
	 * and orders it front when one closes, over the person's app. False when `path` is no such close or the button could
	 * not be pressed; the command then runs as a menu command.
	 *
	 * The press returns while the window is still fading out (Finder's Info window), and the read after the command
	 * would find it open and report no close: the command returns once the window has left the screen, unless the app
	 * answers with a sheet or dialog about the close (unsaved changes), bounded by WINDOW_CLOSE_WAIT_MILLISECONDS.
	 */
	private async closeWithoutActivation(
		pid: number,
		path: readonly string[],
		window: SkyLightTargetWindow,
	): Promise<boolean> {
		if (this.delivery !== "background" || !menuCommandClosesWindow(pid, path)) {
			return false;
		}
		this.input.releaseActivationOf(pid);
		guardAgainstFocusSteal(window);
		if (!closeWindowByButton(pid, window.id)) {
			return false;
		}
		const deadline = Date.now() + WINDOW_CLOSE_WAIT_MILLISECONDS;
		while (
			currentOnscreenWindowIds()?.includes(window.id) === true &&
			!focusedWindowIsModal(pid) &&
			Date.now() < deadline
		) {
			await new Promise((resolve) => setTimeout(resolve, WINDOW_CLOSE_POLL_MILLISECONDS));
		}
		return true;
	}

	/**
	 * Make the observed window its app's main window before a menu command or its shortcut runs, since macOS runs those
	 * on the main window (see ensureMainWindow). The person's own front app keeps its main window: there the command is
	 * refused instead while another window is main.
	 */
	private async ensureCommandWindowMain(pid: number, window = this.observedWindow(pid)): Promise<void> {
		if (window === undefined) {
			return;
		}
		const mayChange = this.delivery !== "background" || !isPersonsFrontApp(pid);
		if ((await ensureMainWindow(pid, window.id, mayChange)) && this.delivery === "background") {
			guardAgainstFocusSteal(window);
		}
	}

	/**
	 * An Edit command for the window this call is bound to while the app's keys are not that window's (another window is
	 * key, often another agent's, or an inline editor over another window holds them while the app names no key window):
	 * AppKit would send the menu item and its chord there, so it runs on the bound window's own text field through
	 * accessibility (see window-edit.ts), with no activation, raise or key. Undefined when no window is bound or the bound
	 * one takes the keys itself: the usual path runs then. "list-selection" when the bound window's focus is a list of
	 * items (Finder's files): the command is the app's own there, so its real menu item is pressed for that window, made
	 * key first. Refused, with nothing sent, when the bound window has no single native text field to run it on.
	 */
	private async boundWindowEdit(
		pid: number,
		command: EditCommand,
	): Promise<WindowEditReport | "list-selection" | undefined> {
		if (!(await this.keysNotForEditWindow(pid))) {
			return undefined;
		}
		const windowId = this.editWindowId(pid);
		if (windowId === undefined) {
			return undefined;
		}
		if (windowFocusIsListSelection(pid, windowId)) {
			return "list-selection";
		}
		const report = withWindowTextField(pid, windowId, (field) =>
			runWindowEditCommand(command, windowId, field, PASTEBOARD_TEXT),
		);
		if (report === undefined) {
			const holder = keyFocusElsewhere(pid, windowId)?.windowId;
			const keyWindow = holder === undefined ? "another window or editor holds its keys" : `window ${holder} is`;
			throw new ToolFailure(
				`Edit > ${command} refused: window ${windowId} is not the app's key window (${keyWindow}), and it has no single native text field to run the command on through accessibility. No key or menu item was sent, since either would reach ${holder === undefined ? "that focus" : `window ${holder}`}. Use select_text or set_value on the field instead.`,
				{
					code: "KEY_FOCUS_NOT_OWNED",
					delivery: "not_sent",
					retry: "safe",
					hint: "Nothing was sent. Use select_text or set_value on the field, or retry once the window is its app's key window.",
					...(holder === undefined ? {} : { evidence: { focus_window_id: holder } }),
				},
			);
		}
		if (command === "Cut" || command === "Paste") {
			this.pendingWrites.note(pid);
		}
		this.input.showKeyboard(command);
		return report;
	}

	/** Keep NO_WINDOW_ID distinct from an unbound call: it cannot authorize clearing a focused Save field. */
	private inputWindowId(pid: number): number | undefined {
		const target = currentInputScope()?.target;
		return target?.pid === pid ? target.windowId : this.inputObservations.get(pid)?.windowId;
	}

	/**
	 * The window an Edit command of this call is meant for in background delivery: the window its input scope is bound to,
	 * else the app's observed one; undefined when neither names a window.
	 */
	private editWindowId(pid: number): number | undefined {
		const windowId = this.inputWindowId(pid);
		return this.delivery !== "background" || windowId === undefined || windowId === NO_WINDOW_ID
			? undefined
			: windowId;
	}

	/**
	 * Whether the keys of `pid` are provably another window's than the one this call's Edit command is for (see
	 * keysHeldElsewhere), and not an inline editor this controller opened over it (see holdsKeysFor).
	 */
	private async keysNotForEditWindow(pid: number): Promise<boolean> {
		const windowId = this.editWindowId(pid);
		return (
			windowId !== undefined && keysHeldElsewhere(pid, windowId) && !(await this.input.holdsKeysFor(pid, windowId))
		);
	}

	/** The window the latest observation of `pid` is scoped to: where window commands for the app are aimed. */
	private observedWindow(pid: number): SkyLightTargetWindow | undefined {
		const observation = this.inputObservations.get(pid);
		return observation === undefined ? undefined : { id: observation.windowId, bounds: observation.windowBounds };
	}

	/**
	 * Press the menu item a Command chord stands for, in an app behind the person's. macOS validates window
	 * commands against their app being active, and the enabled flags and titles an inactive app reports are
	 * only what it last validated, so the app is told it is active for the observed window and the item the
	 * chord names is pressed once it reads enabled (looked up again by its key, since re-validating can
	 * retitle it). `refusal` (given when the item read disabled) is raised with nothing sent when the app
	 * could not be told so (no observed window to aim at); an item that stays disabled even with the app
	 * told it is active is refused as well.
	 */
	private async pressKeyEquivalent(
		pid: number,
		chord: { readonly key: string; readonly modifiers: readonly string[] },
		path: readonly string[],
		refusal: string | undefined,
	): Promise<void> {
		const window = this.observedWindow(pid);
		// The chord's aim may have told the app it is active (keys for web content need that). The command the chord
		// stands for is told so only when it needs it, so what it opens or closes is ordered behind the person's app.
		this.input.releaseActivationOf(pid);
		if (window !== undefined && (await this.closeWithoutActivation(pid, path, window))) {
			return;
		}
		if (refusal === undefined && menuCommandIsWindowIndependent(pid, path)) {
			// File > New, Open… and the app's own menu run whichever window is key, with no active app needed: the
			// window or panel they open is an inactive app's, ordered behind the person's app.
			if (window !== undefined) {
				guardAgainstFocusSteal(window);
			}
			pressMenuItem(pid, path);
			return;
		}
		// What the command shows is read from the app's menu only when there is a window to aim it at.
		const claim =
			window === undefined ? { shows: "command" as const, untold: false } : this.commandClaim(pid, window, path);
		if (window !== undefined) {
			// Whether what it shows may come up over the person's app is decided before anything reaches the app.
			this.input.requireAwayToShow(pid, window, claim.shows);
		}
		// Made main before the app is told it is active (see pressWindowMenu).
		await this.ensureCommandWindowMain(pid, window);
		let outcome: "pressed" | "not-held" | "still-disabled" = "not-held";
		if (window !== undefined) {
			outcome = await this.input.withWindowCommand(
				pid,
				window,
				() => !claim.untold,
				async (held): Promise<"pressed" | "not-held" | "still-disabled"> => {
					if (!held) {
						return "not-held";
					}
					const enabled = await waitForKeyEquivalentEnabled(pid, chord.key, chord.modifiers);
					if (enabled === undefined) {
						return "still-disabled";
					}
					this.requireAwayToOpenPanel(pid, window, enabled.path);
					pressMenuItem(pid, enabled.path);
					return "pressed";
				},
				claim.shows,
			);
		}
		if (outcome === "not-held") {
			// The app was not told it is active: an item that read enabled is pressed as before, one that read
			// disabled is refused.
			if (refusal !== undefined) {
				throw this.disabledCommandRefusal(pid, window, claim.untold, new Error(refusal));
			}
			pressMenuItem(pid, path);
			return;
		}
		if (outcome === "still-disabled") {
			throw this.namingPanelInTheWay(
				pid,
				window?.id,
				new ToolFailure(
					`${[...chord.modifiers, chord.key].join("+")} would do nothing: ${path.join(" > ")} stays disabled for this window even with the app told it is active, so no key was sent. Use set_value for text, or call ask_user if the person needs to run the command.`,
					{
						code: "COMMAND_DISABLED",
						delivery: "not_sent",
						retry: "safe",
						hint: "Nothing was sent. The command does not apply to this window now; use set_value for text, or call ask_user.",
					},
				),
			);
		}
	}

	/**
	 * What to raise for a window command that read disabled, with nothing pressed. A dialog or panel of the app in the
	 * way is named as the cause first (see namingPanelInTheWay). Else a command sent with its app told nothing (`untold`:
	 * it opens a sheet or panel, and the person is at the Mac) runs only with the app told it is active, which brings its
	 * sheet over their front app: it is refused here as a command that shows a window is (USER_PRESENT_WOULD_RAISE), and
	 * runs once they are away. `refusal` stands when they have left meanwhile: the retry tells the app.
	 */
	private disabledCommandRefusal(
		pid: number,
		window: SkyLightTargetWindow | undefined,
		untold: boolean,
		refusal: Error,
	): Error {
		const named = this.namingPanelInTheWay(pid, window?.id, refusal);
		if (untold && window !== undefined && named === refusal) {
			this.input.requireAwayToShow(pid, window, "window");
		}
		return named;
	}

	/**
	 * A window command read disabled. When the app has a dialog or file panel open as a window of its own (another
	 * session's Open panel), that is named first as the cause: the app being in the background is then not why, and
	 * no advice about the background helps. Nothing was pressed either way, so the failure stays safe to retry.
	 */
	private namingPanelInTheWay(pid: number, windowId: number | undefined, refusal: Error): Error {
		const panel = windowId === undefined ? undefined : describePanelInTheWay(pid, windowId);
		if (panel === undefined) {
			return refusal;
		}
		return new ToolFailure(
			`Command refused: ${panel}. Nothing was sent; retry when it is closed, or call ask_user. (The command read: ${refusal.message})`,
			{
				code: "APP_PANEL_OPEN",
				delivery: "not_sent",
				retry: "safe",
				hint: "Nothing was sent. Another dialog or panel of this app is open; the command applies again once it is closed.",
			},
		);
	}

	/** The Edit command on the focused field, retried (bounded) while an app just told it is active takes focus. */
	private async editCommandOnceFocused(pid: number, command: string): Promise<boolean> {
		for (let poll = 0; poll < EDIT_FOCUS_POLLS; poll += 1) {
			if (await this.editCommandOnTextField(pid, command)) {
				return true;
			}
			await new Promise((resolve) => setTimeout(resolve, EDIT_FOCUS_POLL_MILLISECONDS));
		}
		return false;
	}

	/**
	 * The Edit command on the app's focused native text field. That element is wherever the app's keys go (another agent's
	 * window, or an inline editor over another window while the app names no key window), so for a call meant for a
	 * window it runs only while the keys are that window's (MacOSInputController.holdsKeysFor). True when the command ran
	 * there; false hands it to the menu path, which makes the window key first, or refuses.
	 */
	private async editCommandOnTextField(pid: number, command: string): Promise<boolean> {
		if (await this.keysNotForEditWindow(pid)) {
			return false;
		}
		switch (command) {
			case "Select All":
				return this.selectAllInTextField(pid);
			case "Copy":
			case "Cut": {
				const text = selectedTextOfFocusedElement(pid);
				if (text === undefined || text.length === 0) {
					return false;
				}
				writeClipboard({ type: "text", text });
				if (command === "Cut") {
					if (!replaceSelectionInFocusedTextElement(pid, "")) {
						return false;
					}
					this.pendingWrites.note(pid);
				}
				return true;
			}
			case "Paste": {
				const text = readClipboard().text;
				return text !== undefined && text.length > 0 && (await this.typeIntoFocused(pid, text));
			}
			default:
				return false;
		}
	}

	/**
	 * Select All on the focused native text field, except in a sheet or dialog: a Save panel's name
	 * field lives in another process, and there Cmd+A deliberately selects the name without its
	 * extension, which only the real key does.
	 */
	private selectAllInTextField(pid: number): boolean {
		return !filePanelFocused(pid) && selectAllInFocusedTextElement(pid);
	}

	/** Carries out a Command chord for a background app; false hands the chord back to real key events. */
	private async runBackgroundKeyPlan(
		pid: number,
		plan: BackgroundKeyPlan,
		chord: { readonly key: string; readonly modifiers: readonly string[] },
	): Promise<boolean> {
		switch (plan.kind) {
			case "keys":
				return false;
			case "menu":
				await this.pressKeyEquivalent(pid, chord, plan.path, undefined);
				return true;
			case "select-all":
				if (this.selectAllInTextField(pid)) {
					return true;
				}
				throw new Error(
					"Select All would do nothing: the app is in the background, where Edit > Select All is disabled, and no native text field has focus to select through accessibility. Observe the app and use select_text or set_value on the field instead.",
				);
			case "copy-selection": {
				const text = selectedTextOfFocusedElement(pid);
				if (text === undefined || text.length === 0) {
					throw new Error(
						"Copy would do nothing: the app is in the background, where Edit > Copy is disabled, and no text is selected in a focused native text field to copy through accessibility.",
					);
				}
				writeClipboard({ type: "text", text });
				return true;
			}
			case "paste-text": {
				const text = readClipboard().text;
				// A native field takes the clipboard text at its selection; anything else (a web page) goes
				// back to the key path, which types the clipboard there for a background app.
				return text !== undefined && text.length > 0 && (await this.typeIntoFocused(pid, text));
			}
			case "refuse":
				throw new Error(plan.message);
		}
	}

	async scroll(options: ScrollOptions): Promise<void> {
		await this.sendInput(() => this.input.scroll(options));
	}

	async pinch(options: PinchOptions): Promise<void> {
		await this.sendInput(() => this.input.pinch(options));
	}

	async drag(options: DragOptions): Promise<void> {
		const burst = () => this.input.drag(options);
		await ((options.button ?? "left") === "left"
			? this.pointerBurst(burst, options.modifiers)
			: this.sendInput(burst));
	}

	/**
	 * Pointer input to an owned surface goes to that one process (its socket, or events posted to its pid), never to the
	 * shared event stream, so the cursors of different agents on one surface do not wait for each other's bursts.
	 * Held modifiers are process-wide flagsChanged events, so a burst that holds any stays under the shared lock, and
	 * right and middle clicks, which the surface socket does not carry, never leave it. A text write the surface is still
	 * taking in is waited for on either route.
	 */
	private async pointerBurst<T>(burst: () => Promise<T>, modifiers?: readonly string[]): Promise<T> {
		const pid = this.input.currentTargetPid;
		const ownLane = pid !== undefined && isOwnedSurfacePid(pid) && (modifiers?.length ?? 0) === 0;
		if (!ownLane) return await this.sendInput(burst);
		await this.pendingWrites.settle(pid);
		return await burst();
	}

	private async sendInput<T>(send: () => Promise<T>): Promise<T> {
		await this.pendingWrites.settle(this.input.currentTargetPid);
		return await this.inputLock.run(send);
	}

	async getCursorPosition(): Promise<Point> {
		return this.input.getCursorPosition();
	}

	async getScreenSize(): Promise<{ width: number; height: number }> {
		try {
			return getMainDisplayLogicalSize();
		} catch {
			return await getMacOSLogicalScreenSize();
		}
	}

	watchVerificationChanges(pid: number): ReturnType<typeof watchAxEvents> {
		return watchAxEvents(pid);
	}

	async getAppState(targetPid?: number, options?: AppStateOptions): Promise<AppState> {
		const progress = { reading: false };
		try {
			return await withWindowListSnapshot(() => this.captureAppState(targetPid, options, progress));
		} catch (error) {
			// A read that failed before it reached the app's elements (the window it names does not exist, or is out of
			// reach) replaced nothing: what was observed before still stands, and so does the input it authorizes.
			if (!progress.reading) {
				throw error;
			}
			if (targetPid === undefined) {
				for (const pid of this.inputObservations.pids()) {
					this.invalidateInputObservation(pid);
				}
				this.inputObservations.clear();
			} else {
				this.invalidateInputObservation(targetPid);
			}
			throw error;
		}
	}

	/**
	 * Pick the window an observation is scoped to: an explicitly requested window, otherwise
	 * the app's focused window, otherwise whatever window enumeration reports. The chosen id
	 * travels back on the state so input can be checked against the same window instead of a
	 * fresh guess.
	 */
	private async describeWindowsForPid(
		pid: number,
		windows?: readonly MacOSWindowInfo[],
		everySpace: () => Promise<readonly MacOSWindowInfo[]> = () => appWindowsOnEverySpace(pid),
	): Promise<readonly WindowInventoryEntry[]> {
		try {
			let list = windows ?? (await openWindowsForTargeting());
			if (this.delivery === "background") {
				// Optional broader inventory must not erase windows already proven on this Space.
				list = await everySpace().catch(() => list);
			}
			const entries = visibleWindowsForPid(list, pid).map((window) => ({
				id: window.id,
				title: window.title ?? "",
				bounds: {
					x: Math.round(window.bounds.x),
					y: Math.round(window.bounds.y),
					width: Math.round(window.bounds.width),
					height: Math.round(window.bounds.height),
				},
			}));
			if (!entries.some((entry) => entry.title === "")) {
				return entries;
			}
			// The WindowServer hides titles from a process without Screen Recording; the app names its own windows.
			const titles = appWindowTitles(pid);
			return entries.map((entry) => (entry.title === "" ? { ...entry, title: titles.get(entry.id) ?? "" } : entry));
		} catch {
			return [];
		}
	}

	/**
	 * The app's window that no display shows (on a Space nobody looks at, minimized, or hidden with its app), to observe
	 * where it is. A requested id must name one; otherwise the app's focused window comes first, then one on another
	 * Space (its pixels are live), then any. A window input may not reach (minimized, or its state unknown) is observed
	 * without becoming the input target, so preflight refuses input to it.
	 */
	private async offscreenWindowFor(
		pid: number,
		requestedWindowId: number | undefined,
		windows: readonly MacOSWindowInfo[],
		everySpace: () => Promise<readonly MacOSWindowInfo[]>,
	): Promise<SkyLightTargetWindow | undefined> {
		const listed = await everySpace().catch(() => []);
		const drawnIds = currentOnscreenWindowIds();
		if (requestedWindowId === undefined) {
			const drawn = resolveTargetWindow(listed, pid, drawnIds, undefined, undefined, { requireDrawnEvidence: true });
			if (drawn.kind === "resolved") return this.input.rememberTargetWindow(pid, drawn.window.id, listed);
		}
		const onscreen = new Set(drawnIds ?? []);
		const candidates = visibleWindowsForPid(listed, pid).filter(
			(window) => (window.layer ?? 0) === 0 && !onscreen.has(window.id),
		);
		if (requestedWindowId !== undefined) {
			const exact = candidates.find((window) => window.id === requestedWindowId);
			return exact === undefined ? undefined : toTargetWindow(exact);
		}
		const focused = focusedWindowIdsForObservationPid(pid).focusedWindowId;
		const preferred = candidates.find((window) => window.id === focused);
		const reachable = candidates.filter((window) => offscreenWindowState(pid, window.id).accessible);
		const chosen =
			reachable.find((window) => window.id === focused) ??
			reachable.find((window) => windowOnHiddenSpace(window.id) === true) ??
			reachable[0] ??
			preferred ??
			candidates.find((window) => windowOnHiddenSpace(window.id) === true) ??
			candidates[0];
		if (chosen === undefined) {
			return undefined;
		}
		return (await this.input.rememberTargetWindow(pid, chosen.id, windows, everySpace)) ?? toTargetWindow(chosen);
	}

	private async resolveObservationWindow(
		pid: number,
		requestedWindowId?: number,
		windows?: readonly MacOSWindowInfo[],
		everySpace?: () => Promise<readonly MacOSWindowInfo[]>,
	): Promise<SkyLightTargetWindow | undefined> {
		if (requestedWindowId !== undefined) {
			return await this.input.rememberTargetWindow(pid, requestedWindowId, windows, everySpace);
		}
		const { focusedWindowId, sheetOwnerWindowId } = focusedWindowIdsForObservationPid(pid);
		if (sheetOwnerWindowId !== undefined) {
			const ownerWindow = await this.input.rememberTargetWindow(pid, sheetOwnerWindowId, windows, everySpace);
			if (ownerWindow !== undefined) {
				return ownerWindow;
			}
		}
		if (focusedWindowId !== undefined) {
			const focusedWindow = await this.input.rememberTargetWindow(pid, focusedWindowId, windows, everySpace);
			if (focusedWindow !== undefined) {
				return focusedWindow;
			}
		}
		return await this.input.rememberTargetWindow(pid, undefined, windows, everySpace);
	}

	private async captureAppState(
		targetPid: number | undefined,
		options: AppStateOptions | undefined,
		progress: { reading: boolean },
	): Promise<AppState> {
		// Attended delivery would have to bring the app forward over the lock screen. Background observation reads the
		// app's elements where it is; behind the lock screen a capture returns black frames, so none is taken (see below).
		const locked = this.isLocked();
		if (this.delivery !== "background") assertScreenUnlocked(locked);
		this.input.touchTask();
		const settleMs = options?.settleMs ?? DEFAULT_APP_STATE_SETTLE_MILLISECONDS;
		const app = await resolveObservedApp(targetPid);
		const processStart = processStartTime(app.pid);
		this.assertAppApproved(app);
		// An app-only read is the app's menu bar, bound to none of its windows, so nothing waits for, reads or raises one.
		const appOnly = options?.appOnly === true;
		const requireWindow =
			!appOnly &&
			(options?.requireWindow === true || (this.delivery === "background" && options?.windowId !== undefined));
		await this.assertBrowserUrlAllowed(app, requireWindow);
		let windows = await openWindowsForTargeting();
		// Finding the window and listing the app's windows both look past this Space: one read of the WindowServer serves
		// both, and a later look at the windows (the wait below) reads it again.
		let everySpace = appWindowsOnEverySpaceOnce(app.pid);
		const locate = async () => {
			const target = await this.resolveObservationWindow(app.pid, options?.windowId, windows, everySpace);
			if (target !== undefined || !requireWindow || this.delivery !== "background") return target;
			return this.offscreenWindowFor(app.pid, options?.windowId, windows, everySpace);
		};
		let targetWindow = appOnly ? undefined : await locate();
		if (requireWindow && targetWindow === undefined && this.delivery === "attended") {
			// Attended delivery drives the app like a person: an app whose windows are hidden, behind its own
			// Space or on another display is brought forward, which puts a window on screen for the wait below. As attended
			// input does, the window is raised too: activation alone can leave the person on a covering app's Space.
			activateApplication(app.pid);
			const hiddenWindowId = options?.windowId ?? focusedWindowIdsForObservationPid(app.pid).focusedWindowId;
			if (hiddenWindowId !== undefined) {
				raiseWindowInApp(app.pid, hiddenWindowId);
			}
		}
		// A window that was just opened (open_app, a new document, a reopened app) can take a moment to
		// reach the window server. Wait a bounded time for it instead of failing the first observation.
		// An app that has been running a while and shows no window (Finder with none open) is given only a short wait for
		// a window a command may be opening, so the observation fails fast instead of spending the launch allowance.
		const windowDeadline =
			Date.now() +
			(startedWithin(app.pid, WINDOW_APPEAR_LAUNCH_MILLISECONDS)
				? WINDOW_APPEAR_WAIT_MILLISECONDS
				: SETTLED_APP_WINDOW_WAIT_MILLISECONDS);
		while (requireWindow && targetWindow === undefined && Date.now() < windowDeadline) {
			await new Promise((resolve) => setTimeout(resolve, WINDOW_APPEAR_POLL_MILLISECONDS));
			refreshWindowListSnapshot();
			windows = await openWindowsForTargeting();
			everySpace = appWindowsOnEverySpaceOnce(app.pid);
			targetWindow = await locate();
		}
		// An app with no window at all (launched hidden, or its last window closed) is still an app: its menu bar is
		// app-level, so it is observed without a window and without an image. Only a requested window that is gone fails.
		let windowless = appOnly || (requireWindow && targetWindow === undefined && options?.windowId === undefined);
		if (requireWindow && targetWindow === undefined && !windowless) {
			throw new Error(`No visible target window available for pid ${app.pid}`);
		}
		let offscreen =
			this.delivery === "background" &&
			targetWindow !== undefined &&
			currentOnscreenWindowIds()?.includes(targetWindow.id) !== true
				? offscreenWindowState(app.pid, targetWindow.id)
				: undefined;
		if (
			offscreen?.onHiddenSpace === true &&
			!offscreen.accessible &&
			targetWindow !== undefined &&
			!(await stillOnHiddenSpace(targetWindow.id))
		) {
			offscreen = { ...offscreen, onHiddenSpace: false };
		}
		let windowOffscreen: AppState["windowOffscreen"] =
			offscreen === undefined
				? undefined
				: offscreen.minimized
					? "minimized"
					: offscreen.onHiddenSpace
						? "other-space"
						: appIsHidden(app.pid)
							? "hidden"
							: "offscreen";
		// macOS can keep an inactive app's window on another Space out of accessibility. Nothing is read in its place:
		// the app's root or another of its windows would come back labelled as this window.
		const outOfReach = offscreen?.onHiddenSpace === true && !offscreen.accessible;
		if (
			windowOffscreen === "hidden" &&
			!offscreen?.accessible &&
			targetWindow !== undefined &&
			options?.includeAccessibilityTree !== false &&
			!isAccessibilityWindow(app.pid, targetWindow.id)
		) {
			throw windowNotAccessible({ app: app.name, windowId: targetWindow.id }, "app-hidden");
		}
		const recorded = this.lastViewportByPid.get(app.pid)?.windowBounds;
		if (
			this.delivery === "attended" &&
			targetWindow !== undefined &&
			(recorded === undefined || !sameRect(recorded, targetWindow.bounds))
		) {
			// Attended input switches Spaces, and the bounds read mid-slide are not where the window comes to rest.
			const listed = targetWindow;
			const bounds = await settledWindowBounds(
				async () => (await this.resolveObservationWindow(app.pid, listed.id))?.bounds,
			);
			targetWindow = bounds === undefined ? listed : { ...listed, bounds };
		}
		const windowInventory = await this.describeWindowsForPid(app.pid, windows, everySpace);
		const listedTargetTitle = windowInventory.find((entry) => entry.id === targetWindow?.id)?.title;
		const nativeTargetTitle =
			targetWindow === undefined || (listedTargetTitle !== undefined && listedTargetTitle.length > 0)
				? undefined
				: observedWindowForPid(app.pid, targetWindow.id)?.title;
		const inventoryTitle =
			listedTargetTitle !== undefined && listedTargetTitle.length > 0
				? listedTargetTitle
				: nativeTargetTitle !== undefined && nativeTargetTitle !== null && nativeTargetTitle.length > 0
					? nativeTargetTitle
					: undefined;
		const captureTree = options?.includeAccessibilityTree !== false;
		if (captureTree && targetWindow !== undefined && outOfReach) {
			throw windowNotAccessible({ app: app.name, windowId: targetWindow.id, title: inventoryTitle }, "other-space");
		}
		// Finder's inline name editor is a window of its own over a row of the window it edits: the stacking says which.
		const helperWindowHost = (helperId: number): number | undefined => {
			const helper = windows.find((window) => window.id === helperId);
			return helper === undefined
				? undefined
				: hostOfHelperWindow(app.pid, helper, windows, currentOnscreenWindowIds());
		};
		progress.reading = true;
		this.observedAxPids.add(app.pid);
		const walkOptions = {
			...(options?.maxElements === undefined ? {} : { maxElements: options.maxElements }),
			...(windowless || options?.includeMenuBar !== undefined
				? { includeMenuBar: options?.includeMenuBar ?? true }
				: {}),
			...(appOnly ? { menuBarOnly: true } : {}),
			...(targetWindow === undefined ? {} : { windowId: targetWindow.id, helperWindowHost }),
			...(options?.subtreeOf === undefined ? {} : { subtreeOf: this.walkElementId(app.pid, options.subtreeOf) }),
			...(options?.visibleOnly === true ? { visibleOnly: true } : {}),
			...(options?.probeValueSettable === true ? { probeValueSettable: true } : {}),
		};
		// Scope the screenshot to the target window at its own aspect ratio (capped),
		// so the model sees an undistorted window image and coordinates invert cleanly.
		// Without a target window, fall back to the full display.
		let size =
			options?.screenshotSize ??
			(targetWindow !== undefined ? resolveWindowScreenshotSize(targetWindow.bounds) : await this.getScreenSize());
		const screenshotUnavailable =
			options?.includeScreenshot === false
				? undefined
				: offscreen?.minimized === true
					? ("window-minimized" as const)
					: locked
						? ("screen-locked" as const)
						: screenCaptureAllowed()
							? undefined
							: ("screen-recording-permission" as const);
		const isIphoneMirroring = isIphoneMirroringBundle(app.bundleId);
		let captured = await this.captureSettledObservation({
			pid: app.pid,
			settleMs: isIphoneMirroring ? 0 : settleMs,
			walkOptions: captureTree ? walkOptions : undefined,
			screenshot:
				options?.includeScreenshot === false || screenshotUnavailable !== undefined || windowless
					? undefined
					: { size, window: targetWindow },
		}).catch(async (error: unknown) => {
			// An app that does not answer for its window on another Space is not busy loading: macOS keeps that window from it.
			if (
				targetWindow !== undefined &&
				isAxMessagingTimeout(error) &&
				windowOnHiddenSpace(targetWindow.id) === true &&
				(await stillOnHiddenSpace(targetWindow.id))
			) {
				throw windowNotAccessible(
					{ app: app.name, windowId: targetWindow.id, title: inventoryTitle },
					"other-space",
				);
			}
			// A busy app is most often busy laying out the Open and Save panels it was left with: those are named.
			if (error instanceof ToolFailure && error.code === "APP_BUSY") {
				throw appNotAnswering(app.pid, staleFilePanels(app.pid));
			}
			throw error;
		});
		let { tree } = captured;
		if (tree?.windowUnresolved === true && targetWindow !== undefined) {
			const hiddenSpace =
				windowOnHiddenSpace(targetWindow.id) === true && (await stillOnHiddenSpace(targetWindow.id));
			if (hiddenSpace || options?.windowId !== undefined) {
				throw windowNotAccessible(
					{ app: app.name, windowId: targetWindow.id, title: inventoryTitle },
					hiddenSpace ? "other-space" : "not-in-ax",
				);
			}
			const unresolvedId = targetWindow.id;
			const fallbackWindow = visibleWindowsForPid(windows, app.pid).find(
				(candidate) =>
					candidate.id !== unresolvedId &&
					(candidate.layer ?? 0) === 0 &&
					offscreenWindowState(app.pid, candidate.id).accessible,
			);
			if (fallbackWindow !== undefined) {
				targetWindow = toTargetWindow(fallbackWindow);
				size = options?.screenshotSize ?? resolveWindowScreenshotSize(targetWindow.bounds);
				const fbOffscreen =
					this.delivery === "background" && currentOnscreenWindowIds()?.includes(targetWindow.id) !== true
						? offscreenWindowState(app.pid, targetWindow.id)
						: undefined;
				windowOffscreen =
					fbOffscreen === undefined
						? undefined
						: fbOffscreen.minimized
							? "minimized"
							: fbOffscreen.onHiddenSpace
								? "other-space"
								: appIsHidden(app.pid)
									? "hidden"
									: "offscreen";
				captured = await this.captureSettledObservation({
					pid: app.pid,
					settleMs: isIphoneMirroring ? 0 : settleMs,
					walkOptions: captureTree ? { ...walkOptions, windowId: targetWindow.id } : undefined,
					screenshot:
						options?.includeScreenshot === false || screenshotUnavailable !== undefined
							? undefined
							: { size, window: targetWindow },
				});
				tree = captured.tree;
			} else {
				targetWindow = undefined;
				windowless = true;
				windowOffscreen = undefined;
				captured = await this.captureSettledObservation({
					pid: app.pid,
					settleMs: 0,
					walkOptions: captureTree
						? {
								...(options?.maxElements === undefined ? {} : { maxElements: options.maxElements }),
								includeMenuBar: options?.includeMenuBar ?? true,
								...(options?.subtreeOf === undefined
									? {}
									: { subtreeOf: this.walkElementId(app.pid, options.subtreeOf) }),
								...(options?.visibleOnly === true ? { visibleOnly: true } : {}),
								...(options?.probeValueSettable === true ? { probeValueSettable: true } : {}),
							}
						: undefined,
					screenshot: undefined,
				});
				tree = captured.tree;
			}
		}
		let screenshot = captured.screenshot ?? {
			data: Buffer.alloc(0),
			mimeType: "image/png" as const,
			width: size.width,
			height: size.height,
		};
		// WindowServer can hide titles without Screen Recording while the matched AX window still
		// exposes them. Use that observed title, not an unrelated window from an app-wide fallback.
		const targetWindowTitle = tree?.windowTitle ?? inventoryTitle;
		const displayInventory = onlineDisplayInfo();
		let windowCandidates: readonly WindowInventoryEntry[] | undefined;
		if (windowInventory.length > 1) {
			windowCandidates = windowInventory.map((window) => {
				let title = window.title;
				if (window.id === targetWindow?.id && targetWindowTitle !== undefined) {
					title = targetWindowTitle;
				}
				const overlaps = displayOverlaps(window.bounds, displayInventory);
				return {
					...window,
					title,
					...(overlaps[0] === undefined ? {} : { displayId: overlaps[0].display.id }),
					...(overlaps.length === 0 ? {} : { displayIds: overlaps.map(({ display }) => display.id) }),
				};
			});
		}
		const displays = displayInventory;
		const appInstructions = resolveAppInstructions(app.name, app.bundleId);
		const systemPrompts = currentSystemPrompts();

		let elements = tree?.elements ?? [];
		let overlays = tree?.overlays;
		let windowBounds: ScreenshotViewport["windowBounds"] | undefined;
		if (targetWindow !== undefined) {
			const viewport: ScreenshotViewport = {
				windowBounds: { ...targetWindow.bounds },
				screenshotWidth: screenshot.width,
				screenshotHeight: screenshot.height,
			};
			this.lastViewportByPid.set(app.pid, viewport);
			this.viewportByWindow.set(screenshotViewportKey(app.pid, targetWindow.id), viewport);
			windowBounds = viewport.windowBounds;
			elements = tree === undefined ? [] : remapElementFramesToScreenshot(tree.elements, viewport);
			overlays = overlays?.map((overlay) => ({
				...overlay,
				frame: screenRectToScreenshot(overlay.frame, viewport),
			}));
			if (
				(this.delivery !== "background" || cursorBackgroundCuesEnabled()) &&
				this.heldWindows?.holderOf(targetWindow.id) === undefined
			) {
				// The window stays marked while the agent works in it; an overlay without frames flashes it once.
				if (this.overlay.frame !== undefined) {
					this.framedPids.add(app.pid);
					this.overlay.frame(viewport.windowBounds, app.pid, targetWindow.id);
					this.releaseObservationFrameLater(app.pid);
					// A read of one part of the window (a pane, a list) outlines that part: element 0 of a subtree walk is its root.
					const scope = options?.subtreeOf === undefined ? undefined : tree?.elements.find(({ id }) => id === 0);
					if (scope !== undefined) this.showReadingRegion(app.pid, scope.frame);
				} else if (!this.highlightedApps.has(app.pid)) {
					this.highlightedApps.add(app.pid);
					this.overlay.highlight(viewport.windowBounds, app.pid);
				}
			}
		} else {
			this.lastViewportByPid.delete(app.pid);
			this.forgetWindowViewports(app.pid);
		}
		elements = normalizeAxTree(elements);
		if (this.elementIds !== undefined && tree !== undefined) {
			const observed = this.elementIds.observe(app.pid, targetWindow?.id, elements, {
				complete: !tree.truncated,
				subtreeOf: options?.subtreeOf,
			});
			elements = observed.elements;
			// An overlay whose element the tree does not list has no id to be named by.
			overlays = overlays?.flatMap((overlay) => {
				const elementId = observed.stableId(overlay.elementId);
				return elementId === undefined ? [] : [{ ...overlay, elementId }];
			});
		}
		const previousTree = this.lastAxTreeByPid.get(app.pid);
		const latest = this.latestElementsByPid.get(app.pid);
		elements = markSecretContents(
			elements,
			options?.subtreeOf === undefined
				? undefined
				: { before: latest ?? [], chosen: options.subtreeOf, sameIds: this.elementIds !== undefined },
		);
		if (tree !== undefined) this.latestElementsByPid.set(app.pid, elements);
		const hidden = [
			...secretFrames(elements),
			...(targetWindow === undefined
				? []
				: secretFramesOf(captured.windowTrees ?? [], {
						windowBounds: targetWindow.bounds,
						screenshotWidth: screenshot.width,
						screenshotHeight: screenshot.height,
					})),
		];
		const windowRead = captured.windowTrees?.at(-1) ?? (options?.subtreeOf === undefined ? tree : undefined);
		const checkedWhole =
			isCompleteRead(windowRead) &&
			targetWindow !== undefined &&
			(captured.isChecked ?? this.checkedWindows.has(targetWindow.id));
		if (hidden.length > 0 && screenshot.data.byteLength > 0) {
			try {
				screenshot = { ...screenshot, ...coverScreenshot(screenshot, hidden) };
			} catch (error) {
				screenshot = { ...screenshot, data: Buffer.alloc(0) };
				captured = { ...captured, uncovered: true };
			}
		}
		const ocrText =
			options?.allowOcrFallback !== false &&
			tree?.windowContentUnavailable === true &&
			captured.uncovered !== true &&
			targetWindow !== undefined &&
			!locked &&
			offscreen?.minimized !== true &&
			screenshotUnavailable === undefined
				? await this.readWindowText(app.pid, targetWindow, { covered: screenshot, hidden })
				: undefined;
		// Two walks of one scope that both ended before their element cap walked the same elements: a cheap capped outcome
		// read is comparable with the observation before it.
		const comparable =
			tree !== undefined &&
			previousTree !== undefined &&
			(previousTree.walkKey === tree.walkKey ||
				(tree.walkScopeKey !== undefined &&
					previousTree.walkScopeKey === tree.walkScopeKey &&
					!tree.truncated &&
					!previousTree.truncated));
		const diff = this.elementIds === undefined ? diffAxTreeChanges : diffAxTreeChangesById;
		const axChanges = comparable ? diff(previousTree.elements, elements) : undefined;
		const axChangeSummary = axChanges === undefined ? undefined : summarizeAxTreeChanges(axChanges);
		if (tree !== undefined && options?.probe !== true) {
			this.lastAxTreeByPid.set(app.pid, {
				elements,
				truncated: tree.truncated,
				walkKey: tree.walkKey,
				...(tree.walkScopeKey === undefined ? {} : { walkScopeKey: tree.walkScopeKey }),
			});
		}
		const mirroring = isIphoneMirroring
			? classifyIphoneMirroringState(elements, { hasWindow: targetWindow !== undefined })
			: undefined;
		const contentKind =
			mirroring?.connected === true
				? "image"
				: tree === undefined
					? undefined
					: classifyContentKind(elements, { width: screenshot.width, height: screenshot.height });
		const diffOnly = options?.diffOnly === true && previousTree !== undefined && tree !== undefined;
		const observationKey = currentObservationKey(app.pid);
		// An app-level read names the app's focused dialog too: an Open panel its menu command opened is followed.
		const focus = targetWindow === undefined && !appOnly ? undefined : focusedWindowIdsForObservationPid(app.pid);
		const focusedPanelTitle = windowInventory.find((window) => window.id === focus?.focusedWindowId)?.title;
		// A standalone Open panel can read as a plain (even main) window; it is still a dialog the action opened.
		const dialog =
			focus?.dialog ??
			(focus?.focusedWindowId !== undefined &&
			focus.focusedWindowId !== targetWindow?.id &&
			filePanelFocused(app.pid)
				? { role: "AXWindow", ...(focusedPanelTitle ? { title: focusedPanelTitle } : {}) }
				: undefined);
		const focusedDialog =
			dialog === undefined || focus?.focusedWindowId === undefined
				? undefined
				: {
						windowId: focus.focusedWindowId,
						...dialog,
						...(focus.sheetOwnerWindowId === undefined ? {} : { ownerWindowId: focus.sheetOwnerWindowId }),
					};
		const windowOverlaps = windowBounds === undefined ? [] : displayOverlaps(windowBounds, displays);
		const windowDisplayId = windowOverlaps[0]?.display.id;
		const display = windowOverlaps[0]?.display ?? {
			...resolveDisplayInfo(getMainDisplayId()),
			...displays?.find((candidate) => candidate.isMain === true),
		};
		const spacePlacement = targetWindow === undefined ? undefined : windowSpacePlacement(targetWindow.id);

		const audio = isOwnedSurfacePid(app.pid) ? surfaceAudioState(app.pid) : undefined;
		const state: AppState = {
			app: app.name,
			bundleId: app.bundleId,
			pid: app.pid,
			...(audio === undefined ? {} : { audio }),
			frontmost: app.isActive,
			axAvailable: tree?.axAvailable ?? true,
			...(tree?.axUnavailable === undefined ? {} : { axUnavailable: tree.axUnavailable }),
			elements: diffOnly ? [] : elements,
			...(observationKey === undefined ? {} : { observationKey }),
			...(tree?.truncated === true ? { elementsTruncated: true } : {}),
			...(tree?.timedOut === true ? { readTimedOut: true } : {}),
			...(overlays === undefined ? {} : { overlays }),
			screenshotBase64: screenshot.data.toString("base64"),
			screenshotWidth: screenshot.width,
			screenshotHeight: screenshot.height,
			screenshotMimeType: screenshot.mimeType,
			display,
			...(displays === undefined ? {} : { displays }),
			...(contentKind === undefined ? {} : { contentKind }),
			...(tree === undefined ? { treeSkipped: true } : {}),
			...(axChangeSummary !== undefined ? { axChangeSummary } : {}),
			...(axChanges !== undefined ? { axChanges } : {}),
			...(diffOnly ? { treeOmitted: true } : {}),
			...(appInstructions !== undefined ? { appInstructions } : {}),
			...(mirroring !== undefined ? { mirroring } : {}),
			...(windowBounds !== undefined ? { windowBounds } : {}),
			...(windowDisplayId === undefined ? {} : { windowDisplayId }),
			...(windowOverlaps.length === 0
				? {}
				: { windowDisplayIds: windowOverlaps.map(({ display: overlapped }) => overlapped.id) }),
			...(overlapIsAmbiguous(windowOverlaps) ? { windowDisplayAmbiguous: true } : {}),
			...(targetWindow === undefined
				? {}
				: spacePlacement === undefined
					? { spaceUnknown: true }
					: { space: { ids: spacePlacement.spaceIds, current: spacePlacement.onShownSpace } }),
			...(targetWindow !== undefined ? { windowId: targetWindow.id } : {}),
			...(targetWindowTitle !== undefined ? { windowTitle: targetWindowTitle } : {}),
			...(focusedDialog === undefined ? {} : { focusedDialog }),
			...(windowCandidates !== undefined ? { windowCandidates } : {}),
			...(tree?.windowContentUnavailable === true ? { windowContentUnavailable: true } : {}),
			...(windowOffscreen === undefined ? {} : { windowOffscreen }),
			...(!windowless
				? {}
				: appOnly && windowInventory.length > 0
					? { appOnly: true as const }
					: { windowless: true as const }),
			...(ocrText !== undefined ? { ocrText } : {}),
			...(screenshotUnavailable !== undefined
				? { screenshotUnavailable }
				: captured.masked === true
					? { screenshotUnavailable: "capture-masked" as const, masked: true as const }
					: captured.uncovered === true
						? { screenshotUnavailable: "credentials-not-covered" as const }
						: captured.recordingRefused === true
							? { screenshotUnavailable: "screen-recording-permission" as const }
							: captured.captureFailed !== undefined
								? { screenshotUnavailable: "window-capture-failed" as const }
								: {}),
			...(systemPrompts.length > 0 ? { systemPrompts } : {}),
		};
		if (targetWindow === undefined && !windowless) {
			this.inputObservations.delete(app.pid);
		} else if (tree !== undefined && options?.probe !== true) {
			this.observationGeneration += 1;
			const bounds = targetWindow?.bounds ?? NO_WINDOW_BOUNDS;
			this.inputObservations.set(app.pid, {
				generation: this.observationGeneration,
				...(processStart === undefined ? {} : { processStart }),
				pid: app.pid,
				bundleId: app.bundleId,
				windowId: targetWindow?.id ?? NO_WINDOW_ID,
				windowBounds: { ...bounds },
				screenshotViewport: {
					width: screenshot.width,
					height: screenshot.height,
					bounds: { ...bounds },
				},
				observedElementIds: new Set(elements.map((element) => element.id)),
				...(offscreen?.minimized ? { minimized: true as const } : {}),
				...(windowless ? { windowless: true as const } : {}),
				...(hidden.length === 0 && checkedWhole ? {} : { mayShowSecrets: true as const }),
			});
		}
		// The agent reads this observation next, so the overlay dot pulses until the next action.
		if (options?.probe !== true) {
			this.input.showThinking();
		}
		return state;
	}

	/**
	 * An image of the window with its secret fields covered, those already `seen` in an image of another size included.
	 * It throws rather than answer with one that is not.
	 */
	private async captureCoveredWindow(
		pid: number,
		window: SkyLightTargetWindow,
		seen: { readonly covered: WindowImage; readonly hidden: readonly Rect[] } | undefined,
	): Promise<WindowImage> {
		const size = resolveWindowScreenshotSize(window.bounds);
		const captured = await this.captureScreenshot({ targetSize: size, format: "jpeg" }, window.id);
		const first = readWindowTree(pid, window);
		const late = await this.lateWindowTree(pid, window, [first]);
		if (!late.isChecked && (await this.showsUnreadSecret(captured, window, [first, ...late.reads])))
			throw new Error("a credential could not be covered");
		const scaleX = captured.width / (seen?.covered.width ?? captured.width);
		const scaleY = captured.height / (seen?.covered.height ?? captured.height);
		const hidden = [
			...(seen?.hidden ?? []).map(({ x, y, width, height }) => ({
				x: x * scaleX,
				y: y * scaleY,
				width: width * scaleX,
				height: height * scaleY,
			})),
			...secretFramesOf([first, ...late.reads], {
				windowBounds: window.bounds,
				screenshotWidth: captured.width,
				screenshotHeight: captured.height,
			}),
		];
		return hidden.length === 0 ? captured : { ...captured, ...coverScreenshot(captured, hidden) };
	}

	/**
	 * Read the window from pixels when accessibility cannot reach its content, so an observation
	 * still says what is on screen instead of listing only the menu bar. Recognition failing is not
	 * an observation failure: the state then simply carries no text, as it would for a blank window.
	 */
	private async readWindowText(
		pid: number,
		window: SkyLightTargetWindow,
		seen: { readonly covered: WindowImage; readonly hidden: readonly Rect[] } | undefined,
		region?: Rect,
	): Promise<readonly OcrTextEntry[] | undefined> {
		try {
			const image = seen?.covered.data.byteLength
				? seen.covered
				: await this.captureCoveredWindow(pid, window, seen);
			const scaleX = window.bounds.width / image.width;
			const scaleY = window.bounds.height / image.height;
			// Only the searched region reaches Vision; boxes come back in whole-image pixels, so the mapping below
			// is the same with or without a region.
			const crop = region === undefined ? undefined : resolveOcrCrop(region, window.bounds, image);
			if (region !== undefined && crop === undefined) {
				return [];
			}
			const recognized = recognizeTextInImage(image.data, crop === undefined ? {} : { region: crop });
			return recognized.map((observation) => ({
				text: observation.text,
				confidence: observation.confidence,
				frame: {
					x: Math.round(window.bounds.x + observation.box.x * scaleX),
					y: Math.round(window.bounds.y + observation.box.y * scaleY),
					width: Math.round(observation.box.width * scaleX),
					height: Math.round(observation.box.height * scaleY),
				},
			}));
		} catch {
			return undefined;
		}
	}

	private async assertBrowserUrlAllowed(app: RunningAppInfo, requireUrl: boolean): Promise<void> {
		if (this.urlBlocklist.length === 0 || !isBrowserBundle(app.bundleId)) {
			return;
		}
		const url = await readCurrentBrowserUrl(app.bundleId);
		if (url === undefined) {
			if (requireUrl) {
				throw new Error("Computer Use cannot verify the current browser URL.");
			}
			return;
		}
		if (blockedUrl(url, this.urlBlocklist)) {
			throw new Error(`Computer Use is not allowed on the current browser URL: ${url}`);
		}
	}

	private assertAppApproved(app: RunningAppInfo): void {
		if (this.appApproval === undefined) {
			return;
		}
		const decision = this.appApproval.decide(app.bundleId);
		if (decision === "denied") {
			throw new Error(`Computer Use is not allowed to use the app '${app.name}'.`);
		}
		if (decision === "needs-approval") {
			throw new Error(`Computer Use needs your approval to use '${app.name}'. Approve the app and try again.`);
		}
	}

	/**
	 * Capture the screenshot and the accessibility tree once the target app's UI has stopped changing, instead of
	 * sleeping a fixed duration. Accessibility notifications say when the app changes, so the quiet window runs while
	 * the capture does rather than before it: when no change arrives from the app's last event through the end of the
	 * capture, and that span covers the quiet window, the capture already shows a settled UI. The app's observer is
	 * kept between reads, so an app that has been quiet since an earlier read is captured without waiting. When something
	 * changed, the observation captures again, during the quiet window when a capture fits in it and else after it
	 * (within `settleMs`). Without the observer, polling the tree before the capture stays as the fallback.
	 */
	private async captureSettledObservation(request: ObservationCaptureRequest): Promise<CapturedObservation> {
		const { pid, settleMs, walkOptions } = request;
		const waiter = settleMs > 0 && walkOptions !== undefined ? watchAxEvents(pid) : null;
		if (waiter === null) {
			if (settleMs > 0 && walkOptions !== undefined) {
				await this.pollForUiSettle(pid, settleMs, walkOptions);
			}
			return await this.captureObservation(request);
		}
		try {
			const started = Date.now();
			// Deliver what the app sent since the last read, so the time of its last event is current before the capture.
			waiter.drain(0);
			let captured = await this.captureObservation(request);
			const captureTook = Date.now() - started;
			const quietSinceCapture = (): boolean =>
				waiter.drain(Math.max(0, AX_SETTLE_QUIET_MILLISECONDS - (Date.now() - waiter.lastEventAt()))) === 0;
			if (quietSinceCapture()) {
				return captured;
			}
			const first = captured.tree;
			const again =
				walkOptions?.subtreeOf === undefined || first === undefined || first.elements.length === 0
					? request
					: {
							...request,
							walkOptions: { ...walkOptions, subtreeOf: SUBTREE_ROOT, subtreeAskedAs: walkOptions.subtreeOf },
						};
			if (captureTook < AX_SETTLE_QUIET_MILLISECONDS) {
				waiter.drain(0);
				captured = await this.captureObservation(again);
				if (quietSinceCapture()) {
					return captured;
				}
			}
			waitForAxQuiet(waiter, {
				quietMs: AX_SETTLE_QUIET_MILLISECONDS,
				deadlineMs: settleMs - (Date.now() - started),
				now: () => Date.now(),
			});
			return await this.captureObservation(again);
		} finally {
			waiter.release();
		}
	}

	/**
	 * The tree of an owned surface's window with its page in it. WebKit builds a page's accessibility tree in the page's
	 * own process only once an accessibility client has asked the web view for it, so the first walk of a surface shows
	 * the window and its title bar alone (read live: no AXWebArea in the first walk, the whole page in the next one).
	 * A whole-window walk without one is repeated, bounded, until the page is there; any other app's walk stands.
	 */
	private async awaitSurfacePage(
		pid: number,
		walkOptions: NonNullable<ObservationCaptureRequest["walkOptions"]>,
		first: ReturnType<typeof extractAccessibilityTree>,
	): Promise<ReturnType<typeof extractAccessibilityTree>> {
		const hasPage = (tree: ReturnType<typeof extractAccessibilityTree>): boolean =>
			tree.truncated || tree.elements.some((element) => element.role === "AXWebArea");
		if (
			walkOptions.windowId === undefined ||
			walkOptions.subtreeOf !== undefined ||
			hasPage(first) ||
			!isOwnedSurfacePid(pid)
		) {
			return first;
		}
		let tree = first;
		const deadline = Date.now() + SURFACE_PAGE_WAIT_MILLISECONDS;
		while (!hasPage(tree) && Date.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, SURFACE_PAGE_POLL_MILLISECONDS));
			tree = await readAccessibilityTree(pid, walkOptions);
		}
		return tree;
	}

	/** The window capture waits on ScreenCaptureKit off this thread, so the tree is walked meanwhile. */
	private async captureObservation(request: ObservationCaptureRequest): Promise<CapturedObservation> {
		const { screenshot } = request;
		const image =
			screenshot === undefined
				? undefined
				: this.captureAllowedScreenshot({ targetSize: screenshot.size, format: "jpeg" }, screenshot.window?.id);
		let tree: ReturnType<typeof extractAccessibilityTree> | undefined;
		let windowTree: ReturnType<typeof extractAccessibilityTree> | undefined;
		let wholeWindow = false;
		try {
			if (request.walkOptions !== undefined) {
				// While a capture is pending this thread serves the main run loop in slices, which would hold up every answer
				// the off-thread reader waits for; beside a capture the tree is walked here, as the capture runs.
				tree =
					image === undefined
						? await readAccessibilityTree(request.pid, request.walkOptions)
						: extractAccessibilityTree(request.pid, request.walkOptions);
			}
			if (tree !== undefined && request.walkOptions !== undefined) {
				tree = await this.awaitSurfacePage(request.pid, request.walkOptions, tree);
			}
			wholeWindow = tree !== undefined && !tree.truncated && request.walkOptions?.subtreeOf === undefined;
			if (screenshot?.window !== undefined && !wholeWindow) {
				windowTree = readWindowTree(request.pid, screenshot.window);
			}
		} catch (error) {
			// The tree's failure is the one this observation reports; the capture still finishes before it does.
			await image?.catch(() => undefined);
			throw error;
		}
		if (image === undefined) {
			return { screenshot: undefined, tree };
		}
		try {
			const captured = await image;
			const late = await this.lateWindowTree(
				request.pid,
				screenshot?.window,
				wholeWindow ? [tree] : [tree, windowTree],
			);
			const windowTrees = [windowTree, ...late.reads].filter((read) => read !== undefined);
			if (!late.isChecked && (await this.showsUnreadSecret(captured, screenshot?.window, [tree, ...windowTrees]))) {
				return { screenshot: undefined, tree, uncovered: true, isChecked: false };
			}
			return {
				screenshot: captured,
				tree,
				isChecked: late.isChecked,
				...(windowTrees.length === 0 ? {} : { windowTrees }),
			};
		} catch (error) {
			if (error instanceof CaptureMaskedError) {
				return { screenshot: undefined, tree, masked: true };
			}
			if (error instanceof ScreenRecordingRefusedError) {
				return { screenshot: undefined, tree, recordingRefused: true };
			}
			// ScreenCaptureKit refuses a window for a moment while it is resized or re-ordered; a capture that failed twice
			// costs the observation its image, not its elements and token.
			if (error instanceof Error && error.message.startsWith("window capture failed (transient)")) {
				return { screenshot: undefined, tree, captureFailed: error.message };
			}
			throw error;
		}
	}

	/**
	 * The window read again beside an image, each time it was. WebKit builds a page's accessibility tree only once a
	 * client has asked for it, so a walk can miss a page the image already shows. The wait for it is bounded, once for a
	 * window, and only for an app with a page open somewhere. What it finds holds for this image: the window can go to
	 * another page. `known` ends with the read of the whole window, undefined when that failed.
	 */
	private async lateWindowTree(
		pid: number,
		window: SkyLightTargetWindow | undefined,
		known: readonly (ReturnType<typeof extractAccessibilityTree> | undefined)[],
	): Promise<LateReads> {
		if (window === undefined) return { reads: [], isChecked: true };
		const showsPage = (tree: ReturnType<typeof extractAccessibilityTree> | undefined): boolean =>
			tree?.elements.some(({ role, children }) => role === "AXWebArea" && children.length > 0) === true;
		const reads: ReturnType<typeof extractAccessibilityTree>[] = [];
		const isPageKnown = known.some(showsPage) || !hostsWebPages(pid);
		let isChecked = isCompleteRead(known.at(-1)) && isPageKnown;
		if (!isPageKnown && !this.awaitedWindows.has(window.id)) {
			this.awaitedWindows.add(window.id);
			const deadline = Date.now() + SURFACE_PAGE_WAIT_MILLISECONDS;
			while (!isChecked && Date.now() < deadline) {
				const tree = readWindowTree(pid, window);
				if (tree === undefined) break;
				reads.push(tree);
				isChecked = showsPage(tree) && isCompleteRead(tree);
				if (showsPage(tree)) break;
				await new Promise((resolve) => setTimeout(resolve, SURFACE_PAGE_POLL_MILLISECONDS));
			}
		}
		if (isChecked) this.checkedWindows.add(window.id);
		else this.checkedWindows.delete(window.id);
		return { reads, isChecked };
	}

	/**
	 * Whether an image of a window accessibility did not tell all of shows the name of a secret no element accounts for:
	 * the field beside it cannot be found, so the image is not given out. When its text is not read in time, that goes
	 * for a window accessibility tells no text or field of: recognition can take a minute to start, and every window of
	 * the app would be without an image meanwhile.
	 */
	private async showsUnreadSecret(
		image: WindowImage,
		window: SkyLightTargetWindow | undefined,
		trees: readonly (ReturnType<typeof extractAccessibilityTree> | undefined)[],
	): Promise<boolean> {
		if (window === undefined) return false;
		const viewport = { windowBounds: window.bounds, screenshotWidth: image.width, screenshotHeight: image.height };
		const elements = trees.flatMap((tree) =>
			tree === undefined ? [] : remapElementFramesToScreenshot(tree.elements, viewport),
		);
		const seen = await this.textReader.read(image.data, TEXT_CHECK_MILLISECONDS);
		if (seen === undefined) return !tellsOfContent(elements);
		return unreadTexts(seen, elements).some(({ text }) => namesSecret(text));
	}

	/**
	 * Without accessibility notifications, poll the tree until two consecutive snapshots are identical (the UI has
	 * settled) or the `settleMs` cap elapses, whichever comes first.
	 */
	private async pollForUiSettle(pid: number, settleMs: number, walkOptions: AccessibilityTreeOptions): Promise<void> {
		// Stability only needs the shape of the visible tree, so each poll walks a capped
		// slice instead of the whole window; the observation that follows is a full walk.
		const signatureOptions: AccessibilityTreeOptions = {
			...walkOptions,
			maxElements: SETTLE_SIGNATURE_MAX_ELEMENTS,
			signatureOnly: true,
		};
		const deadline = Date.now() + settleMs;
		let previous = normalizeAxTree(extractAccessibilityTree(pid, signatureOptions).elements);
		// Poll until the tree is stable across two consecutive reads, or the cap elapses.
		while (Date.now() < deadline) {
			await new Promise((resolve) => setTimeout(resolve, UI_SETTLE_POLL_MILLISECONDS));
			const current = normalizeAxTree(extractAccessibilityTree(pid, signatureOptions).elements);
			const change = diffAxTreesByKey(previous, current);
			if (change.added === 0 && change.removed === 0 && change.changed === 0) {
				return;
			}
			previous = current;
		}
	}

	assertObservationCurrent(targetPid: number, observationKey: string): void {
		const current = currentObservationKey(targetPid);
		if (current === undefined || current !== observationKey) {
			throw new Error(
				"the observation these element ids came from is no longer the current one; call get_app_state again before acting",
			);
		}
	}

	async getScreenshotViewport(targetPid: number): Promise<ScreenshotViewport | undefined> {
		const scope = currentInputScope()?.target;
		const windowId = scope?.pid === targetPid && (scope.windowId ?? 0) > 0 ? scope.windowId : undefined;
		const stored = storedScreenshotViewport(targetPid, windowId, this.viewportByWindow, this.lastViewportByPid);
		if (stored !== undefined) {
			return stored;
		}
		// No prior get_app_state for this window: derive a viewport from the scoped window, or from the
		// current target window when the call names none, so a click still maps onto the right screen region.
		const targetWindow = await this.input.rememberTargetWindow(targetPid, windowId);
		if (targetWindow === undefined) {
			return undefined;
		}
		const size = resolveWindowScreenshotSize(targetWindow.bounds);
		return {
			windowBounds: { ...targetWindow.bounds },
			screenshotWidth: size.width,
			screenshotHeight: size.height,
		};
	}

	private forgetWindowViewports(pid: number): void {
		const prefix = `${pid}:`;
		for (const key of this.viewportByWindow.keys()) {
			if (key.startsWith(prefix)) this.viewportByWindow.delete(key);
		}
	}

	async listAppIdentities(): Promise<AppInfo[]> {
		const running = await getRunningMacOSApps();
		return running.map((app) => ({
			bundleId: app.bundleId,
			name: app.name,
			pid: app.pid,
			isRunning: true,
			isFrontmost: app.isActive,
			...(app.path.length > 0 ? { path: app.path } : {}),
		}));
	}

	async appWithPid(pid: number): Promise<AppInfo | undefined> {
		const app = await findRunningApp(pid);
		return app === undefined
			? undefined
			: {
					bundleId: app.bundleId,
					name: app.name,
					pid: app.pid,
					isRunning: true,
					isFrontmost: app.isActive,
					...(app.path.length > 0 ? { path: app.path } : {}),
				};
	}

	async listAppIdentitiesForOpen(): Promise<AppInfo[]> {
		return this.listAppIdentities();
	}

	async listApps(): Promise<AppInfo[]> {
		const running = await getRunningMacOSApps();
		const usage = await collectAppUsage(running.map((app) => app.path).filter((path) => path.length > 0));
		return running.map((app) => {
			const appUsage = usage.get(app.path) ?? {};
			return {
				bundleId: app.bundleId,
				name: app.name,
				pid: app.pid,
				isRunning: true,
				isFrontmost: app.isActive,
				...(app.path.length > 0 ? { path: app.path } : {}),
				...(appUsage.lastUsedDate !== undefined ? { lastUsedDate: appUsage.lastUsedDate } : {}),
				...(appUsage.useCount !== undefined ? { useCount: appUsage.useCount } : {}),
			};
		});
	}

	async setValue(targetPid: number, elementIndex: number, value: string): Promise<void> {
		this.refusePasswordPrompt(targetPid);
		await this.showKeyboardOn(TYPING_INTENT, targetPid, elementIndex);
		this.begunEdits.delete(targetPid);
		this.valueKeys.delete(targetPid);
		const written = await this.unansweredAccessibility.run(targetPid, "set_value", async () =>
			this.onElement(targetPid, elementIndex, (walkId) => setValueByIndex(targetPid, walkId, value)),
		);
		if (written.beganEdit) this.begunEdits.set(targetPid, elementIndex);
		if (written.keys !== undefined) this.valueKeys.set(targetPid, written.keys);
		this.pendingWrites.note(targetPid);
	}

	takeValueKeys(pid: number): string | undefined {
		const keys = this.valueKeys.get(pid);
		this.valueKeys.delete(pid);
		return keys;
	}

	takeBegunEdit(pid: number): number | undefined {
		const elementIndex = this.begunEdits.get(pid);
		this.begunEdits.delete(pid);
		return elementIndex;
	}

	async selectText(
		targetPid: number,
		elementIndex: number,
		options: SelectTextOptions,
	): Promise<{ readonly verified: boolean }> {
		await this.pendingWrites.settle(targetPid);
		await this.showKeyboardOn("Select text", targetPid, elementIndex);
		const verified =
			this.onElement(targetPid, elementIndex, (walkId) => selectTextByIndex(targetPid, walkId, options)) === true;
		return { verified };
	}

	async performAction(targetPid: number, elementIndex: number, action: string): Promise<void> {
		await this.pendingWrites.settle(targetPid);
		await this.unansweredAccessibility.run(targetPid, action, () =>
			this.performElementAction(targetPid, elementIndex, action),
		);
	}

	private async performElementAction(targetPid: number, elementIndex: number, asked: string): Promise<void> {
		const elements = this.lastAxTreeByPid.get(targetPid)?.elements;
		const element = elements?.find((item) => item.id === elementIndex);
		const action = observedActionName(element?.actions ?? [], asked);
		if (this.delivery === "background" && action === "AXRaise") {
			throw new ToolFailure(
				"AXRaise requires foreground delivery; refusing to raise a window over the user's work",
				{
					code: "FOREGROUND_REFUSED",
					delivery: "not_sent",
					retry: "safe",
					hint: "Nothing was sent. Act on the window where it is; background delivery never raises a window.",
				},
			);
		}
		// AppKit validates a menu bar item only while its menu is shown, so a bare AXPress in a background app does nothing
		// (Finder's Undo did not undo): the item is run the way invoke_menu runs it.
		const menuPath =
			action === "AXPress" && elements !== undefined ? menuBarPathOf(elements, elementIndex) : undefined;
		const observation = this.inputObservations.get(targetPid);
		if (menuPath !== undefined && !observation?.minimized) {
			await this.invokeMenu(targetPid, menuPath);
			return;
		}
		if (observation?.minimized) {
			if (
				this.delivery !== "background" ||
				action !== "AXPress" ||
				element?.role !== "AXButton" ||
				!element.actions.includes("AXPress") ||
				this.isLocked() ||
				(await this.isWebElement(targetPid, elementIndex))
			) {
				throw new Error("Minimized input requires a native button with AXPress");
			}
			guardAgainstFocusSteal({ id: observation.windowId, bounds: observation.windowBounds });
			await this.onElement(targetPid, elementIndex, (walkId) =>
				performActionByIndex(targetPid, walkId, action, {
					offThread: true,
					minimizedWindowId: observation.windowId,
				}),
			);
			return;
		}
		const window =
			this.delivery === "background" && observation !== undefined
				? { id: observation.windowId, bounds: observation.windowBounds }
				: undefined;
		const opensMenu =
			action === "AXShowMenu" ||
			(action === "AXPress" && (element?.role === "AXPopUpButton" || element?.role === "AXMenuButton"));
		if (window !== undefined && opensMenu) {
			// The menu shows only with its app told it is active, over the person's front app: whether it may is decided
			// before the element is even scrolled into view.
			this.input.requireAwayToShow(targetPid, window, "menu");
		}
		const press = async (): Promise<void> => {
			await this.onElement(targetPid, elementIndex, (walkId) =>
				performActionByIndex(targetPid, walkId, action, { offThread: true }),
			);
		};
		await this.showElement(targetPid, elementIndex, !action.startsWith("AXScroll"), action.startsWith("AXScroll"));
		// Pressing or focusing an element can make its app activate itself (Safari does for a web
		// field); background delivery hands the front back to the person's app when that happens.
		if (window !== undefined) {
			guardAgainstFocusSteal(window);
			if (opensMenu) {
				// AppKit accepts popup actions while inactive but does not show them, and the menu closes once its app is
				// told it is not active: the app is told it is active until the next call on it (the pick) has ended.
				await this.input.withWindowCommand(targetPid, window, () => true, press, "menu");
				return;
			}
			// Any other press claims nothing: a button that opens or closes a window (a sheet's Save, a panel's Open) does
			// so as an inactive app's, behind the person's app. As a call on the app it ends a menu kept open for it.
			await this.input.inInputCall(targetPid, press);
		} else {
			await press();
		}
	}

	async isWebElement(targetPid: number, elementIndex: number): Promise<boolean> {
		return this.onElement(targetPid, elementIndex, (walkId) => isWebElementByIndex(targetPid, walkId));
	}

	async filePanelRow(targetPid: number, elementIndex: number): Promise<boolean> {
		return this.onElement(targetPid, elementIndex, (walkId) => filePanelRowByIndex(targetPid, walkId));
	}

	async filePanelDefaultButton(targetPid: number, elementIndex: number): Promise<boolean> {
		return this.onElement(targetPid, elementIndex, (walkId) => filePanelDefaultButtonByIndex(targetPid, walkId));
	}

	async goToFolderPathField(targetPid: number, elementIndex: number): Promise<boolean> {
		return this.onElement(targetPid, elementIndex, (walkId) => goToFolderPathFieldByIndex(targetPid, walkId));
	}

	async rowTextField(targetPid: number, elementIndex: number): Promise<boolean> {
		return this.onElement(targetPid, elementIndex, (walkId) => rowTextFieldByIndex(targetPid, walkId));
	}

	documentFile(targetPid: number, windowId: number): string | undefined {
		return windowDocumentPath(targetPid, windowId);
	}

	serviceClientPid(pid: number): number | undefined {
		return serviceClientPid(pid);
	}

	sheetOwners(pid: number): ReadonlyMap<number, number> | undefined {
		return sheetOwnersForPid(pid);
	}

	accessibilityWindow(pid: number, windowId: number): boolean {
		return isAccessibilityWindow(pid, windowId);
	}

	async elementHitAt(targetPid: number, elementIndex: number, point: Point): Promise<ElementHit> {
		return this.onElement(targetPid, elementIndex, (walkId) => elementHitAtPoint(targetPid, walkId, point));
	}

	aimPointer(targetPid: number, point: Point): void {
		this.input.aimPointer(point, targetPid);
	}

	async focusWebPage(targetPid: number, elementIndex: number): Promise<boolean> {
		if (!this.onElement(targetPid, elementIndex, (walkId) => focusWebAreaOfElement(targetPid, walkId))) return false;
		// The browser applies the focus change asynchronously; a click sent before it lands is still spent on focus.
		await settleWebFocus(() => appFocusInWebArea(targetPid), {
			limitMs: WEB_FOCUS_SETTLE_LIMIT_MILLISECONDS,
			pollMs: WEB_FOCUS_POLL_MILLISECONDS,
		});
		return true;
	}

	async pressAtPosition(targetPid: number, position: Point): Promise<boolean> {
		await this.pendingWrites.settle(targetPid);
		// The drawn cursor arrives first, so the press happens where the cursor is.
		await this.input.glidePointer(position, targetPid);
		this.input.showPointer(position, true, targetPid);
		// A press inside a dispatch bound to an observed window only takes an element of that window.
		const target = currentInputScope()?.target;
		const windowId = target?.pid === targetPid ? target.windowId : undefined;
		return pressElementAtScreenPoint(targetPid, position.x, position.y, windowId);
	}

	/**
	 * The middle of an element on screen, where its action is shown. Accessibility routes act without any pointer, so
	 * the drawn cursor goes there first to keep every action visible. The frame lookup is display only: when it fails
	 * the action still runs and reports its own error, so a lookup failure is not surfaced here.
	 */
	private elementCentre(targetPid: number, elementIndex: number): Point | undefined {
		let frame: Rect | undefined;
		try {
			frame = this.onElement(targetPid, elementIndex, (walkId) => elementFrameByIndex(targetPid, walkId));
		} catch {
			return undefined;
		}
		if (frame === undefined || !(frame.width > 0 && frame.height > 0)) return undefined;
		// The element the action is about to land on is where the agent's eyes are.
		this.showReadingRegion(targetPid, frame);
		return { x: frame.x + frame.width / 2, y: frame.y + frame.height / 2 };
	}

	/** Glide the drawn cursor onto the element and wait for it, so the action happens where the cursor is. */
	private async showElement(targetPid: number, elementIndex: number, press: boolean, scroll = false): Promise<void> {
		const position = this.elementCentre(targetPid, elementIndex);
		if (position === undefined) return;
		if (scroll) {
			this.input.showScrollPointer(position, targetPid);
		} else {
			await this.input.glidePointer(position, targetPid);
			this.input.showPointer(position, press, targetPid);
		}
	}

	/**
	 * A write of text to an element is the keyboard's work, not the pointer's: the keyboard cue goes to the element and
	 * is there before the write, with no arrow and no click cue. With no frame for the element the cue shows where the
	 * cursor is, since the app's focus may be another field.
	 */
	private async showKeyboardOn(intent: string, targetPid: number, elementIndex: number): Promise<void> {
		const position = this.elementCentre(targetPid, elementIndex);
		if (position === undefined) this.input.showKeyboard(intent);
		else await this.input.glideKeyboard(intent, position, targetPid);
	}

	async elementFrame(targetPid: number, elementIndex: number): Promise<Rect | undefined> {
		return this.onElement(targetPid, elementIndex, (walkId) => elementFrameByIndex(targetPid, walkId));
	}

	async scrollElementIntoView(targetPid: number, elementIndex: number): Promise<Rect | undefined> {
		if (!this.onElement(targetPid, elementIndex, (walkId) => scrollToVisibleByIndex(targetPid, walkId))) {
			return undefined;
		}
		return await this.refreshElementFrame(targetPid, elementIndex);
	}

	async refreshElementFrame(targetPid: number, elementIndex: number): Promise<Rect | undefined> {
		// Some apps animate a scroll: wait for the frame to hold still before trusting it.
		const relocated = (): Rect | undefined =>
			this.onElement(targetPid, elementIndex, (walkId) => relocatedElementFrame(targetPid, walkId));
		let frame = relocated();
		for (let poll = 0; poll < SCROLL_SETTLE_MAX_POLLS; poll += 1) {
			await new Promise((resolve) => setTimeout(resolve, SCROLL_SETTLE_POLL_MILLISECONDS));
			const next = relocated();
			const held = frame !== undefined && next !== undefined && sameRect(frame, next);
			frame = next;
			if (held) {
				break;
			}
		}
		this.onElement(targetPid, elementIndex, (walkId) => rebaselineObservedElement(targetPid, walkId));
		return frame;
	}

	async recognizeWindowText(targetPid: number, options?: { readonly region?: Rect }): Promise<WindowTextRead> {
		if (!screenCaptureAllowed()) {
			return { unavailable: "screen-recording-permission" };
		}
		const window = await this.resolveObservationWindow(targetPid, this.inputObservations.get(targetPid)?.windowId);
		if (window === undefined) {
			return { unavailable: "no-window" };
		}
		const entries = await this.readWindowText(targetPid, window, undefined, options?.region);
		return entries === undefined ? { unavailable: "recognition-failed" } : { entries };
	}

	showPointerAt(position: Point, press: boolean): void {
		this.input.showPointer(position, press);
	}

	async glideScreenPointer(position: Point): Promise<void> {
		await this.input.glideScreenPointer(position);
	}

	hideScreenPointer(): void {
		this.input.hideScreenPointer();
	}

	async typeIntoFocused(
		targetPid: number,
		text: string,
		options?: { readonly settleWrite?: boolean },
	): Promise<boolean> {
		this.refusePasswordPrompt(targetPid);
		// The element the app calls focused is wherever its keys go: its key window, or a field editor over any of its
		// windows (Finder's rename field, while the app names no focused window at all). A call bound to a window writes
		// there only while that focus is the window's own; otherwise it types by keys, which make its window key first or
		// are refused, so its text never lands in another agent's window or edit.
		const bound = currentInputScope()?.target;
		if (
			this.delivery === "background" &&
			bound?.pid === targetPid &&
			bound.windowId !== undefined &&
			!(await this.input.holdsKeysFor(targetPid, bound.windowId))
		) {
			return false;
		}
		// Keys posted just before (Cmd+A) still wait in the app's event queue, while this write lands at
		// once: without the fence the text lands at the old caret instead of replacing the selection.
		await this.pendingWrites.settle(targetPid);
		await awaitKeyboardFence(
			this.input.lastKeyboardInputAt(targetPid),
			() => createAxEventWaiter(targetPid),
			KEYBOARD_FENCE_CLOCK,
		);
		// In a sheet or dialog (a Save panel, whose UI is hosted by another process), the element
		// accessibility calls focused can differ from where keys really go (its Go to Folder field), so
		// real key events are the route that types where the user would.
		if (focusedWindowIsModal(targetPid)) {
			return false;
		}
		if (!typeIntoFocusedAXElement(targetPid, text)) {
			return false;
		}
		// The keyboard cue shows at the caret the text ended on, or on the focused element.
		this.input.showKeyboard(TYPING_INTENT, "focus");
		this.pendingWrites.note(targetPid);
		if (options?.settleWrite === true) await this.pendingWrites.settle(targetPid);
		return true;
	}

	getInputObservation(targetPid: number): InputObservation | undefined {
		return this.inputObservations.get(targetPid);
	}

	async changeWindowState(observation: InputObservation, action: WindowAction) {
		// Reading a window does not need AppKit's screen geometry or an AX frame writer.
		const { WindowStateController } = await import("./macos-window-state.js");
		if (this.delivery !== "background" || this.getInputObservation(observation.pid) !== observation) {
			throw new Error("window_state requires a current background observation");
		}
		this.windowStates ??= new WindowStateController();
		return this.windowStates.change(observation, action);
	}

	/** The position in the app's latest walk of the element observed under `id`: `id` itself when ids are walk positions. */
	private walkElementId(targetPid: number, id: number): number {
		return this.elementIds === undefined ? id : this.elementIds.walkId(targetPid, id);
	}

	/**
	 * Run `call` on the element observed under `id`, which the accessibility layer knows by its position in the latest
	 * walk. A refusal of that layer names the position; it is reworded to name the id the caller used, which may be
	 * another element's position.
	 */
	private onElement<T>(targetPid: number, id: number, call: (walkId: number) => T): T {
		const walkId = this.walkElementId(targetPid, id);
		try {
			return call(walkId);
		} catch (error) {
			if (error instanceof Error && walkId !== id) {
				error.message = error.message
					.replace(new RegExp(`\\belement ${walkId}\\b`, "g"), `element ${id}`)
					.replace(`${targetPid}:${walkId}`, `${targetPid}:${id}`);
			}
			throw error;
		}
	}

	private invalidateInputObservation(targetPid: number): void {
		this.inputObservations.delete(targetPid);
		this.elementIds?.release(targetPid);
		releaseAccessibilitySnapshot(targetPid);
	}

	async preflightInput(expected: InputObservation, options?: PreflightOptions): Promise<PreflightResult> {
		const stored = this.inputObservations.get(expected.pid);
		if (stored === undefined || !sameObservation(stored, expected)) {
			return { ok: false, reason: "observation-replaced" };
		}

		let app: RunningAppInfo | undefined;
		try {
			app = await findRunningApp(expected.pid);
		} catch (error) {
			if (error instanceof Error) {
				return { ok: false, reason: "app-not-frontmost" };
			}
			throw error;
		}
		// A window the user is not looking at is a legal target in either mode: background delivery routes every
		// action to the target process, and attended delivery brings the app forward itself before its input.
		if (app === undefined) {
			return { ok: false, reason: "app-not-frontmost" };
		}
		if (app.pid !== expected.pid || app.bundleId !== expected.bundleId || processChanged(stored)) {
			return { ok: false, reason: "observation-replaced" };
		}
		if (this.appApproval?.decide(app.bundleId) !== "approved") {
			return { ok: false, reason: "app-not-approved" };
		}

		if (this.urlBlocklist.length > 0 && isBrowserBundle(app.bundleId)) {
			const url = await readCurrentBrowserUrl(app.bundleId);
			if (url === undefined) {
				return { ok: false, reason: "url-unavailable" };
			}
			if (blockedUrl(url, this.urlBlocklist)) {
				return { ok: false, reason: "url-blocked" };
			}
		}

		// A windowless observation has no window to check: menus are app-level, and anything else needs a window.
		if (expected.windowless === true) {
			return options?.appLevel === true
				? { ok: true }
				: { ok: false, reason: "window-missing", detail: WINDOWLESS_INPUT_DETAIL };
		}
		if (stored.minimized && !options?.restoreMinimized) {
			const id = options?.minimizedPress;
			const button = this.lastAxTreeByPid.get(expected.pid)?.elements.find((element) => element.id === id);
			if (
				this.delivery !== "background" ||
				this.isLocked() ||
				isPasswordPromptHost(app.bundleId) ||
				isSystemPromptHost(app.bundleId, app.path) ||
				id === undefined ||
				!stored.observedElementIds.has(id) ||
				button?.role !== "AXButton" ||
				!button.actions.includes("AXPress")
			) {
				return {
					ok: false,
					reason: "window-missing",
					detail: `Window ${stored.windowId} is minimized. Only a single native button press is available. Otherwise restore while away, then observe the same id again.`,
				};
			}
		}

		let targetWindow: Awaited<ReturnType<typeof queryVisibleTargetWindow>>;
		try {
			// Off-Space windows stay legal targets in both modes: attended input brings the app forward first, and another
			// app's activation (a parallel batch) can move an observed window off the current Space.
			const requireMinimized = stored.minimized === true && this.delivery === "background";
			targetWindow = await queryVisibleTargetWindow(expected.pid, expected.windowId, true, requireMinimized);
		} catch (error) {
			if (error instanceof Error) {
				return { ok: false, reason: "window-missing" };
			}
			throw error;
		}
		const current = this.inputObservations.get(expected.pid);
		if (current === undefined || !sameObservation(current, expected) || processChanged(current)) {
			return { ok: false, reason: "observation-replaced" };
		}
		if (this.appApproval?.decide(app.bundleId) !== "approved") {
			return { ok: false, reason: "app-not-approved" };
		}
		if (targetWindow === undefined) {
			// Still open, yet nothing can be sent to it: observing again would name the same window and be refused again,
			// so the refusal says what is wrong with it instead of that the window changed.
			if (await windowStillOpen(expected.pid, expected.windowId)) {
				return { ok: false, reason: "window-missing", detail: UNSHOWN_WINDOW_DETAIL };
			}
			const otherWindows = await queryVisibleWindowsForPid(expected.pid, true);
			return { ok: false, reason: otherWindows.length > 0 ? "window-changed" : "window-missing" };
		}
		if (targetWindow.id !== expected.windowId) {
			return { ok: false, reason: "window-changed" };
		}
		if (options?.requireSameBounds !== false && !sameRect(targetWindow.bounds, expected.windowBounds)) {
			// A Space switch (attended input brings windows forward) lists the same window shifted until its slide ends;
			// attended input waits that out, and a window that really moved is still refused. Background stays strict.
			const settled =
				this.delivery === "attended"
					? await settledWindowBounds(
							async () => (await queryVisibleTargetWindow(expected.pid, expected.windowId, true))?.bounds,
						)
					: undefined;
			if (settled === undefined || !sameRect(settled, expected.windowBounds)) {
				return { ok: false, reason: "window-bounds-changed" };
			}
		}
		return { ok: true };
	}

	async close(): Promise<void> {
		this.textReader.close();
		this.pendingWrites.clear();
		try {
			this.cancelObservationFrameReleases();
			this.input.close();
		} finally {
			this.inputObservations.clear();
			for (const pid of this.observedAxPids) {
				releaseAccessibilitySnapshot(pid);
			}
			this.observedAxPids.clear();
		}
		// Closing the input queued a hide for every cursor and border of every identity; a server exits right after this
		// close, which would drop the hides still in flight and leave them drawn on the person's screen.
		await this.overlay.flush?.(OVERLAY_FLUSH_MILLISECONDS);
	}
}

/**
 * How long closing waits for the overlay to take its last hides. A hide reaches a running daemon over a local socket in
 * milliseconds, and one with no daemon gives up after two 150 ms retries; the bound keeps a wedged daemon from holding
 * the exit, well inside the server's shutdown grace.
 */
const OVERLAY_FLUSH_MILLISECONDS = 1_000;

/** The app's own titles for its windows; an app that cannot answer leaves them untitled. */
function appWindowTitles(pid: number): ReadonlyMap<number, string> {
	try {
		return windowTitlesForPid(pid);
	} catch {
		return new Map();
	}
}

/** The app's windows on every Space, as the WindowServer lists them now. */
function appWindowsOnEverySpace(pid: number): Promise<readonly MacOSWindowInfo[]> {
	return openWindowsForTargeting(undefined, { includeOffscreen: true, ownerPid: pid });
}

/** {@link appWindowsOnEverySpace}, read on the first call and answered from that read on every later one. */
function appWindowsOnEverySpaceOnce(pid: number): () => Promise<readonly MacOSWindowInfo[]> {
	let listed: Promise<readonly MacOSWindowInfo[]> | undefined;
	return () => {
		listed ??= appWindowsOnEverySpace(pid);
		return listed;
	};
}

async function queryVisibleTargetWindow(
	pid: number,
	windowId?: number,
	allowOffscreen = false,
	requireMinimized = false,
) {
	let windows = await openWindowsForTargeting();
	const onscreen = currentOnscreenWindowIds();
	if (windowId !== undefined) {
		let requested = resolveTargetWindow(windows, pid, onscreen, undefined, windowId);
		if (requested.kind !== "resolved" && allowOffscreen) {
			windows = await appWindowsOnEverySpace(pid);
			requested = resolveTargetWindow(windows, pid, onscreen, undefined, windowId, {
				allowOffscreen: true,
				requireDrawnEvidence: true,
			});
		}
		if (requested.kind !== "resolved") {
			return undefined;
		}
		if (requireMinimized) return windowMinimizedForPid(pid, windowId) === true ? requested.window : undefined;
		if (allowOffscreen && !onscreen?.includes(windowId) && windowMinimizedState(pid, windowId) !== false) {
			return undefined;
		}
		return requested.window;
	}
	const resolution = resolveTargetWindow(windows, pid, onscreen);
	return resolution.kind === "resolved" ? resolution.window : await selectAccessibilityTargetWindow(windows, pid);
}

const UNSHOWN_WINDOW_DETAIL =
	"the observed window is still open but its visibility or minimized state is uncertain. Check list_windows for this app and observe the same window_id again before input.";

/** Whether the WindowServer still lists `windowId` for `pid`, on any Space; false when the listing cannot be read. */
async function windowStillOpen(pid: number, windowId: number): Promise<boolean> {
	try {
		return (await appWindowsOnEverySpace(pid)).some((window) => window.id === windowId);
	} catch {
		return false;
	}
}

async function queryVisibleWindowsForPid(pid: number, includeOffscreen = false) {
	try {
		const current = visibleWindowsForPid(await openWindowsForTargeting(), pid);
		if (current.length > 0 || !includeOffscreen) {
			return current;
		}
		return visibleWindowsForPid(await appWindowsOnEverySpace(pid), pid);
	} catch {
		return [];
	}
}

async function readCurrentBrowserUrl(bundleId: string): Promise<string | undefined> {
	const script = browserUrlScript(bundleId);
	if (script === undefined) {
		return undefined;
	}
	try {
		const result = await execFileAsync("osascript", ["-e", script], {
			encoding: "utf8",
			timeout: FINDER_DESKTOP_BOUNDS_TIMEOUT_MILLISECONDS,
		});
		const url = execFileStdout(result).trim();
		return url.length === 0 ? undefined : url;
	} catch (error) {
		if (error instanceof Error) {
			return undefined;
		}
		throw error;
	}
}

function processChanged(observation: InputObservation): boolean {
	return observation.processStart !== undefined && processStartTime(observation.pid) !== observation.processStart;
}

function sameObservation(left: InputObservation, right: InputObservation): boolean {
	return (
		left.generation === right.generation &&
		left.processStart === right.processStart &&
		left.pid === right.pid &&
		left.bundleId === right.bundleId &&
		left.windowId === right.windowId &&
		left.minimized === right.minimized &&
		sameRect(left.windowBounds, right.windowBounds) &&
		left.screenshotViewport.width === right.screenshotViewport.width &&
		left.screenshotViewport.height === right.screenshotViewport.height &&
		sameRect(left.screenshotViewport.bounds, right.screenshotViewport.bounds) &&
		sameNumberSet(left.observedElementIds, right.observedElementIds)
	);
}

/** The drawn agent cursor is on unless OPENCUA_CURSOR turns it off (off, 0, false, no). */
export function agentCursorEnabled(environment: NodeJS.ProcessEnv = process.env): boolean {
	const value = environment["OPENCUA_CURSOR"]?.trim().toLowerCase();
	return !(value === "off" || value === "0" || value === "false" || value === "no");
}

/** The part of `rect` inside `bounds`; undefined when they do not overlap. */
function intersectRect(rect: Rect, bounds: Rect): Rect | undefined {
	const x = Math.max(rect.x, bounds.x);
	const y = Math.max(rect.y, bounds.y);
	const right = Math.min(rect.x + rect.width, bounds.x + bounds.width);
	const bottom = Math.min(rect.y + rect.height, bounds.y + bounds.height);
	return right > x && bottom > y ? { x, y, width: right - x, height: bottom - y } : undefined;
}

function sameRect(left: Rect, right: Rect): boolean {
	return left.x === right.x && left.y === right.y && left.width === right.width && left.height === right.height;
}

function sameNumberSet(left: ReadonlySet<number>, right: ReadonlySet<number>): boolean {
	if (left.size !== right.size) {
		return false;
	}
	for (const value of left) {
		if (!right.has(value)) {
			return false;
		}
	}
	return true;
}

export async function getMacOSLogicalScreenSize(): Promise<{ width: number; height: number }> {
	const finderSize = await getFinderDesktopBounds().catch(() => undefined);
	if (finderSize !== undefined) {
		return finderSize;
	}

	const result = await execFileAsync("system_profiler", ["SPDisplaysDataType"], {
		encoding: "utf8",
		timeout: SYSTEM_PROFILER_TIMEOUT_MILLISECONDS,
	});
	const stdout = execFileStdout(result);
	const systemProfilerSize = parseSystemProfilerLogicalScreenSize(stdout);
	if (systemProfilerSize === undefined) {
		throw new Error("Failed to parse logical screen size from system_profiler output");
	}
	return systemProfilerSize;
}

export async function captureMacOSScreenshot(
	targetSize: {
		readonly width: number;
		readonly height: number;
	},
	windowId?: number,
	format: "png" | "jpeg" = "png",
	quality = 72,
	displayId?: number,
): Promise<Buffer> {
	if (!Number.isSafeInteger(targetSize.width) || !Number.isSafeInteger(targetSize.height)) {
		throw new Error("requested screenshot dimensions must be integers");
	}
	if (targetSize.width <= 0 || targetSize.height <= 0) {
		throw new Error("requested screenshot dimensions must be positive");
	}
	if (windowId !== undefined && (!Number.isSafeInteger(windowId) || windowId <= 0)) {
		throw new Error("windowId must be a positive integer");
	}

	if (windowId === undefined) {
		const captured = captureDisplayImage(
			displayId ?? getMainDisplayId(),
			targetSize.width,
			targetSize.height,
			format,
			quality,
		);
		parseImageDimensions(captured.data);
		return captured.data;
	}

	return await captureWindowScreenshot(targetSize, windowId, format, quality);
}

class ScreenRecordingRefusedError extends Error {
	constructor() {
		super(
			"Screen Recording permission is not granted to the process running opencua, so no image was captured (capturing would raise macOS's permission prompt). Grant it in System Settings > Privacy & Security > Screen Recording to the app that launches this server, then restart the server.",
		);
		this.name = "ScreenRecordingRefusedError";
	}
}

function assertScreenCaptureAllowed(): void {
	if (!screenCaptureAllowed()) throw new ScreenRecordingRefusedError();
}

const CAPTURE_FAILURE_MARKERS = {
	sckitLibraryMissing: "libsckit.dylib not found", // macos-ffi/sckit.ts:54
	screenRecordingPermissionMissing: "Screen Recording permission is not granted", // macos.ts:155
	windowCaptureFailed: "Native ScreenCaptureKit window capture failed", // macos-ffi/sckit.ts:176; native NULL at native/sckit.m:543-553,617-622
};

/**
 * Classifies errors emitted by the window-capture adapter. Its native NULL failure is retryable;
 * unrecognized errors retain the shell fallback behavior.
 */
export function classifyCaptureFailure(error: unknown): "unavailable" | "transient" {
	const message = error instanceof Error ? error.message : String(error);
	if (message.includes(CAPTURE_FAILURE_MARKERS.windowCaptureFailed)) {
		return "transient";
	}
	return "unavailable";
}

/**
 * A failed in-process capture that took this long was not refused: ScreenCaptureKit never answered. Its daemon can
 * stop answering for minutes under load (seen: every window capture timing out after 3 s while the screencapture
 * command returned the same window in 0.15 s), and a second try waits as long as the first.
 */
const CAPTURE_STALL_MILLISECONDS = 1_000;
/** How long window captures go to the screencapture command after such a stall, before ScreenCaptureKit is tried again. */
const CAPTURE_STALL_COOLDOWN_MILLISECONDS = 60_000;
let inProcessCaptureStalledUntil = 0;

/** The capture while ScreenCaptureKit does not answer; a failure here costs the observation its image, not its elements. */
async function captureWindowScreenshotWhileStalled(
	targetSize: { readonly width: number; readonly height: number },
	windowId: number,
	format: "png" | "jpeg",
	quality: number,
): Promise<Buffer> {
	try {
		return await captureWindowScreenshotViaCli(targetSize, windowId, format, quality);
	} catch (error) {
		if (error instanceof CaptureMaskedError) {
			throw error;
		}
		const message = error instanceof Error ? error.message : String(error);
		throw new Error(`window capture failed (transient): ScreenCaptureKit did not answer, and ${message}`);
	}
}

/**
 * Prefer in-process ScreenCaptureKit for a single window: it captures the window's own
 * pixels even when occluded, and avoids the two subprocesses (screencapture + sips) plus
 * their temporary files. Known unavailable cases, and a ScreenCaptureKit that does not answer,
 * use the shell fallback.
 */
async function captureWindowScreenshot(
	targetSize: { readonly width: number; readonly height: number },
	windowId: number,
	format: "png" | "jpeg",
	quality: number,
): Promise<Buffer> {
	if (Date.now() < inProcessCaptureStalledUntil) {
		return await captureWindowScreenshotWhileStalled(targetSize, windowId, format, quality);
	}
	const startedAt = Date.now();
	try {
		const captured = await captureWindowImageAsync(windowId, targetSize.width, targetSize.height, format, quality);
		parseImageDimensions(captured.data);
		return captured.data;
	} catch (error) {
		if (error instanceof CaptureMaskedError) {
			throw error;
		}
		assertScreenCaptureAllowed();
		if (classifyCaptureFailure(error) !== "transient") {
			return await captureWindowScreenshotViaCli(targetSize, windowId, format, quality);
		}
		if (Date.now() - startedAt >= CAPTURE_STALL_MILLISECONDS) {
			inProcessCaptureStalledUntil = Date.now() + CAPTURE_STALL_COOLDOWN_MILLISECONDS;
			return await captureWindowScreenshotWhileStalled(targetSize, windowId, format, quality);
		}
		try {
			const retried = await captureWindowImageAsync(windowId, targetSize.width, targetSize.height, format, quality);
			parseImageDimensions(retried.data);
			return retried.data;
		} catch {
			const message = error instanceof Error ? error.message : String(error);
			throw new Error(`window capture failed (transient): ${message}`);
		}
	}
}

async function captureWindowScreenshotViaCli(
	targetSize: { readonly width: number; readonly height: number },
	windowId: number,
	format: "png" | "jpeg",
	quality: number,
): Promise<Buffer> {
	assertWindowCaptureNotMasked(windowId);
	const captureCommand = `screencapture -x -o -l ${windowId} -t png "$tmp"`;
	const resizeCommand =
		format === "jpeg"
			? 'sips -s format jpeg -s formatOptions "$4" -z "$2" "$1" "$tmp" --out "$out" >/dev/null'
			: 'sips -z "$2" "$1" "$tmp" --out "$out" >/dev/null';
	const script = [
		"set -eu",
		'tmp=$(mktemp "${TMPDIR:-/tmp}/opencua-shot.XXXXXX")',
		'out=""',
		'cleanup() { rm -f "$tmp"; if [ -n "$out" ]; then rm -f "$out"; fi; }',
		"trap cleanup EXIT",
		captureCommand,
		'out=$(mktemp "${TMPDIR:-/tmp}/opencua-shot-resized.XXXXXX")',
		resizeCommand,
		'cat "$out"',
	].join("\n");
	const result = await execFileAsync(
		"sh",
		[
			"-c",
			script,
			"opencua-screenshot",
			String(targetSize.width),
			String(targetSize.height),
			format,
			String(Math.max(1, Math.min(100, Math.round(quality)))),
		],
		{
			encoding: "buffer",
			maxBuffer: SCREENSHOT_MAX_BUFFER_BYTES,
			timeout: SCREENSHOT_TIMEOUT_MILLISECONDS,
		},
	);
	const data = execFileStdoutBuffer(result);
	parseImageDimensions(data);
	return data;
}

async function getFinderDesktopBounds(): Promise<{ width: number; height: number }> {
	const result = await execFileAsync(
		"osascript",
		["-e", 'tell application "Finder" to get bounds of window of desktop'],
		{
			encoding: "utf8",
			timeout: FINDER_DESKTOP_BOUNDS_TIMEOUT_MILLISECONDS,
		},
	);
	const bounds = parseFinderDesktopBounds(execFileStdout(result));
	if (bounds === undefined) {
		throw new Error("Failed to parse Finder desktop bounds");
	}
	return bounds;
}

function parseFinderDesktopBounds(output: string): { width: number; height: number } | undefined {
	const match = output.match(
		/(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)/,
	);
	if (match === null) {
		return undefined;
	}
	const left = finiteNumber(match[1]);
	const top = finiteNumber(match[2]);
	const right = finiteNumber(match[3]);
	const bottom = finiteNumber(match[4]);
	if (left === undefined || top === undefined || right === undefined || bottom === undefined) {
		return undefined;
	}
	return positiveSize(right - left, bottom - top);
}

export function parseSystemProfilerLogicalScreenSize(output: string): { width: number; height: number } | undefined {
	const uiLooksLike = parseFirstSize(output, /UI Looks like:\s*(\d+)\s*[x×]\s*(\d+)/i);
	if (uiLooksLike !== undefined) {
		return uiLooksLike;
	}

	const resolutionLines = output
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => /^Resolution:/i.test(line));
	for (const line of resolutionLines) {
		if (/Retina/i.test(line)) {
			continue;
		}
		const size = parseFirstSize(line, /(\d+)\s*[x×]\s*(\d+)/);
		if (size !== undefined) {
			return size;
		}
	}

	for (const line of resolutionLines) {
		const sizes = Array.from(line.matchAll(/(\d+)\s*[x×]\s*(\d+)/g), sizeFromMatch).filter(
			(size) => size !== undefined,
		);
		const smallestSize = smallestScreenSize(sizes);
		if (smallestSize === undefined) {
			continue;
		}
		return sizes.length > 1 ? smallestSize : retinaLogicalFallback(smallestSize);
	}

	return undefined;
}

function parseFirstSize(output: string, expression: RegExp): { width: number; height: number } | undefined {
	const match = output.match(expression);
	if (match === null) {
		return undefined;
	}
	return sizeFromMatch(match);
}

function sizeFromMatch(match: RegExpMatchArray): { width: number; height: number } | undefined {
	const width = positiveNumber(match[1]);
	const height = positiveNumber(match[2]);
	if (width === undefined || height === undefined) {
		return undefined;
	}
	return { width: Math.round(width), height: Math.round(height) };
}

function positiveNumber(value: string | undefined): number | undefined {
	if (value === undefined) {
		return undefined;
	}
	const numberValue = Number(value);
	return Number.isFinite(numberValue) && numberValue > 0 ? numberValue : undefined;
}

function finiteNumber(value: string | undefined): number | undefined {
	if (value === undefined) {
		return undefined;
	}
	const numberValue = Number(value);
	return Number.isFinite(numberValue) ? numberValue : undefined;
}

function positiveSize(width: number, height: number): { width: number; height: number } | undefined {
	if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
		return undefined;
	}
	return { width: Math.round(width), height: Math.round(height) };
}

function remapElementFramesToScreenshot(
	elements: readonly AXTreeElement[],
	viewport: ScreenshotViewport,
): AXTreeElement[] {
	return elements.map((element) => ({
		...element,
		frame: screenRectToScreenshot(element.frame, viewport),
	}));
}

function resolveDisplayInfo(id: number): DisplayInfo {
	const logical = getMainDisplayLogicalSize();
	let nativePixel: { width: number; height: number } | undefined;
	try {
		nativePixel = getMainDisplayNativePixelSize();
	} catch {
		nativePixel = undefined;
	}
	const metadata = resolveDisplayMetadata(nativePixel === undefined ? { logical } : { logical, nativePixel });
	return { ...metadata, id, isMain: true, x: 0, y: 0 };
}

/**
 * A window's bounds once any Space switch has finished sliding it. While macOS animates a Space change, the
 * WindowServer lists every window of the incoming Space shifted along x by the slide's progress (a live probe read
 * TextEdit 309 -> 1288 and Calculator 740 -> 1719 in the same listing, both back about 100 ms later, while their AX
 * frames never moved). Two equal reads one poll apart mean no slide is in progress; the wait is bounded.
 */
async function settledWindowBounds(read: () => Promise<Rect | undefined>): Promise<Rect | undefined> {
	let previous = await read();
	const deadline = Date.now() + SPACE_SLIDE_WAIT_MILLISECONDS;
	while (previous !== undefined && Date.now() < deadline) {
		await new Promise((resolve) => setTimeout(resolve, SPACE_SLIDE_POLL_MILLISECONDS));
		const next = await read();
		if (next === undefined || sameRect(previous, next)) {
			return next;
		}
		previous = next;
	}
	return previous;
}

/** More elements than a read lists by default: what the window shows can come after thousands that are scrolled away. */
const IMAGE_MAX_ELEMENTS = 10_000;

/** What the window holds, leaving the ids of the last read as they are; undefined when the app does not answer. */
function readWindowTree(
	pid: number,
	{ id }: Pick<SkyLightTargetWindow, "id">,
): ReturnType<typeof extractAccessibilityTree> | undefined {
	try {
		return extractAccessibilityTree(pid, {
			windowId: id,
			signatureOnly: true,
			withoutActions: true,
			maxElements: IMAGE_MAX_ELEMENTS,
		});
	} catch {
		return undefined;
	}
}

type WindowImage = Pick<ScreenshotResult, "data" | "width" | "height">;

/** Where an image of the window shows the text of secret fields in any of these reads of it, in the image's pixels. */
function secretFramesOf(
	trees: readonly (ReturnType<typeof extractAccessibilityTree> | undefined)[],
	viewport: ScreenshotViewport,
): Rect[] {
	return trees.flatMap((tree) =>
		tree === undefined
			? []
			: secretFrames(markSecretContents(normalizeAxTree(remapElementFramesToScreenshot(tree.elements, viewport)))),
	);
}

function coverScreenshot(
	screenshot: Pick<ScreenshotResult, "data">,
	hidden: readonly Rect[],
): Pick<ScreenshotResult, "data" | "mimeType"> {
	const format = sniffImageMimeType(screenshot.data) === "image/png" ? "png" : "jpeg";
	const data = coverImageRegions(screenshot.data, hidden, format, SCREENSHOT_QUALITY);
	return { data, mimeType: sniffImageMimeType(data) };
}

interface ObservationCaptureRequest {
	readonly pid: number;
	readonly settleMs: number;
	/** Undefined when the observation skips the accessibility tree. */
	readonly walkOptions: AccessibilityTreeOptions | undefined;
	/** Undefined when the observation carries no image. */
	readonly screenshot:
		| {
				readonly size: { readonly width: number; readonly height: number };
				readonly window: SkyLightTargetWindow | undefined;
		  }
		| undefined;
}

/** Whether a read tells of all the window holds: it reached the window's content and got to its end. */
function isCompleteRead(tree: ReturnType<typeof extractAccessibilityTree> | undefined): boolean {
	return (
		tree?.axAvailable === true &&
		tree.truncated === false &&
		tree.windowUnresolved !== true &&
		tree.windowContentUnavailable !== true
	);
}

/** What reading a window again beside its image found (see lateWindowTree). */
interface LateReads {
	readonly reads: readonly ReturnType<typeof extractAccessibilityTree>[];
	/** Whether accessibility told of all this image can show; else the image is checked by its text. */
	readonly isChecked: boolean;
}

interface CapturedObservation {
	readonly screenshot: ScreenshotResult | undefined;
	readonly tree: ReturnType<typeof extractAccessibilityTree> | undefined;
	/** The window as read beside an image, each time it was: what any of them shows as a secret, the image must not show. */
	readonly windowTrees?: readonly ReturnType<typeof extractAccessibilityTree>[];
	/** Set when the window image failed transiently (twice): the observation keeps its elements and token. */
	readonly captureFailed?: string;
	/** Set when Screen Recording was revoked while the image was captured: no image, and nothing that would ask for it. */
	readonly recordingRefused?: true;
	/** Set when the image shows, or may show, a secret that could not be covered: it is not given out. */
	readonly uncovered?: true;
	/** For an image of a window: see LateReads. Other observations made meanwhile have their own. */
	readonly isChecked?: boolean;
	/** Set when the window belongs to a masked app: no image, on purpose; the elements and token stay. */
	readonly masked?: true;
}

/**
 * The app an observation targets, after releasing element snapshots of apps that have quit. A known pid is looked up
 * on its own: enumerating every running app costs tens of milliseconds, while asking whether each snapshot's app
 * still runs answers the same question for the few pids that hold one.
 */
async function resolveObservedApp(targetPid: number | undefined): Promise<RunningAppInfo> {
	if (targetPid === undefined) {
		const apps = await getRunningMacOSApps();
		releaseSnapshotsForExitedPids(apps.map((runningApp) => runningApp.pid));
		return resolveTargetApp(apps, targetPid);
	}
	const snapshots = accessibilitySnapshotPids();
	const stillRunning: number[] = [];
	for (const pid of snapshots) {
		if (pid !== targetPid && (await findRunningApp(pid)) !== undefined) {
			stillRunning.push(pid);
		}
	}
	const app = await findRunningApp(targetPid);
	if (app !== undefined && snapshots.includes(targetPid)) stillRunning.push(targetPid);
	releaseSnapshotsForExitedPids(stillRunning);
	if (app === undefined) {
		throw appNotRunning(`No running app matched pid ${targetPid}`);
	}
	return app;
}

function resolveTargetApp(apps: readonly RunningAppInfo[], targetPid: number | undefined): RunningAppInfo {
	if (targetPid !== undefined) {
		const app = apps.find((candidate) => candidate.pid === targetPid);
		if (app === undefined) {
			throw appNotRunning(`No running app matched pid ${targetPid}`);
		}
		return app;
	}
	const frontmost = apps.find((candidate) => candidate.isActive);
	if (frontmost === undefined) {
		throw new Error("No frontmost application available");
	}
	return frontmost;
}

function smallestScreenSize(
	sizes: ReadonlyArray<{ readonly width: number; readonly height: number }>,
): { width: number; height: number } | undefined {
	let smallest: { width: number; height: number } | undefined;
	for (const size of sizes) {
		if (smallest === undefined || size.width * size.height < smallest.width * smallest.height) {
			smallest = { width: size.width, height: size.height };
		}
	}
	return smallest;
}

function retinaLogicalFallback(size: { readonly width: number; readonly height: number }): {
	width: number;
	height: number;
} {
	if (size.width % 2 === 0 && size.height % 2 === 0) {
		return { width: size.width / 2, height: size.height / 2 };
	}
	return { width: size.width, height: size.height };
}

/**
 * Whether app `pid` is the person's front app, the one the WindowServer has in front. Not the app's own AXFrontmost:
 * an app behind the person's that an OpenCUA process told it is active (this one's or another session's) reports
 * itself frontmost while the person still uses their app.
 */
function isPersonsFrontApp(pid: number): boolean {
	return frontmostPid() === pid;
}

/** What a window had selected for a Copy: the names of its selected items, or its field's selected text. */
type WindowSelection = { readonly items: readonly string[] } | { readonly text: string };

/** Whether the clipboard holds `selection`: those items' files, by name, or that very text. */
function holdsSelection(clipboard: ClipboardReadResult, selection: WindowSelection): boolean {
	if ("text" in selection) {
		return clipboard.text === selection.text;
	}
	const names = clipboard.fileUrls.map(fileUrlName);
	return names.length === selection.items.length && names.every((name) => selection.items.includes(name));
}

function fileUrlName(url: string): string {
	try {
		return basename(fileURLToPath(url));
	} catch {
		// Not a file URL: it names no item of the window.
		return "";
	}
}

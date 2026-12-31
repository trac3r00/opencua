import type { AppInfo, AppState, OcrTextEntry } from "../accessibility/types.js";
import type {
	AppStateOptions,
	ComputerCapabilities,
	DragOptions,
	InputDelivery,
	KeyOptions,
	PinchOptions,
	Point,
	PointerOptions,
	Rect,
	ScreenshotOptions,
	ScrollOptions,
	SelectTextOptions,
} from "../types/index.js";
import type { ScreenshotViewport } from "./viewport.js";

export interface ScreenshotResult {
	data: Buffer;
	mimeType: "image/png" | "image/jpeg";
	width: number;
	height: number;
}

/** Text read from the pixels of an app window, or why the pixels could not be read. */
export type WindowTextRead =
	| { readonly entries: readonly OcrTextEntry[] }
	| { readonly unavailable: "screen-recording-permission" | "no-window" | "recognition-failed" };

/** What a click at a point would reach, as the target app's own accessibility hit test answers it. */
export type ElementHit =
	| { readonly hit: "target" }
	| { readonly hit: "covered"; readonly role: string; readonly label?: string; readonly within?: string }
	| { readonly hit: "unknown" };

export interface ComputerInterface {
	readonly capabilities: ComputerCapabilities;
	/**
	 * How this computer delivers input: "attended" may lease the foreground for a targeted
	 * action, "background" posts to the target process without touching the frontmost app.
	 * Platforms that do not distinguish the two leave it undefined.
	 */
	readonly delivery?: InputDelivery;

	screenshot(options?: ScreenshotOptions): Promise<ScreenshotResult>;
	/**
	 * The app input goes to when no input scope names one (see withTargetedApp and runInInputScope). One value
	 * shared by every call, so it suits a single-action caller such as the CLI; calls that can overlap must aim
	 * their input through a scope instead.
	 */
	setTarget(pid?: number): void;
	move(position: Point): Promise<void>;
	click(position: Point, options?: PointerOptions): Promise<void>;
	rightClick(position: Point, options?: PointerOptions): Promise<void>;
	middleClick(position: Point, options?: PointerOptions): Promise<void>;
	doubleClick(position: Point, options?: PointerOptions): Promise<void>;
	type(text: string): Promise<void>;
	key(key: string, options?: KeyOptions): Promise<void>;
	scroll(options: ScrollOptions): Promise<void>;
	drag(options: DragOptions): Promise<void>;
	pinch?(options: PinchOptions): Promise<void>;
	getCursorPosition(): Promise<Point>;
	getScreenSize(): Promise<{ width: number; height: number }>;
	getAppState(targetPid?: number, options?: AppStateOptions): Promise<AppState>;
	/**
	 * Refuses when `observationKey` is not the observation currently backing element ids for this
	 * app. Callers hold the key from the state whose ids they are about to use; this is what stops
	 * an index outliving the tree it was derived from and silently naming another control.
	 */
	assertObservationCurrent(targetPid: number, observationKey: string): void;
	/**
	 * Viewport that maps a window screenshot onto global logical screen coordinates.
	 * Inside an input scope bound to a window, this is that window's observation, not
	 * the last window any session read for `targetPid`. Unscoped, it is the most recent
	 * `get_app_state` screenshot for `targetPid`. When no observation is stored, the
	 * host may derive a viewport from the live target window. Undefined when no
	 * window-scoped screenshot is available.
	 */
	getScreenshotViewport(targetPid: number): Promise<ScreenshotViewport | undefined>;
	listApps(): Promise<AppInfo[]>;
	/**
	 * Running apps with identity only (name, bundle id, pid, frontmost) and no usage enrichment.
	 * Name resolution needs nothing more, and enriching every app costs a spawned `mdls` per call.
	 * Always read fresh: a cached pid would name a recycled process. Callers fall back to
	 * {@link ComputerInterface.listApps} when an implementation does not provide it.
	 */
	listAppIdentities?(): Promise<AppInfo[]>;
	/**
	 * The running app under this pid, identity only, or undefined when none runs under it. It asks about one
	 * process, so confirming a pid resolved earlier costs a fraction of enumerating every app again.
	 */
	appWithPid?(pid: number): Promise<AppInfo | undefined>;
	/**
	 * Write a value to an element over accessibility, never with keys. A date picker takes a date, a time or both in
	 * any usual form (`2027-01-15`, `9:00 AM`, `2027-01-15 09:00`) and reads back as the first of those forms.
	 */
	setValue(targetPid: number, elementIndex: number, value: string): Promise<void>;
	/**
	 * The keys the latest {@link ComputerInterface.setValue} on app `pid` left to be typed, since this was last asked: a
	 * date picker that takes no value over accessibility was given the keyboard focus instead, and these keys enter the
	 * value. Asking clears them. A computer without the method leaves none: {@link setElementValue} is the write that
	 * types them.
	 */
	takeValueKeys?(pid: number): string | undefined;
	/**
	 * Resolves to whether the element reported the requested range as its selection afterwards, when the driver read
	 * that back; a driver that does not resolves to undefined.
	 */
	selectText(
		targetPid: number,
		elementIndex: number,
		options: SelectTextOptions,
	): Promise<{ readonly verified: boolean } | undefined>;
	performAction(targetPid: number, elementIndex: number, action: string): Promise<void>;
	pressAtPosition(targetPid: number, position: Point): Promise<boolean>;
	/**
	 * Screen frame (global logical points) of an element from the current observation, or
	 * undefined when it reports none. Lets an action fall back from an accessibility press the
	 * control does not support to a click at the control's centre instead of failing.
	 */
	elementFrame?(targetPid: number, elementIndex: number): Promise<Rect | undefined>;
	/** Whether this current observed element belongs to a live web accessibility subtree. */
	isWebElement?(targetPid: number, elementIndex: number): Promise<boolean>;
	/**
	 * Whether this current observed element is a row of an Open or Save panel's file list, or sits in one: only
	 * accessibility sets that list's selection (`select`, `select_add`), a pointer click sent to the app does not.
	 */
	filePanelRow?(targetPid: number, elementIndex: number): Promise<boolean>;
	/**
	 * Whether this current observed element is the default button of an Open or Save panel: a click on it is the panel's
	 * Return, since an accessibility press of a button the panel service draws can leave the app waiting on that service.
	 */
	filePanelDefaultButton?(targetPid: number, elementIndex: number): Promise<boolean>;
	/**
	 * Whether this current observed element is the path field of a file panel's Go to Folder sheet: confirming it means
	 * Return on the sheet, which goes to the folder, since the field's own AXConfirm only ends its editing.
	 */
	goToFolderPathField?(targetPid: number, elementIndex: number): Promise<boolean>;
	/**
	 * Whether this current observed element is the text a list row shows its name in, not the row: a press of it selects
	 * nothing, the row's selection (`select`) is what a click on it means.
	 */
	rowTextField?(targetPid: number, elementIndex: number): Promise<boolean>;
	/**
	 * The app a UI service process (the file panel service, a share sheet's service) draws its windows for, by that
	 * process's pid; undefined for any other process. A window such a service opens is its client app's.
	 */
	serviceClientPid?(pid: number): number | undefined;
	/**
	 * The window each of the app's sheets is attached to, by window id: a Save sheet to its document, a Go to Folder
	 * sheet to the Save sheet under it. Undefined when it cannot be read.
	 */
	sheetOwners?(pid: number): ReadonlyMap<number, number> | undefined;
	/**
	 * Whether the app names window `windowId` among its accessibility windows. A popover or a menu is a window to the
	 * WindowServer and none to accessibility: it cannot be observed by its own id, and its controls are read through the
	 * window it belongs to.
	 */
	accessibilityWindow?(pid: number, windowId: number): boolean;
	/**
	 * What the app's own hit test finds at a screen point (global logical points), relative to an observed element:
	 * the element or part of it, something of the app covering it (a sheet, popover or overlay), or unknown.
	 */
	elementHitAt?(targetPid: number, elementIndex: number, point: Point): Promise<ElementHit>;
	/** Start the drawn cursor toward a click point ahead of the click; sends nothing to the app. */
	aimPointer?(targetPid: number, point: Point): void;
	/**
	 * Outline the part of the app's marked window the agent reads or is about to act in (global logical points): a
	 * short-lived cue inside the window's border; sends nothing to the app.
	 */
	showReadingRegion?(targetPid: number, frame: Rect): void;
	/** Give the web page holding an observed control keyboard focus before a pointer click; true when moved. */
	focusWebPage?(targetPid: number, elementIndex: number): Promise<boolean>;
	/**
	 * Scroll an observed element into view through accessibility (AXScrollToVisible), with no pointer
	 * and no keyboard. Resolves to the element's settled on-screen frame (global logical points) and
	 * accepts its new position as its observed one; undefined when the element does not advertise the action.
	 */
	scrollElementIntoView?(targetPid: number, elementIndex: number): Promise<Rect | undefined>;
	/**
	 * The settled on-screen frame (global logical points) of an observed element that may have moved since it
	 * was observed, because its scroll area scrolled. Accepts the new position as its observed one, so actions
	 * on its id keep working. Reads just that element: no tree walk.
	 */
	refreshElementFrame?(targetPid: number, elementIndex: number): Promise<Rect | undefined>;
	/**
	 * Read the text of the observed window from a capture of it, frames in global logical points. Never
	 * triggers the Screen Recording prompt: without the permission it answers `unavailable`.
	 * With `region` (global logical points) only that part of the window, widened by a few points, is cut
	 * from the capture and recognised, so only text inside it comes back.
	 */
	recognizeWindowText?(targetPid: number, options?: { readonly region?: Rect }): Promise<WindowTextRead>;
	/** Show the drawn agent cursor at a point (it glides there); never moves the real pointer. */
	showPointerAt?(position: Point, press: boolean): void;
	/**
	 * Take the drawn cursor to a control of the menu bar, the Dock or a system panel (global logical points), over every
	 * window, and resolve once it is there. Sends nothing; `hideScreenPointer` takes it down.
	 */
	glideScreenPointer?(position: Point): Promise<void>;
	hideScreenPointer?(): void;
	/** The task ended: release what it held on the apps it drove (activation, window marks, the idle-sleep hold). */
	endTask?(): void;
	typeIntoFocused(targetPid: number, text: string, options?: { readonly settleWrite?: boolean }): Promise<boolean>;
	close(): Promise<void>;
}

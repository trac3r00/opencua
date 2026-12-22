import type { IphoneMirroringStatus } from "../platform/iphone-mirroring.js";
import type { SystemPrompt } from "../platform/system-prompts.js";
export interface AXTreeElement {
	/**
	 * What the element is acted on by. From a one-shot read it is the element's position in that walk. A computer that
	 * holds a session (MacOSHostComputerOptions.stableElementIds) gives an element one id for as long as it is in its
	 * window: the id never names another role or label, and one whose element is gone names nothing.
	 */
	id: number;
	role: string;
	label: string | null;
	value: string | null;
	/** macOS confirmed AXValue is writable (true) or read-only (false) on this text control. Absent if unknown. */
	valueSettable?: boolean;
	/**
	 * Element bounds. When the screenshot is scoped to a single window
	 * ({@link AppState.windowBounds} is set), the frame is in that window
	 * screenshot's pixel space so it shares one coordinate system with the
	 * screenshot. Otherwise it is in global logical screen points.
	 */
	frame: { x: number; y: number; width: number; height: number };
	actions: string[];
	children: number[];
	/** A table or outline row that is part of the selection (a file picked in an Open panel); absent otherwise. */
	selected?: true;
	/** A field that hides what is typed into it (a password): nothing about it is ever learned; absent otherwise. */
	secure?: true;
}

/**
 * A sheet, popover, dialog or modal window the accessibility walk found over the app's content. Input to the
 * content under it is blocked until it is answered, so it is acted on first.
 */
export interface AXOverlay {
	/** Element id of the overlay in the same walk. */
	readonly elementId: number;
	/** AXSheet, AXPopover, the dialog subrole (AXDialog, AXSystemDialog), or AXWindow for a modal window. */
	readonly role: string;
	readonly title: string | null;
	/** Same space as {@link AXTreeElement.frame}. */
	readonly frame: AXTreeElement["frame"];
}

export interface DisplayInfo {
	readonly id?: number;
	readonly isMain?: boolean;
	readonly x?: number;
	readonly y?: number;
	readonly width: number;
	readonly height: number;
	readonly scaleFactor: number;
}

export interface DisplayInventoryEntry extends DisplayInfo {
	readonly id: number;
	readonly x: number;
	readonly y: number;
}

/** An online display and the Space it shows now, when the WindowServer says. */
export interface DisplaySpaceEntry extends DisplayInventoryEntry {
	readonly activeSpaceId?: number;
}

export interface AxTreeChangeSummary {
	added: number;
	removed: number;
	changed: number;
}

/**
 * The element-level accessibility diff: the actual elements that were added,
 * removed, and changed between two snapshots. This is the token-efficient
 * observation the model reads to see *what* changed, not just *how much*
 * ({@link AxTreeChangeSummary}).
 */
export interface AxTreeChanges {
	added: AXTreeElement[];
	removed: AXTreeElement[];
	changed: Array<{ before: AXTreeElement; after: AXTreeElement }>;
}

/** One window of an app that input could target, as reported back on an observation. */
export interface WindowInventoryEntry {
	readonly id: number;
	readonly title: string;
	readonly bounds: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
	readonly displayIds?: readonly number[];
	readonly displayId?: number;
}

/** AppKit's Open or Save panel. */
export type FilePanelKind = "open" | "save";

export interface FocusedDialog {
	readonly windowId: number;
	/** AXSheet, the dialog subrole (AXDialog, AXSystemDialog), or AXWindow for an app-modal window. */
	readonly role: string;
	readonly title?: string;
	readonly ownerWindowId?: number;
	/** The dialog is AppKit's Open or Save panel; an Open panel that closes may have opened documents. */
	readonly filePanel?: FilePanelKind;
}

export interface AppState {
	app: string;
	bundleId: string;
	pid: number;
	/**
	 * Whether an opencua-owned surface's page is playing sound and when that last changed (epoch ms). Only owned
	 * surfaces report it; the person's own apps are never listened to.
	 */
	audio?: {
		readonly playing: boolean;
		readonly changedAt: number;
		readonly level?: {
			readonly rmsDb: number;
			readonly peakDb: number;
			readonly bands: readonly number[];
			readonly at: number;
		};
		readonly gpuPid?: number;
	};
	frontmost: boolean;
	axAvailable: boolean;
	/**
	 * Why `axAvailable` is false: this process lacks Accessibility trust, or the app answered with no tree. Absent
	 * when the tree was read or not asked for.
	 */
	axUnavailable?: AxUnavailableReason;
	elements: AXTreeElement[];
	screenshotBase64: string;
	screenshotWidth: number;
	screenshotHeight: number;
	screenshotMimeType?: "image/png" | "image/jpeg";
	/** The display the observed window is on (most of its area); the main display when there is no window on one. */
	display: DisplayInfo;
	/** Every online display in global logical coordinates; undefined if inventory is unavailable. */
	displays?: readonly DisplayInventoryEntry[];
	/**
	 * Key of the observation these element ids came from. A caller that intends to act on an id
	 * passes this back so the driver can prove the ids are still the current observation rather
	 * than ones an earlier walk produced.
	 */
	observationKey?: string;
	/**
	 * Whether the accessibility tree or the screenshot is the more reliable
	 * perception channel for this screen ("ax" or "image"). When "image", the
	 * tree is sparse or image-dominated, so prefer the screenshot (vision).
	 */
	contentKind?: import("./content-kind.js").ContentKind;
	axChangeSummary?: AxTreeChangeSummary;
	/**
	 * True when `elements` was intentionally omitted from this result because a
	 * diff-only observation replaced the tree with {@link axChanges}. Consumers that
	 * need element ids must ask for a full observation.
	 */
	treeOmitted?: boolean;
	/**
	 * True when `elements` is empty because the caller asked for a capture-only observation
	 * (`includeAccessibilityTree: false`) rather than because the app exposed no tree. Consumers
	 * that need element ids must ask for a tree observation.
	 */
	treeSkipped?: boolean;
	/**
	 * True when `elements` is incomplete because the element budget was reached or descendants were omitted
	 * at the depth limit. Raise `max_elements` for budget truncation, or observe a subtree
	 * to explore descendants omitted at the depth limit.
	 */
	elementsTruncated?: boolean;
	/**
	 * True when the app answered too slowly and the read stopped at its time budget: `elements` holds what was read
	 * by then (also `elementsTruncated`), and those ids are valid. Observe a subtree or use a query for the rest.
	 */
	readTimedOut?: boolean;
	/** Sheets, popovers, dialogs and modal windows over the content, in walk order; absent when none. */
	overlays?: readonly AXOverlay[];
	/**
	 * The element-level diff from the previous `get_app_state` call for this app,
	 * present when a prior snapshot exists. Prefer this over re-reading the full
	 * `elements` tree when you only need to know what changed.
	 */
	axChanges?: AxTreeChanges;
	appInstructions?: string;
	mirroring?: IphoneMirroringStatus;
	/**
	 * Target window rect in global logical screen points, present when the
	 * screenshot is scoped to a single app window. Screenshot pixel coordinates
	 * map onto the screen through this rect.
	 */
	windowBounds?: { x: number; y: number; width: number; height: number };
	/** Display containing the observed window, when its global bounds intersect one. */
	windowDisplayId?: number;
	/** Displays intersecting the observed window, ordered by intersection area descending. */
	windowDisplayIds?: readonly number[];
	/** The window's two largest display overlaps are within 10% of each other, so `display` is a near tie. */
	windowDisplayAmbiguous?: boolean;
	/** The Spaces the observed window is on, and whether a display shows one of them now. */
	space?: { readonly ids: readonly number[]; readonly current: boolean };
	/** The WindowServer could not place the observed window on a Space (unreadable, or a window on every Space). */
	spaceUnknown?: boolean;
	/** WindowServer id of the window this observation was scoped to. */
	windowId?: number;
	/** Title of that window, when the window server reports one. */
	windowTitle?: string;
	/**
	 * The app's focused window when it is a sheet, a dialog or an app-modal window (a Save or Open panel, an alert),
	 * whether or not it is the observed window; `ownerWindowId` is the window a sheet is attached to.
	 */
	focusedDialog?: FocusedDialog;
	/**
	 * Every window of this app that input could target, present when there is more than one,
	 * so a caller can pick explicitly instead of relying on the driver's default choice.
	 */
	windowCandidates?: readonly WindowInventoryEntry[];
	/**
	 * The app answered accessibility with application elements where its windows should be, which
	 * is what a session without the physical console gets: window content cannot be read or acted
	 * on over accessibility, only the menu bar can. {@link ocrText} is the window read from pixels.
	 */
	windowContentUnavailable?: boolean;
	/**
	 * The observed window is not on screen: on a Space no display shows, minimized into the Dock, hidden with its
	 * app, or positioned off-display / not drawn while its app remains unhidden. Background delivery reads it where it
	 * is, through its own accessibility window, which the app must expose: a window it keeps out of accessibility is
	 * refused (WINDOW_NOT_ACCESSIBLE), never read through the app's root. Nothing raised, restored or moved it, and
	 * the person's Space did not change.
	 */
	windowOffscreen?: "other-space" | "minimized" | "hidden" | "offscreen";
	/**
	 * The app has no window (launched hidden, or every window closed): the observation is the app's own elements, its
	 * menu bar, with no image. Menu commands work on it; input that needs a window is refused.
	 */
	windowless?: true;
	/**
	 * An app-level read (app_only) of an app that has windows: its menu bar, bound to none of them, with no image. Menu
	 * commands work on it as on a windowless app's; input that needs a window is refused.
	 */
	appOnly?: true;
	/**
	 * The window a read that named none would have taken (the app's focused one) and left alone because it is the person's
	 * own document: no OpenCUA session opened or named it. The read is app-level (appOnly) instead.
	 */
	unboundWindow?: { readonly windowId: number; readonly title: string };
	/** Text recognized in the window image with its screen frame, present when window content is unavailable. */
	ocrText?: readonly OcrTextEntry[];
	/**
	 * Why an observation that asked for an image carries none: this process lacks the Screen Recording
	 * permission and capturing anyway would raise macOS's permission prompt over the person's work.
	 */
	screenshotUnavailable?:
		| "screen-recording-permission"
		| "window-capture-failed"
		| "credentials-not-covered"
		| "capture-masked"
		| "window-minimized"
		| "screen-locked";
	/**
	 * The window belongs to a password manager or an authentication prompt: captures mask it (no image), while its
	 * elements and input work as usual. See MASKED_CAPTURE_BUNDLE_IDS.
	 */
	masked?: true;
	/**
	 * Dialogs macOS itself has on screen (a permission request, a password sheet, a system alert).
	 * They belong to no app being driven, can block input or capture, and only the person can answer.
	 */
	systemPrompts?: readonly SystemPrompt[];
}

export type AxUnavailableReason = "accessibility-permission" | "app-not-accessible";

export interface OcrTextEntry {
	readonly text: string;
	readonly confidence: number;
	/** Screen frame in global logical points, the same space as element frames and click points. */
	readonly frame: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
}

export interface SkyshotResult {
	appState: AppState;
	captureTimestampMs: number;
}

export interface AppInfo {
	name: string;
	bundleId: string;
	pid: number;
	isRunning: boolean;
	isFrontmost?: boolean;
	/** The app bundle's path on disk (`/Applications/zoom.us.app`), when the platform reports one. */
	path?: string;
	lastUsedDate?: string;
	useCount?: number;
}

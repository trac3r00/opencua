import { existsSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { KoffiFunc } from "koffi";
import { listedActionFor } from "../../accessibility/custom-actions.js";
import {
	COMPONENT_FIELD_DEPTH,
	DATE_TIME_FORMS,
	type DateTimeComponent,
	type DateTimeFields,
	type DateTimeShape,
	composePickerValues,
	dateTimeComponentOf,
	dateTimeComponentTexts,
	dateTimeKeyboardText,
	formatDateTime,
	isDateTimePickerRole,
	parseDateTimeText,
	resolveDateTime,
	shapeFromPickerElements,
	shownDateTimeFields,
} from "../../accessibility/date-time-value.js";
import type { AXOverlay, AXTreeElement, AxUnavailableReason, FilePanelKind } from "../../accessibility/types.js";
import { currentCursorIdentity } from "../../computer/cursor-scope.js";
import { requireAttendedHostDelivery } from "../../computer/host-interaction-policy.js";
import { ToolFailure } from "../../computer/tool-failure.js";
import { appNotAnswering } from "../ax-unanswered.js";
import { hasCursorLanes } from "../cursor-lanes.js";
import { SAVE_PANEL_NAME_FIELD, isPathLike, savePanelPathRefused } from "../save-panel-name.js";
import {
	type AxRestoreResult,
	DEFAULT_WALK_BUDGET,
	DEFAULT_WALK_DEPTH,
	createAxActivation,
	looksFlat,
} from "./ax-activation.js";
import type { RegionAxElement } from "./ax-region.js";
import { AX_ERROR_CANNOT_COMPLETE, isAxMessagingTimeout, resolveAxMessagingTimeoutSeconds } from "./ax-timeout.js";
import {
	type CFArrayRef,
	type CFStringRef,
	type CFTypeRef,
	cfArrayLength,
	cfArrayValueAt,
	cfBooleanTrue,
	cfGetTypeId,
	cfRelease,
	cfRetain,
	fromCFBoolean,
	fromCFDate,
	fromCFNumber,
	fromCFString,
	isCFArray,
	isCFBoolean,
	isCFDate,
	isCFNull,
	isCFNumber,
	isCFString,
	toCFDate,
	toCFNumber,
	toCFString,
	withCFArray,
	withCFString,
} from "./corefoundation.js";
import { koffi } from "./koffi.js";
import { processExecutablePath } from "./process-info.js";
import { drawnWindowId } from "./window-shell.js";

export type { AxRestoreResult } from "./ax-activation.js";
export {
	DEFAULT_AX_MESSAGING_TIMEOUT_SECONDS,
	resolveAxMessagingTimeoutSeconds,
} from "./ax-timeout.js";

export type AXUIElementRef = CFTypeRef;
type AXValueRef = CFTypeRef;

export const K_AX_PRESS_ACTION = "AXPress";
export const K_AX_VALUE_ATTRIBUTE = "AXValue";
const K_AX_FOCUSED_UI_ELEMENT_ATTRIBUTE = "AXFocusedUIElement";
export const K_AX_ROLE_ATTRIBUTE = "AXRole";
export const K_AX_TITLE_ATTRIBUTE = "AXTitle";
export const K_AX_DESCRIPTION_ATTRIBUTE = "AXDescription";
const K_AX_POSITION_ATTRIBUTE = "AXPosition";
const K_AX_SIZE_ATTRIBUTE = "AXSize";
export const K_AX_CHILDREN_ATTRIBUTE = "AXChildren";
const K_AX_SUBROLE_ATTRIBUTE = "AXSubrole";
const K_AX_MODAL_ATTRIBUTE = "AXModal";
const K_AX_MAIN_ATTRIBUTE = "AXMain";
const K_AX_SELECTED_TEXT_ATTRIBUTE = "AXSelectedText";
export const K_AX_SELECTED_TEXT_RANGE_ATTRIBUTE = "AXSelectedTextRange";

const AX_SUCCESS = 0;
const AX_VALUE_CG_POINT = 1;
const AX_VALUE_CG_SIZE = 2;
const AX_VALUE_CG_RECT = 3;
const AX_VALUE_CF_RANGE = 4;
const DOUBLE_SIZE = 8;
const CG_PAIR_SIZE = DOUBLE_SIZE * 2;

interface AXElementSnapshot {
	readonly pid: number;
	readonly maxDepth: number;
	readonly maxElements: number;
	readonly scope: AXWalkScope;
	readonly elements: readonly AXUIElementRef[];
	/** What each observed id looked like, so an action can prove it still is that control. */
	readonly identity: readonly ObservedElementShape[];
	/** Bumped for every installed snapshot, so a caller can prove its ids are still current. */
	readonly generation: number;
}

interface ObservedElementShape {
	readonly role: string;
	readonly label: string | null;
	readonly y: number;
	/** A control that did not answer: the read kept its id and left its subtree unwalked. */
	readonly unread?: true;
	/** A title-bar button: the read left what is inside it unwalked, and a lookup by walking does the same. */
	readonly leaf?: true;
}

/**
 * Which part of the application tree a walk covered. Element ids are ordinals of one
 * exact traversal, so any later re-walk (refetching an element for an action) has to
 * repeat the same traversal or the ids would silently mean different controls.
 */
interface AXWalkScope {
	readonly windowId: number | undefined;
	readonly includeMenuBar: boolean;
	readonly scoped: boolean;
	readonly subtreeOf: number | undefined;
	/** Lists, tables and outlines were walked by the rows they show, so ordinals skip the rows they hold. */
	readonly visibleOnly: boolean;
	/** Only the menu bar was walked: an app-level observation bound to none of the app's windows. */
	readonly menuBarOnly?: true;
}

const MENU_BAR_SCOPE: AXWalkScope = {
	windowId: undefined,
	includeMenuBar: true,
	scoped: true,
	subtreeOf: undefined,
	visibleOnly: false,
	menuBarOnly: true,
};

const UNMATCHED_WINDOW_SCOPE: AXWalkScope = {
	windowId: undefined,
	includeMenuBar: true,
	scoped: false,
	subtreeOf: undefined,
	visibleOnly: false,
};

function walkKeyFor(scope: AXWalkScope, maxDepth: number, maxElements: number): string {
	return JSON.stringify([
		scope.scoped,
		scope.windowId ?? null,
		scope.includeMenuBar,
		scope.subtreeOf ?? null,
		maxDepth,
		maxElements,
		...(scope.visibleOnly ? [true] : []),
		...(scope.menuBarOnly === true ? ["menu-bar"] : []),
	]);
}

function unavailableWalkKey(maxDepth: number, maxElements: number): string {
	return `unavailable|${maxDepth}|${maxElements}`;
}

/** Roles that cannot carry an action, so their action list is not worth an extra AX round trip. */
const NON_ACTIONABLE_ROLES: ReadonlySet<string> = new Set([
	"AXApplication",
	"AXGroup",
	"AXImage",
	"AXLayoutArea",
	"AXLayoutItem",
	"AXMenu",
	"AXMenuBar",
	"AXScrollArea",
	"AXSplitter",
	"AXStaticText",
	"AXUnknown",
	"AXWindow",
]);

const K_AX_SELECTED_ATTRIBUTE = "AXSelected";

/** Attributes read in a single AX round trip per element, children included so the walk
 * does not spend a second round trip discovering them. */
const ELEMENT_FACT_ATTRIBUTES = [
	K_AX_ROLE_ATTRIBUTE,
	K_AX_TITLE_ATTRIBUTE,
	K_AX_DESCRIPTION_ATTRIBUTE,
	K_AX_VALUE_ATTRIBUTE,
	K_AX_POSITION_ATTRIBUTE,
	K_AX_SIZE_ATTRIBUTE,
	K_AX_CHILDREN_ATTRIBUTE,
	K_AX_SUBROLE_ATTRIBUTE,
	K_AX_MODAL_ATTRIBUTE,
	K_AX_SELECTED_ATTRIBUTE,
] as const;

/**
 * A window's close, zoom, minimize and full-screen buttons. The zoom button holds a glyph group that gains a child
 * while its app draws itself active and loses it again (read on TextEdit: one element more while this driver holds the
 * app active for an action), which would renumber every element walked after it between two reads. Nothing inside
 * these buttons is a control, so the walk stops at them.
 */
const TITLE_BAR_BUTTON_SUBROLES: ReadonlySet<string> = new Set([
	"AXCloseButton",
	"AXZoomButton",
	"AXMinimizeButton",
	"AXFullScreenButton",
]);

/** The subrole of a field that hides what is typed into it; its role is a plain AXTextField. */
const SECURE_TEXT_FIELD_SUBROLE = "AXSecureTextField";

function isTitleBarButton(facts: AXElementFacts): boolean {
	return facts.role === "AXButton" && facts.subrole !== null && TITLE_BAR_BUTTON_SUBROLES.has(facts.subrole);
}

interface AXElementFacts {
	readonly role: string;
	readonly label: string | null;
	readonly value: string | null;
	readonly frame: AXTreeElement["frame"];
	/** Read for windows, buttons and text fields only when attributes are read one by one; it only matters for them. */
	readonly subrole: string | null;
	readonly modal: boolean;
	/** A row that is part of its table's or outline's selection. */
	readonly selected: boolean;
	/** Retained child elements; the caller releases each one. */
	readonly children: readonly AXUIElementRef[];
}

/**
 * Each app's latest walk, which its element ids index. Where separate cursors drive one app (its windows split among
 * workers, an owned surface) each cursor keeps its own walk, so a sibling reading its window never renumbers the ids
 * this cursor acts on.
 */
const elementSnapshots = new Map<number | string, AXElementSnapshot>();
let nextSnapshotGeneration = 0;

function snapshotKey(pid: number): number | string {
	const identity = currentCursorIdentity();
	return identity !== undefined && hasCursorLanes(pid) ? `${pid}:${identity}` : pid;
}

const applicationServices = koffi.load("/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices");
const AX_UI_ELEMENT_REF = koffi.pointer("AXUIElementRef", koffi.opaque());
const AX_VALUE_REF = koffi.pointer("AXValueRef", koffi.opaque());

const AXIsProcessTrusted = applicationServices.func("AXIsProcessTrusted", "bool", []) as KoffiFunc<() => boolean>;

const AXUIElementGetTypeID = applicationServices.func("AXUIElementGetTypeID", "ulong", []) as KoffiFunc<() => number>;

const AXValueGetTypeID = applicationServices.func("AXValueGetTypeID", "ulong", []) as KoffiFunc<() => number>;

const AXValueGetType = applicationServices.func("AXValueGetType", "int32_t", [AX_VALUE_REF]) as KoffiFunc<
	(value: AXValueRef) => number
>;

const AXValueGetValue = applicationServices.func("AXValueGetValue", "bool", [
	AX_VALUE_REF,
	"int32_t",
	"void *",
]) as KoffiFunc<(value: AXValueRef, type: number, buffer: Buffer) => boolean>;

const AXUIElementCreateApplication = applicationServices.func("AXUIElementCreateApplication", AX_UI_ELEMENT_REF, [
	"int32_t",
]) as KoffiFunc<(pid: number) => AXUIElementRef | null>;

const AXUIElementCreateSystemWide = applicationServices.func(
	"AXUIElementCreateSystemWide",
	AX_UI_ELEMENT_REF,
	[],
) as KoffiFunc<() => AXUIElementRef | null>;

const AXUIElementCopyElementAtPosition = applicationServices.func(
	"int32_t AXUIElementCopyElementAtPosition(void *element, float x, float y, _Out_ void **target)",
) as KoffiFunc<(application: AXUIElementRef, x: number, y: number, target: Array<AXUIElementRef | null>) => number>;

const AXUIElementGetPid = applicationServices.func(
	"int32_t AXUIElementGetPid(void *element, _Out_ int32_t *pid)",
) as KoffiFunc<(element: AXUIElementRef, pidOut: Int32Array) => number>;

const AXUIElementPerformAction = applicationServices.func("AXUIElementPerformAction", "int32_t", [
	AX_UI_ELEMENT_REF,
	"void *",
]) as KoffiFunc<(element: AXUIElementRef, action: CFStringRef) => number>;

const AXUIElementSetAttributeValue = applicationServices.func("AXUIElementSetAttributeValue", "int32_t", [
	AX_UI_ELEMENT_REF,
	"void *",
	"void *",
]) as KoffiFunc<(element: AXUIElementRef, attribute: CFStringRef, value: CFTypeRef) => number>;

const AXUIElementCopyAttributeValue = applicationServices.func(
	"int32_t AXUIElementCopyAttributeValue(void *element, void *attribute, _Out_ void **value)",
) as KoffiFunc<(element: AXUIElementRef, attribute: CFStringRef, value: Array<CFTypeRef | null>) => number>;

let isAttributeSettableBinding:
	| KoffiFunc<(element: AXUIElementRef, attribute: CFStringRef, settable: Uint8Array) => number>
	| undefined;

function attributeSettableFunction(): NonNullable<typeof isAttributeSettableBinding> {
	isAttributeSettableBinding ??= applicationServices.func(
		"int32_t AXUIElementIsAttributeSettable(void *element, void *attribute, _Out_ uint8_t *settable)",
	) as NonNullable<typeof isAttributeSettableBinding>;
	return isAttributeSettableBinding;
}

/** A picker that cannot say whether it takes a write of `attribute` takes none. */
function isAttributeSettable(element: AXUIElementRef, attribute: string): boolean {
	const ask = attributeSettableFunction();
	const settable = new Uint8Array(1);
	const error = withCFString(attribute, (attributeReference) => ask(element, attributeReference, settable));
	if (error === AX_ERROR_CANNOT_COMPLETE) {
		assertAXSuccess("AXUIElementIsAttributeSettable", error);
	}
	return error === AX_SUCCESS && settable[0] !== 0;
}

/** Bound on first use: only the caret lookup needs them, so the rest of this module loads without them. */
let caretBindings:
	| {
			readonly copyParameterized: KoffiFunc<
				(
					element: AXUIElementRef,
					attribute: CFStringRef,
					parameter: CFTypeRef,
					value: Array<CFTypeRef | null>,
				) => number
			>;
			readonly createValue: KoffiFunc<(type: number, value: Buffer) => CFTypeRef | null>;
	  }
	| undefined;

function caretFunctions(): NonNullable<typeof caretBindings> {
	caretBindings ??= {
		copyParameterized: applicationServices.func(
			"int32_t AXUIElementCopyParameterizedAttributeValue(void *element, void *attribute, void *parameter, _Out_ void **value)",
		) as NonNullable<typeof caretBindings>["copyParameterized"],
		createValue: applicationServices.func("AXValueCreate", "void *", ["int32_t", "void *"]) as NonNullable<
			typeof caretBindings
		>["createValue"],
	};
	return caretBindings;
}

const AXUIElementCopyActionNames = applicationServices.func(
	"int32_t AXUIElementCopyActionNames(void *element, _Out_ void **actions)",
) as KoffiFunc<(element: AXUIElementRef, actions: Array<CFArrayRef | null>) => number>;

const AXUIElementCopyMultipleAttributeValues = applicationServices.func(
	"int32_t AXUIElementCopyMultipleAttributeValues(void *element, void *attributes, uint32_t options, _Out_ void **values)",
) as KoffiFunc<
	(element: AXUIElementRef, attributes: CFArrayRef, options: number, values: Array<CFArrayRef | null>) => number
>;

/**
 * Private SPI that maps an AX window element to its CGWindowID, the same one the
 * reference driver uses. Optional: when it is unavailable the walk keeps working
 * unscoped instead of guessing which AX window matches a WindowServer window.
 */
const AXUIElementGetWindowSpi = (() => {
	try {
		return applicationServices.func(
			"int32_t _AXUIElementGetWindow(void *element, _Out_ uint32_t *windowId)",
		) as KoffiFunc<(element: AXUIElementRef, windowId: Uint32Array) => number>;
	} catch {
		return null;
	}
})();

/**
 * Bounds how long one accessibility message may wait for its app to answer. Without it a busy app
 * — one that is loading a page or sitting on a modal sheet — leaves the AX call blocked with no
 * reply, which is the wedge that made every later observation of that app time out as well.
 * Optional: when the symbol is unavailable the system default applies.
 */
const AXUIElementSetMessagingTimeout = (() => {
	try {
		return applicationServices.func(
			"int32_t AXUIElementSetMessagingTimeout(void *element, float seconds)",
		) as KoffiFunc<(element: AXUIElementRef, seconds: number) => number>;
	} catch {
		return null;
	}
})();

function applyMessagingTimeout(element: AXUIElementRef): void {
	if (AXUIElementSetMessagingTimeout === null) {
		return;
	}
	const seconds = resolveAxMessagingTimeoutSeconds();
	if (seconds <= 0) {
		return;
	}
	AXUIElementSetMessagingTimeout(element, seconds);
}

/**
 * An app that cannot answer its own role is not an app without an accessibility tree: it is an app
 * that did not reply. Every per-attribute read in the walk is best-effort and swallows its error, so
 * without this probe that condition arrives as an empty tree after grinding through hundreds of
 * timed-out messages, indistinguishable from an app that genuinely publishes nothing. One message
 * up front turns it into a fast, named failure.
 */
function assertAppAnswersAccessibility(root: AXUIElementRef, pid: number): void {
	const error = withCFString(K_AX_ROLE_ATTRIBUTE, (attributeReference) => {
		const outValue: Array<CFTypeRef | null> = [null];
		return AXUIElementCopyAttributeValue(root, attributeReference, outValue);
	});
	if (error === AX_ERROR_CANNOT_COMPLETE) {
		throw appNotAnswering(pid, []);
	}
}

export interface AccessibilityTreeResult {
	readonly elements: AXTreeElement[];
	readonly axAvailable: boolean;
	/** Why the walk read nothing; present exactly when `axAvailable` is false. */
	readonly axUnavailable?: AxUnavailableReason;
	/** Title of the exactly matched AX window, never borrowed from an unmatched app-wide walk. */
	readonly windowTitle?: string;
	/**
	 * The walk was asked for a window the app does not expose over accessibility while it answers with other top-level
	 * elements: nothing was walked, and nothing of another window (or the app) stands in for it.
	 */
	readonly windowUnresolved?: true;
	/** True when the walk stopped at the element budget, depth limit or time budget, so the tree is a partial view. */
	readonly truncated: boolean;
	/** True when the app answered too slowly for the time budget; the elements read before it ran out are returned. */
	readonly timedOut?: boolean;
	/**
	 * Identifies the exact traversal that produced these element ids. Two walks are only
	 * comparable (same ids, same coverage) when their keys match, so diffs must not cross
	 * keys.
	 */
	readonly walkKey: string;
	/** The walk's scope and depth without its element cap: two untruncated walks with one scope key read the same elements. */
	readonly walkScopeKey?: string;
	/**
	 * True when the app answered with application elements where its windows should be. That is
	 * what a session without the physical console (fast user switching, Screen Sharing) gets: the
	 * window content is not reachable over accessibility at all, only the menu bar is.
	 */
	readonly windowContentUnavailable?: boolean;
	/** Sheets, popovers, dialogs and modal windows the walk passed, in walk order; absent when none. */
	readonly overlays?: readonly AXOverlay[];
}

export function createApplicationElement(pid: number): AXUIElementRef {
	const element = AXUIElementCreateApplication(pid);
	if (element === null) {
		throw new Error(`AXUIElementCreateApplication returned null for pid ${pid}`);
	}
	applyMessagingTimeout(element);
	return element;
}

export function releaseAXElement(element: AXUIElementRef | null): void {
	cfRelease(element);
}

const K_AX_FOCUSED_WINDOW_ATTRIBUTE = "AXFocusedWindow";

/**
 * WindowServer id of the window the app currently considers focused, the same window the
 * user sees, so a multi-window app is not resolved by an arbitrary window order. Returns
 * undefined when the app has no focused window or the private SPI is unavailable.
 */
export function focusedWindowIdForPid(pid: number): number | undefined {
	return readFocusedWindowIds(pid, false).focusedWindowId;
}

interface FocusedWindowIds {
	readonly focusedWindowId: number | undefined;
	readonly sheetOwnerWindowId: number | undefined;
	/** The window at the bottom of a chain of sheets (a Go to Folder sheet on a Save sheet), when it is not the owner. */
	readonly sheetRootWindowId?: number;
	/**
	 * Present when the focused window is a sheet, a dialog or an app-modal window: its role and title. `appModal` says it
	 * takes every key of its app until it closes (a dialog, a modal window); a file panel that stands alone is described
	 * here too without being modal, since an app can show two Open panels side by side.
	 */
	readonly dialog?: {
		readonly role: string;
		readonly title?: string;
		readonly appModal?: true;
		readonly filePanel?: FilePanelKind;
	};
	/**
	 * The WindowServer window of the app's focused element while the app reports no focused window. Finder edits a file
	 * name in a text field that is a window of its own over the row: AXFocusedWindow then has no value (AXError -25212),
	 * and the editor holds the keys.
	 */
	readonly focusedElementWindowId?: number;
}

/**
 * Focused window identity for app-state observation. When focus is an AXSheet and AX exposes
 * its owning AXWindow ancestor, return both ids so a caller can prefer the owner while retaining
 * the focused sheet as the safe fallback. A focused sheet or dialog is also described.
 */
export function focusedWindowIdsForObservationPid(pid: number): FocusedWindowIds {
	return readFocusedWindowIds(pid, true);
}

function readFocusedWindowIds(pid: number, resolveSheetOwner: boolean): FocusedWindowIds {
	if (!isRunning(pid) || AXUIElementGetWindowSpi === null) {
		return { focusedWindowId: undefined, sheetOwnerWindowId: undefined };
	}
	let root: AXUIElementRef | null = null;
	let focused: CFTypeRef | null = null;
	try {
		root = createApplicationElement(pid);
		focused = copyOptionalAttributeValue(root, K_AX_FOCUSED_WINDOW_ATTRIBUTE);
		if (focused === null || !cfGetTypeId(focused)) {
			const element = resolveSheetOwner ? copyOptionalAttributeValue(root, K_AX_FOCUSED_UI_ELEMENT_ATTRIBUTE) : null;
			try {
				const focusedElementWindowId = element === null ? undefined : windowIdOf(element as AXUIElementRef);
				return {
					focusedWindowId: undefined,
					sheetOwnerWindowId: undefined,
					...(focusedElementWindowId === undefined ? {} : { focusedElementWindowId }),
				};
			} finally {
				cfRelease(element);
			}
		}
		const focusedElement = focused as AXUIElementRef;
		const focusedWindowId = windowIdOf(focusedElement);
		const role = resolveSheetOwner ? dialogRole(focusedElement) : undefined;
		// An alert never becomes the main window: a main window with the dialog subrole (a new Safari window was
		// reported so, as System Settings' is) is a window the action opened, not a dialog to follow. A standalone Open
		// or Save panel does become it (TextEdit's Open panel is its main window), and is still a panel to follow.
		if (
			role === undefined ||
			(role !== "AXSheet" &&
				copyStringAttribute(focusedElement, K_AX_MAIN_ATTRIBUTE) === "true" &&
				!isFilePanelSheet(focusedElement))
		) {
			return { focusedWindowId, sheetOwnerWindowId: undefined };
		}
		const title =
			copyStringAttribute(focusedElement, K_AX_TITLE_ATTRIBUTE) ||
			copyStringAttribute(focusedElement, K_AX_DESCRIPTION_ATTRIBUTE);
		const filePanel = filePanelKind(focusedElement);
		if (role !== "AXSheet") {
			return {
				focusedWindowId,
				sheetOwnerWindowId: undefined,
				dialog: {
					role,
					...(title ? { title } : {}),
					...(isAppModalWindow(focusedElement) ? { appModal: true as const } : {}),
					...(filePanel === undefined ? {} : { filePanel }),
				},
			};
		}
		const dialog = { role, ...(title ? { title } : {}), ...(filePanel === undefined ? {} : { filePanel }) };
		// A sheet on a sheet (Go to Folder on a Save sheet) belongs to the sheet under it, which is still open after it;
		// the keys still belong to the window at the bottom of the chain, which callers check focus against.
		let sheetOwnerWindowId: number | undefined;
		let ancestor = copyOptionalAttributeValue(focusedElement, "AXParent");
		try {
			for (let depth = 0; ancestor !== null && depth < MAX_FILE_PANEL_ANCESTORS; depth += 1) {
				const ancestorElement = ancestor as AXUIElementRef;
				const ancestorRole = copyStringAttribute(ancestorElement, K_AX_ROLE_ATTRIBUTE);
				if (ancestorRole === "AXWindow" || ancestorRole === "AXSheet") {
					const id = windowIdOf(ancestorElement);
					const windowId = id !== undefined && id > 0 ? id : undefined;
					if (sheetOwnerWindowId === undefined) {
						sheetOwnerWindowId = windowId;
					}
					if (ancestorRole === "AXWindow" || windowId === undefined) {
						return {
							focusedWindowId,
							sheetOwnerWindowId,
							...(windowId !== undefined && windowId !== sheetOwnerWindowId
								? { sheetRootWindowId: windowId }
								: {}),
							dialog,
						};
					}
				}
				const parent = copyOptionalAttributeValue(ancestorElement, "AXParent");
				cfRelease(ancestor);
				ancestor = parent;
			}
			return { focusedWindowId, sheetOwnerWindowId, dialog };
		} finally {
			cfRelease(ancestor);
		}
	} catch {
		return { focusedWindowId: undefined, sheetOwnerWindowId: undefined };
	} finally {
		if (focused !== null) {
			cfRelease(focused);
		}
		if (root !== null) {
			releaseAXElement(root);
		}
	}
}

const MODAL_WINDOW_SUBROLES: ReadonlySet<string> = new Set(["AXDialog", "AXSystemDialog"]);
const OVERLAY_ROLES: ReadonlySet<string> = new Set(["AXSheet", "AXPopover", "AXDialog"]);

/** The role an element is reported under when it sits over the app's content, or undefined when it does not. */
function overlayRole(facts: AXElementFacts): string | undefined {
	if (OVERLAY_ROLES.has(facts.role)) {
		return facts.role;
	}
	if (facts.subrole !== null && MODAL_WINDOW_SUBROLES.has(facts.subrole)) {
		return facts.subrole;
	}
	return facts.role === "AXWindow" && facts.modal ? facts.role : undefined;
}

/** The role a focused window is described by when it is a sheet, a dialog or an app-modal window; else undefined. */
function dialogRole(window: AXUIElementRef): string | undefined {
	const role = copyStringAttribute(window, K_AX_ROLE_ATTRIBUTE);
	if (role === "AXSheet") {
		return role;
	}
	const subrole = copyStringAttribute(window, "AXSubrole");
	if (subrole !== null && MODAL_WINDOW_SUBROLES.has(subrole)) {
		return subrole;
	}
	if (role !== "AXWindow") {
		return undefined;
	}
	// A standalone Open panel reads as an ordinary window (standard subrole, not modal), yet takes the app's keys.
	return copyStringAttribute(window, K_AX_MODAL_ATTRIBUTE) === "true" || isFilePanelSheet(window) ? role : undefined;
}

/** Whether a window takes every key of its app until it closes: a dialog by subrole, or a window that says it is modal. */
function isAppModalWindow(window: AXUIElementRef): boolean {
	const subrole = copyStringAttribute(window, "AXSubrole");
	return (
		(subrole !== null && MODAL_WINDOW_SUBROLES.has(subrole)) ||
		copyStringAttribute(window, K_AX_MODAL_ATTRIBUTE) === "true"
	);
}

/** A dialog or file panel an app has open as a window of its own (not a sheet on one of its windows). */
export interface PanelWindow {
	readonly windowId: number;
	readonly title?: string;
	readonly appModal: boolean;
	/** A Save or Open panel, whose keys its panel service process takes. */
	readonly filePanel?: true;
}

/**
 * The dialogs and file panels app `pid` has open as windows of their own. While one is open the app can keep the
 * commands of its other windows disabled, so a refusal of such a command names it instead of guessing another cause.
 */
export function panelWindowsForPid(pid: number): readonly PanelWindow[] {
	const panels: PanelWindow[] = [];
	if (!isRunning(pid) || AXUIElementGetWindowSpi === null) {
		return panels;
	}
	let root: AXUIElementRef | null = null;
	let windows: CFTypeRef | null = null;
	try {
		root = createApplicationElement(pid);
		windows = copyOptionalAttributeValue(root, "AXWindows");
		if (windows === null || !isCFArray(windows)) {
			return panels;
		}
		for (let index = 0; index < cfArrayLength(windows); index++) {
			const window = cfArrayValueAt(windows, index) as AXUIElementRef | null;
			const role = window === null ? undefined : dialogRole(window);
			const windowId = window === null ? undefined : windowIdOf(window);
			if (window === null || role === undefined || role === "AXSheet" || windowId === undefined) {
				continue;
			}
			const title = copyStringAttribute(window, K_AX_TITLE_ATTRIBUTE);
			panels.push({
				windowId,
				...(title ? { title } : {}),
				appModal: isAppModalWindow(window),
				...(isFilePanelSheet(window) ? { filePanel: true as const } : {}),
			});
		}
		return panels;
	} catch {
		return panels;
	} finally {
		cfRelease(windows);
		if (root !== null) {
			releaseAXElement(root);
		}
	}
}

/** How deep sheets are looked for on sheets: a Go to Folder sheet on a Save sheet on its window is two. */
const MAX_SHEET_DEPTH = 4;

/**
 * The window each sheet of app `pid` is attached to, by WindowServer id: a Save sheet to its document, a Go to Folder
 * sheet to the Save sheet under it. A sheet is no window of its app's own list but a child of the window it is on.
 * Undefined when the app's windows cannot be read.
 */
export function sheetOwnersForPid(pid: number): ReadonlyMap<number, number> | undefined {
	if (!isRunning(pid) || AXUIElementGetWindowSpi === null) {
		return undefined;
	}
	let root: AXUIElementRef | null = null;
	let windows: CFTypeRef | null = null;
	const owners = new Map<number, number>();
	const visit = (element: AXUIElementRef, ownerId: number, depth: number): void => {
		const children = copyElementChildren(element);
		try {
			for (const child of children) {
				const sheetId =
					copyStringAttribute(child, K_AX_ROLE_ATTRIBUTE) === "AXSheet" ? windowIdOf(child) : undefined;
				if (sheetId === undefined || sheetId === ownerId) {
					continue;
				}
				owners.set(sheetId, ownerId);
				if (depth < MAX_SHEET_DEPTH) {
					visit(child, sheetId, depth + 1);
				}
			}
		} finally {
			for (const child of children) {
				releaseAXElement(child);
			}
		}
	};
	try {
		root = createApplicationElement(pid);
		windows = copyOptionalAttributeValue(root, "AXWindows");
		if (windows === null || !isCFArray(windows)) {
			return undefined;
		}
		for (let index = 0; index < cfArrayLength(windows); index++) {
			const window = cfArrayValueAt(windows, index) as AXUIElementRef | null;
			const windowId = window === null ? undefined : windowIdOf(window);
			if (window !== null && windowId !== undefined) {
				visit(window, windowId, 1);
			}
		}
		return owners;
	} catch {
		return undefined;
	} finally {
		cfRelease(windows);
		if (root !== null) {
			releaseAXElement(root);
		}
	}
}

/**
 * Press the Cancel button of app `pid`'s Open or Save panel `windowId`, a window of its own or a sheet on one of its
 * windows. `closed` when no window of the app has that id now; `failed` when it is no file panel, or its Cancel could
 * not be pressed. Cancel writes no file and opens none.
 */
export function cancelFilePanel(pid: number, windowId: number): "cancelled" | "closed" | "failed" {
	if (!isRunning(pid)) {
		return "closed";
	}
	let root: AXUIElementRef | null = null;
	let windows: CFTypeRef | null = null;
	const find = (element: AXUIElementRef, depth: number): AXUIElementRef | null => {
		if (windowIdOf(element) === windowId) {
			return cfRetain(element);
		}
		const children = depth < MAX_SHEET_DEPTH ? copyElementChildren(element) : [];
		try {
			for (const child of children) {
				const found = copyStringAttribute(child, K_AX_ROLE_ATTRIBUTE) === "AXSheet" ? find(child, depth + 1) : null;
				if (found !== null) {
					return found;
				}
			}
			return null;
		} finally {
			for (const child of children) {
				releaseAXElement(child);
			}
		}
	};
	let panel: AXUIElementRef | null = null;
	let cancel: CFTypeRef | null = null;
	try {
		root = createApplicationElement(pid);
		windows = copyOptionalAttributeValue(root, "AXWindows");
		if (windows === null || !isCFArray(windows)) {
			return "failed";
		}
		for (let index = 0; index < cfArrayLength(windows) && panel === null; index++) {
			const window = cfArrayValueAt(windows, index) as AXUIElementRef | null;
			panel = window === null ? null : find(window, 1);
		}
		if (panel === null) {
			return "closed";
		}
		if (!isFilePanelSheet(panel)) {
			return "failed";
		}
		cancel = copyOptionalAttributeValue(panel, "AXCancelButton");
		if (cancel === null) {
			return "failed";
		}
		performAction(cancel as AXUIElementRef, "AXPress");
		return "cancelled";
	} catch {
		return "failed";
	} finally {
		cfRelease(cancel);
		cfRelease(panel);
		cfRelease(windows);
		if (root !== null) {
			releaseAXElement(root);
		}
	}
}

/**
 * True when a window is the one being observed rather than something over it: the walk's root window (a scoped walk
 * starts at it), or a top-level window that is the app's main window. System Settings' main window carries the dialog
 * subrole, as an app's settings window may; an alert or a panel never becomes the main window.
 */
function isObservedWindow(element: AXUIElementRef, role: string, depth: number): boolean {
	if (role !== "AXWindow" || depth > 1) {
		return false;
	}
	return depth === 0 || copyStringAttribute(element, K_AX_MAIN_ATTRIBUTE) === "true";
}

/**
 * True when the app's focused window is a sheet, a dialog or an app-modal window (a Save panel, an alert, a
 * standalone Open panel). Keys belong to that modal UI, so it must not be raised over.
 */
export function focusedWindowIsModal(pid: number): boolean {
	if (!isRunning(pid)) {
		return false;
	}
	let root: AXUIElementRef | null = null;
	let focused: CFTypeRef | null = null;
	try {
		root = createApplicationElement(pid);
		focused = copyOptionalAttributeValue(root, K_AX_FOCUSED_WINDOW_ATTRIBUTE);
		if (focused === null) {
			return false;
		}
		return dialogRole(focused as AXUIElementRef) !== undefined;
	} catch {
		return false;
	} finally {
		cfRelease(focused);
		if (root !== null) {
			releaseAXElement(root);
		}
	}
}

const FILE_PANEL_SHEET_LABELS: ReadonlyMap<string, FilePanelKind> = new Map([
	["open", "open"],
	["save", "save"],
]);
/** AppKit's own names (AXIdentifier) for its Open and Save panel windows, the same in every language. */
const FILE_PANEL_IDENTIFIERS: ReadonlyMap<string, FilePanelKind> = new Map([
	["open-panel", "open"],
	["save-panel", "save"],
]);
const MAX_FILE_PANEL_ANCESTORS = 8;

/**
 * Which of AppKit's file panels a window or sheet is. AppKit labels its Save and Open sheets "save"/"open"
 * (AXDescription). A panel that stands alone carries no description (TextEdit's Open panel is a standard window titled
 * "Open"); it is known by its identifier, the same in every language. A window's title is a document name, so only a
 * sheet's title counts.
 */
function filePanelKind(element: AXUIElementRef): FilePanelKind | undefined {
	const role = copyStringAttribute(element, K_AX_ROLE_ATTRIBUTE);
	if (role !== "AXSheet" && role !== "AXWindow") {
		return undefined;
	}
	const label =
		copyStringAttribute(element, K_AX_DESCRIPTION_ATTRIBUTE) ??
		(role === "AXSheet" ? copyStringAttribute(element, K_AX_TITLE_ATTRIBUTE) : null);
	const labelled = label === null ? undefined : FILE_PANEL_SHEET_LABELS.get(label);
	if (labelled !== undefined) {
		return labelled;
	}
	const identifier = copyStringAttribute(element, "AXIdentifier");
	return identifier === null ? undefined : FILE_PANEL_IDENTIFIERS.get(identifier);
}

function isFilePanelSheet(element: AXUIElementRef): boolean {
	return filePanelKind(element) !== undefined;
}

function elementPid(element: AXUIElementRef): number | undefined {
	const pid = new Int32Array(1);
	return AXUIElementGetPid(element, pid) === AX_SUCCESS ? pid[0] : undefined;
}

/** The app's focused window, or its front window when the app reports none (a background app can leave it unset). */
function copyFocusedOrFrontWindow(root: AXUIElementRef): CFTypeRef | null {
	const focused = copyOptionalAttributeValue(root, K_AX_FOCUSED_WINDOW_ATTRIBUTE);
	if (focused !== null) {
		return focused;
	}
	const windows = copyOptionalAttributeValue(root, "AXWindows");
	try {
		if (windows === null || !isCFArray(windows) || cfArrayLength(windows) === 0) return null;
		const front = cfArrayValueAt(windows, 0);
		return front === null ? null : cfRetain(front);
	} finally {
		cfRelease(windows);
	}
}

/**
 * True when the app's focused window (its front one when it names none) is AppKit's Save or Open panel: a sheet or a
 * standalone panel window labelled so, a window inside one (Go to Folder), or, given the app's panel service, a window
 * whose content that service draws (a sandboxed app's panel is the service's view hosted in the app's window).
 */
export function focusedWindowShowsFilePanel(pid: number, servicePid?: number): boolean {
	if (!isRunning(pid)) {
		return false;
	}
	let root: AXUIElementRef | null = null;
	let focused: CFTypeRef | null = null;
	let children: CFTypeRef | null = null;
	try {
		root = createApplicationElement(pid);
		focused = copyFocusedOrFrontWindow(root);
		if (focused === null) {
			return false;
		}
		// The panel's own sheets (Go to Folder) become the focused window while they are open, so a
		// file panel among the focused window's ancestors counts as well as one among its children.
		let ancestor: CFTypeRef | null = cfRetain(focused);
		try {
			for (let depth = 0; ancestor !== null && depth < MAX_FILE_PANEL_ANCESTORS; depth++) {
				if (isFilePanelSheet(ancestor as AXUIElementRef)) {
					return true;
				}
				const parent = copyOptionalAttributeValue(ancestor as AXUIElementRef, "AXParent");
				cfRelease(ancestor);
				ancestor = parent;
			}
		} finally {
			cfRelease(ancestor);
		}
		children = copyOptionalAttributeValue(focused as AXUIElementRef, "AXChildren");
		if (children === null || !isCFArray(children)) {
			return false;
		}
		for (let index = 0; index < cfArrayLength(children); index++) {
			const child = cfArrayValueAt(children, index);
			if (
				child !== null &&
				(isFilePanelSheet(child as AXUIElementRef) ||
					(servicePid !== undefined && elementPid(child as AXUIElementRef) === servicePid))
			) {
				return true;
			}
		}
		return false;
	} catch {
		return false;
	} finally {
		cfRelease(children);
		cfRelease(focused);
		if (root !== null) {
			releaseAXElement(root);
		}
	}
}

/**
 * Order `windowId` front with AXRaise, for attended delivery only: the raise puts the window over whatever the
 * person has in front, so it is refused (HostInteractionDenied) in a process that did not opt into attended
 * delivery, before any accessibility call. Returns false when the window is not reachable over accessibility.
 */
export function raiseWindowInApp(pid: number, windowId: number): boolean {
	requireAttendedHostDelivery("host-window");
	if (!isRunning(pid) || AXUIElementGetWindowSpi === null) {
		return false;
	}
	let root: AXUIElementRef | null = null;
	let windows: CFTypeRef | null = null;
	try {
		root = createApplicationElement(pid);
		windows = copyOptionalAttributeValue(root, "AXWindows");
		if (windows === null || !isCFArray(windows)) {
			return false;
		}
		for (let index = 0; index < cfArrayLength(windows); index++) {
			const window = cfArrayValueAt(windows, index);
			if (window !== null && windowIdOf(window) === windowId) {
				performAction(window, "AXRaise");
				return true;
			}
		}
		return false;
	} catch {
		return false;
	} finally {
		cfRelease(windows);
		if (root !== null) {
			releaseAXElement(root);
		}
	}
}

/**
 * The app's AX window for an exact WindowServer id, retained for the caller to release, or null when the app
 * exposes no window with that id. AXWindows omits a window on another Space while the app is inactive, but its
 * focused window stays readable, so the focused window is the fallback, and only for the exact id.
 */
export function copyWindowElementForPid(pid: number, windowId: number): AXUIElementRef | null {
	if (!isRunning(pid) || AXUIElementGetWindowSpi === null) {
		return null;
	}
	const root = createApplicationElement(pid);
	let windows: CFTypeRef | null = null;
	try {
		windows = copyOptionalAttributeValue(root, "AXWindows");
		if (windows !== null && isCFArray(windows)) {
			for (let index = 0; index < cfArrayLength(windows); index++) {
				const window = cfArrayValueAt(windows, index);
				if (window !== null && windowIdOf(window) === windowId) {
					return cfRetain(window);
				}
			}
		}
		return copyFocusedWindowForId(root, windowId);
	} finally {
		cfRelease(windows);
		releaseAXElement(root);
	}
}

/** Whether app `pid` names `windowId` among its accessibility windows (a popover's or a menu's window is not one). */
export function isAccessibilityWindow(pid: number, windowId: number): boolean {
	const window = copyWindowElementForPid(pid, windowId);
	if (window === null) {
		return false;
	}
	releaseAXElement(window);
	return true;
}

/**
 * Make `windowId` its app's main and key window through accessibility alone: AXMain and AXFocused set on the window,
 * which AppKit carries out as makeMainWindow and makeKeyWindow. Neither activates the app nor orders the window front
 * (AXRaise does, see raiseWindowInApp), so nothing moves over the person's app. False when the window is not reachable
 * or took neither.
 */
export function focusWindowInApp(pid: number, windowId: number): boolean {
	let window: AXUIElementRef | null = null;
	try {
		window = copyWindowElementForPid(pid, windowId);
		if (window === null) {
			return false;
		}
		let taken = false;
		for (const attribute of [K_AX_MAIN_ATTRIBUTE, "AXFocused"]) {
			try {
				setAttributeValue(window, attribute, cfBooleanTrue());
				taken = true;
			} catch {
				// The app refused this attribute; the other one may still take.
			}
		}
		return taken;
	} catch {
		return false;
	} finally {
		cfRelease(window);
	}
}

/** The file a document window shows (its AXDocument, a file URL), as a path; undefined for a window with no file. */
export function windowDocumentPath(pid: number, windowId: number): string | undefined {
	let window: AXUIElementRef | null = null;
	try {
		window = copyWindowElementForPid(pid, windowId);
		const url = window === null ? null : copyStringAttribute(window, "AXDocument");
		return url?.startsWith("file://") === true ? fileURLToPath(url) : undefined;
	} catch {
		return undefined;
	} finally {
		cfRelease(window);
	}
}

export function setWindowMinimized(pid: number, windowId: number, minimized: boolean, beforeWrite: () => void): void {
	const window = copyWindowElementForPid(pid, windowId);
	if (window === null) throw new Error("window_state: the observed AX window is no longer available");
	try {
		beforeWrite();
		setAttributeValue(window, "AXMinimized", minimized ? cfBooleanTrue() : cfBooleanFalse());
	} finally {
		cfRelease(window);
	}
}

/** Returns the AXMinimized state for a reachable window, or undefined when unavailable. */
export function windowMinimizedForPid(pid: number, windowId: number): boolean | undefined {
	let minimized: CFTypeRef | null = null;
	let matchedWindow: AXUIElementRef | null = null;
	try {
		matchedWindow = copyWindowElementForPid(pid, windowId);
		if (matchedWindow === null) {
			return undefined;
		}
		minimized = copyOptionalAttributeValue(matchedWindow, "AXMinimized");
		return minimized !== null && isCFBoolean(minimized) ? fromCFBoolean(minimized) : undefined;
	} catch {
		return undefined;
	} finally {
		cfRelease(minimized);
		cfRelease(matchedWindow);
	}
}

/**
 * The title of each of the app's windows, by WindowServer window id, read from the app's own
 * accessibility windows. The WindowServer hides window titles from a process without Screen Recording
 * permission, while the app still names its windows. Empty when the app exposes no windows over
 * accessibility or the id lookup SPI is unavailable.
 */
export function windowTitlesForPid(pid: number): ReadonlyMap<number, string> {
	const titles = new Map<number, string>();
	if (!isRunning(pid) || AXUIElementGetWindowSpi === null) {
		return titles;
	}
	let root: AXUIElementRef | null = null;
	let windows: CFTypeRef | null = null;
	try {
		root = createApplicationElement(pid);
		windows = copyOptionalAttributeValue(root, "AXWindows");
		if (windows === null || !isCFArray(windows)) {
			return titles;
		}
		for (let index = 0; index < cfArrayLength(windows); index++) {
			const window = cfArrayValueAt(windows, index);
			if (window === null) {
				continue;
			}
			const id = windowIdOf(window);
			const title = copyStringAttribute(window, K_AX_TITLE_ATTRIBUTE);
			if (id !== undefined && title !== null) {
				titles.set(id, title);
			}
		}
		return titles;
	} catch {
		return titles;
	} finally {
		cfRelease(windows);
		if (root !== null) {
			releaseAXElement(root);
		}
	}
}

/**
 * The frame of each window the app exposes over accessibility, front to back as AXWindows lists them; undefined for a
 * window whose position or size it does not answer. Empty when it exposes none (a hidden app) or is not running.
 */
export function windowFramesForPid(
	pid: number,
): readonly ({ x: number; y: number; width: number; height: number } | undefined)[] {
	if (!isRunning(pid)) {
		return [];
	}
	let root: AXUIElementRef | null = null;
	let windows: CFTypeRef | null = null;
	try {
		root = createApplicationElement(pid);
		windows = copyOptionalAttributeValue(root, "AXWindows");
		if (windows === null || !isCFArray(windows)) {
			return [];
		}
		const frames: ({ x: number; y: number; width: number; height: number } | undefined)[] = [];
		for (let index = 0; index < cfArrayLength(windows); index++) {
			const window = cfArrayValueAt(windows, index);
			const position = window === null ? null : copyPointAttribute(window, K_AX_POSITION_ATTRIBUTE);
			const size = window === null ? null : copySizeAttribute(window, K_AX_SIZE_ATTRIBUTE);
			frames.push(position === null || size === null ? undefined : { ...position, ...size });
		}
		return frames;
	} catch {
		return [];
	} finally {
		cfRelease(windows);
		if (root !== null) {
			releaseAXElement(root);
		}
	}
}

export function releaseAccessibilitySnapshot(pid: number): void {
	replaceElementSnapshot(pid, undefined);
}

/** The pids that currently hold an element snapshot. */
export function accessibilitySnapshotPids(): readonly number[] {
	return [...new Set([...elementSnapshots.values()].map((snapshot) => snapshot.pid))];
}

export function releaseSnapshotsForExitedPids(runningPids: readonly number[]): number {
	const runningPidSet = new Set(runningPids);
	axActivation.forgetExcept(runningPidSet);
	let released = 0;
	for (const [key, snapshot] of elementSnapshots) {
		if (!runningPidSet.has(snapshot.pid)) {
			dropElementSnapshot(key);
			released += 1;
		}
	}
	return released;
}

let booleanFalse: CFTypeRef | undefined;

/** The kCFBooleanFalse constant, read the way corefoundation.ts reads kCFBooleanTrue, on first use. */
function cfBooleanFalse(): CFTypeRef {
	booleanFalse ??= koffi.decode(
		koffi
			.load("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
			.symbol("kCFBooleanFalse", "void *"),
		"void *",
	);
	if (booleanFalse === undefined || booleanFalse === null) {
		throw new Error("kCFBooleanFalse is unavailable");
	}
	return booleanFalse;
}

function readApplicationBoolean(pid: number, attribute: string): boolean | undefined {
	const root = createApplicationElement(pid);
	let value: CFTypeRef | null = null;
	try {
		value = copyOptionalAttributeValue(root, attribute);
		if (value === null) {
			return undefined;
		}
		if (isCFBoolean(value)) {
			return fromCFBoolean(value);
		}
		return isCFNumber(value) ? fromCFNumber(value) !== 0 : undefined;
	} finally {
		cfRelease(value);
		releaseAXElement(root);
	}
}

function writeApplicationBoolean(pid: number, attribute: string, value: boolean): boolean {
	const root = createApplicationElement(pid);
	try {
		return withCFString(
			attribute,
			(attributeReference) =>
				AXUIElementSetAttributeValue(root, attributeReference, value ? cfBooleanTrue() : cfBooleanFalse()) ===
				AX_SUCCESS,
		);
	} finally {
		releaseAXElement(root);
	}
}

const axActivation = createAxActivation({
	executablePath: processExecutablePath,
	pathExists: existsSync,
	listDirectory: (path) => readdirSync(path),
	readBooleanAttribute: readApplicationBoolean,
	writeBooleanAttribute: writeApplicationBoolean,
	now: Date.now,
});

/**
 * Put back the AXManualAccessibility / AXEnhancedUserInterface value each Electron or Chromium app had before an
 * observation woke its accessibility tree, for one pid or every app this process changed. Call it when the agent is
 * done with the apps (clean-up, server shutdown): AXEnhancedUserInterface left on changes how a browser animates and
 * places its windows.
 */
export function restoreAxActivation(pid?: number): readonly AxRestoreResult[] {
	return axActivation.restore(pid);
}

export function performAction(element: AXUIElementRef, action: string): void {
	withCFString(action, (actionReference) => {
		assertAXSuccess("AXUIElementPerformAction", AXUIElementPerformAction(element, actionReference));
	});
}

/** Controls that show their press. A row or cell is not here: a press it refuses is sent to another element. */
const BUTTON_ROLES: ReadonlySet<string> = new Set([
	"AXButton",
	"AXCheckBox",
	"AXRadioButton",
	"AXPopUpButton",
	"AXMenuButton",
]);

/** performAction off this thread: it settles once the app has carried the action out. */
function performActionOffThread(element: AXUIElementRef, action: string): Promise<void> {
	const name = toCFString(action);
	return new Promise<void>((resolve, reject) => {
		AXUIElementPerformAction.async(element, name, (failure: unknown, error: number) => {
			try {
				if (failure !== null && failure !== undefined) throw failure;
				assertAXSuccess("AXUIElementPerformAction", error);
				resolve();
			} catch (reason) {
				reject(reason);
			}
		});
	}).finally(() => cfRelease(name));
}

export function setAttributeValue(element: AXUIElementRef, attribute: string, value: CFTypeRef): void {
	withCFString(attribute, (attributeReference) => {
		assertAXSuccess("AXUIElementSetAttributeValue", AXUIElementSetAttributeValue(element, attributeReference, value));
	});
}

function setStringAttributeValue(element: AXUIElementRef, attribute: string, value: string): void {
	const valueReference = toCFString(value);
	try {
		setAttributeValue(element, attribute, valueReference);
	} finally {
		cfRelease(valueReference);
	}
}

export interface AXElementFrame {
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
}

/**
 * The frame an AX element reports on screen, or undefined when it reports neither a position nor
 * a size. Opaque content — a video stream drawn into a window, for example — still has an AX
 * window element with a frame, which is what makes it matchable against the WindowServer's own
 * window list.
 */
export function elementFrame(element: AXUIElementRef): AXElementFrame | undefined {
	const position = copyPointAttribute(element, K_AX_POSITION_ATTRIBUTE);
	const size = copySizeAttribute(element, K_AX_SIZE_ATTRIBUTE);
	if (position === null || size === null) {
		return undefined;
	}
	return { x: position.x, y: position.y, width: size.width, height: size.height };
}

/** Screen frame of the app's focused element, or undefined when it has none or cannot answer. */
export function focusedElementFrame(pid: number): AXElementFrame | undefined {
	if (!AXIsProcessTrusted() || !isRunning(pid)) {
		return undefined;
	}
	const app = createApplicationElement(pid);
	try {
		const focused = copyOptionalAttributeValue(app, K_AX_FOCUSED_UI_ELEMENT_ATTRIBUTE);
		if (focused === null) {
			return undefined;
		}
		try {
			return elementFrame(focused);
		} finally {
			releaseAXElement(focused);
		}
	} finally {
		releaseAXElement(app);
	}
}

/**
 * Where the text caret is, in screen points: the bounds of the empty range at the insertion point, or, when the app
 * answers that with an empty box, the character just before it. Undefined when the focused element has no text range.
 */
export function focusedCaretFrame(pid: number): AXElementFrame | undefined {
	if (!AXIsProcessTrusted() || !isRunning(pid)) {
		return undefined;
	}
	const app = createApplicationElement(pid);
	let focused: AXUIElementRef | null = null;
	try {
		focused = copyOptionalAttributeValue(app, K_AX_FOCUSED_UI_ELEMENT_ATTRIBUTE);
		if (focused === null) {
			return undefined;
		}
		const range = copyRangeAttribute(focused, K_AX_SELECTED_TEXT_RANGE_ATTRIBUTE);
		if (range === null) {
			return undefined;
		}
		const insertion = range.location + range.length;
		const atCaret = boundsForRange(focused, { location: insertion, length: 0 });
		const before = insertion > 0 ? boundsForRange(focused, { location: insertion - 1, length: 1 }) : undefined;
		return caretFrameFrom(atCaret, before);
	} catch {
		return undefined;
	} finally {
		if (focused !== null) releaseAXElement(focused);
		releaseAXElement(app);
	}
}

/**
 * The caret box from the insertion point's bounds and the character before it. Apps (Notes) answer the empty range at
 * the end of a line with the right x but the line above, so when the caret sits on the right edge of the character
 * before it, that character's line wins. After a newline the two differ, and the insertion point's box is kept.
 */
export function caretFrameFrom(
	atCaret: AXElementFrame | undefined,
	before: AXElementFrame | undefined,
): AXElementFrame | undefined {
	const sameLine =
		atCaret !== undefined && before !== undefined && Math.abs(atCaret.x - (before.x + before.width)) < 2;
	if (sameLine && before.height > 0) {
		return { x: before.x + before.width, y: before.y, width: 1, height: before.height };
	}
	if (atCaret !== undefined && atCaret.height > 0) {
		return { x: atCaret.x, y: atCaret.y, width: Math.max(1, atCaret.width), height: atCaret.height };
	}
	if (before !== undefined && before.height > 0) {
		return { x: before.x + before.width, y: before.y, width: 1, height: before.height };
	}
	return undefined;
}

export function copyRangeAttribute(
	element: AXUIElementRef,
	attribute: string,
): { readonly location: number; readonly length: number } | null {
	const value = copyOptionalAttributeValue(element, attribute);
	if (value === null) {
		return null;
	}
	try {
		if (!isAXValue(value) || AXValueGetType(value) !== AX_VALUE_CF_RANGE) {
			return null;
		}
		const buffer = Buffer.alloc(CG_PAIR_SIZE);
		if (!AXValueGetValue(value, AX_VALUE_CF_RANGE, buffer)) {
			return null;
		}
		return { location: Number(buffer.readBigInt64LE(0)), length: Number(buffer.readBigInt64LE(DOUBLE_SIZE)) };
	} finally {
		cfRelease(value);
	}
}

function boundsForRange(
	element: AXUIElementRef,
	range: { readonly location: number; readonly length: number },
): AXElementFrame | undefined {
	const input = Buffer.alloc(CG_PAIR_SIZE);
	input.writeBigInt64LE(BigInt(range.location), 0);
	input.writeBigInt64LE(BigInt(range.length), DOUBLE_SIZE);
	const { copyParameterized, createValue } = caretFunctions();
	const parameter = createValue(AX_VALUE_CF_RANGE, input);
	if (parameter === null) {
		return undefined;
	}
	try {
		return withCFString("AXBoundsForRange", (attributeReference) => {
			const out: Array<CFTypeRef | null> = [null];
			if (copyParameterized(element, attributeReference, parameter, out) !== AX_SUCCESS) {
				return undefined;
			}
			const value = out[0];
			if (value === null || value === undefined) {
				return undefined;
			}
			try {
				if (!isAXValue(value) || AXValueGetType(value) !== AX_VALUE_CG_RECT) {
					return undefined;
				}
				const rect = Buffer.alloc(CG_PAIR_SIZE * 2);
				if (!AXValueGetValue(value, AX_VALUE_CG_RECT, rect)) {
					return undefined;
				}
				return {
					x: rect.readDoubleLE(0),
					y: rect.readDoubleLE(DOUBLE_SIZE),
					width: rect.readDoubleLE(DOUBLE_SIZE * 2),
					height: rect.readDoubleLE(DOUBLE_SIZE * 3),
				};
			} finally {
				cfRelease(value);
			}
		});
	} finally {
		cfRelease(parameter);
	}
}

/** Screen frame of an observed element, re-resolved through the same identity check actions use. */
export function elementFrameByIndex(pid: number, elementIndex: number): AXElementFrame | undefined {
	const element = refetchElement(pid, elementIndex);
	try {
		return elementFrame(element);
	} finally {
		releaseAXElement(element);
	}
}

const AX_SCROLL_TO_VISIBLE_ACTION = "AXScrollToVisible";

/**
 * An observed element that is expected to have MOVED since the observation (it is about to be
 * scrolled into view, or an earlier scroll already moved it). The role and label must still read as the
 * observed control, so a recycled row is refused; the y position is not compared, because moving is
 * what scrolling does.
 */
function retainedRelocatableElement(pid: number, elementIndex: number): AXUIElementRef {
	if (!AXIsProcessTrusted()) {
		throw new Error("accessibility permission denied");
	}
	if (!isRunning(pid)) {
		throw new Error(`invalid process or element index: ${pid}:${elementIndex}`);
	}
	const observed = elementSnapshots.get(snapshotKey(pid))?.identity[elementIndex];
	const element = retainedElementForIndex(pid, elementIndex);
	if (observed === undefined || element === undefined) {
		throw new Error(`element ${elementIndex} not found in snapshot`);
	}
	try {
		const facts = copyElementFacts(element, {
			useMultipleAttributes: true,
			skippedApplications: 0,
			depthTruncated: false,
			visibleOnly: false,
			deadline: Number.POSITIVE_INFINITY,
			extensionMs: 0,
			slowReply: false,
			skippedSlowElements: 0,
			timedOut: false,
			overlays: [],
		});
		for (const child of facts.children) {
			releaseAXElement(child);
		}
		if (facts.role !== observed.role || facts.label !== observed.label) {
			throw notObservedControl(elementIndex, facts);
		}
		return element;
	} catch (error) {
		releaseAXElement(element);
		throw error;
	}
}

/**
 * Ask an observed element to scroll itself into view (AXScrollToVisible), which moves its enclosing
 * scroll area without any pointer or keyboard. False when the element does not advertise the action.
 */
export function scrollToVisibleByIndex(pid: number, elementIndex: number): boolean {
	const element = retainedRelocatableElement(pid, elementIndex);
	try {
		if (!copyActionNames(element).includes(AX_SCROLL_TO_VISIBLE_ACTION)) {
			return false;
		}
		performAction(element, AX_SCROLL_TO_VISIBLE_ACTION);
		return true;
	} finally {
		releaseAXElement(element);
	}
}

/** The live frame of an observed element that may have moved since it was observed. */
export function relocatedElementFrame(pid: number, elementIndex: number): AXElementFrame | undefined {
	const element = retainedRelocatableElement(pid, elementIndex);
	try {
		return elementFrame(element);
	} finally {
		releaseAXElement(element);
	}
}

/**
 * Accept the element's current position as its observed position, so actions on its id pass the
 * moved-control check after a deliberate scroll. Only this one id is re-baselined.
 */
export function rebaselineObservedElement(pid: number, elementIndex: number): void {
	const key = snapshotKey(pid);
	const snapshot = elementSnapshots.get(key);
	const frame = relocatedElementFrame(pid, elementIndex);
	if (snapshot === undefined || frame === undefined) {
		return;
	}
	elementSnapshots.set(key, {
		...snapshot,
		identity: snapshot.identity.map((shape, index) =>
			index === elementIndex ? { ...shape, y: Math.round(frame.y) } : shape,
		),
	});
}

export function copyAttributeValue(element: AXUIElementRef, attribute: string): CFTypeRef | null {
	return withCFString(attribute, (attributeReference) => {
		const outValue: Array<CFTypeRef | null> = [null];
		const error = AXUIElementCopyAttributeValue(element, attributeReference, outValue);
		assertAXSuccess("AXUIElementCopyAttributeValue", error);
		const value = outValue[0];
		return value === undefined ? null : value;
	});
}

export interface AccessibilityTreeOptions {
	/** Maximum tree depth to walk. */
	readonly maxDepth?: number;
	readonly maxElements?: number;
	/**
	 * Scope the walk to an exact WindowServer id, including a matching AXWindows or
	 * AXFocusedWindow root off-Space. A match includes non-window top-level children
	 * (sheets, panels, popovers) no other window owns; a missing match walks nothing and says so
	 * (windowUnresolved). If window identity cannot be read, return no elements, never unrelated windows.
	 */
	readonly windowId?: number | undefined;
	/**
	 * The app window a helper window is drawn over, by the helper's WindowServer id (see hostOfHelperWindow); undefined
	 * when the stacking does not tell. Finder's inline name editor is such a helper: a text field at the app's top level
	 * that names no window, so a window-scoped walk keeps it only when it is drawn over the walked window.
	 */
	readonly helperWindowHost?: ((helperWindowId: number) => number | undefined) | undefined;
	/** Include the menu bar, which is app-level rather than window content. Default false. */
	readonly includeMenuBar?: boolean;
	/** Walk only the app's menu bar, none of its windows: an app-level observation (`windowId` is ignored). */
	readonly menuBarOnly?: boolean;
	/**
	 * Poll for change detection instead of observing. The walk still returns the capped
	 * signature, but it does not replace the retained snapshot, so element ids from the last
	 * real observation (including a `subtreeOf` anchor) keep resolving. Settle polls use this.
	 */
	readonly signatureOnly?: boolean;
	/** Opt in to AXValue writability evidence for non-secure text controls. Never queried on signature-only walks. */
	readonly probeValueSettable?: boolean;
	/**
	 * Walk only the subtree rooted at this element index from the previous observation of
	 * the same app, instead of the window or whole application. Ids restart at 0 inside the
	 * subtree, so a large tree can be explored a branch at a time without paying for the
	 * whole tree in elements, latency or model tokens.
	 */
	readonly subtreeOf?: number | undefined;
	/**
	 * The index the subtree was first asked for by, when it is walked again from its root's index in the walk before: the
	 * result's keys name the subtree by it, so both walks count as reads of one scope. Default `subtreeOf`.
	 */
	readonly subtreeAskedAs?: number | undefined;
	/**
	 * Walk an outline, table or list by the rows it shows (AXVisibleRows, AXVisibleChildren) instead of every
	 * row it holds, so a long list costs a page of rows. A list that names no visible rows is walked whole.
	 * Ids number the walk that was made, and an action on one re-walks the same way.
	 */
	readonly visibleOnly?: boolean;
	/** Ask no element for its action names, for a read that only looks: half the requests of a walk. */
	readonly withoutActions?: boolean;
	/**
	 * Milliseconds the read may take. An app that answers slowly stops the walk there, and the elements read so far
	 * come back marked truncated and timedOut; ids number the same walk order, so each still means the control a full
	 * walk would give it. A walk that ran out because the app replied slowly (a reply of SLOW_AX_REPLY_MS or a messaging
	 * timeout), not because its tree is large, gets one extension of at least the messaging timeout.
	 * Default DEFAULT_AX_READ_BUDGET_MS.
	 */
	readonly readBudgetMs?: number;
}

export const DEFAULT_AX_READ_BUDGET_MS = 1_500;

export function extractAccessibilityTree(pid: number, options: AccessibilityTreeOptions = {}): AccessibilityTreeResult {
	const walk = treeWalk(pid, options);
	let step = walk.next();
	while (step.done !== true) {
		const { element, depth, state } = step.value;
		let read: WalkedElement | undefined;
		try {
			read = readWalkedElementPatiently(element, depth, state);
			if (needsValueProbe(options, read, state)) {
				probeValueSettable(element, read);
			}
		} catch (error) {
			// Raised where the walk waits for this read, so the walk lets go of everything it holds.
			step = walk.throw(error);
			continue;
		}
		step = walk.next(read);
	}
	return step.value;
}

/**
 * The tree {@link extractAccessibilityTree} reads, without holding this thread while the app answers. An element's
 * two requests (its facts and its action names) go out together, which costs the app one pass over the element where
 * two requests in a row cost it two, and the elements the walk reaches next are asked ahead of need, so the wait for
 * one answer overlaps the wait for the next. The walk is the same one: its order, ids, limits and patience.
 */
export async function readAccessibilityTree(
	pid: number,
	options: AccessibilityTreeOptions = {},
): Promise<AccessibilityTreeResult> {
	const walk = treeWalk(pid, options);
	const ahead = new ElementReadAhead(options.withoutActions === true);
	try {
		let step = walk.next();
		while (step.done !== true) {
			let read: WalkedElement | undefined;
			try {
				read = await ahead.read(step.value);
				if (needsValueProbe(options, read, step.value.state)) {
					await probeValueSettableAsync(step.value.element, read);
				}
			} catch (error) {
				step = walk.throw(error);
				continue;
			}
			step = walk.next(read);
		}
		return step.value;
	} finally {
		await ahead.settle();
	}
}

/** One read the walk asks for. It resumes with what was read, or with undefined for a control left unread. */
interface WalkRequest {
	readonly element: AXUIElementRef;
	readonly depth: number;
	/** Whether the walk goes on to this element's children; at its depth limit it does not. */
	readonly descends: boolean;
	readonly state: WalkState;
}

/** A walk that names each element it needs read and leaves how it is read (and how long that waits) to its caller. */
type TreeWalk<TResult> = Generator<WalkRequest, TResult, WalkedElement | undefined>;

function* treeWalk(pid: number, options: AccessibilityTreeOptions): TreeWalk<AccessibilityTreeResult> {
	const budgetMs = options.readBudgetMs ?? DEFAULT_AX_READ_BUDGET_MS;
	const deadline = Date.now() + budgetMs;
	const extensionMs = Math.max(budgetMs, resolveAxMessagingTimeoutSeconds() * 1_000);
	const keepIndexSpace = options.signatureOnly === true;
	const trusted = AXIsProcessTrusted();
	const reachable = trusted && isRunning(pid);
	// Electron and Chromium trees run to thousands of elements and dozens of levels once awake, so a walk that did not
	// ask for limits gets ones grown from how far that app's tree overran them before.
	const limits = reachable
		? axActivation.walkLimits(pid)
		: { maxElements: DEFAULT_AX_MAX_ELEMENTS, maxDepth: DEFAULT_AX_MAX_DEPTH };
	const maxDepth = options.maxDepth ?? limits.maxDepth;
	const maxElements = options.maxElements ?? limits.maxElements;
	if (!reachable || maxDepth < 0 || maxElements <= 0) {
		if (!keepIndexSpace) {
			replaceElementSnapshot(pid, undefined);
		}
		return {
			elements: [],
			axAvailable: false,
			axUnavailable: trusted ? "app-not-accessible" : "accessibility-permission",
			truncated: false,
			walkKey: unavailableWalkKey(maxDepth, maxElements),
		};
	}

	const root = createApplicationElement(pid);
	const walkRoots: AXUIElementRef[] = [];
	const snapshotElements: AXUIElementRef[] = [];
	let snapshotInstalled = false;
	try {
		assertAppAnswersAccessibility(root, pid);
		axActivation.beforeWalk(pid);
		const scope =
			options.subtreeOf === undefined
				? resolveWalkScope(root, options)
				: resolveSubtreeWalkScope(pid, options.subtreeOf, options);
		walkRoots.push(...scope.roots);
		const descriptor: AXWalkScope = { ...scope.descriptor, visibleOnly: options.visibleOnly === true };
		if (scope.appChildren === 0 || scope.windowUnresolved === true) {
			if (!keepIndexSpace) {
				replaceElementSnapshot(pid, undefined);
			}
			return {
				elements: [],
				axAvailable: false,
				axUnavailable: "app-not-accessible",
				truncated: false,
				walkKey: unavailableWalkKey(maxDepth, maxElements),
				...(scope.windowUnresolved === true ? { windowUnresolved: true as const } : {}),
			};
		}

		const elements: AXTreeElement[] = [];
		// An unscoped walk starts at the application element, whose recursion covers its
		// children, and produces exactly the order this driver has always produced. A scoped
		// walk starts at the matched window because the application element is not part of
		// a window observation.
		const walkInputs = scope.scoped ? scope.roots : [root];
		const walkResult = yield* walkElements(
			walkInputs,
			maxDepth,
			maxElements,
			elements,
			snapshotElements,
			descriptor.visibleOnly,
			deadline,
			extensionMs,
			options.withoutActions === true,
		);
		composePickerValues(elements);
		const contentUnavailable =
			scope.degenerate > 0 || walkResult.skippedApplications > 0 ? { windowContentUnavailable: true } : {};
		const budgetExhausted = elements.length >= maxElements;
		const { timedOut } = walkResult;
		const truncated = budgetExhausted || walkResult.depthTruncated || timedOut;
		// A subtree is a branch, not the app, so neither its size nor a missing web area under it says anything.
		if (options.subtreeOf === undefined) {
			axActivation.afterWalk(pid, {
				budgetExhausted,
				depthTruncated: walkResult.depthTruncated,
				sizesTree:
					options.maxElements === undefined && options.maxDepth === undefined && !keepIndexSpace && !timedOut,
				flat: looksFlat(elements),
			});
		}
		if (elements.length === 0) {
			if (!keepIndexSpace) {
				replaceElementSnapshot(pid, undefined);
			}
			return {
				elements: [],
				axAvailable: false,
				axUnavailable: "app-not-accessible",
				truncated: false,
				walkKey: unavailableWalkKey(maxDepth, maxElements),
				...contentUnavailable,
			};
		}
		const unread = new Set(walkResult.unread);
		const leaves = new Set(walkResult.leaves);
		if (!keepIndexSpace) {
			replaceElementSnapshot(pid, {
				maxDepth,
				maxElements,
				scope: descriptor,
				elements: snapshotElements,
				identity: elements.map((element) => ({
					role: element.role,
					label: element.label,
					y: Math.round(element.frame.y),
					...(unread.has(element.id) ? { unread: true as const } : {}),
					...(leaves.has(element.id) ? { leaf: true as const } : {}),
				})),
			});
			snapshotInstalled = true;
		}
		const firstElement = elements[0];
		let windowTitle: string | undefined;
		if (
			scope.descriptor.windowId !== undefined &&
			scope.descriptor.subtreeOf === undefined &&
			firstElement?.role === "AXWindow" &&
			firstElement.label !== null
		) {
			windowTitle = firstElement.label;
		}
		return {
			elements,
			axAvailable: true,
			truncated,
			// A walk cut short by time covers less than a full one, so diffs must never compare the two.
			walkKey: `${walkKeyFor(descriptor, maxDepth, maxElements)}${timedOut ? "|timed-out" : ""}`,
			...(truncated ? {} : { walkScopeKey: walkKeyFor(descriptor, maxDepth, Number.NaN) }),
			...(timedOut ? { timedOut } : {}),
			...(windowTitle === undefined ? {} : { windowTitle }),
			...contentUnavailable,
			...(walkResult.overlays.length === 0 ? {} : { overlays: walkResult.overlays }),
		};
	} finally {
		if (!snapshotInstalled) {
			for (const element of snapshotElements) {
				releaseAXElement(element);
			}
		}
		for (const element of walkRoots) {
			releaseAXElement(element);
		}
		releaseAXElement(root);
	}
}

// Browser chrome and web layout wrappers can consume ten levels before a
// toolbar button is reached. The element budget still bounds the walk's cost.
const DEFAULT_AX_MAX_DEPTH = DEFAULT_WALK_DEPTH;
const DEFAULT_AX_MAX_ELEMENTS = DEFAULT_WALK_BUDGET;

interface ResolvedWalkScope {
	/** Top-level elements to walk, excluding the application element itself. Caller releases them. */
	readonly roots: readonly AXUIElementRef[];
	readonly descriptor: AXWalkScope;
	readonly scoped: boolean;
	/** Available app children or an explicitly resolved window root. */
	readonly appChildren: number;
	/** Children that were application elements standing in for windows; see windowContentUnavailable. */
	readonly degenerate: number;
	/** The requested window is not among the app's top-level elements, which there are: nothing is walked for it. */
	readonly windowUnresolved?: boolean;
}

/**
 * Decide what to walk. The scoped case walks the matched AX window first and then the
 * app's non-window top-level children (sheets, panels, popovers, popup menus) that no other window owns, because
 * those are visible content of the observation; other windows and the menu bar are not. A failure to match the
 * requested window walks nothing: an app-level popup menu or editor may be another window's, and would come back
 * under this window's name.
 */
function resolveWalkScope(root: AXUIElementRef, options: AccessibilityTreeOptions): ResolvedWalkScope {
	const children = copyElementChildren(root);
	// Keep ownership until the scope is returned: an AX timeout can interrupt discovery.
	const owned = [...children];
	let transferred: readonly AXUIElementRef[] = [];
	try {
		let appChildren = children.length;
		const includeMenuBar = options.includeMenuBar === true;
		const windowId = options.windowId;
		if (options.menuBarOnly === true) {
			const menuBars = children.filter((child) => copyStringAttribute(child, K_AX_ROLE_ATTRIBUTE) === "AXMenuBar");
			transferred = menuBars;
			return { roots: menuBars, descriptor: MENU_BAR_SCOPE, scoped: true, appChildren, degenerate: 0 };
		}
		if (windowId === undefined) {
			transferred = children;
			return { roots: children, descriptor: UNMATCHED_WINDOW_SCOPE, scoped: false, appChildren, degenerate: 0 };
		}
		const requestedScope: AXWalkScope = {
			windowId,
			includeMenuBar,
			scoped: true,
			subtreeOf: undefined,
			visibleOnly: false,
		};
		if (AXUIElementGetWindowSpi === null) {
			return { roots: [], descriptor: requestedScope, scoped: true, appChildren, degenerate: 0 };
		}

		const axWindows = copyOptionalAttributeValue(root, "AXWindows");
		const availableWindows: AXUIElementRef[] = [];
		if (axWindows !== null && isCFArray(axWindows)) {
			for (let index = 0; index < cfArrayLength(axWindows); index++) {
				const window = cfArrayValueAt(axWindows, index);
				if (window !== null) {
					const retained = cfRetain(window);
					availableWindows.push(retained);
					owned.push(retained);
				}
			}
		}
		cfRelease(axWindows);
		// The top-level elements are sorted several ways below, and each answer is a message to the app, so each element
		// is asked its window id and its role once for this resolution.
		const windowIds = new Map<AXUIElementRef, number | undefined>();
		const idOf = (element: AXUIElementRef): number | undefined => {
			if (!windowIds.has(element)) windowIds.set(element, windowIdOf(element));
			return windowIds.get(element);
		};
		const roles = new Map<AXUIElementRef, string>();
		const roleOf = (element: AXUIElementRef): string => {
			let role = roles.get(element);
			if (role === undefined) {
				role = copyStringAttribute(element, K_AX_ROLE_ATTRIBUTE) ?? "";
				roles.set(element, role);
			}
			return role;
		};
		const childWindowIds = new Set(children.map(idOf));
		const windowsFromAttribute = availableWindows.filter((window) => !childWindowIds.has(idOf(window)));
		const candidates = [...children, ...windowsFromAttribute];
		// Finder lists its desktop among its windows: a scroll area with no WindowServer window. What an app lists as a
		// window that way is a window of its own, never part of another window's observation.
		const windowlessWindowRoles = new Set(
			availableWindows
				.filter((window) => idOf(window) === undefined)
				.map(roleOf)
				.filter((role) => !WINDOW_ROLES.has(role)),
		);
		const windows: AXUIElementRef[] = [];
		const attached: AXUIElementRef[] = [];
		const degenerate: AXUIElementRef[] = [];
		for (const child of candidates) {
			const childWindowId = idOf(child);
			if (childWindowId === windowId) {
				windows.push(child);
				continue;
			}
			const role = roleOf(child);
			if (role === "AXApplication") {
				degenerate.push(child);
			} else if (
				!WINDOW_ROLES.has(role) &&
				(includeMenuBar || (role !== "AXMenuBar" && role !== "AXMenuBarItem")) &&
				!(childWindowId === undefined && windowlessWindowRoles.has(role)) &&
				!ownedByOtherWindow(child, windowId) &&
				!(isOwnerlessEditor(child, role) && !drawnOver(child, windowId, options.helperWindowHost))
			) {
				attached.push(child);
			}
		}
		// A sheet is no app child and not in AXWindows: asked for by its own window id, it is found under its window.
		if (windows.length === 0) {
			const sheet = copySheetForId(
				candidates.filter((candidate) => roleOf(candidate) === "AXWindow"),
				windowId,
			);
			if (sheet !== null) {
				windows.push(sheet);
				owned.push(sheet);
			}
		}
		appChildren = Math.max(appChildren, windows.length);
		// AppKit can omit every application child on another Space while its focused window
		// remains readable. Only the exact requested WindowServer id can supply that root.
		if (windows.length === 0) {
			const focused = copyFocusedWindowForId(root, windowId);
			if (focused !== null) {
				windows.push(focused);
				owned.push(focused);
				appChildren = Math.max(appChildren, 1);
			}
		}

		// Every child handed back as a root is released by the caller, so a child may be released here
		// only when it is left out of the roots. Releasing one and still returning it made the walk read
		// freed elements and release them twice, which crashed the process whenever the window was not
		// among the AX children (a locked screen, another Space, a window replaced mid-navigation).
		if (windows.length === 0) {
			return {
				roots: [],
				descriptor: requestedScope,
				scoped: true,
				appChildren,
				degenerate: 0,
				windowUnresolved: appChildren > 0,
			};
		}
		transferred = [...windows, ...attached];
		return {
			roots: transferred,
			descriptor: requestedScope,
			scoped: true,
			appChildren,
			degenerate: degenerate.length,
		};
	} finally {
		// Transfer each owned retain once, including when multiple references name one element.
		for (const element of transferred) {
			const index = owned.indexOf(element);
			if (index !== -1) owned.splice(index, 1);
		}
		for (const element of owned) {
			releaseAXElement(element);
		}
	}
}

/**
 * Whether a top-level app child (a field editor, a popover, a panel) belongs to a window other than `windowId`: the
 * window its AXWindow names, else the first window up its AXParent chain. Several agents' windows of one app (Finder's
 * inline rename editor, a Suggestions popover) all sit at the app's top level, and only the observed window's own are
 * part of its observation. A child that names no window is kept.
 */
function ownedByOtherWindow(child: AXUIElementRef, windowId: number): boolean {
	const named = copyOptionalAttributeValue(child, "AXWindow");
	try {
		// A popover can name itself as its window; only a real window decides here.
		const owner =
			named !== null && copyStringAttribute(named as AXUIElementRef, K_AX_ROLE_ATTRIBUTE) === "AXWindow"
				? windowIdOf(named as AXUIElementRef)
				: undefined;
		if (owner !== undefined) {
			return owner !== windowId;
		}
	} finally {
		cfRelease(named);
	}
	let ancestor = copyOptionalAttributeValue(child, "AXParent");
	try {
		for (let depth = 0; ancestor !== null && depth < MAX_FILE_PANEL_ANCESTORS; depth += 1) {
			const element = ancestor as AXUIElementRef;
			const role = copyStringAttribute(element, K_AX_ROLE_ATTRIBUTE);
			if (role === "AXApplication") {
				return false;
			}
			if (role === "AXWindow") {
				const owner = windowIdOf(element);
				return owner !== undefined && owner !== windowId;
			}
			const parent = copyOptionalAttributeValue(element, "AXParent");
			cfRelease(ancestor);
			ancestor = parent;
		}
		return false;
	} finally {
		cfRelease(ancestor);
	}
}

/** Whether the helper window `child` is drawn in (its own WindowServer window) sits over window `windowId`. */
function drawnOver(
	child: AXUIElementRef,
	windowId: number,
	hostOf: AccessibilityTreeOptions["helperWindowHost"],
): boolean {
	const helperId = hostOf === undefined ? undefined : windowIdOf(child);
	return helperId !== undefined && hostOf?.(helperId) === windowId;
}

/**
 * Whether a top-level app child is an editor that names no owner: a text field whose parent is the application and
 * that has no AXWindow. Finder's inline rename editor reads so (live: AXParent the app, AXWindow and
 * AXTopLevelUIElement absent, a WindowServer window of its own). Which window it edits a row of is told only by the
 * stacking (see drawnOver): which window is main says nothing when several agents each rename in a window of their own.
 */
function isOwnerlessEditor(child: AXUIElementRef, role: string): boolean {
	if (!TEXT_ENTRY_ROLES.has(role)) {
		return false;
	}
	const named = copyOptionalAttributeValue(child, "AXWindow");
	cfRelease(named);
	if (named !== null) {
		return false;
	}
	const parent = copyOptionalAttributeValue(child, "AXParent");
	try {
		return parent !== null && copyStringAttribute(parent as AXUIElementRef, K_AX_ROLE_ATTRIBUTE) === "AXApplication";
	} finally {
		cfRelease(parent);
	}
}

/** The sheet with WindowServer id `windowId` attached to one of `windows` (or to a sheet of one), retained; else null. */
function copySheetForId(windows: readonly AXUIElementRef[], windowId: number): AXUIElementRef | null {
	for (const window of windows) {
		const children = copyElementChildren(window);
		let found: AXUIElementRef | null = null;
		try {
			const sheets = children.filter((child) => copyStringAttribute(child, K_AX_ROLE_ATTRIBUTE) === "AXSheet");
			found = sheets.find((sheet) => windowIdOf(sheet) === windowId) ?? copySheetForId(sheets, windowId) ?? null;
			return found;
		} finally {
			for (const child of children) {
				if (child !== found) releaseAXElement(child);
			}
		}
	}
	return null;
}

function resolveSubtreeWalkScope(pid: number, subtreeOf: number, options: AccessibilityTreeOptions): ResolvedWalkScope {
	if (!Number.isSafeInteger(subtreeOf) || subtreeOf < 0) {
		throw new Error(`subtreeOf must be a non-negative integer, got ${subtreeOf}`);
	}
	const element = retainedElementForIndex(pid, subtreeOf);
	if (element === undefined) {
		throw new Error(
			`element ${subtreeOf} is not part of the current observation of pid ${pid}; observe the app again before drilling into a subtree`,
		);
	}
	return {
		roots: [element],
		descriptor: {
			windowId: options.windowId,
			includeMenuBar: options.includeMenuBar === true,
			scoped: true,
			subtreeOf: options.subtreeAskedAs ?? subtreeOf,
			visibleOnly: false,
		},
		scoped: true,
		appChildren: 1,
		degenerate: 0,
	};
}

function retainedElementForIndex(pid: number, elementIndex: number): AXUIElementRef | undefined {
	const snapshot = elementSnapshots.get(snapshotKey(pid));
	const cached = snapshot?.elements[elementIndex];
	return cached === undefined ? undefined : cfRetain(cached);
}

export function windowIdOf(element: AXUIElementRef): number | undefined {
	if (AXUIElementGetWindowSpi === null) {
		return undefined;
	}
	const out = new Uint32Array(1);
	return AXUIElementGetWindowSpi(element, out) === AX_SUCCESS && out[0] !== undefined
		? drawnWindowId(out[0])
		: undefined;
}

function copyFocusedWindowForId(root: AXUIElementRef, windowId: number): AXUIElementRef | null {
	const focused = copyOptionalAttributeValue(root, K_AX_FOCUSED_WINDOW_ATTRIBUTE);
	if (focused === null || windowIdOf(focused) === windowId) {
		return focused;
	}
	cfRelease(focused);
	return null;
}

const WINDOW_ROLES: ReadonlySet<string> = new Set(["AXWindow", "AXSheet", "AXDialog"]);
function* walkElements(
	roots: readonly AXUIElementRef[],
	maxDepth: number,
	maxElements: number,
	elements: AXTreeElement[],
	snapshotElements: AXUIElementRef[],
	visibleOnly: boolean,
	deadline: number,
	extensionMs: number,
	withoutActions = false,
): TreeWalk<{
	skippedApplications: number;
	depthTruncated: boolean;
	timedOut: boolean;
	overlays: readonly AXOverlay[];
	unread: readonly number[];
	leaves: readonly number[];
}> {
	const state: WalkState = {
		useMultipleAttributes: true,
		skippedApplications: 0,
		depthTruncated: false,
		visibleOnly,
		withoutActions,
		deadline,
		extensionMs,
		slowReply: false,
		skippedSlowElements: 0,
		timedOut: false,
		overlays: [],
		unread: [],
		leaves: [],
	};
	for (const root of roots) {
		if (elements.length >= maxElements) {
			break;
		}
		yield* appendAXElement(root, 0, maxDepth, maxElements, elements, snapshotElements, state);
	}
	return {
		skippedApplications: state.skippedApplications,
		depthTruncated: state.depthTruncated,
		// A control skipped for not answering leaves the tree as partial as running out of time does.
		timedOut: state.timedOut || state.skippedSlowElements > 0,
		overlays: state.overlays,
		unread: state.unread ?? [],
		leaves: state.leaves ?? [],
	};
}

interface WalkState {
	useMultipleAttributes: boolean;
	/** Nested application elements left out of the walk; see windowContentUnavailable. */
	skippedApplications: number;
	/** Epoch ms after which no further element is read. */
	deadline: number;
	/** How far the deadline moves, once, when the app's slow replies spent it; 0 once used. */
	extensionMs: number;
	/** True once a reply took SLOW_AX_REPLY_MS or missed the messaging timeout. */
	slowReply: boolean;
	/** Elements left out (with their subtrees) because they missed the messaging timeout twice. */
	skippedSlowElements: number;
	/** Ids of the controls left unread; lookups by re-walking must leave their subtrees out as the read did. */
	readonly unread?: number[];
	/** Ids of the title-bar buttons, whose insides the walk leaves out; a lookup by re-walking does the same. */
	readonly leaves?: number[];
	timedOut: boolean;
	depthTruncated: boolean;
	readonly visibleOnly: boolean;
	readonly withoutActions?: boolean;
	/** Sheets, popovers, dialogs and modal windows walked so far, read from facts the walk already fetched. */
	readonly overlays: AXOverlay[];
}

/** An application element below the root is the app answering for a window it cannot expose. */
function isNestedApplication(element: AXUIElementRef): boolean {
	return copyStringAttribute(element, K_AX_ROLE_ATTRIBUTE) === "AXApplication";
}

export const TEXT_ENTRY_ROLES: ReadonlySet<string> = new Set([
	"AXTextField",
	"AXTextArea",
	"AXComboBox",
	"AXSearchField",
]);

/**
 * Pseudo-actions for a row of a table or outline (an Open panel's file list): `select` makes it the selection, and
 * `select_add` adds it, through the table's AXSelectedRows, where a press or click on the row selects nothing.
 */
const ROW_SELECTION_ACTIONS: Readonly<Record<string, boolean>> = { select: false, select_add: true };

/**
 * Set the selection of the table or outline holding a row to that row, or add the row to what it has selected. The
 * selection is the row's: asked of a row's cell or name field, it is set for the row holding it.
 */
export function selectRowElement(element: AXUIElementRef, add: boolean): void {
	const enclosing = copyEnclosingRow(element);
	try {
		selectRow(enclosing ?? element, add);
	} finally {
		cfRelease(enclosing);
	}
}

function selectRow(row: AXUIElementRef, add: boolean): void {
	const table = copyOptionalAttributeValue(row, "AXParent");
	if (table === null) {
		throw new Error("the row belongs to no table or outline whose selection could be set");
	}
	const selected = add ? copyOptionalAttributeValue(table as AXUIElementRef, "AXSelectedRows") : null;
	// A list drawn by another process (an Open panel's, by the panel service) can fail to answer for its selection:
	// its rows then say themselves whether they are selected. Adding to a selection that cannot be read at all would
	// replace it with this one row, which is what dropping the Command of a command-click looks like, so it is refused.
	const listed =
		add && (selected === null || !isCFArray(selected))
			? copyOptionalAttributeValue(table as AXUIElementRef, "AXRows")
			: null;
	try {
		const rows: CFTypeRef[] = [];
		if (selected !== null && isCFArray(selected)) {
			for (let index = 0; index < cfArrayLength(selected); index++) {
				const value = cfArrayValueAt(selected, index);
				if (value !== null) {
					rows.push(value);
				}
			}
		} else if (listed !== null && isCFArray(listed)) {
			for (let index = 0; index < cfArrayLength(listed); index++) {
				const value = cfArrayValueAt(listed, index);
				if (value !== null && copyStringAttribute(value as AXUIElementRef, "AXSelected") === "true") {
					rows.push(value);
				}
			}
		} else if (add) {
			throw new Error(
				"select_add refused: the list did not answer for its current selection, so adding this row would have replaced that selection with it. Nothing was changed; observe the list and retry, or select each row with its own select_add once the list answers",
			);
		}
		rows.push(row);
		withCFArray(rows, (array) => setAttributeValue(table as AXUIElementRef, "AXSelectedRows", array));
	} finally {
		cfRelease(listed);
		cfRelease(selected);
		cfRelease(table);
	}
}

/** The AX error an element answers for an action it does not list: nothing was performed. */
const AX_ERROR_ACTION_UNSUPPORTED = -25206;

/** The first cell of `row` that lists `action`, retained for the caller to release; null when `row` is no row or none does. */
function copyRowCellListing(row: AXUIElementRef, action: string): AXUIElementRef | null {
	if (copyStringAttribute(row, K_AX_ROLE_ATTRIBUTE) !== "AXRow") {
		return null;
	}
	const cells = copyElementChildren(row);
	try {
		const listing = cells.find((cell) => copyActionNames(cell).includes(action));
		return listing === undefined ? null : cfRetain(listing);
	} finally {
		for (const cell of cells) {
			releaseAXElement(cell);
		}
	}
}

/**
 * The name `element` lists `action` under. An observation's element table shows actions without their AX prefix (Open,
 * Confirm), and an app answers a name it does not list with an error and does nothing (Finder answered -25205 to
 * "Open" on a folder's name field and left the folder closed), so a name given that way becomes the AX name the
 * element, or a cell of the row it is, lists. A custom action is shown by its name alone (see readableActionNames)
 * and performed under the description the element lists it by. A name listed as given, or in no form, is kept as it is.
 */
function listedActionName(element: AXUIElementRef, action: string): string {
	if (action.startsWith("AX")) {
		return action;
	}
	const prefixed = `AX${action}`;
	const listed = copyActionNames(element);
	if (listed.includes(action)) {
		return action;
	}
	if (listed.includes(prefixed)) {
		return prefixed;
	}
	const custom = listedActionFor(listed, action);
	if (custom !== undefined) {
		return custom;
	}
	const cell = copyRowCellListing(element, prefixed);
	releaseAXElement(cell);
	return cell === null ? action : prefixed;
}

/**
 * Perform `action` on `element`, under the name the element lists it by (see listedActionName). A row of a table or
 * outline lists only its own actions (a file list's rows list AXShowDefaultUI and AXShowAlternateUI) while the cell
 * that names the file lists AXOpen, so an action a row refuses as unsupported is performed on the cell of that row
 * that lists it. Any other refusal is raised as it is.
 */
export function performElementAction(element: AXUIElementRef, action: string): void {
	const named = listedActionName(element, action);
	try {
		performAction(element, named);
	} catch (error) {
		const unsupported = error instanceof Error && error.message.includes(`AXError ${AX_ERROR_ACTION_UNSUPPORTED}`);
		const cell = unsupported ? copyRowCellListing(element, named) : null;
		if (cell === null) {
			throw error;
		}
		try {
			performAction(cell, named);
		} finally {
			releaseAXElement(cell);
		}
	}
}

/** How far up a file panel's list a name field sits below its panel window (field, cell, row, outline, three groups). */
const MAX_ROW_TO_PANEL_ANCESTORS = 12;

/** The row that is `element` or holds it (a row's cell or name field), retained for the caller to release; else null. */
function copyEnclosingRow(element: AXUIElementRef): AXUIElementRef | null {
	let current: AXUIElementRef | null = cfRetain(element);
	for (let depth = 0; current !== null && depth < 3; depth += 1) {
		if (copyStringAttribute(current, K_AX_ROLE_ATTRIBUTE) === "AXRow") {
			return current;
		}
		const parent: CFTypeRef | null = copyOptionalAttributeValue(current, "AXParent");
		cfRelease(current);
		current = parent;
	}
	cfRelease(current);
	return null;
}

/**
 * Whether an observed element is a row of an Open or Save panel's file list, or sits in one. The list is drawn by the
 * panel service in a window of its own, so a pointer click sent to the app selects nothing there (a command-click on a
 * row of TextEdit's Open panel left the selection as it was); the row's selection is set through accessibility.
 */
export function filePanelRowByIndex(pid: number, elementIndex: number): boolean {
	const element = refetchElement(pid, elementIndex);
	try {
		return inFilePanelRow(element);
	} finally {
		releaseAXElement(element);
	}
}

/**
 * Whether an observed element is the default button of an Open or Save panel (Open, Save). The panel service draws it,
 * and an AXPress to it can leave the app waiting on that service past the messaging timeout (read live: after a second
 * press TextEdit answered no accessibility request for minutes), where Return presses it with no reply to wait for.
 */
export function filePanelDefaultButtonByIndex(pid: number, elementIndex: number): boolean {
	const element = refetchElement(pid, elementIndex);
	let current: AXUIElementRef | null = null;
	try {
		if (copyStringAttribute(element, K_AX_ROLE_ATTRIBUTE) !== "AXButton") {
			return false;
		}
		current = copyOptionalAttributeValue(element, "AXParent");
		for (let depth = 0; current !== null && depth < MAX_ROW_TO_PANEL_ANCESTORS; depth += 1) {
			const role = copyStringAttribute(current, K_AX_ROLE_ATTRIBUTE);
			if (role === "AXWindow" || role === "AXSheet") {
				return isFilePanelSheet(current) && isDefaultButtonOf(current, element);
			}
			if (role === "AXApplication") {
				return false;
			}
			const parent: CFTypeRef | null = copyOptionalAttributeValue(current, "AXParent");
			cfRelease(current);
			current = parent;
		}
		return false;
	} finally {
		cfRelease(current);
		releaseAXElement(element);
	}
}

/** Whether `button` is the default button `panel` names: the same control by role, title and frame. */
function isDefaultButtonOf(panel: AXUIElementRef, button: AXUIElementRef): boolean {
	const named = copyOptionalAttributeValue(panel, "AXDefaultButton");
	try {
		if (named === null || copyStringAttribute(named, K_AX_ROLE_ATTRIBUTE) !== "AXButton") {
			return false;
		}
		const namedFrame = copyFrame(named);
		const frame = copyFrame(button);
		return (
			copyStringAttribute(named, K_AX_TITLE_ATTRIBUTE) === copyStringAttribute(button, K_AX_TITLE_ATTRIBUTE) &&
			namedFrame.x === frame.x &&
			namedFrame.y === frame.y &&
			namedFrame.width === frame.width &&
			namedFrame.height === frame.height
		);
	} finally {
		cfRelease(named);
	}
}

/**
 * Whether an observed element is the text a list row shows its name in (Finder's name field, an Open panel's), inside
 * the row rather than the row itself: an accessibility press of that field selects nothing, the row's selection does.
 */
export function rowTextFieldByIndex(pid: number, elementIndex: number): boolean {
	const element = refetchElement(pid, elementIndex);
	let row: AXUIElementRef | null = null;
	try {
		const role = copyStringAttribute(element, K_AX_ROLE_ATTRIBUTE);
		if (role !== "AXTextField" && role !== "AXStaticText") {
			return false;
		}
		row = copyEnclosingRow(element);
		return row !== null;
	} finally {
		cfRelease(row);
		releaseAXElement(element);
	}
}

/** {@link filePanelRowByIndex} for an element in hand. */
export function inFilePanelRow(element: AXUIElementRef): boolean {
	let current: AXUIElementRef | null = cfRetain(element);
	try {
		let inRow = false;
		for (let depth = 0; current !== null && depth < MAX_ROW_TO_PANEL_ANCESTORS; depth += 1) {
			const role = copyStringAttribute(current, K_AX_ROLE_ATTRIBUTE);
			if (role === "AXRow") {
				inRow = true;
			} else if (role === "AXWindow" || role === "AXSheet") {
				return inRow && isFilePanelSheet(current);
			} else if (role === "AXApplication") {
				return false;
			}
			const parent: CFTypeRef | null = copyOptionalAttributeValue(current, "AXParent");
			cfRelease(current);
			current = parent;
		}
		return false;
	} finally {
		cfRelease(current);
	}
}

/**
 * Refuse, before anything is sent, an action on a control of a sheet or window that has a sheet open on it (Go to Folder
 * on a Save sheet, a Save sheet on its document). The open sheet takes that input first from a person, but an
 * accessibility action on the control under it is carried out regardless: Save pressed under Go to Folder saved into
 * the folder the Save sheet showed before.
 */
function assertNotUnderOpenSheet(element: AXUIElementRef): void {
	let current: CFTypeRef | null = copyOptionalAttributeValue(element, "AXParent");
	try {
		for (let depth = 0; current !== null && depth < MAX_ROW_TO_PANEL_ANCESTORS; depth += 1) {
			const role = copyStringAttribute(current, K_AX_ROLE_ATTRIBUTE);
			if (role === "AXApplication") {
				return;
			}
			if (role === "AXSheet" || role === "AXWindow") {
				const children = copyElementChildren(current);
				try {
					const sheet = children.find((child) => copyStringAttribute(child, K_AX_ROLE_ATTRIBUTE) === "AXSheet");
					if (sheet !== undefined) {
						throw coveredBySheet(copyStringAttribute(sheet, K_AX_TITLE_ATTRIBUTE));
					}
				} finally {
					for (const child of children) {
						releaseAXElement(child);
					}
				}
				return;
			}
			const parent: CFTypeRef | null = copyOptionalAttributeValue(current, "AXParent");
			cfRelease(current);
			current = parent;
		}
	} finally {
		cfRelease(current);
	}
}

function coveredBySheet(title: string | null): ToolFailure {
	const named = title ? ` ("${title}")` : "";
	return new ToolFailure(`the control is under a sheet${named} open on its sheet or window; nothing was sent`, {
		code: "TARGET_COVERED",
		delivery: "not_sent",
		retry: "safe",
		hint: `Nothing was sent. The sheet${named} on top takes this input first, as it would a person's: act in it or dismiss it (Return or Escape), then observe again.`,
		evidence: { covering: { role: "AXSheet", ...(title ? { title } : {}) } },
	});
}

/** AppKit's names (AXIdentifier) for a file panel's Go to Folder sheet and its controls, the same in every language. */
const GO_TO_FOLDER_SHEET = "GoToWindow";
const GO_TO_FOLDER_CLOSE = "CloseButton";
const GO_TO_FOLDER_PATH = "PathTextField";
/** Polls (and their spacing) for Go to Folder's path to read empty after its Close button cleared it. */
const GO_TO_FOLDER_CLEAR_POLLS = 10;
const GO_TO_FOLDER_CLEAR_POLL_MILLISECONDS = 30;

/** The Go to Folder sheet `element` is a control of, retained for the caller to release; null for any other element. */
function copyGoToFolderSheet(element: AXUIElementRef): AXUIElementRef | null {
	const parent = copyOptionalAttributeValue(element, "AXParent");
	if (parent !== null && copyStringAttribute(parent as AXUIElementRef, "AXIdentifier") === GO_TO_FOLDER_SHEET) {
		return parent as AXUIElementRef;
	}
	cfRelease(parent);
	return null;
}

/** Whether the observed element `elementIndex` of `pid` is the path field of a Go to Folder sheet. */
export function goToFolderPathFieldByIndex(pid: number, elementIndex: number): boolean {
	const element = refetchElement(pid, elementIndex);
	try {
		if (copyStringAttribute(element, "AXIdentifier") !== GO_TO_FOLDER_PATH) {
			return false;
		}
		const sheet = copyGoToFolderSheet(element);
		cfRelease(sheet);
		return sheet !== null;
	} finally {
		releaseAXElement(element);
	}
}

/** The path Go to Folder's field holds; undefined when the sheet shows no such field. */
function goToFolderPath(sheet: AXUIElementRef): string | undefined {
	const children = copyElementChildren(sheet);
	try {
		const field = children.find((child) => copyStringAttribute(child, "AXIdentifier") === GO_TO_FOLDER_PATH);
		return field === undefined ? undefined : (copyStringValueAttribute(field) ?? "");
	} finally {
		for (const child of children) {
			releaseAXElement(child);
		}
	}
}

/**
 * Act on a control of Go to Folder as a person's input would, read live in the background: its Close button clears a
 * path the field holds on the first press and closes the sheet on the next, so one press there clears and closes;
 * AXConfirm on the path field only ends its editing, leaving the sheet open with Return then reaching the sheet
 * instead of the field, and the field has no cancel, so both are refused with the way that works. False for any other
 * action, which runs as usual.
 */
function actOnGoToFolder(element: AXUIElementRef, sheet: AXUIElementRef, action: string): boolean {
	const identifier = copyStringAttribute(element, "AXIdentifier");
	if (action === "AXConfirm" || action === "AXCancel") {
		throw new ToolFailure(
			`${action} refused on Go to Folder: ${action === "AXConfirm" ? "confirming its path field only ends the field's editing and leaves the sheet open, and Return then does nothing" : "its controls have no cancel action"}. Nothing was sent.`,
			{
				code: "ACTION_NOT_APPLICABLE",
				delivery: "not_sent",
				retry: "safe",
				hint: "To go to the folder: set_value its path into the sheet's path field, then perform_secondary_action AXConfirm on that field or press_keys Return (both send Return to the sheet). To cancel: click the sheet's Close button.",
			},
		);
	}
	if (identifier !== GO_TO_FOLDER_CLOSE || action !== K_AX_PRESS_ACTION) {
		return false;
	}
	const clearsFirst = (goToFolderPath(sheet) ?? "") !== "";
	performAction(element, K_AX_PRESS_ACTION);
	if (!clearsFirst) {
		return true;
	}
	for (let poll = 0; poll < GO_TO_FOLDER_CLEAR_POLLS && (goToFolderPath(sheet) ?? "") !== ""; poll += 1) {
		Atomics.wait(SLEEP_CELL, 0, 0, GO_TO_FOLDER_CLEAR_POLL_MILLISECONDS);
	}
	if (goToFolderPath(sheet) === "") {
		performAction(element, K_AX_PRESS_ACTION);
	}
	return true;
}

function assertMinimizedButton(element: AXUIElementRef, windowId: number): void {
	const owner = copyOptionalAttributeValue(element, "AXWindow") as AXUIElementRef | null;
	let minimized: CFTypeRef | null = null;
	try {
		if (
			owner === null ||
			windowIdOf(owner) !== windowId ||
			copyStringAttribute(element, K_AX_ROLE_ATTRIBUTE) !== "AXButton" ||
			TITLE_BAR_BUTTON_SUBROLES.has(copyStringAttribute(element, K_AX_SUBROLE_ATTRIBUTE) ?? "")
		) {
			throw new Error("The minimized button no longer belongs to the observed document");
		}
		minimized = copyOptionalAttributeValue(owner, "AXMinimized");
		if (minimized === null || !isCFBoolean(minimized) || !fromCFBoolean(minimized)) {
			throw new Error("Minimized window changed; observe again");
		}
	} finally {
		cfRelease(minimized);
		cfRelease(owner);
	}
}

/**
 * With `offThread` the press of a control goes out off this thread and a promise says when the app is done with it: a
 * native button holds its press for about 100 ms while it shows it, and every other app this process drives would
 * wait. Everything else is carried out before this returns.
 */
export function performActionByIndex(
	pid: number,
	elementIndex: number,
	requested: string,
	options: { readonly offThread?: boolean; readonly minimizedWindowId?: number } = {},
): void | Promise<void> {
	const element = refetchElement(pid, elementIndex);
	let handedOver = false;
	try {
		if (!requested.startsWith("AXScroll")) {
			assertNotUnderOpenSheet(element);
		}
		if (options.minimizedWindowId !== undefined) {
			if (requested !== K_AX_PRESS_ACTION || !copyActionNames(element).includes(K_AX_PRESS_ACTION)) {
				throw new Error("Minimized window requires AXPress");
			}
			assertMinimizedButton(element, options.minimizedWindowId);
			handedOver = true;
			return performActionOffThread(element, K_AX_PRESS_ACTION).finally(() => releaseAXElement(element));
		}
		const add = ROW_SELECTION_ACTIONS[requested];
		if (add !== undefined) {
			selectRowElement(element, add);
			return;
		}
		const action = listedActionName(element, requested);
		const goToFolder = copyGoToFolderSheet(element);
		if (goToFolder !== null) {
			try {
				if (actOnGoToFolder(element, goToFolder, action)) {
					return;
				}
			} finally {
				cfRelease(goToFolder);
			}
		}
		// A text view or a list lists no page-scroll action itself (AXError -25205), and the scroll area
		// around it refuses the action while its app is in the background; moving the scroll area's
		// scroll bar by one visible page works in both cases without bringing the app forward.
		// A list can advertise the page action yet refuse it (AXError -25205) or accept it and do nothing while
		// its app is in the background (Finder's list view does both), so the scroll bar is moved first; the
		// action itself is the fallback for scroll areas without a settable bar.
		if (action in SCROLL_PAGE_DIRECTIONS && scrollOnePageWithScrollBar(element, action)) {
			return;
		}
		if (
			options.offThread === true &&
			action === K_AX_PRESS_ACTION &&
			BUTTON_ROLES.has(copyStringAttribute(element, K_AX_ROLE_ATTRIBUTE) ?? "")
		) {
			webFieldFocusedByPress.delete(pid);
			handedOver = true;
			return performActionOffThread(element, action).finally(() => releaseAXElement(element));
		}
		performElementAction(element, action);
		// Pressing a text field in web content does not move keyboard focus to it, so typing that
		// follows would land wherever focus was (Safari's address bar). A click focuses the field, so
		// focus it explicitly; a field that refuses focus keeps the press alone.
		webFieldFocusedByPress.delete(pid);
		if (
			action === K_AX_PRESS_ACTION &&
			TEXT_ENTRY_ROLES.has(copyStringAttribute(element, K_AX_ROLE_ATTRIBUTE) ?? "")
		) {
			try {
				setAttributeValue(element, "AXFocused", cfBooleanTrue());
				if (isInsideWebArea(element)) {
					webFieldFocusedByPress.add(pid);
				}
			} catch {
				/* Not focusable over accessibility; the press already happened. */
			}
		}
	} finally {
		if (!handedOver) releaseAXElement(element);
	}
}

/**
 * Apps whose web text field this driver last focused by pressing it. Safari answers no focused
 * element at all while it is in the background, so that press is the evidence left to go on.
 */
const webFieldFocusedByPress = new Set<number>();

/** True when the app's focused element is inside a web page. */
export function focusedElementInWebArea(pid: number): boolean {
	if (!isRunning(pid)) {
		return false;
	}
	const app = createApplicationElement(pid);
	try {
		const focused = copyOptionalAttributeValue(app, K_AX_FOCUSED_UI_ELEMENT_ATTRIBUTE);
		if (focused === null) {
			return webFieldFocusedByPress.has(pid);
		}
		try {
			return isInsideWebArea(focused);
		} finally {
			releaseAXElement(focused);
		}
	} catch {
		return false;
	} finally {
		releaseAXElement(app);
	}
}

const SCROLL_PAGE_DIRECTIONS: Readonly<Record<string, { readonly vertical: boolean; readonly sign: 1 | -1 }>> = {
	AXScrollDownByPage: { vertical: true, sign: 1 },
	AXScrollUpByPage: { vertical: true, sign: -1 },
	AXScrollRightByPage: { vertical: false, sign: 1 },
	AXScrollLeftByPage: { vertical: false, sign: -1 },
};
const MAX_SCROLL_AREA_ANCESTORS = 8;
const SCROLL_SETTLE_POLLS = 20;
const SCROLL_SETTLE_POLL_MILLISECONDS = 10;
const SLEEP_CELL = new Int32Array(new SharedArrayBuffer(4));

/** Where a scroll area is scrolled to along one axis: its visible extent, how far it can scroll, and 0..1 progress. */
interface ScrollMetrics {
	readonly visible: number;
	readonly scrollable: number;
	readonly position: number;
}

/**
 * Read the scroll position from geometry: how far the content has moved relative to the scroll area. Finder's
 * list scroll bar keeps reporting the value it was last given, so reading the bar (and adding a page to it) made
 * every page after the first repeat the first; the content frame always says where the content really is.
 */
function scrollMetrics(scrollArea: AXUIElementRef, vertical: boolean): ScrollMetrics | null {
	const area = elementFrame(scrollArea);
	const content = largestContentFrame(scrollArea);
	if (area === undefined || content === null) {
		return null;
	}
	const visible = vertical ? area.height : area.width;
	const scrollable = (vertical ? content.height : content.width) - visible;
	const offset = vertical ? area.y - content.y : area.x - content.x;
	return { visible, scrollable, position: scrollable > 0 ? Math.min(1, Math.max(0, offset / scrollable)) : 0 };
}

/** The scroll bar is set asynchronously; wait, bounded, until the content has moved to where it was told to. */
function awaitScrollPosition(scrollArea: AXUIElementRef, vertical: boolean, wanted: number): void {
	for (let attempt = 0; attempt < SCROLL_SETTLE_POLLS; attempt += 1) {
		const metrics = scrollMetrics(scrollArea, vertical);
		if (metrics === null || metrics.scrollable <= 0 || Math.abs(metrics.position - wanted) * metrics.scrollable < 1) {
			return;
		}
		Atomics.wait(SLEEP_CELL, 0, 0, SCROLL_SETTLE_POLL_MILLISECONDS);
	}
}

/**
 * Scroll by one visible page by moving the enclosing scroll area's scroll bar (AXValue 0..1). The scroll bar spans
 * the content minus the visible part, so one page is visible / (content - visible). False when there is no scroll
 * area or scroll bar to move.
 */
function scrollOnePageWithScrollBar(element: AXUIElementRef, action: string): boolean {
	const direction = SCROLL_PAGE_DIRECTIONS[action];
	if (direction === undefined) {
		return false;
	}
	const scrollArea = selfOrAncestorWithRole(element, "AXScrollArea");
	if (scrollArea === null) {
		return false;
	}
	try {
		const bar = copyOptionalAttributeValue(
			scrollArea,
			direction.vertical ? "AXVerticalScrollBar" : "AXHorizontalScrollBar",
		) as AXUIElementRef | null;
		if (bar === null) {
			return false;
		}
		try {
			const metrics = scrollMetrics(scrollArea, direction.vertical);
			if (metrics === null) {
				return false;
			}
			if (metrics.scrollable <= 0) {
				return true;
			}
			const next = Math.min(
				1,
				Math.max(0, metrics.position + (direction.sign * metrics.visible) / metrics.scrollable),
			);
			const value = toCFNumber(next);
			try {
				setAttributeValue(bar, K_AX_VALUE_ATTRIBUTE, value);
			} finally {
				cfRelease(value);
			}
			awaitScrollPosition(scrollArea, direction.vertical, next);
			return true;
		} finally {
			releaseAXElement(bar);
		}
	} finally {
		releaseAXElement(scrollArea);
	}
}

function selfOrAncestorWithRole(element: AXUIElementRef, role: string): AXUIElementRef | null {
	let current: AXUIElementRef | null = cfRetain(element) as AXUIElementRef;
	try {
		for (let depth = 0; current !== null && depth <= MAX_SCROLL_AREA_ANCESTORS; depth++) {
			if (copyStringAttribute(current, K_AX_ROLE_ATTRIBUTE) === role) {
				const matched = current;
				current = null;
				return matched;
			}
			const parent = copyOptionalAttributeValue(current, "AXParent") as AXUIElementRef | null;
			releaseAXElement(current);
			current = parent;
		}
		return null;
	} finally {
		releaseAXElement(current);
	}
}

/** The frame of the scrolled content: the largest child of the scroll area that is not a scroll bar. */
function largestContentFrame(scrollArea: AXUIElementRef): AXElementFrame | null {
	let largest: AXElementFrame | null = null;
	const children = copyElementChildren(scrollArea);
	try {
		for (const child of children) {
			if (copyStringAttribute(child, K_AX_ROLE_ATTRIBUTE) === "AXScrollBar") {
				continue;
			}
			const frame = elementFrame(child);
			if (frame !== undefined && (largest === null || frame.width * frame.height > largest.width * largest.height)) {
				largest = frame;
			}
		}
		return largest;
	} finally {
		for (const child of children) {
			releaseAXElement(child);
		}
	}
}

const MAX_WEB_AREA_ANCESTORS = 40;

/** Read the ancestry of the current observed control, never an unobserved coordinate hit. */
export function isWebElementByIndex(pid: number, elementIndex: number): boolean {
	const element = refetchElement(pid, elementIndex);
	try {
		return isInsideWebArea(element);
	} finally {
		releaseAXElement(element);
	}
}

/**
 * Give keyboard focus to the web page holding an observed control, when focus is elsewhere in its app (the address
 * bar after typing a URL). A browser in the background spends a pointer click that moves focus into the page on the
 * move itself, so the click never reaches the page. The page's own AXFocused stays true while the address bar has
 * focus, so the app's focused element decides. Focusing the page over accessibility does not activate the app.
 * True when focus was moved.
 */
export function focusWebAreaOfElement(pid: number, elementIndex: number): boolean {
	const element = refetchElement(pid, elementIndex);
	let webArea: CFTypeRef | null = cfRetain(element);
	try {
		for (let depth = 0; webArea !== null && depth < MAX_WEB_AREA_ANCESTORS; depth++) {
			if (copyStringAttribute(webArea as AXUIElementRef, K_AX_ROLE_ATTRIBUTE) === "AXWebArea") break;
			const parent = copyOptionalAttributeValue(webArea as AXUIElementRef, "AXParent");
			cfRelease(webArea);
			webArea = parent;
		}
		if (webArea === null || copyStringAttribute(webArea as AXUIElementRef, K_AX_ROLE_ATTRIBUTE) !== "AXWebArea") {
			return false;
		}
		const app = createApplicationElement(pid);
		try {
			const focused = copyOptionalAttributeValue(app, K_AX_FOCUSED_UI_ELEMENT_ATTRIBUTE);
			const focusInPage = focused !== null && isInsideWebArea(focused as AXUIElementRef);
			if (focused !== null) releaseAXElement(focused as AXUIElementRef);
			if (focusInPage) return false;
			setAttributeValue(webArea as AXUIElementRef, "AXFocused", cfBooleanTrue());
			return true;
		} catch {
			return false;
		} finally {
			releaseAXElement(app);
		}
	} finally {
		cfRelease(webArea);
		releaseAXElement(element);
	}
}

/** True when the app's keyboard focus is inside a web page. */
export function appFocusInWebArea(pid: number): boolean {
	const app = createApplicationElement(pid);
	try {
		const focused = copyOptionalAttributeValue(app, K_AX_FOCUSED_UI_ELEMENT_ATTRIBUTE);
		if (focused === null) return false;
		try {
			return isInsideWebArea(focused as AXUIElementRef);
		} finally {
			releaseAXElement(focused as AXUIElementRef);
		}
	} finally {
		releaseAXElement(app);
	}
}

/** True when the element sits inside a web page, whose input handlers only see real key events. */
function isInsideWebArea(element: AXUIElementRef): boolean {
	let current: CFTypeRef | null = cfRetain(element);
	try {
		for (let depth = 0; current !== null && depth < MAX_WEB_AREA_ANCESTORS; depth++) {
			if (copyStringAttribute(current as AXUIElementRef, K_AX_ROLE_ATTRIBUTE) === "AXWebArea") {
				return true;
			}
			const parent = copyOptionalAttributeValue(current as AXUIElementRef, "AXParent");
			cfRelease(current);
			current = parent;
		}
		return false;
	} finally {
		cfRelease(current);
	}
}

/**
 * The app's focused element when it is a native text-entry field (not web content, whose fields
 * only react to real key events), retained for the caller to release; null otherwise.
 */
export function focusedTextEntryElement(pid: number): AXUIElementRef | null {
	if (!AXIsProcessTrusted() || !isRunning(pid)) {
		return null;
	}
	const app = createApplicationElement(pid);
	try {
		const focused = copyOptionalAttributeValue(app, K_AX_FOCUSED_UI_ELEMENT_ATTRIBUTE);
		if (focused === null) {
			return null;
		}
		let transferred = false;
		try {
			if (
				TEXT_ENTRY_ROLES.has(copyStringAttribute(focused, K_AX_ROLE_ATTRIBUTE) ?? "") &&
				!isInsideWebArea(focused)
			) {
				transferred = true;
				return focused;
			}
			return null;
		} finally {
			if (!transferred) releaseAXElement(focused);
		}
	} finally {
		releaseAXElement(app);
	}
}

export function typeIntoFocusedAXElement(targetPid: number, text: string): boolean {
	if (!AXIsProcessTrusted() || !isRunning(targetPid) || text.length === 0) {
		return false;
	}
	const app = createApplicationElement(targetPid);
	try {
		const focused = copyOptionalAttributeValue(app, K_AX_FOCUSED_UI_ELEMENT_ATTRIBUTE);
		if (focused === null) {
			return false;
		}
		try {
			// A web page's field accepts the accessibility write but its input and change events never
			// fire, so the page never sees the text; real key events are the route that reaches it.
			// Only a text field takes typed text as a value; a list or outline (Finder's file list)
			// accepts the write and does nothing, where real keys would select an item by name.
			if (
				!TEXT_ENTRY_ROLES.has(copyStringAttribute(focused, K_AX_ROLE_ATTRIBUTE) ?? "") ||
				isInsideWebArea(focused)
			) {
				return false;
			}
			if (trySetSelectedText(focused, text)) {
				return true;
			}
			return tryAppendValue(focused, text);
		} finally {
			releaseAXElement(focused);
		}
	} finally {
		releaseAXElement(app);
	}
}

function trySetSelectedText(element: AXUIElementRef, text: string): boolean {
	return withCFString(K_AX_SELECTED_TEXT_ATTRIBUTE, (attributeReference) => {
		const valueReference = toCFString(text);
		try {
			return AXUIElementSetAttributeValue(element, attributeReference, valueReference) === AX_SUCCESS;
		} finally {
			cfRelease(valueReference);
		}
	});
}

function tryAppendValue(element: AXUIElementRef, text: string): boolean {
	const current = copyStringAttribute(element, K_AX_VALUE_ATTRIBUTE) ?? "";
	return withCFString(K_AX_VALUE_ATTRIBUTE, (attributeReference) => {
		const valueReference = toCFString(`${current}${text}`);
		try {
			return AXUIElementSetAttributeValue(element, attributeReference, valueReference) === AX_SUCCESS;
		} finally {
			cfRelease(valueReference);
		}
	});
}

const MAX_WINDOW_ANCESTORS = 64;

/**
 * The WindowServer ids of the windows containing `element`, innermost first: a control in a sheet answers the sheet,
 * then the window the sheet belongs to. Empty when the window-id lookup is unavailable.
 */
function containingWindowIds(element: AXUIElementRef): number[] {
	const ids: number[] = [];
	if (AXUIElementGetWindowSpi === null) {
		return ids;
	}
	let current: CFTypeRef | null = cfRetain(element);
	try {
		for (let depth = 0; current !== null && depth < MAX_WINDOW_ANCESTORS; depth++) {
			const id = windowIdOf(current);
			if (id !== undefined && id !== 0 && ids.at(-1) !== id) {
				ids.push(id);
			}
			const parent = copyOptionalAttributeValue(current, "AXParent");
			cfRelease(current);
			current = parent;
		}
		return ids;
	} finally {
		cfRelease(current);
	}
}

/**
 * The windows containing the element `pid` shows at a screen point, innermost first (see containingWindowIds). The
 * hit test is the app's own, over its windows only, so another app's window covering the point does not answer.
 * undefined when accessibility cannot tell.
 */
export function windowIdsAtScreenPoint(pid: number, x: number, y: number): readonly number[] | undefined {
	return AXUIElementGetWindowSpi === null ? undefined : readElementAtScreenPoint(pid, x, y, containingWindowIds);
}

/** Whether what `pid` shows at a screen point is part of a web page; undefined when accessibility cannot tell. */
export function webContentAtScreenPoint(pid: number, x: number, y: number): boolean | undefined {
	return readElementAtScreenPoint(pid, x, y, isInsideWebArea);
}

/** `read` applied to the element `pid` itself reports at a screen point, whatever covers it there. */
function readElementAtScreenPoint<T>(
	pid: number,
	x: number,
	y: number,
	read: (element: AXUIElementRef) => T,
): T | undefined {
	if (!AXIsProcessTrusted() || !isRunning(pid)) {
		return undefined;
	}
	let app: AXUIElementRef | null = null;
	try {
		app = createApplicationElement(pid);
		const out: Array<AXUIElementRef | null> = [null];
		if (AXUIElementCopyElementAtPosition(app, x, y, out) !== AX_SUCCESS) {
			return undefined;
		}
		const element = out[0];
		if (element === null || element === undefined) {
			return undefined;
		}
		try {
			return read(element);
		} finally {
			releaseAXElement(element);
		}
	} catch {
		return undefined;
	} finally {
		if (app !== null) {
			releaseAXElement(app);
		}
	}
}

/**
 * Press the element at a screen point when it belongs to `targetPid` and advertises AXPress. With `windowId` (the
 * observed window the press is bound to) the element must also lie in that window: where another window of the same
 * app covers it, the control there is not the one the caller observed, so nothing is pressed and false comes back.
 */
export function pressElementAtScreenPoint(targetPid: number, x: number, y: number, windowId?: number): boolean {
	if (!AXIsProcessTrusted() || !isRunning(targetPid)) {
		return false;
	}
	const systemwide = AXUIElementCreateSystemWide();
	if (systemwide === null) {
		return false;
	}
	applyMessagingTimeout(systemwide);
	try {
		const out: Array<AXUIElementRef | null> = [null];
		const error = AXUIElementCopyElementAtPosition(systemwide, x, y, out);
		if (error !== AX_SUCCESS) {
			return false;
		}
		const element = out[0];
		if (element === null || element === undefined) {
			return false;
		}
		try {
			const pidBuffer = new Int32Array(1);
			const pidError = AXUIElementGetPid(element, pidBuffer);
			if (pidError !== AX_SUCCESS || pidBuffer[0] !== targetPid) {
				return false;
			}
			if (windowId !== undefined && !containingWindowIds(element).includes(windowId)) {
				return false;
			}
			const actions = copyActionNames(element);
			if (!actions.includes(K_AX_PRESS_ACTION)) {
				return false;
			}
			performAction(element, K_AX_PRESS_ACTION);
			return true;
		} finally {
			releaseAXElement(element);
		}
	} finally {
		releaseAXElement(systemwide);
	}
}

/**
 * Who draws what is frontmost at a screen point, whichever app it is: the system's own hit test, which a transparent
 * window (the Dock's, an overlay's) does not stop, unlike a test of window bounds. The pid of the element there and the
 * windows holding it, innermost first (none for the menu bar or a menu extra). undefined when accessibility is not
 * trusted or nothing answers at the point.
 */
export function ownerAtScreenPoint(
	x: number,
	y: number,
): { readonly pid: number; readonly windowIds: readonly number[] } | undefined {
	if (!AXIsProcessTrusted()) {
		return undefined;
	}
	const systemwide = AXUIElementCreateSystemWide();
	if (systemwide === null) {
		return undefined;
	}
	applyMessagingTimeout(systemwide);
	try {
		const out: Array<AXUIElementRef | null> = [null];
		if (AXUIElementCopyElementAtPosition(systemwide, x, y, out) !== AX_SUCCESS) {
			return undefined;
		}
		const element = out[0];
		if (element === null || element === undefined) {
			return undefined;
		}
		try {
			const pidBuffer = new Int32Array(1);
			const pid = AXUIElementGetPid(element, pidBuffer) === AX_SUCCESS ? pidBuffer[0] : undefined;
			if (pid === undefined || pid <= 0) {
				return undefined;
			}
			return { pid, windowIds: AXUIElementGetWindowSpi === null ? [] : containingWindowIds(element) };
		} finally {
			releaseAXElement(element);
		}
	} catch {
		return undefined;
	} finally {
		releaseAXElement(systemwide);
	}
}

/**
 * What the frontmost element at a screen point is, whichever app draws it: its role, its title (or description when
 * it has no title) and its value. undefined when accessibility is not trusted or nothing answers at the point. An app
 * that does not answer within the messaging timeout throws, as attribute reads do.
 */
export function readElementSummaryAtScreenPoint(x: number, y: number): RegionAxElement | undefined {
	if (!AXIsProcessTrusted()) {
		return undefined;
	}
	const systemwide = AXUIElementCreateSystemWide();
	if (systemwide === null) {
		return undefined;
	}
	applyMessagingTimeout(systemwide);
	try {
		const out: Array<AXUIElementRef | null> = [null];
		if (AXUIElementCopyElementAtPosition(systemwide, x, y, out) !== AX_SUCCESS) {
			return undefined;
		}
		const element = out[0];
		if (element === null || element === undefined) {
			return undefined;
		}
		try {
			const title =
				nonEmpty(copyStringAttribute(element, K_AX_TITLE_ATTRIBUTE)) ??
				copyStringAttribute(element, K_AX_DESCRIPTION_ATTRIBUTE);
			const value = copyValueText(element);
			return {
				role: copyStringAttribute(element, K_AX_ROLE_ATTRIBUTE) ?? "",
				...(title === null ? {} : { title }),
				...(value === null ? {} : { value }),
			};
		} finally {
			releaseAXElement(element);
		}
	} finally {
		releaseAXElement(systemwide);
	}
}

/** The roles whose value an app takes at the end of an edit of the field: one line of text, not a document's text area. */
const EDITED_FIELD_ROLES: ReadonlySet<string> = new Set(["AXTextField", "AXComboBox", "AXSearchField"]);

/**
 * Make a native text field the one being edited before its value is written, when it is not. An app takes a field's
 * text when an edit of that field ends; text written into a field nobody is editing is shown and then dropped, and
 * the Return meant to enter it goes to the field that is being edited (Reminders did both with a due date, in recorded
 * runs). A field already being edited is left as it is, since taking the focus again would end its edit (Finder's
 * inline name editor); a field of a web page is, too, since the page takes focus changes as events of its own. A field
 * that refuses the focus is written as before. True when an edit of the field was begun here.
 */
function beginEditOf(element: AXUIElementRef): boolean {
	if (!EDITED_FIELD_ROLES.has(copyStringAttribute(element, K_AX_ROLE_ATTRIBUTE) ?? "")) {
		return false;
	}
	const focused = copyOptionalAttributeValue(element, "AXFocused");
	try {
		if ((focused !== null && isCFBoolean(focused) && fromCFBoolean(focused)) || isInsideWebArea(element)) {
			return false;
		}
	} finally {
		cfRelease(focused);
	}
	try {
		setAttributeValue(element, "AXFocused", cfBooleanTrue());
		return true;
	} catch {
		/* Not focusable over accessibility; the value is written all the same. */
		return false;
	}
}

/** What a value write did besides writing. */
export interface ValueWrite {
	/**
	 * The write began an edit of the field (see beginEditOf): the field holds the text as an edit its app has yet to
	 * take, which the caller is told.
	 */
	readonly beganEdit: boolean;
	/**
	 * A date picker that takes no value over accessibility was given the keyboard focus instead, and nothing was written:
	 * these keys, typed to its app, enter the value. Absent for every write that was made.
	 */
	readonly keys?: string;
}

function invalidDateTime(text: string, problem: string): ToolFailure {
	return new ToolFailure(`${JSON.stringify(text)} cannot be set on this date picker: ${problem}. Nothing was sent.`, {
		code: "INVALID_DATE_TIME",
		delivery: "not_sent",
		retry: "safe",
		hint: `Nothing was sent. Write ${DATE_TIME_FORMS}, naming only what the picker shows.`,
	});
}

/** Whether the picker's value reads back as `instant`; a read that fails proves nothing and reads as false. */
function dateReadsBack(element: AXUIElementRef, instant: number): boolean {
	let value: CFTypeRef | null = null;
	try {
		value = copyOptionalAttributeValue(element, K_AX_VALUE_ATTRIBUTE);
		return value !== null && isCFDate(value) && Math.abs(fromCFDate(value) - instant) < 1_000;
	} catch {
		return false;
	} finally {
		cfRelease(value);
	}
}

/**
 * Write a picker the date it is to hold. True when the picker took it; false when it answered that it takes none, so
 * that another way of setting it is tried.
 */
function writeDate(element: AXUIElementRef, instant: number): boolean {
	const date = toCFDate(instant);
	try {
		setAttributeValue(element, K_AX_VALUE_ATTRIBUTE, date);
		return true;
	} catch (error) {
		if (!isAxMessagingTimeout(error)) {
			return false;
		}
		// A busy app can apply the value yet answer after the messaging timeout, as with a text write below.
		if (dateReadsBack(element, instant)) {
			return true;
		}
		throw error;
	} finally {
		cfRelease(date);
	}
}

/**
 * The fields of a picker that is made of one field per component, in the order the picker holds them, added to
 * `fields` by component. Each is retained; the caller releases them.
 */
function collectComponentFields(
	parent: AXUIElementRef,
	fields: Map<DateTimeComponent, AXUIElementRef>,
	depth = COMPONENT_FIELD_DEPTH,
): void {
	const children = copyElementChildren(parent);
	const kept = new Set<AXUIElementRef>();
	try {
		for (const child of children) {
			const component = dateTimeComponentOf(
				nonEmpty(copyStringAttribute(child, K_AX_TITLE_ATTRIBUTE)) ??
					copyStringAttribute(child, K_AX_DESCRIPTION_ATTRIBUTE),
			);
			if (component === undefined) {
				if (depth > 1) {
					collectComponentFields(child, fields, depth - 1);
				}
			} else if (!fields.has(component)) {
				fields.set(component, child);
				kept.add(child);
			}
		}
	} finally {
		for (const child of children) {
			if (!kept.has(child)) {
				releaseAXElement(child);
			}
		}
	}
}

/** Whether a component field that was written `written` reads `read`: numbers by their value, anything else as text. */
function sameComponentText(read: string | null, written: string): boolean {
	const numeric = /^\d+(?:\.0+)?$/;
	if (read !== null && numeric.test(read.trim()) && numeric.test(written)) {
		return Number(read) === Number(written);
	}
	return read?.trim().toLowerCase() === written.toLowerCase();
}

/**
 * Set a picker that is made of one field per component. Each field is written its component, as a number where it
 * holds one, and confirmed where it lists AXConfirm (which ends its edit, so its app takes the text); then every field
 * is read back, since a field can answer a write as taken and keep its old value. A request that names a component the
 * picker has no field for is refused before anything is written.
 */
function writeComponentFields(
	fields: ReadonlyMap<DateTimeComponent, AXUIElementRef>,
	wanted: DateTimeFields,
	text: string,
): void {
	const texts = dateTimeComponentTexts(wanted, fields.has("meridiem"));
	const missing = [...texts.keys()].filter(
		(component) => !fields.has(component) && !(component === "second" && wanted.second === 0),
	);
	if (missing.length > 0) {
		throw invalidDateTime(text, `the picker has no ${missing.join(" or ")} field`);
	}
	for (const [component, field] of fields) {
		const written = texts.get(component);
		if (written === undefined) {
			continue;
		}
		const held = copyOptionalAttributeValue(field, K_AX_VALUE_ATTRIBUTE);
		const value = held !== null && isCFNumber(held) ? toCFNumber(Number(written)) : toCFString(written);
		try {
			setAttributeValue(field, K_AX_VALUE_ATTRIBUTE, value);
		} finally {
			cfRelease(value);
			cfRelease(held);
		}
		if (copyActionNames(field).includes("AXConfirm")) {
			performAction(field, "AXConfirm");
		}
	}
	for (const [component, field] of fields) {
		const written = texts.get(component);
		const read = written === undefined ? null : copyStringValueAttribute(field);
		if (written !== undefined && !sameComponentText(read, written)) {
			throw new ToolFailure(
				`the date picker's ${component} field reads ${JSON.stringify(read)} after ${JSON.stringify(written)} was written to it: the picker was written, and does not hold ${JSON.stringify(text)}`,
				{
					code: "DATE_TIME_NOT_SET",
					delivery: "sent",
					retry: "unsafe",
					hint: "The picker's fields were written and at least one did not keep its value. Observe the picker and read its fields before writing it again.",
					evidence: { component, written, read },
				},
			);
		}
	}
}

/**
 * Give a date picker the keyboard focus, which puts its first component under the keys. One that takes no focus
 * either cannot be set from here at all, and is refused with nothing sent.
 */
function focusPickerForKeys(element: AXUIElementRef): void {
	try {
		setAttributeValue(element, "AXFocused", cfBooleanTrue());
	} catch (error) {
		if (isAxMessagingTimeout(error)) {
			throw error;
		}
		throw new ToolFailure(
			"the date picker takes neither a value nor the keyboard focus over accessibility (it may be disabled), so it cannot be set from here; nothing was sent",
			{
				code: "DATE_TIME_NOT_SETTABLE",
				delivery: "not_sent",
				retry: "safe",
				hint: "Nothing was sent. If the picker lists Increment and Decrement, click one of its components and step it with perform_secondary_action; otherwise call ask_user.",
			},
		);
	}
}

/**
 * Set a date picker from a date, a time or both written as text; undefined for any other element, which is written as
 * text. A picker holds an instant, so text written to it is answered AXError -25201 (recorded runs ended there, on
 * Reminders' due date). The ways it is set, in order of how much each proves:
 *
 * 1. Its value as a date. Probed on macOS 27: every style of AppKit's picker and SwiftUI's takes one while its app is
 *    in the background, changes its own value and sends its action, so the app has the date with no edit to end.
 * 2. One write per component field, for a picker that is made of them and has no value of its own.
 * 3. Keys, for a picker that takes neither: it is given the focus, and the keys go back to the caller, who types them
 *    to the app through the route every other key takes.
 *
 * A picker whose value is text it takes writes of (a web page's date field) is left to the text write.
 */
function writeDateTimePicker(element: AXUIElementRef, text: string): Pick<ValueWrite, "keys"> | undefined {
	if (!isDateTimePickerRole(copyStringAttribute(element, K_AX_ROLE_ATTRIBUTE) ?? "")) {
		return undefined;
	}
	const held = copyOptionalAttributeValue(element, K_AX_VALUE_ATTRIBUTE);
	const fields = new Map<DateTimeComponent, AXUIElementRef>();
	try {
		const instant = held !== null && isCFDate(held) ? fromCFDate(held) : undefined;
		const settable = isAttributeSettable(element, K_AX_VALUE_ATTRIBUTE);
		collectComponentFields(element, fields);
		if (instant === undefined && fields.size === 0 && settable) {
			return undefined;
		}
		const parsed = parseDateTimeText(text);
		if ("problem" in parsed) {
			throw invalidDateTime(text, parsed.problem);
		}
		let typed = parsed.fields;
		if (instant !== undefined) {
			const shape = pickerShape(element);
			const resolved = resolveDateTime(instant, parsed.fields, shape);
			if ("problem" in resolved) {
				throw invalidDateTime(text, resolved.problem);
			}
			if (settable && writeDate(element, resolved.instant)) {
				return {};
			}
			// Keys fill a picker from its first component on, so they spell every component it shows.
			typed = shownDateTimeFields(resolved.instant, shape);
		}
		if (fields.size > 0) {
			writeComponentFields(fields, parsed.fields, text);
			return {};
		}
		focusPickerForKeys(element);
		return { keys: dateTimeKeyboardText(typed) };
	} finally {
		cfRelease(held);
		for (const field of fields.values()) {
			releaseAXElement(field);
		}
	}
}

/** Write `value` into element `elementIndex`; see {@link ValueWrite} for what the write answers besides. */
export function setValueByIndex(pid: number, elementIndex: number, value: string): ValueWrite {
	const element = refetchElement(pid, elementIndex);
	try {
		assertNotUnderOpenSheet(element);
		if (isPathLike(value) && copyStringAttribute(element, "AXIdentifier") === SAVE_PANEL_NAME_FIELD) {
			throw savePanelPathRefused("set_value", value);
		}
		const picker = writeDateTimePicker(element, value);
		if (picker !== undefined) {
			return { beganEdit: false, ...picker };
		}
		const beganEdit = beginEditOf(element);
		try {
			setStringAttributeValue(element, K_AX_VALUE_ATTRIBUTE, value);
		} catch (error) {
			// A busy app can apply the value yet answer after the messaging timeout; one read-back tells that apart from a
			// write that did not land, which keeps its error.
			if (!isAxMessagingTimeout(error) || !valueReadsBack(element, value)) {
				throw error;
			}
		}
		return { beganEdit };
	} finally {
		releaseAXElement(element);
	}
}

/** Whether the element holding the keys of `pid` is a Save panel's name field. */
export function savePanelNameFieldFocused(pid: number): boolean {
	const field = focusedTextEntryElement(pid);
	if (field === null) return false;
	try {
		return copyStringAttribute(field, "AXIdentifier") === SAVE_PANEL_NAME_FIELD;
	} finally {
		releaseAXElement(field);
	}
}

/** A different field window must itself be a sheet on the target. The app's AXFocusedWindow proves neither. */
function saveFieldBelongsToWindow(field: AXUIElementRef, windowId: number): boolean {
	if (windowId <= 0) return false;
	const fieldId = windowIdOf(field);
	const named = copyOptionalAttributeValue(field, "AXWindow");
	let ancestor: AXUIElementRef | null = null;
	try {
		let sheetIdToVerify = fieldId === 0 ? undefined : fieldId;
		// AXWindow and AXParent are independent evidence. A matching parent cannot overrule a foreign window.
		if (named !== null) {
			const namedId = windowIdOf(named);
			if (namedId !== windowId) {
				if (!namedId || copyStringAttribute(named, K_AX_ROLE_ATTRIBUTE) !== "AXSheet") return false;
				if (sheetIdToVerify !== undefined && sheetIdToVerify !== namedId) return false;
				sheetIdToVerify = namedId;
			}
		}
		ancestor = copyOptionalAttributeValue(field, "AXParent") ?? (named === null ? null : cfRetain(named));
		if (fieldId === windowId) {
			if (ancestor === null) return true;
			// The field may report the document ID. Its parent sheet must still lead back to that document.
			sheetIdToVerify = undefined;
		}
		for (let depth = 0; ancestor !== null && depth < MAX_WINDOW_ANCESTORS; depth++) {
			const role = copyStringAttribute(ancestor, K_AX_ROLE_ATTRIBUTE);
			if (role === "AXApplication") return false;
			if (role !== null && WINDOW_ROLES.has(role)) {
				const id = windowIdOf(ancestor);
				if (sheetIdToVerify !== undefined && id !== sheetIdToVerify) return false;
				if (id === windowId) return true;
				if (role !== "AXSheet") return false;
				sheetIdToVerify = undefined;
			}
			const parent = copyOptionalAttributeValue(ancestor, "AXParent");
			cfRelease(ancestor);
			ancestor = parent;
		}
		return false;
	} finally {
		cfRelease(ancestor);
		cfRelease(named);
	}
}

/** Empty a focused Save name before slash. Even an empty foreign field must stop the subsequent keystroke. */
export function emptyFocusedSavePanelName(pid: number, windowId?: number): boolean {
	const field = focusedTextEntryElement(pid);
	if (field === null) return false;
	try {
		if (copyStringAttribute(field, "AXIdentifier") !== SAVE_PANEL_NAME_FIELD) return false;
		if (windowId !== undefined && !saveFieldBelongsToWindow(field, windowId)) {
			throw new ToolFailure(`Cannot verify that the focused Save name belongs to window ${windowId}.`, {
				code: "KEY_FOCUS_NOT_OWNED",
				delivery: "not_sent",
				retry: "safe",
				hint: "Nothing was sent. Observe the intended Save panel again before sending slash.",
				evidence: { window_id: windowId },
			});
		}
		if ((copyStringValueAttribute(field) ?? "") === "") return false;
		setStringAttributeValue(field, K_AX_VALUE_ATTRIBUTE, "");
		return true;
	} finally {
		releaseAXElement(field);
	}
}

export function refetchElement(
	pid: number,
	elementIndex: number,
	requestedMaxDepth?: number,
	requestedMaxElements?: number,
): AXUIElementRef {
	if (!AXIsProcessTrusted()) {
		replaceElementSnapshot(pid, undefined);
		throw new Error("accessibility permission denied");
	}
	if (!isRunning(pid)) {
		replaceElementSnapshot(pid, undefined);
		throw new Error(`invalid process or element index: ${pid}:${elementIndex}`);
	}
	const snapshot = elementSnapshots.get(snapshotKey(pid));
	// Ids name the walk that produced them, whose budget may have grown past the default for a large app.
	const maxDepth = requestedMaxDepth ?? snapshot?.maxDepth ?? DEFAULT_AX_MAX_DEPTH;
	const maxElements = requestedMaxElements ?? snapshot?.maxElements ?? DEFAULT_AX_MAX_ELEMENTS;
	if (elementIndex < 0 || elementIndex >= maxElements) {
		throw new Error(`invalid process or element index: ${pid}:${elementIndex}`);
	}

	if (snapshot?.maxDepth === maxDepth && snapshot.maxElements === maxElements) {
		const cached = snapshot.elements[elementIndex];
		if (cached === undefined) {
			throw new Error(`element ${elementIndex} not found in snapshot`);
		}
		const retained = cfRetain(cached);
		try {
			assertStillObservedControl(retained, snapshot.identity[elementIndex], elementIndex);
			return retained;
		} catch (error) {
			releaseAXElement(retained);
			throw error;
		}
	}

	const root = createApplicationElement(pid);
	const walkRoots: AXUIElementRef[] = [];
	try {
		const scope: AXWalkScope = snapshot?.scope ?? UNMATCHED_WINDOW_SCOPE;
		if (scope.subtreeOf !== undefined) {
			const subtreeRoot = retainedElementForIndex(pid, 0);
			if (subtreeRoot === undefined) {
				throw new Error(`element ${elementIndex} not found`);
			}
			walkRoots.push(subtreeRoot);
			const cursor = { value: 0 };
			const matched = findAXElement(
				subtreeRoot,
				elementIndex,
				0,
				maxDepth,
				maxElements,
				cursor,
				scope.visibleOnly,
				snapshot?.identity,
			);
			if (matched !== null) {
				try {
					assertStillObservedControl(matched, snapshot?.identity[elementIndex], elementIndex);
					return matched;
				} catch (error) {
					releaseAXElement(matched);
					throw error;
				}
			}
			throw new Error(`element ${elementIndex} not found`);
		}
		const resolved = resolveWalkScope(root, {
			windowId: scope.windowId,
			includeMenuBar: scope.includeMenuBar,
			...(scope.menuBarOnly === true ? { menuBarOnly: true } : {}),
		});
		walkRoots.push(...resolved.roots);
		const walkInputs = resolved.scoped ? resolved.roots : [root];
		const cursor = { value: 0 };
		for (const walkInput of walkInputs) {
			const matched = findAXElement(
				walkInput,
				elementIndex,
				0,
				maxDepth,
				maxElements,
				cursor,
				scope.visibleOnly,
				snapshot?.identity,
			);
			if (matched !== null) {
				try {
					assertStillObservedControl(matched, snapshot?.identity[elementIndex], elementIndex);
					return matched;
				} catch (error) {
					releaseAXElement(matched);
					throw error;
				}
			}
		}
		throw new Error(`element ${elementIndex} not found`);
	} finally {
		for (const element of walkRoots) {
			releaseAXElement(element);
		}
		releaseAXElement(root);
	}
}

function* appendAXElement(
	element: AXUIElementRef,
	depth: number,
	maxDepth: number,
	maxElements: number,
	elements: AXTreeElement[],
	snapshotElements: AXUIElementRef[],
	state: WalkState,
): TreeWalk<number | undefined> {
	if (depth > maxDepth || elements.length >= maxElements || state.timedOut) {
		return undefined;
	}
	// The first element is always read, so a slow app still answers with its root.
	if (elements.length > 0 && Date.now() >= state.deadline) {
		if (!state.slowReply || state.extensionMs <= 0) {
			state.timedOut = true;
			return undefined;
		}
		// Slow replies spent the budget, not a large tree: the rest of the tree gets one more budget.
		state.deadline = Date.now() + state.extensionMs;
		state.extensionMs = 0;
	}

	const read = yield { element, depth, descends: depth < maxDepth, state };
	if (read === undefined) {
		// A control that did not answer keeps its id, as findAXElement counts it, so the ids after it name the same
		// controls as in a read where it answers. Acting on the placeholder is refused by the identity check.
		const id = elements.length;
		state.unread?.push(id);
		snapshotElements.push(cfRetain(element));
		elements.push({
			id,
			role: "AXUnknown",
			label: null,
			value: null,
			frame: { x: 0, y: 0, width: 0, height: 0 },
			actions: [],
			children: [],
		});
		return id;
	}
	const { facts, children } = read;
	if (depth > 0 && facts.role === "AXApplication") {
		state.skippedApplications += 1;
		for (const child of children) {
			releaseAXElement(child);
		}
		return undefined;
	}
	try {
		const id = elements.length;
		snapshotElements.push(cfRetain(element));
		elements.push({
			id,
			role: facts.role,
			label: facts.label,
			value: facts.value,
			...(read.valueSettable === undefined ? {} : { valueSettable: read.valueSettable }),
			frame: facts.frame,
			actions: read.actions,
			children: [],
			...(facts.selected ? { selected: true as const } : {}),
			...(facts.subrole === SECURE_TEXT_FIELD_SUBROLE ? { secure: true as const } : {}),
		});
		if (isTitleBarButton(facts)) {
			state.leaves?.push(id);
		}
		if (read.overlay !== undefined) {
			state.overlays.push({ elementId: id, role: read.overlay, title: facts.label, frame: facts.frame });
		}

		const childIds: number[] = [];
		if (depth < maxDepth) {
			for (const child of children) {
				if (elements.length >= maxElements || state.timedOut) {
					break;
				}
				const childId = yield* appendAXElement(
					child,
					depth + 1,
					maxDepth,
					maxElements,
					elements,
					snapshotElements,
					state,
				);
				if (childId !== undefined) {
					childIds.push(childId);
				}
			}
		} else {
			state.depthTruncated ||= children.length > 0;
		}

		const current = elements[id];
		if (current === undefined) {
			throw new Error(`AX tree cursor lost element ${id}`);
		}
		elements[id] = { ...current, children: childIds };
		return id;
	} finally {
		for (const child of children) {
			releaseAXElement(child);
		}
	}
}

/** A reply this slow marks the app as loaded, which earns its walk one extension of the read budget. */
const SLOW_AX_REPLY_MS = 100;

interface WalkedElement {
	readonly facts: AXElementFacts;
	valueSettable?: boolean;
	/** Retained children to walk; the caller releases each one. */
	readonly children: readonly AXUIElementRef[];
	readonly actions: string[];
	/** The role the element is reported under as an overlay, or undefined when it is not one. */
	readonly overlay: string | undefined;
}

/** Only probe fields the walk actually took, never speculative reads, password fields or an exhausted budget. */
function needsValueProbe(
	options: AccessibilityTreeOptions,
	read: WalkedElement | undefined,
	state: WalkState,
): read is WalkedElement {
	return (
		options.probeValueSettable === true &&
		!options.signatureOnly &&
		read !== undefined &&
		TEXT_ENTRY_ROLES.has(read.facts.role) &&
		read.facts.subrole !== SECURE_TEXT_FIELD_SUBROLE &&
		Date.now() < state.deadline
	);
}

/** Only a successful answer is evidence. An unsupported attribute is not a read-only field. */
function recordValueSettable(read: WalkedElement, error: number, result: Uint8Array): void {
	if (error === AX_SUCCESS && (result[0] === 0 || result[0] === 1)) {
		read.valueSettable = result[0] === 1;
	}
}

function probeValueSettable(element: AXUIElementRef, read: WalkedElement): void {
	try {
		const ask = attributeSettableFunction();
		const result = Uint8Array.of(255);
		const error = withCFString(K_AX_VALUE_ATTRIBUTE, (attribute) => ask(element, attribute, result));
		recordValueSettable(read, error, result);
	} catch {
		return;
	}
}

/** The walk holds the element until it resumes. Keep the attribute alive until the off-thread call returns too. */
async function probeValueSettableAsync(element: AXUIElementRef, read: WalkedElement): Promise<void> {
	let attribute: CFStringRef | null = null;
	try {
		const ask = attributeSettableFunction();
		const result = Uint8Array.of(255);
		const name = toCFString(K_AX_VALUE_ATTRIBUTE);
		attribute = name;
		const error = await new Promise<number>((resolve, reject) => {
			ask.async(element, name, result, (failure: unknown, code: number) => {
				if (failure !== null && failure !== undefined) reject(failure);
				else resolve(code);
			});
		});
		recordValueSettable(read, error, result);
	} catch {
		return;
	} finally {
		cfRelease(attribute);
	}
}

/**
 * Read one element for the walk. A loaded app can miss the messaging timeout for one control while the rest of its
 * tree answers, so a timed-out read is tried once more; a control that misses it again is left unread with its subtree
 * (undefined) and the read is marked partial, instead of one slow control costing the whole tree. `firstAttempt` 2
 * says a first try already timed out, so one is left.
 */
function readWalkedElementPatiently(
	element: AXUIElementRef,
	depth: number,
	state: WalkState,
	firstAttempt = 1,
): WalkedElement | undefined {
	for (let attempt = firstAttempt; ; attempt += 1) {
		if (attempt > 1 && Date.now() >= state.deadline + state.extensionMs) {
			state.timedOut = true;
			state.skippedSlowElements += 1;
			return undefined;
		}
		const startedAt = Date.now();
		try {
			const read = readWalkedElement(element, depth, state);
			state.slowReply ||= Date.now() - startedAt >= SLOW_AX_REPLY_MS;
			return read;
		} catch (error) {
			if (!isAxMessagingTimeout(error)) {
				throw error;
			}
			state.slowReply = true;
			if (attempt === 2) {
				if (Date.now() >= state.deadline) state.timedOut = true;
				state.skippedSlowElements += 1;
				return undefined;
			}
		}
	}
}

function readWalkedElement(element: AXUIElementRef, depth: number, state: WalkState): WalkedElement {
	return walkedElement(element, depth, state, copyElementFacts(element, state), () => copyActionNames(element));
}

/** What the walk keeps of an element whose facts are read; `actionNames` is asked only for a role that can act. */
function walkedElement(
	element: AXUIElementRef,
	depth: number,
	state: WalkState,
	facts: AXElementFacts,
	actionNames: () => string[],
): WalkedElement {
	// A nested application is skipped by the caller, so nothing more is read for it.
	if (depth > 0 && facts.role === "AXApplication") {
		return { facts, children: facts.children, actions: [], overlay: undefined };
	}
	const children = isTitleBarButton(facts)
		? releasedChildren(facts.children)
		: depth === 0 && facts.role === "AXApplication"
			? menuBarLast(walkChildren(element, facts, state.visibleOnly))
			: walkChildren(element, facts, state.visibleOnly);
	try {
		// A role that cannot act has no action list worth a round trip.
		const actions = NON_ACTIONABLE_ROLES.has(facts.role) || state.withoutActions === true ? [] : actionNames();
		const overlay = overlayRole(facts);
		return {
			facts,
			children,
			actions,
			overlay: overlay === undefined || isObservedWindow(element, facts.role, depth) ? undefined : overlay,
		};
	} catch (error) {
		for (const child of children) {
			releaseAXElement(child);
		}
		throw error;
	}
}

/**
 * An app's children with its menu bar last. The menu bar alone can fill the element budget (Finder's has over 300
 * items), so what the app shows outside it, such as Finder's desktop and its items, is read first.
 */
function menuBarLast(children: readonly AXUIElementRef[]): readonly AXUIElementRef[] {
	const menuBars: AXUIElementRef[] = [];
	const rest: AXUIElementRef[] = [];
	for (const child of children) {
		(copyStringAttribute(child, K_AX_ROLE_ATTRIBUTE) === "AXMenuBar" ? menuBars : rest).push(child);
	}
	return menuBars.length === 0 ? children : [...rest, ...menuBars];
}

/** Let go of children a walk does not descend into; it walks none of them. */
function releasedChildren(children: readonly AXUIElementRef[]): readonly AXUIElementRef[] {
	for (const child of children) {
		releaseAXElement(child);
	}
	return [];
}

/** How many elements have their requests out at once: the one the walk waits for and the one it reaches next. */
const ELEMENTS_IN_FLIGHT = 2;

/** Both answers about one element. `facts` is undefined unless the app answered the batched read with success. */
interface ElementReplies {
	readonly facts: AXElementFacts | undefined;
	readonly factsError: number;
	readonly actions: string[];
	readonly actionsError: number;
	readonly elapsedMs: number;
}

/**
 * Reads the elements of one walk off this thread, asking for those the walk reaches next before it gets there. Every
 * request holds its element for as long as it is out, so nothing the walk lets go of meanwhile is used after that.
 */
class ElementReadAhead {
	/** Answers on their way that the walk has not taken yet, by the element as the walk names it. */
	private readonly sent = new Map<AXUIElementRef, Promise<ElementReplies>>();
	private readonly asked = new WeakSet<AXUIElementRef>();
	/** The elements the walk reaches next, soonest last, each held until it is asked or dropped. */
	private readonly upcoming: { readonly element: AXUIElementRef; readonly held: AXUIElementRef }[] = [];
	private inFlight = 0;
	private settled = false;

	constructor(private readonly withoutActions: boolean) {}

	async read({ element, depth, descends, state }: WalkRequest): Promise<WalkedElement | undefined> {
		if (!state.useMultipleAttributes) {
			return readWalkedElementPatiently(element, depth, state);
		}
		const replies = await this.take(element);
		if (replies.factsError === AX_ERROR_CANNOT_COMPLETE) {
			state.slowReply = true;
			return readWalkedElementPatiently(element, depth, state, 2);
		}
		if (replies.facts === undefined) {
			// An app without the batched read: the one-at-a-time path notes that and reads attribute by attribute.
			return readWalkedElementPatiently(element, depth, state);
		}
		let read: WalkedElement;
		try {
			read = walkedElement(element, depth, state, replies.facts, () => {
				if (replies.actionsError === AX_ERROR_CANNOT_COMPLETE) {
					assertAXSuccess("AXUIElementCopyActionNames", replies.actionsError);
				}
				return replies.actions;
			});
		} catch (error) {
			if (!isAxMessagingTimeout(error)) {
				throw error;
			}
			state.slowReply = true;
			return readWalkedElementPatiently(element, depth, state, 2);
		}
		state.slowReply ||= replies.elapsedMs >= SLOW_AX_REPLY_MS;
		// The walk descends neither below its depth limit nor into a nested application, so nothing there is asked ahead.
		if (descends && (depth === 0 || replies.facts.role !== "AXApplication")) {
			for (let index = read.children.length - 1; index >= 0; index -= 1) {
				const child = read.children[index];
				if (child !== undefined) {
					this.upcoming.push({ element: child, held: cfRetain(child) });
				}
			}
		}
		this.fill();
		return read;
	}

	/** Wait for every request still out and let go of what the walk never took. */
	async settle(): Promise<void> {
		this.settled = true;
		for (const { held } of this.upcoming.splice(0)) {
			releaseAXElement(held);
		}
		for (const replies of [...this.sent.values()]) {
			const unused = await replies.catch(() => undefined);
			for (const child of unused?.facts?.children ?? []) {
				releaseAXElement(child);
			}
		}
		this.sent.clear();
	}

	private take(element: AXUIElementRef): Promise<ElementReplies> {
		const replies = this.sent.get(element) ?? this.send(element, cfRetain(element));
		this.sent.delete(element);
		return replies;
	}

	private fill(): void {
		while (!this.settled && this.inFlight < ELEMENTS_IN_FLIGHT) {
			const next = this.upcoming.pop();
			if (next === undefined) {
				return;
			}
			if (this.asked.has(next.element)) {
				releaseAXElement(next.held);
			} else {
				const replies = this.send(next.element, next.held);
				// Nobody waits for this answer yet; a failure is raised where the walk takes it, not as an unhandled one.
				replies.catch(() => undefined);
				this.sent.set(next.element, replies);
			}
		}
	}

	private async send(element: AXUIElementRef, held: AXUIElementRef): Promise<ElementReplies> {
		this.asked.add(element);
		this.inFlight += 1;
		const startedAt = Date.now();
		const [facts, actions] = await Promise.all([
			askElementFacts(held, factAttributes()),
			this.withoutActions ? NO_ACTIONS : askActionNames(held),
		]);
		releaseAXElement(held);
		this.inFlight -= 1;
		if (facts.factsError !== AX_ERROR_CANNOT_COMPLETE && actions.actionsError !== AX_ERROR_CANNOT_COMPLETE) {
			this.fill();
		}
		return { ...facts, ...actions, elapsedMs: Date.now() - startedAt };
	}
}

let factAttributeArray: CFArrayRef | undefined;

/**
 * ELEMENT_FACT_ATTRIBUTES as the CFArray the batched read takes, made on first use and kept for the life of the
 * process: the names never change, and making them anew cost every element of a walk eleven allocations and eleven
 * releases (about 5 µs an element measured on CoreFoundation, the cost of a 2,000-element walk's 10 ms).
 */
function factAttributes(): CFArrayRef {
	if (factAttributeArray === undefined) {
		const names = ELEMENT_FACT_ATTRIBUTES.map((attribute) => toCFString(attribute));
		// The array does not retain its values, so the names are kept with it, never released.
		factAttributeArray = withCFArray(names, (array) => cfRetain(array));
	}
	return factAttributeArray;
}

/**
 * The batched read of copyElementFacts, off this thread. It never rejects: an answer the walk cannot use comes back
 * without facts, and the walk reads that element again one request at a time, which raises what there is to raise.
 */
function askElementFacts(
	element: AXUIElementRef,
	attributes: CFArrayRef,
): Promise<Pick<ElementReplies, "facts" | "factsError">> {
	return new Promise((resolve) => {
		const outValues: Array<CFArrayRef | null> = [null];
		AXUIElementCopyMultipleAttributeValues.async(
			element,
			attributes,
			0,
			outValues,
			(failure: unknown, error: number) => {
				const values = outValues[0];
				if ((failure !== null && failure !== undefined) || error === AX_ERROR_CANNOT_COMPLETE) {
					resolve({ facts: undefined, factsError: AX_ERROR_CANNOT_COMPLETE });
					return;
				}
				if (error !== AX_SUCCESS || values === undefined || values === null) {
					resolve({ facts: undefined, factsError: error });
					return;
				}
				let facts: AXElementFacts | undefined;
				try {
					facts = factsFromValues(values, element);
				} catch {
					facts = undefined;
				} finally {
					cfRelease(values);
				}
				resolve({ facts, factsError: error });
			},
		);
	});
}

/** The action names of copyActionNames, off this thread; like askElementFacts it never rejects. */
const NO_ACTIONS: Pick<ElementReplies, "actions" | "actionsError"> = { actions: [], actionsError: AX_SUCCESS };

function askActionNames(element: AXUIElementRef): Promise<Pick<ElementReplies, "actions" | "actionsError">> {
	return new Promise((resolve) => {
		const outActions: Array<CFArrayRef | null> = [null];
		AXUIElementCopyActionNames.async(element, outActions, (failure: unknown, error: number) => {
			if ((failure !== null && failure !== undefined) || error === AX_ERROR_CANNOT_COMPLETE) {
				resolve({ actions: [], actionsError: AX_ERROR_CANNOT_COMPLETE });
				return;
			}
			resolve({ actions: error === AX_SUCCESS ? takeActionNames(outActions[0]) : [], actionsError: error });
		});
	});
}

/**
 * Read every fact about one element in as few AX round trips as possible.
 *
 * `AXUIElementCopyMultipleAttributeValues` returns the requested attributes in one
 * round trip (measured ~5x cheaper than six single reads), which dominates walk cost
 * for large applications. Unsupported calls fall back to single reads; a messaging timeout
 * aborts instead of multiplying the same unresponsive-app wait across every attribute.
 */
function copyElementFacts(element: AXUIElementRef, state: WalkState): AXElementFacts {
	if (!state.useMultipleAttributes) {
		return copyElementFactsOneByOne(element);
	}

	const outValues: Array<CFArrayRef | null> = [null];
	const error = AXUIElementCopyMultipleAttributeValues(element, factAttributes(), 0, outValues);
	if (error === AX_ERROR_CANNOT_COMPLETE) {
		assertAXSuccess("AXUIElementCopyMultipleAttributeValues", error);
	}
	const values = outValues[0];
	let facts: AXElementFacts | undefined;
	if (error === AX_SUCCESS && values !== undefined && values !== null) {
		try {
			facts = factsFromValues(values, element);
		} finally {
			cfRelease(values);
		}
	}

	if (facts === undefined) {
		state.useMultipleAttributes = false;
		return copyElementFactsOneByOne(element);
	}
	return facts;
}

function copyElementFactsOneByOne(element: AXUIElementRef): AXElementFacts {
	const label =
		nonEmpty(copyStringAttribute(element, K_AX_TITLE_ATTRIBUTE)) ??
		copyStringAttribute(element, K_AX_DESCRIPTION_ATTRIBUTE);
	const role = copyStringAttribute(element, K_AX_ROLE_ATTRIBUTE) ?? "";
	// Each single read is a round trip, so the window-only attributes are read for windows alone.
	const window = role === "AXWindow";
	const value = copyValueText(element);
	const frame = copyFrame(element);
	const subrole =
		window || role === "AXButton" || role === "AXTextField"
			? copyStringAttribute(element, K_AX_SUBROLE_ATTRIBUTE)
			: null;
	const modal = window && copyStringAttribute(element, K_AX_MODAL_ATTRIBUTE) === "true";
	const selected = role === "AXRow" && copyStringAttribute(element, K_AX_SELECTED_ATTRIBUTE) === "true";
	// Children are retained, so they are read last: a read that times out before them leaves nothing to release.
	return { role, label, value, frame, subrole, modal, selected, children: copyElementChildren(element) };
}

function factsFromValues(values: CFArrayRef, element: AXUIElementRef): AXElementFacts {
	const count = cfArrayLength(values);
	const valueAt = (index: number): CFTypeRef | null => {
		if (index >= count) {
			return null;
		}
		const value = cfArrayValueAt(values, index);
		return value === null || isCFNull(value) ? null : value;
	};

	const title = nonEmpty(stringOrNull(valueAt(1)));
	const descriptionValue = title === null ? stringOrNull(valueAt(2)) : null;
	const role = stringOrNull(valueAt(0)) ?? "";
	return {
		role,
		label: title ?? descriptionValue,
		value: valueText(valueAt(3), element),
		frame: {
			...(pointFromValue(valueAt(4)) ?? { x: 0, y: 0 }),
			...(sizeFromValue(valueAt(5)) ?? { width: 0, height: 0 }),
		},
		children: childrenFromValue(valueAt(6)),
		subrole: stringOrNull(valueAt(7)),
		modal: stringOrNull(valueAt(8)) === "true",
		selected: role === "AXRow" && stringOrNull(valueAt(9)) === "true",
	};
}

/** A title that says nothing (an icon button's empty AXTitle, as Go to Folder's Close has) leaves the label to the description. */
function nonEmpty(title: string | null): string | null {
	return title === "" ? null : title;
}

let elementTypeId: number | undefined;
function childrenFromValue(value: CFTypeRef | null): AXUIElementRef[] {
	if (value === null) {
		return [];
	}
	// Some applications hand back a single element instead of an array for AXChildren.
	elementTypeId ??= AXUIElementGetTypeID();
	if (cfGetTypeId(value) === elementTypeId) {
		return [cfRetain(value)];
	}
	if (!isCFArray(value)) {
		return [];
	}
	const children: AXUIElementRef[] = [];
	const count = cfArrayLength(value);
	for (let index = 0; index < count; index += 1) {
		const child = cfArrayValueAt(value, index);
		if (child !== null && cfGetTypeId(child) === elementTypeId) {
			children.push(cfRetain(child));
		}
	}
	return children;
}

function stringOrNull(value: CFTypeRef | null): string | null {
	return value === null ? null : stringFromValue(value);
}

function dropElementSnapshot(key: number | string): void {
	const previous = elementSnapshots.get(key);
	if (previous === undefined) {
		return;
	}
	for (const element of previous.elements) {
		releaseAXElement(element);
	}
	elementSnapshots.delete(key);
}

function replaceElementSnapshot(
	pid: number,
	snapshot: Omit<AXElementSnapshot, "generation" | "pid"> | undefined,
): void {
	const key = snapshotKey(pid);
	dropElementSnapshot(key);
	// Walks kept per cursor while separate cursors drove the app go once it is driven as one app again.
	for (const [other, held] of elementSnapshots) {
		if (held.pid === pid && other !== key && !hasCursorLanes(pid)) {
			dropElementSnapshot(other);
		}
	}
	if (snapshot !== undefined) {
		nextSnapshotGeneration += 1;
		elementSnapshots.set(key, { ...snapshot, pid, generation: nextSnapshotGeneration });
	}
}

/**
 * Key of the observation currently backing element ids for one app. A caller holds the key from
 * the state it read ids out of and can then prove those ids still belong to that observation,
 * which is what stops an index outliving the tree it was derived from.
 */
export function currentObservationKey(pid: number): string | undefined {
	const snapshot = elementSnapshots.get(snapshotKey(pid));
	if (snapshot === undefined) {
		return undefined;
	}
	return `${snapshot.generation}:${walkKeyFor(snapshot.scope, snapshot.maxDepth, snapshot.maxElements)}`;
}

/**
 * An id only means the control the observation saw if the live element behind it still reads
 * as that control. Virtualised lists destroy and rebuild rows, and a retained reference can
 * outlive the row it described, so acting on an unverified id is how input lands on the wrong
 * control. Refusing here costs one attribute read; mis-targeting costs the user's trust.
 */
function assertStillObservedControl(
	element: AXUIElementRef,
	observed: ObservedElementShape | undefined,
	elementIndex: number,
): void {
	if (observed === undefined) {
		return;
	}
	const facts = copyElementFacts(element, {
		useMultipleAttributes: true,
		skippedApplications: 0,
		depthTruncated: false,
		visibleOnly: false,
		deadline: Number.POSITIVE_INFINITY,
		extensionMs: 0,
		slowReply: false,
		skippedSlowElements: 0,
		timedOut: false,
		overlays: [],
	});
	for (const child of facts.children) {
		releaseAXElement(child);
	}
	if (facts.role === observed.role && facts.label === observed.label && Math.round(facts.frame.y) === observed.y) {
		return;
	}
	throw notObservedControl(elementIndex, facts);
}

/** A text's label is what it says, which can be the content of a secret field around it, so only a control is quoted. */
function notObservedControl(elementIndex: number, facts: Pick<AXElementFacts, "role" | "label">): Error {
	const name = facts.role === "AXStaticText" ? "" : ` "${facts.label ?? ""}"`;
	return new Error(
		`element ${elementIndex} is now ${facts.role}${name}, not the observed control; observe the app again before acting`,
	);
}

function findAXElement(
	element: AXUIElementRef,
	targetIndex: number,
	depth: number,
	maxDepth: number,
	maxElements: number,
	cursor: { value: number },
	visibleOnly: boolean,
	identity: readonly ObservedElementShape[] | undefined,
): AXUIElementRef | null {
	if (depth > maxDepth || cursor.value >= maxElements) {
		return null;
	}
	if (cursor.value === targetIndex) {
		return cfRetain(element);
	}
	const index = cursor.value;
	cursor.value += 1;

	// A control the read left unread, or a title-bar button it stopped at, has no subtree in its ids, so its children
	// are not counted here either.
	if (depth >= maxDepth || identity?.[index]?.unread === true || identity?.[index]?.leaf === true) {
		return null;
	}

	const children = copyWalkChildren(element, visibleOnly);
	try {
		for (const child of children) {
			// Mirrors the walk, which leaves nested application elements out, so ids stay aligned.
			if (isNestedApplication(child)) {
				continue;
			}
			const matched = findAXElement(
				child,
				targetIndex,
				depth + 1,
				maxDepth,
				maxElements,
				cursor,
				visibleOnly,
				identity,
			);
			if (matched !== null) {
				return matched;
			}
			if (cursor.value >= maxElements) {
				break;
			}
		}
		return null;
	} finally {
		for (const child of children) {
			releaseAXElement(child);
		}
	}
}

export function copyStringAttribute(element: AXUIElementRef, attribute: string): string | null {
	const value = copyOptionalAttributeValue(element, attribute);
	if (value === null) {
		return null;
	}
	try {
		return stringFromValue(value);
	} finally {
		cfRelease(value);
	}
}

/** True when the element's value reads back as `value`; a read that fails proves nothing and reads as false. */
function valueReadsBack(element: AXUIElementRef, value: string): boolean {
	try {
		return copyStringValueAttribute(element) === value;
	} catch {
		return false;
	}
}

function copyStringValueAttribute(element: AXUIElementRef): string | null {
	const value = copyOptionalAttributeValue(element, K_AX_VALUE_ATTRIBUTE);
	if (value === null) {
		return null;
	}
	try {
		return stringFromValue(value);
	} finally {
		cfRelease(value);
	}
}

/** The element's value as an observation shows it (see valueText), read on its own. */
function copyValueText(element: AXUIElementRef): string | null {
	const value = copyOptionalAttributeValue(element, K_AX_VALUE_ATTRIBUTE);
	try {
		return valueText(value, element);
	} finally {
		cfRelease(value);
	}
}

/** The elements a date picker shows, which AppKit's picker reports as a number of NSDatePickerElementFlags. */
const DATE_TIME_ELEMENTS_ATTRIBUTE = "AXDateTimeComponents";

/** What a date picker shows. One that reports no elements is read whole. */
function pickerShape(element: AXUIElementRef): DateTimeShape {
	const flags = copyOptionalAttributeValue(element, DATE_TIME_ELEMENTS_ATTRIBUTE);
	try {
		return shapeFromPickerElements(flags !== null && isCFNumber(flags) ? fromCFNumber(flags) : undefined);
	} finally {
		cfRelease(flags);
	}
}

/**
 * An element's value as an observation shows it. A date picker's value is a date, not text (probed on macOS 27: every
 * style of AppKit's picker and SwiftUI's holds a CFDate), which used to read as no value at all; it reads as the date,
 * the time or both that the picker shows. Only such a value costs the extra read of what the picker shows.
 */
function valueText(value: CFTypeRef | null, element: AXUIElementRef): string | null {
	if (value === null) {
		return null;
	}
	const text = stringFromValue(value);
	return text === null && isCFDate(value) ? formatDateTime(fromCFDate(value), pickerShape(element)) : text;
}

function stringFromValue(value: CFTypeRef): string | null {
	if (isCFString(value)) {
		return fromCFString(value);
	}
	if (isCFNumber(value)) {
		return String(fromCFNumber(value));
	}
	if (isCFBoolean(value)) {
		return String(fromCFBoolean(value));
	}
	return null;
}

function copyFrame(element: AXUIElementRef): AXTreeElement["frame"] {
	const position = copyPointAttribute(element, K_AX_POSITION_ATTRIBUTE) ?? { x: 0, y: 0 };
	const size = copySizeAttribute(element, K_AX_SIZE_ATTRIBUTE) ?? { width: 0, height: 0 };
	return { ...position, ...size };
}

function copyPointAttribute(element: AXUIElementRef, attribute: string): { x: number; y: number } | null {
	const value = copyOptionalAttributeValue(element, attribute);
	if (value === null) {
		return null;
	}
	try {
		return pointFromValue(value);
	} finally {
		cfRelease(value);
	}
}

function pointFromValue(value: CFTypeRef | null): { x: number; y: number } | null {
	if (value === null || !isAXValue(value) || AXValueGetType(value) !== AX_VALUE_CG_POINT) {
		return null;
	}
	const buffer = Buffer.alloc(CG_PAIR_SIZE);
	if (!AXValueGetValue(value, AX_VALUE_CG_POINT, buffer)) {
		return null;
	}
	return { x: buffer.readDoubleLE(0), y: buffer.readDoubleLE(DOUBLE_SIZE) };
}

function copySizeAttribute(element: AXUIElementRef, attribute: string): { width: number; height: number } | null {
	const value = copyOptionalAttributeValue(element, attribute);
	if (value === null) {
		return null;
	}
	try {
		return sizeFromValue(value);
	} finally {
		cfRelease(value);
	}
}

function sizeFromValue(value: CFTypeRef | null): { width: number; height: number } | null {
	if (value === null || !isAXValue(value) || AXValueGetType(value) !== AX_VALUE_CG_SIZE) {
		return null;
	}
	const buffer = Buffer.alloc(CG_PAIR_SIZE);
	if (!AXValueGetValue(value, AX_VALUE_CG_SIZE, buffer)) {
		return null;
	}
	return { width: buffer.readDoubleLE(0), height: buffer.readDoubleLE(DOUBLE_SIZE) };
}

export function copyElementChildren(element: AXUIElementRef): AXUIElementRef[] {
	const value = copyOptionalAttributeValue(element, K_AX_CHILDREN_ATTRIBUTE);
	if (value === null) {
		return [];
	}
	try {
		return childrenFromValue(value);
	} finally {
		cfRelease(value);
	}
}

/** The attribute that names the rows a list, table or outline shows, by role. */
const VISIBLE_CHILDREN_ATTRIBUTES: ReadonlyMap<string, string> = new Map([
	["AXOutline", "AXVisibleRows"],
	["AXTable", "AXVisibleRows"],
	["AXList", "AXVisibleChildren"],
]);

/** The rows a list shows, or undefined when its role or app does not name them (the caller walks it whole). */
function copyVisibleChildren(element: AXUIElementRef, role: string): AXUIElementRef[] | undefined {
	const attribute = VISIBLE_CHILDREN_ATTRIBUTES.get(role);
	if (attribute === undefined) {
		return undefined;
	}
	const value = copyOptionalAttributeValue(element, attribute);
	if (value === null) {
		return undefined;
	}
	try {
		const visible = childrenFromValue(value);
		return visible.length === 0 ? undefined : visible;
	} finally {
		cfRelease(value);
	}
}

/** The children a walk descends into: the shown rows of a list when asked, else everything it holds. */
function walkChildren(element: AXUIElementRef, facts: AXElementFacts, visibleOnly: boolean): readonly AXUIElementRef[] {
	if (!visibleOnly) {
		return facts.children;
	}
	let visible: AXUIElementRef[] | undefined;
	try {
		visible = copyVisibleChildren(element, facts.role);
	} catch (error) {
		for (const child of facts.children) {
			releaseAXElement(child);
		}
		throw error;
	}
	if (visible === undefined) {
		return facts.children;
	}
	for (const child of facts.children) {
		releaseAXElement(child);
	}
	return visible;
}

/** The same children as {@link walkChildren}, for a re-walk that has no facts read yet. */
function copyWalkChildren(element: AXUIElementRef, visibleOnly: boolean): AXUIElementRef[] {
	if (visibleOnly) {
		const visible = copyVisibleChildren(element, copyStringAttribute(element, K_AX_ROLE_ATTRIBUTE) ?? "");
		if (visible !== undefined) {
			return visible;
		}
	}
	return copyElementChildren(element);
}

export function copyActionNames(element: AXUIElementRef): string[] {
	const outActions: Array<CFArrayRef | null> = [null];
	const error = AXUIElementCopyActionNames(element, outActions);
	if (error === AX_ERROR_CANNOT_COMPLETE) {
		assertAXSuccess("AXUIElementCopyActionNames", error);
	}
	return error === AX_SUCCESS ? takeActionNames(outActions[0]) : [];
}

/** The names in a copied action list, which is released. */
function takeActionNames(actions: CFArrayRef | null | undefined): string[] {
	if (actions === undefined || actions === null) {
		return [];
	}
	try {
		const names: string[] = [];
		for (let index = 0; index < cfArrayLength(actions); index += 1) {
			const value = cfArrayValueAt(actions, index);
			if (value !== null && isCFString(value)) {
				names.push(fromCFString(value));
			}
		}
		return names;
	} finally {
		cfRelease(actions);
	}
}

/**
 * Attribute read that answers "not there" for unavailable attributes, but propagates messaging
 * timeouts so a walk cannot turn one stalled app into hundreds of waits. Prefer {@link copyAttributeValue}
 * where the attribute is part of the contract, and this one where its absence is simply how a
 * leaf element looks — AXChildren on a text label, for instance.
 */
export function copyOptionalAttributeValue(element: AXUIElementRef, attribute: string): CFTypeRef | null {
	return withCFString(attribute, (attributeReference) => {
		const outValue: Array<CFTypeRef | null> = [null];
		const error = AXUIElementCopyAttributeValue(element, attributeReference, outValue);
		if (error === AX_ERROR_CANNOT_COMPLETE) {
			assertAXSuccess("AXUIElementCopyAttributeValue", error);
		}
		if (error !== AX_SUCCESS) {
			return null;
		}
		const value = outValue[0];
		return value === undefined ? null : value;
	});
}

function isAXValue(value: CFTypeRef): value is AXValueRef {
	return cfGetTypeId(value) === AXValueGetTypeID();
}

function isRunning(pid: number): boolean {
	if (!Number.isSafeInteger(pid) || pid <= 0) {
		return false;
	}
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function assertAXSuccess(operation: string, error: number): void {
	if (error !== AX_SUCCESS) {
		const hint =
			error === AX_ERROR_CANNOT_COMPLETE
				? " - the app did not answer within the accessibility messaging timeout; it may be busy loading, or showing a sheet only a person can clear"
				: "";
		throw new Error(`${operation} failed with AXError ${error}${hint}`);
	}
}

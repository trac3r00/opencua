import {
	currentCursorIdentity,
	currentCursorOwner,
	currentCursorPurpose,
	inContextClick,
} from "../../computer/cursor-scope.js";
import { postOwnInput } from "../own-input.js";
import {
	isOwnedSurfacePid,
	nameSurfaceCursor,
	sendSurfaceKey,
	sendSurfacePointer,
	surfaceCursorFor,
	surfaceCursorUserData,
} from "../owned-surfaces.js";
import { createNSEventBackedMouseEvent } from "./appkit.js";
import { cfRelease } from "./corefoundation.js";
import {
	createCursorEvent,
	createGestureEvent,
	createKeyboardEvent,
	createMouseEvent,
	createScrollEvent,
	getLocation,
	postToHidEventTap,
	setDoubleValueField,
	setEventType,
	setFlags,
	setIntegerValueField,
	setLocation,
	setUnicodeString,
	stampEvent,
	warpCursorPosition as warpCursorPositionBinding,
} from "./coregraphics-bindings.js";
import {
	type CGEventRef,
	type CGPoint,
	K_CG_EVENT_FLAGS_CHANGED,
	K_CG_EVENT_GESTURE_HID_TYPE,
	K_CG_EVENT_GESTURE_PHASE,
	K_CG_EVENT_GESTURE_ZOOM_VALUE,
	K_CG_GESTURE_TYPE_MAGNIFY,
	K_CG_MOUSE_EVENT_BUTTON_NUMBER,
	K_CG_MOUSE_EVENT_CLICK_STATE,
	K_CG_MOUSE_EVENT_SUBTYPE,
	K_CG_MOUSE_EVENT_WINDOW_UNDER_MOUSE_POINTER,
	K_CG_MOUSE_EVENT_WINDOW_UNDER_MOUSE_POINTER_THAT_CAN_HANDLE_THIS_EVENT,
	type KeyboardEventOptions,
	type MouseButton,
	type MouseEventKind,
	type MouseEventOptions,
	type PinchEventOptions,
	type ScrollEventOptions,
	gesturePhaseCode,
	mouseButtonNumber,
	mouseEventType,
} from "./coregraphics-types.js";
import {
	type SkyLightTargetWindow,
	postAuthenticatedSkyLightEventToPid,
	postBackgroundEventRecordToWindowOwner,
	postCoreGraphicsEventToWindowOwner,
	postSkyLightEventToPid,
	setSkyLightIntegerField,
	setSkyLightWindowLocation,
} from "./skylight.js";
import { eventWindow } from "./window-shell.js";

export type { MouseButton } from "./coregraphics-types.js";
export {
	K_CG_EVENT_FLAG_MASK_ALTERNATE,
	K_CG_EVENT_FLAG_MASK_COMMAND,
	K_CG_EVENT_FLAG_MASK_CONTROL,
	K_CG_EVENT_FLAG_MASK_SHIFT,
} from "./coregraphics-types.js";

function inEventWindow<T extends { readonly targetWindow?: SkyLightTargetWindow | undefined }>(options: T): T {
	return options.targetWindow === undefined
		? options
		: { ...options, targetWindow: eventWindow(options.targetWindow) };
}

export function postMouseEvent(drawn: MouseEventOptions): void {
	const options = inEventWindow(drawn);
	if (sendToOwnedSurface(options)) return;
	const event = makeMouseEvent(options.kind, options.position, options.button, options.targetWindow, options.flags);
	try {
		setIntegerValueField(event, K_CG_MOUSE_EVENT_BUTTON_NUMBER, mouseButtonNumber(options.button));
		if (options.clickState !== undefined) {
			setIntegerValueField(event, K_CG_MOUSE_EVENT_CLICK_STATE, options.clickState);
		}
		if (options.flags !== undefined) {
			setFlags(event, options.flags);
		}
		const targetPid = options.targetPid;
		if (targetPid === undefined) {
			postOwnInput(() => postMouse(event, undefined, options.targetWindow));
			return;
		}
		stampTargetedMouseEvent(event, targetPid, options.position, options.targetWindow);
		postMouse(event, targetPid, options.targetWindow);
	} finally {
		cfRelease(event);
	}
}

export function postKeyboardEvent(drawn: KeyboardEventOptions): void {
	const options = inEventWindow(drawn);
	if (sendKeyToOwnedSurface(options)) return;
	const event = createKeyboardEvent(options.keyCode, options.keyDown);
	try {
		if (options.flagsChanged === true) {
			// A modifier key going down or up is a flagsChanged event whose flags already show the new state.
			setEventType(event, K_CG_EVENT_FLAGS_CHANGED);
		}
		setFlags(event, options.flags);
		if (options.text !== undefined) {
			setUnicodeString(event, options.text);
		}
		postThroughHidWhenGlobal(options.targetPid, () => postKeyboard(event, options.targetPid, options.targetWindow));
	} finally {
		cfRelease(event);
	}
}

export function postUnicodeText(
	text: string,
	targetPid: number | undefined,
	targetWindow?: SkyLightTargetWindow | undefined,
): void {
	for (const segment of Array.from(text)) {
		// Set the unicode string on keyDown ONLY. Setting it on keyUp too makes macOS
		// insert each character twice ("abc" -> "aabbcc"); keyUp is just the release.
		postKeyboardEvent({ keyCode: 0, keyDown: true, flags: 0, text: segment, targetPid, targetWindow });
		postKeyboardEvent({ keyCode: 0, keyDown: false, flags: 0, text: undefined, targetPid, targetWindow });
	}
}

export function postScrollEvent(drawn: ScrollEventOptions): void {
	const options = inEventWindow(drawn);
	const event = createScrollEvent(options.deltaX, options.deltaY);
	try {
		if (options.flags !== undefined) {
			setFlags(event, options.flags);
		}
		if (options.position !== undefined) {
			stampScrollLocation(event, options.position, options.targetPid, options.targetWindow);
		}
		postThroughHidWhenGlobal(options.targetPid, () => postScroll(event, options.targetPid, options.targetWindow));
	} finally {
		cfRelease(event);
	}
}

export function postPinchEvent(drawn: PinchEventOptions): void {
	const options = inEventWindow(drawn);
	const event = createGestureEvent();
	try {
		setIntegerValueField(event, K_CG_EVENT_GESTURE_HID_TYPE, K_CG_GESTURE_TYPE_MAGNIFY);
		setIntegerValueField(event, K_CG_EVENT_GESTURE_PHASE, gesturePhaseCode(options.phase));
		setDoubleValueField(event, K_CG_EVENT_GESTURE_ZOOM_VALUE, options.magnification);
		if (options.flags !== undefined) {
			setFlags(event, options.flags);
		}
		if (options.position !== undefined) {
			stampScrollLocation(event, options.position, options.targetPid, options.targetWindow);
		}
		postThroughHidWhenGlobal(options.targetPid, () => postScroll(event, options.targetPid, options.targetWindow));
	} finally {
		cfRelease(event);
	}
}

export function getCurrentCursorPosition(): CGPoint {
	const event = createCursorEvent();
	try {
		return getLocation(event);
	} finally {
		cfRelease(event);
	}
}

export function warpCursorPosition(position: CGPoint): void {
	postOwnInput(() => warpCursorPositionBinding(position));
}

/**
 * Global input goes through the HID system, whose idle counter the person's presence is read from, so it is OpenCUA's
 * own input there (see own-input.ts). An event posted to one process does not reach that counter: measured with keys,
 * modifier changes, moves and clicks posted to a background TextEdit and Finder, before and while the app was told it
 * is active, the counter never moved.
 */
function postThroughHidWhenGlobal(targetPid: number | undefined, post: () => void): void {
	if (targetPid === undefined) {
		postOwnInput(post);
	} else {
		post();
	}
}

function makeMouseEvent(
	kind: MouseEventKind,
	position: CGPoint,
	button: MouseButton,
	targetWindow: SkyLightTargetWindow | undefined,
	flags: number | undefined,
): CGEventRef {
	// The app reads modifiers from the NSEvent backing a targeted event, not from the CGEvent flags
	// set afterwards, so held modifiers have to be part of the NSEvent itself. NSEventModifierFlags
	// use the same bits as CGEventFlags for command, option, control and shift.
	const eventType = mouseEventType(kind, button);
	const event =
		targetWindow === undefined
			? createMouseEvent(eventType, position, mouseButtonNumber(button))
			: createNSEventBackedMouseEvent(eventType, position, flags ?? 0, targetWindow.id, kind === "move" ? 0 : 1);
	setLocation(event, position);
	stampEvent(event);
	return event;
}

function postMouse(
	event: CGEventRef,
	targetPid: number | undefined,
	targetWindow: SkyLightTargetWindow | undefined,
): void {
	if (targetPid === undefined) {
		postToHidEventTap(event);
		return;
	}
	if (targetWindow === undefined) {
		throw new Error("targeted mouse input requires a target window from get_app_state or a visible app window");
	}
	if (targetWindow.layer === 21) {
		if (!postBackgroundEventRecordToWindowOwner(targetWindow, event)) {
			throw new Error("failed to post notification-window mouse record without foreground activation");
		}
		return;
	}
	postSkyLightEventToPid(targetPid, event);
}

function postKeyboard(
	event: CGEventRef,
	targetPid: number | undefined,
	targetWindow: SkyLightTargetWindow | undefined,
): void {
	if (targetPid === undefined) {
		postToHidEventTap(event);
		return;
	}
	if (targetWindow === undefined) {
		throw new Error("targeted keyboard input requires a target window from get_app_state or a prior pointer action");
	}
	// Deliver via ONE path only. Posting both the authenticated SkyLight event AND the
	// CoreGraphics event to the window owner delivers every keystroke twice — apps that
	// accept both insert each character twice ("abc" -> "aabbcc"). Use the authenticated
	// SkyLight path as primary; fall back to CG to the window owner only when the
	// authenticated SkyLight event can't be built.
	if (!postAuthenticatedSkyLightEventToPid(targetPid, event)) {
		if (!postCoreGraphicsEventToWindowOwner(targetWindow, event)) {
			throw new Error("failed to deliver targeted keyboard event (SkyLight auth and CG both failed)");
		}
	}
}

function postScroll(
	event: CGEventRef,
	targetPid: number | undefined,
	targetWindow: SkyLightTargetWindow | undefined,
): void {
	if (targetPid === undefined) {
		postToHidEventTap(event);
		return;
	}
	if (targetWindow === undefined) {
		throw new Error("targeted scroll input requires a target window from get_app_state or a prior pointer action");
	}
	// One wheel event, one delivery. Posting it to the pid and again to the window owner's PSN reached the same
	// process twice, so an app that takes both scrolled double (the keyboard doubled "abc" to "aabbcc" the same
	// way). The per-pid SkyLight post, stamped above with the window and its window-local point, is the route AppKit
	// views and Chromium/Electron windows both take a background wheel through.
	postSkyLightEventToPid(targetPid, event);
}

/** Aim a wheel event at a point instead of wherever the real cursor happens to be. */
function stampScrollLocation(
	event: CGEventRef,
	position: CGPoint,
	targetPid: number | undefined,
	targetWindow: SkyLightTargetWindow | undefined,
): void {
	setLocation(event, position);
	if (targetPid === undefined || targetWindow === undefined) {
		return;
	}
	setIntegerValueField(event, K_CG_MOUSE_EVENT_WINDOW_UNDER_MOUSE_POINTER, targetWindow.id);
	setIntegerValueField(event, K_CG_MOUSE_EVENT_WINDOW_UNDER_MOUSE_POINTER_THAT_CAN_HANDLE_THIS_EVENT, targetWindow.id);
	setSkyLightWindowLocation(event, {
		x: position.x - targetWindow.bounds.x,
		y: position.y - targetWindow.bounds.y,
	});
}

function stampTargetedMouseEvent(
	event: CGEventRef,
	targetPid: number,
	position: CGPoint,
	targetWindow: SkyLightTargetWindow | undefined,
): void {
	if (targetWindow?.layer !== 21) {
		setIntegerValueField(event, K_CG_MOUSE_EVENT_SUBTYPE, 3);
	}
	if (targetWindow !== undefined) {
		setIntegerValueField(event, K_CG_MOUSE_EVENT_WINDOW_UNDER_MOUSE_POINTER, targetWindow.id);
		setIntegerValueField(
			event,
			K_CG_MOUSE_EVENT_WINDOW_UNDER_MOUSE_POINTER_THAT_CAN_HANDLE_THIS_EVENT,
			targetWindow.id,
		);
		setSkyLightWindowLocation(event, {
			x: position.x - targetWindow.bounds.x,
			y: position.y - targetWindow.bounds.y,
		});
	} else {
		setSkyLightWindowLocation(event, position);
	}
	setSkyLightIntegerField(event, 40, targetPid);
	stampSurfaceCursor(event, targetPid);
}

/** An owned surface takes its agents' left-button input on its own socket, tagged with the sending cursor. */
function sendToOwnedSurface(options: MouseEventOptions): boolean {
	const { targetPid, targetWindow } = options;
	// The socket carries no modifier flags, so input with held modifiers is posted as before.
	if (targetPid === undefined || targetWindow === undefined || options.button !== "left") return false;
	if ((options.flags ?? 0) !== 0) return false;
	if (!isOwnedSurfacePid(targetPid)) return false;
	const { tag, name } = surfaceCursorFor(currentCursorIdentity(), currentCursorOwner(), currentCursorPurpose());
	const sent = sendSurfacePointer(targetPid, {
		tag,
		context: inContextClick(),
		kind: options.kind,
		x: options.position.x - targetWindow.bounds.x,
		y: options.position.y - targetWindow.bounds.y,
	});
	if (sent) nameSurfaceCursor(tag, name);
	return sent;
}

/**
 * An owned surface takes its agents' keys on its own socket too: its window is never key, so a key posted to its
 * process is dropped before any view sees it (read live: the page got no keydown and no input).
 */
function sendKeyToOwnedSurface(options: KeyboardEventOptions): boolean {
	const { targetPid } = options;
	if (targetPid === undefined || !isOwnedSurfacePid(targetPid)) return false;
	return sendSurfaceKey(targetPid, {
		kind: options.flagsChanged === true ? "flags" : options.keyDown ? "down" : "up",
		keyCode: options.keyCode,
		flags: options.flags,
		...(options.text === undefined ? {} : { text: options.text }),
	});
}

/** kCGEventSourceUserData: an owned surface reads it to draw the sending agent's cursor where the event landed. */
const K_CG_EVENT_SOURCE_USER_DATA = 42;

function stampSurfaceCursor(event: CGEventRef, targetPid: number): void {
	if (!isOwnedSurfacePid(targetPid)) return;
	// Every agent event carries a nonzero tag, so the surface can tell it from the person's own clicks.
	const { tag, name } = surfaceCursorFor(currentCursorIdentity(), currentCursorOwner(), currentCursorPurpose());
	setIntegerValueField(event, K_CG_EVENT_SOURCE_USER_DATA, surfaceCursorUserData(tag, inContextClick()));
	nameSurfaceCursor(tag, name);
}

import type { KoffiFunc } from "koffi";
import { type CGPoint, K_CG_EVENT_SOURCE_STATE_HID_SYSTEM_STATE } from "./coregraphics-types.js";
import { koffi } from "./koffi.js";

const coreGraphics = koffi.load("/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics");

// CGEventFlags is a uint64_t bitmask; koffi may hand it back as a number or a bigint.
const CGEventSourceFlagsState = coreGraphics.func("CGEventSourceFlagsState", "uint64_t", ["uint32_t"]) as KoffiFunc<
	(stateId: number) => number | bigint
>;

const CGEventSourceSecondsSinceLastEventType = coreGraphics.func("CGEventSourceSecondsSinceLastEventType", "double", [
	"uint32_t",
	"uint32_t",
]) as KoffiFunc<(stateId: number, eventType: number) => number>;

const CGEventSourceButtonState = coreGraphics.func("CGEventSourceButtonState", "bool", [
	"uint32_t",
	"uint32_t",
]) as KoffiFunc<(stateId: number, button: number) => boolean>;

const CGEventSourceKeyState = coreGraphics.func("CGEventSourceKeyState", "bool", ["uint32_t", "uint16_t"]) as KoffiFunc<
	(stateId: number, keyCode: number) => boolean
>;

/** Every button a CGMouseButton can name: left, right, centre and the 29 a device may add. */
const MOUSE_BUTTON_COUNT = 32;

/** CGEventType values for the physical input kinds {@link readSecondsSinceHidEvent} is asked about. */
export const K_CG_EVENT_LEFT_MOUSE_DOWN = 1;
export const K_CG_EVENT_RIGHT_MOUSE_DOWN = 3;
export const K_CG_EVENT_OTHER_MOUSE_DOWN = 25;
export const K_CG_EVENT_KEY_DOWN = 10;

/**
 * The event types of a person's own input: mouse buttons, pointer moves and drags (1-7, 25-27), keys and modifier changes
 * (10-12), wheel and trackpad scrolls (22), tablet input (23, 24) and trackpad gestures (18-20, 29-31). The HID system's
 * reading for any input (kCGAnyInputEventType) also moves on activity no device made: measured with the person away
 * and the pointer still, after 5 s with no input, a key OpenCUA posted to an app's Save and Open panel service, and a
 * pointer move it posted to a background app, each moved that reading and none of these. Types 0 and from 32 on read
 * the same as any input.
 */
export const PERSON_INPUT_EVENT_TYPES: readonly number[] = [
	1, 2, 3, 4, 5, 6, 7, 10, 11, 12, 18, 19, 20, 22, 23, 24, 25, 26, 27, 29, 30, 31,
];

/** Modifier flags of the physical keyboard (HID system state), as a CGEventFlags bitmask. */
export function readHidModifierFlags(): number {
	return Number(CGEventSourceFlagsState(K_CG_EVENT_SOURCE_STATE_HID_SYSTEM_STATE));
}

/**
 * Whether any button of a physical mouse or trackpad is down right now (HID system state). Unlike the idle clocks
 * below, which move in steps of about half a second, this is the state at the moment of the call.
 */
export function readHidMouseButtonDown(): boolean {
	for (let button = 0; button < MOUSE_BUTTON_COUNT; button += 1) {
		if (CGEventSourceButtonState(K_CG_EVENT_SOURCE_STATE_HID_SYSTEM_STATE, button) === true) {
			return true;
		}
	}
	return false;
}

/** Whether the physical key with virtual key code `keyCode` is down right now (HID system state). */
export function readHidKeyDown(keyCode: number): boolean {
	return CGEventSourceKeyState(K_CG_EVENT_SOURCE_STATE_HID_SYSTEM_STATE, keyCode) === true;
}

let pointerLocation: (() => CGPoint) | undefined;

/**
 * Where the pointer is, in global points. Bound on first use and from this file's own handles, so the threads and
 * tests that load this module for the key and button state bind nothing more.
 */
export function readPointerLocation(): CGPoint {
	if (pointerLocation === undefined) {
		const point = koffi.struct("CGPointOfPointerLocation", { x: "double", y: "double" });
		const createEvent = coreGraphics.func("CGEventCreate", "void *", ["void *"]) as KoffiFunc<
			(source: null) => object | null
		>;
		const locationOf = coreGraphics.func("CGEventGetLocation", point, ["void *"]) as KoffiFunc<
			(event: object) => CGPoint
		>;
		const release = koffi
			.load("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
			.func("CFRelease", "void", ["void *"]) as KoffiFunc<(reference: object) => void>;
		pointerLocation = () => {
			const event = createEvent(null);
			if (event === null) {
				throw new Error("CGEventCreate returned no event to read the pointer from");
			}
			try {
				return locationOf(event);
			} finally {
				release(event);
			}
		};
	}
	return pointerLocation();
}

/**
 * Seconds since the last physical event of `eventType` (a CGEventType) reached the HID system. This is
 * the state of the real keyboard and mouse: events posted to a single process do not move it.
 */
export function readSecondsSinceHidEvent(eventType: number): number {
	return CGEventSourceSecondsSinceLastEventType(K_CG_EVENT_SOURCE_STATE_HID_SYSTEM_STATE, eventType);
}

/** Seconds since the person's own last input of any kind (see PERSON_INPUT_EVENT_TYPES), read with `read`. */
export function secondsSincePersonInput(read: (eventType: number) => number = readSecondsSinceHidEvent): number {
	return Math.min(...PERSON_INPUT_EVENT_TYPES.map(read));
}

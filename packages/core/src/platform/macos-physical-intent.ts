import { K_CG_EVENT_FLAG_MASK_COMMAND, K_CG_EVENT_FLAG_MASK_CONTROL } from "./macos-ffi/coregraphics-types.js";
import {
	K_CG_EVENT_KEY_DOWN,
	readHidKeyDown,
	readHidModifierFlags,
	readHidMouseButtonDown,
	readPointerLocation,
	readSecondsSinceHidEvent,
} from "./macos-ffi/event-flags.js";
import { windowAtScreenPoint } from "./macos-ffi/skylight.js";
import { listWindows } from "./macos-ffi/window-list.js";
import type { PhysicalInputProbe } from "./person-switch.js";
import { DOCK_LAYER } from "./window-stacking.js";

/** Virtual key codes of Return and the keypad's Enter, which bring forward the app picked in Spotlight or a launcher. */
const RETURN_KEY_CODES: readonly number[] = [36, 76];
/** Command (Command-Tab, Spotlight) and Control (the Space and Mission Control shortcuts). */
const SWITCH_MODIFIER_FLAGS = K_CG_EVENT_FLAG_MASK_COMMAND | K_CG_EVENT_FLAG_MASK_CONTROL;

/**
 * The person's devices read from the HID system state, and what lies under their pointer from the WindowServer's own
 * hit test: the window it would hand a click there to, which is the Dock's on its bar and never an overlay that lets
 * clicks through.
 */
export const hidPhysicalInputProbe: PhysicalInputProbe = {
	mouseButtonDown: readHidMouseButtonDown,
	switchKeyDown: () => (readHidModifierFlags() & SWITCH_MODIFIER_FLAGS) !== 0 || RETURN_KEY_CODES.some(readHidKeyDown),
	pointer: readPointerLocation,
	targetAt: (point) => {
		const windowId = windowAtScreenPoint(point);
		const window =
			windowId === undefined ? undefined : listWindows({ onScreenOnly: true })?.find(({ id }) => id === windowId);
		if (window === undefined) {
			return undefined;
		}
		return window.layer === DOCK_LAYER ? { kind: "dock" } : { kind: "app", pid: window.ownerPid };
	},
};

/** Seconds since the person last pressed a key on the physical keyboard; Infinity when unknown. */
export function secondsSinceKeyDown(): number {
	return sanitizeSeconds(readSecondsSinceHidEvent(K_CG_EVENT_KEY_DOWN));
}

/** A pause this long in the person's typing is a gap a launch can use without landing in the middle of a word. */
export const TYPING_PAUSE_SECONDS = 0.8;
/** The longest a launch waits for that pause: someone typing without a break still gets the app, just later. */
export const TYPING_PAUSE_WAIT_MILLISECONDS = 3_000;
const TYPING_PAUSE_POLL_MILLISECONDS = 50;

/**
 * Wait, bounded, until the person is not typing. Something that can take the front (an app launch: some apps activate
 * themselves despite open -g) would otherwise catch keystrokes meant for the person's own app, and handing the front
 * back afterwards is still a steal they notice. Resolves true when a pause was found, false when the bound ran out.
 */
export async function waitForTypingPause(
	sinceKeyDown: () => number = secondsSinceKeyDown,
	options: { readonly maxWaitMs?: number; readonly pollMs?: number; readonly now?: () => number } = {},
): Promise<boolean> {
	const now = options.now ?? Date.now;
	const deadline = now() + (options.maxWaitMs ?? TYPING_PAUSE_WAIT_MILLISECONDS);
	const poll = options.pollMs ?? TYPING_PAUSE_POLL_MILLISECONDS;
	while (sinceKeyDown() < TYPING_PAUSE_SECONDS) {
		if (now() >= deadline) return false;
		await new Promise((resolve) => setTimeout(resolve, poll));
	}
	return true;
}

function sanitizeSeconds(seconds: number): number {
	return Number.isFinite(seconds) && seconds >= 0 ? seconds : Number.POSITIVE_INFINITY;
}

import type { Point } from "../types/index.js";

/**
 * Whether the person brought an app forward themselves, read from what their own devices show at that moment.
 *
 * An app OpenCUA drives can come forward for two reasons that look the same in the front-process record: it activated
 * itself after OpenCUA's input, or the person switched to it (a click on its Dock icon or on one of its windows,
 * Command-Tab, Return in a launcher). Only the first may be undone. The HID system's idle clocks cannot tell the two
 * apart: each moves in steps of about half a second and reads half a second or more right after the input it counts
 * (bench now4-opencua-t2-r2: the person clicked Finder in the Dock, the clocks still read 1.42 s when Finder came
 * forward 0.2 s later, and the front was taken back from them). What is read here has no such delay: which buttons
 * and keys are down now, where the pointer is and what lies under it.
 */

/** What a press at a point lands on: the Dock, or a window of the app `pid`. */
export type PointerTarget = { readonly kind: "dock" } | { readonly kind: "app"; readonly pid: number };

/** The person's physical keyboard, mouse and pointer as they are at the moment of each call. */
export interface PhysicalInputProbe {
	/** Whether any physical mouse button is down. */
	readonly mouseButtonDown: () => boolean;
	/** Whether a key the person switches apps with is down: Command, Control, Return or Enter. */
	readonly switchKeyDown: () => boolean;
	/** Where the physical pointer is, in global points. */
	readonly pointer: () => Point;
	/** What a press at `point` would land on; undefined when that is neither the Dock nor an app's window. */
	readonly targetAt: (point: Point) => PointerTarget | undefined;
}

/** What showed the person at their own devices when an app came forward. */
export type PersonSignal = "mouse_button" | "switch_key" | "pointer_moved" | "pointer_on_dock" | "pointer_on_app";

/**
 * A press, a switch key or a pointer move seen this long before the front was last seen held by another app still
 * counts as the switch: the Dock brings an app forward when the button is released, a launcher a moment after Return.
 */
export const SWITCH_SLACK_MILLISECONDS = 300;

/** The pointer has moved once it is this far, in points, from where it last rested; less is a hand lying on the mouse. */
const POINTER_MOVE_POINTS = 2;

export interface DeliberateSwitchDetector {
	/** Read the devices now. Call it on every tick, so a press shorter than the wait for the front to change is seen. */
	readonly sample: () => void;
	/**
	 * What shows that the person brought app `pid` forward themselves, or undefined when nothing does: a mouse button or
	 * a switch key seen down, or the pointer seen moving, at a sample from `since` on; or the pointer resting now on the
	 * Dock or on a window of that app. Plain typing is not one: a person typing in their own app while another takes the
	 * front is the case a restore exists for.
	 */
	readonly signal: (pid: number | undefined, since?: number) => PersonSignal | undefined;
}

/** A detector that has seen nothing before its creation but what is still down, or where the pointer is, then. */
export function createDeliberateSwitchDetector(
	probe: PhysicalInputProbe,
	nowMilliseconds: () => number,
): DeliberateSwitchDetector {
	let buttonAt = Number.NEGATIVE_INFINITY;
	let keyAt = Number.NEGATIVE_INFINITY;
	let movedAt = Number.NEGATIVE_INFINITY;
	let rest = probe.pointer();
	const sample = (): Point => {
		const now = nowMilliseconds();
		if (probe.mouseButtonDown()) {
			buttonAt = now;
		}
		if (probe.switchKeyDown()) {
			keyAt = now;
		}
		const pointer = probe.pointer();
		if (Math.hypot(pointer.x - rest.x, pointer.y - rest.y) >= POINTER_MOVE_POINTS) {
			movedAt = now;
			rest = pointer;
		}
		return pointer;
	};
	sample();
	return {
		sample: () => {
			sample();
		},
		signal: (pid, since = Number.NEGATIVE_INFINITY) => {
			const pointer = sample();
			if (buttonAt >= since) {
				return "mouse_button";
			}
			if (keyAt >= since) {
				return "switch_key";
			}
			if (movedAt >= since) {
				return "pointer_moved";
			}
			const target = probe.targetAt(pointer);
			if (target?.kind === "dock") {
				return "pointer_on_dock";
			}
			return target?.kind === "app" && target.pid === pid ? "pointer_on_app" : undefined;
		},
	};
}

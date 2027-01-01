import { setTimeout as sleep } from "node:timers/promises";
import type { DragOptions, Point, Rect } from "../types/index.js";
import { dragProfile } from "./drag-profile.js";
import { humanCurvePoint } from "./human-motion.js";
import type { MouseButton } from "./macos-ffi/coregraphics.js";
import type { SkyLightTargetWindow } from "./macos-ffi/skylight.js";
import {
	DRAG_FRAME_MILLISECONDS,
	MAX_DRAG_DURATION_MILLISECONDS,
	dragSteps,
	pointerTravelDuration,
} from "./macos-input-drag.js";
import type { GestureSleepOptions } from "./macos-targeted-gesture.js";

/** `flags` is the held-modifier CGEventFlags mask to stamp on the event; undefined leaves the flags alone. */
export type MousePost = (
	kind: "move" | "down" | "up" | "drag",
	position: Point,
	button: MouseButton,
	clickState: number | undefined,
	targetWindow: SkyLightTargetWindow | undefined,
	flags?: number,
) => Promise<void>;

/** Every display and on-screen window in global points: what the activation primer must not land on. */
export interface ScreenLayout {
	readonly displays: readonly Rect[];
	readonly windows: readonly Rect[];
}

/** Just above and left of the main display, which is clear on most arrangements. */
const PRIMER_USUAL_POSITION: Point = { x: -1, y: -1 };
const PRIMER_GAP_MILLISECONDS = 1;
const PRIMER_SETTLE_MILLISECONDS_DEFAULT = 40;

export function gesturePrimerSettleMilliseconds(): number {
	const raw = process.env["OPENCUA_GESTURE_PRIMER_SETTLE_MS"]?.trim();
	if (raw === undefined || raw.length === 0) {
		return PRIMER_SETTLE_MILLISECONDS_DEFAULT;
	}
	const value = Number(raw);
	return Number.isInteger(value) && value >= 0 ? value : PRIMER_SETTLE_MILLISECONDS_DEFAULT;
}

/**
 * Where the activation primer can click without landing on anything: a point inside no display and no on-screen
 * window. That is (-1, -1) unless a display arranged above or left of the main one, or a window, covers it; then it is
 * the point just above and left of every display and window. Undefined when no point is provably clear: the layout is
 * unknown, names no display, or holds a bound that is not a finite rectangle.
 */
export function primerPosition(layout: ScreenLayout | undefined): Point | undefined {
	if (layout === undefined || layout.displays.length === 0) {
		return undefined;
	}
	const rects = [...layout.displays, ...layout.windows];
	if (!rects.every(isFiniteRect)) {
		return undefined;
	}
	let candidate = PRIMER_USUAL_POSITION;
	if (rects.some((rect) => covers(rect, PRIMER_USUAL_POSITION))) {
		candidate = {
			x: Math.min(...rects.map((rect) => rect.x)) - 1,
			y: Math.min(...rects.map((rect) => rect.y)) - 1,
		};
	}
	// Checked again rather than trusted: past 2^53 subtracting 1 no longer moves a coordinate.
	return rects.some((rect) => covers(rect, candidate)) ? undefined : candidate;
}

function isFiniteRect(rect: Rect): boolean {
	return [rect.x, rect.y, rect.width, rect.height].every(Number.isFinite) && rect.width >= 0 && rect.height >= 0;
}

/** Edges count as covered, so a point on a window's border is never taken as clear. */
function covers(rect: Rect, point: Point): boolean {
	return point.x >= rect.x && point.x <= rect.x + rect.width && point.y >= rect.y && point.y <= rect.y + rect.height;
}

/**
 * The first click an app gets after it is told it is active is spent on that activation and does nothing. A click at
 * `position`, a point inside no display and no window (see primerPosition), absorbs it, so the gesture's own first
 * click lands. It goes to the target app's window like the gesture, never to whatever is on screen there.
 */
export async function postActivationPrimer(
	post: MousePost,
	targetWindow: SkyLightTargetWindow,
	position: Point,
	options: GestureSleepOptions = {},
): Promise<void> {
	const wait = options.sleep ?? ((milliseconds) => sleep(milliseconds).then(() => undefined));
	await post("down", position, "left", 1, targetWindow);
	await wait(PRIMER_GAP_MILLISECONDS);
	await post("up", position, "left", 1, targetWindow);
	const primerSettle = gesturePrimerSettleMilliseconds();
	if (primerSettle > 0) await wait(primerSettle);
}

export async function postClick(
	post: MousePost,
	position: Point,
	button: MouseButton,
	clickState: number,
	targetWindow: SkyLightTargetWindow | undefined,
	flags?: number,
): Promise<void> {
	await post("down", position, button, clickState, targetWindow, flags);
	await post("up", position, button, clickState, targetWindow, flags);
}

export async function postDoubleClick(
	post: MousePost,
	position: Point,
	targetWindow: SkyLightTargetWindow | undefined,
	flags?: number,
): Promise<void> {
	await postClick(post, position, "left", 1, targetWindow, flags);
	await postClick(post, position, "left", 2, targetWindow, flags);
}

/** Called before every move of a drag, and with `releasing` before the button is let go. */
export type DragCheckpoint = (releasing: boolean) => void | Promise<void>;

/**
 * Moves per segment of a path: one for each, so every corner is posted, and the rest of `steps` shared out by length.
 * They add up to `steps`, or to the segment count when that is larger, so rounding never lengthens the drag.
 */
function stepsPerSegment(distances: readonly number[], totalDistance: number, steps: number): number[] {
	const spare = Math.max(0, steps - distances.length);
	let fraction = 0;
	let shared = 0;
	return distances.map((distance) => {
		fraction += totalDistance === 0 ? 1 / distances.length : distance / totalDistance;
		const sharedNow = Math.round(spare * fraction);
		const segment = 1 + sharedNow - shared;
		shared = sharedNow;
		return segment;
	});
}

/**
 * Press at `from`, move to `to` and release. `checkpoint` throws to stop the drag: `cancelDrag` then ends a drag and
 * drop the app may have begun, and the button is released where the pointer is, so the app is never left mid-drag.
 */
export async function postDragSequence(
	post: MousePost,
	options: DragOptions,
	targetWindow: SkyLightTargetWindow | undefined,
	flags?: number,
	checkpoint: DragCheckpoint = () => undefined,
	cancelDrag: () => Promise<void> = async () => undefined,
): Promise<void> {
	const button = options.button ?? "left";
	const points = [options.from, ...(options.waypoints ?? []), options.to];
	const distances = points.slice(1).map((point, index) => {
		const previous = points[index];
		return previous === undefined ? 0 : Math.hypot(point.x - previous.x, point.y - previous.y);
	});
	const totalDistance = distances.reduce((total, distance) => total + distance, 0);
	// slop-ok: AppKit coalesces closely spaced drag events before the view receives them.
	const cornersDuration = distances.length > 1 ? DRAG_FRAME_MILLISECONDS * distances.length : 0;
	const pointMilliseconds =
		options.duration === undefined && cornersDuration > 0 && cornersDuration <= MAX_DRAG_DURATION_MILLISECONDS
			? DRAG_FRAME_MILLISECONDS
			: 0;
	const duration =
		options.duration ??
		Math.min(
			MAX_DRAG_DURATION_MILLISECONDS,
			Math.max(pointerTravelDuration({ x: 0, y: 0 }, { x: totalDistance, y: 0 }), cornersDuration),
		);
	const segmentSteps = stepsPerSegment(distances, totalDistance, dragSteps(duration));
	const totalSteps = segmentSteps.reduce((total, steps) => total + steps, 0);
	await post("down", options.from, button, 1, targetWindow, flags);
	const started = performance.now();
	let completedSteps = 0;
	let sentAt = started;
	let at = options.from;
	try {
		for (let segment = 0; segment < segmentSteps.length; segment += 1) {
			const from = points[segment];
			const to = points[segment + 1];
			const steps = segmentSteps[segment];
			if (from === undefined || to === undefined || steps === undefined) {
				continue;
			}
			for (let step = 1; step <= steps; step += 1) {
				completedSteps += 1;
				// Pace against one gesture clock. Sub-ms intervals and native posting time must not
				// accumulate a minimum 1ms timer for every waypoint or every sample.
				const due = Math.min(
					started + MAX_DRAG_DURATION_MILLISECONDS,
					Math.max(started + (duration * completedSteps) / totalSteps, sentAt + pointMilliseconds),
				);
				const remaining = due - performance.now();
				if (remaining > 0) {
					await sleep(Math.ceil(remaining));
				}
				await checkpoint(false);
				sentAt = performance.now();
				const position = humanCurvePoint(from, to, step / steps, {
					profile: dragProfile(),
					bounds: targetWindow?.bounds,
					...(options.waypoints === undefined || options.waypoints.length === 0 ? {} : { bowRatio: 0 }),
				});
				await post("drag", position, button, 1, targetWindow, flags);
				at = position;
			}
		}
		await checkpoint(true);
	} catch (error: unknown) {
		try {
			await cancelDrag();
		} finally {
			await post("up", at, button, 1, targetWindow, flags);
		}
		throw error;
	}
	await post("up", options.to, button, 1, targetWindow, flags);
}

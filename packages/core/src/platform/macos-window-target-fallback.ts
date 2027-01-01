import type { Point } from "../types/index.js";
import { windowFramesForPid } from "./macos-ffi/accessibility.js";
import type { SkyLightTargetWindow } from "./macos-ffi/skylight.js";
import type { MacOSWindowInfo } from "./macos-window-target.js";

const BOUNDS_TOLERANCE = 2;

type WindowBounds = SkyLightTargetWindow["bounds"];

/** Each window's frame as the app reports it over accessibility, front to back; undefined where it cannot say. */
export type AccessibilityWindowFrames = (pid: number) => readonly (WindowBounds | undefined)[];

/**
 * The app's window to target when the WindowServer listing alone cannot tell (no owner on a window, or several of the
 * app's windows): the front window the app itself reports over accessibility, or the one holding `position`, matched to
 * a listed window by its frame. Read in this process: asking System Events through osascript answered the same frames
 * after about 280 ms and a process spawn, on every observation of an app with no window on screen.
 */
export async function selectAccessibilityTargetWindow(
	windows: readonly MacOSWindowInfo[],
	pid: number,
	position?: Point,
	framesOf: AccessibilityWindowFrames = windowFramesForPid,
): Promise<SkyLightTargetWindow | undefined> {
	const candidates = windows.filter(
		(window) =>
			(window.owner?.processId === undefined || window.owner.processId === pid) &&
			window.onScreen !== false &&
			isVisible(window),
	);
	if (candidates.length === 0) {
		return undefined;
	}
	const frames = framesOf(pid);
	const matchedBounds =
		position === undefined
			? frames[0]
			: (frames.find((bounds) => bounds !== undefined && containsPoint(bounds, position)) ?? frames[0]);
	if (matchedBounds === undefined) {
		return undefined;
	}
	const matchedWindow = candidates.find((window) => boundsMatch(window.bounds, matchedBounds));
	if (matchedWindow === undefined) {
		return undefined;
	}
	return { id: matchedWindow.id, bounds: { ...matchedWindow.bounds } };
}

function boundsMatch(windowBounds: WindowBounds, fallbackBounds: WindowBounds): boolean {
	return (
		Math.abs(windowBounds.x - fallbackBounds.x) <= BOUNDS_TOLERANCE &&
		Math.abs(windowBounds.y - fallbackBounds.y) <= BOUNDS_TOLERANCE &&
		Math.abs(windowBounds.width - fallbackBounds.width) <= BOUNDS_TOLERANCE &&
		Math.abs(windowBounds.height - fallbackBounds.height) <= BOUNDS_TOLERANCE
	);
}

function containsPoint(bounds: WindowBounds, position: Point): boolean {
	return (
		position.x >= bounds.x &&
		position.x <= bounds.x + bounds.width &&
		position.y >= bounds.y &&
		position.y <= bounds.y + bounds.height
	);
}

function isVisible(window: MacOSWindowInfo): boolean {
	return window.bounds.width > 0 && window.bounds.height > 0;
}

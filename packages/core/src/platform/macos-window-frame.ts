import { setTimeout as sleep } from "node:timers/promises";
import type { KoffiFunc } from "koffi";
import type { Rect } from "../types/index.js";
import {
	type AXUIElementRef,
	copyWindowElementForPid,
	releaseAXElement,
	setAttributeValue,
} from "./macos-ffi/accessibility.js";
import { type CFTypeRef, cfRelease } from "./macos-ffi/corefoundation.js";
import { koffi } from "./macos-ffi/koffi.js";
import { refreshWindowListSnapshot } from "./macos-ffi/window-list-snapshot.js";
import { openWindowsForTargeting } from "./macos-open-windows.js";

const VERIFY_TOLERANCE_POINTS = 2;
const VERIFY_TIMEOUT_MILLISECONDS = 1_000;
const VERIFY_POLL_MILLISECONDS = 40;
const AX_VALUE_CG_POINT = 1;
const AX_VALUE_CG_SIZE = 2;

const applicationServices = koffi.load("/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices");
const AX_VALUE_REF = koffi.pointer("AXValueRefForWindowFrame", koffi.opaque());
const AXValueCreate = applicationServices.func("AXValueCreate", AX_VALUE_REF, ["int32_t", "void *"]) as KoffiFunc<
	(type: number, value: Buffer) => CFTypeRef | null
>;

export interface WindowFrameDependencies {
	findWindowElement(pid: number, windowId: number): AXUIElementRef | null;
	setPosition(element: AXUIElementRef, x: number, y: number): void;
	setSize(element: AXUIElementRef, width: number, height: number): void;
	release(element: AXUIElementRef): void;
	windowFrames(): Promise<readonly { readonly id: number; readonly pid?: number; readonly frame: Rect }[]>;
	now(): number;
	delay(milliseconds: number): Promise<void>;
}

export interface SetWindowFrameResult {
	readonly requested: Rect;
	readonly applied: Rect | null;
	readonly verified: boolean;
	readonly attempts: number;
	/**
	 * macOS kept the window from the requested frame (above the menu bar, off every display) and it holds still where the
	 * system put it: `applied` is that frame, and it is the result.
	 */
	readonly clamped?: true;
}

export async function setWindowFrame(
	pid: number,
	windowId: number,
	requested: Rect,
	dependencies: WindowFrameDependencies = nativeWindowFrameDependencies,
	beforeWrite?: (initial: Rect) => void,
): Promise<SetWindowFrameResult> {
	validateFrame(requested);
	const initialFrames = await dependencies.windowFrames();
	const initial = initialFrames.find((window) => window.id === windowId);
	if (initial === undefined) {
		throw new Error(`set_window_frame: window_id ${windowId} is closed, stale, or unknown to WindowServer`);
	}
	if (initial.pid !== undefined && initial.pid !== pid) {
		throw new Error(`set_window_frame: window_id ${windowId} belongs to pid ${initial.pid}, not pid ${pid}`);
	}

	const element = dependencies.findWindowElement(pid, windowId);
	if (element === null) {
		throw new Error(`set_window_frame: window_id ${windowId} belongs to pid ${pid} but has no matching AXWindow`);
	}
	let attempts = 0;
	try {
		const guard = () => beforeWrite?.(initial.frame);
		applyCorrections(element, requested, null, dependencies, guard);
		attempts += 1;
		const deadline = dependencies.now() + VERIFY_TIMEOUT_MILLISECONDS;
		let previous: Rect | null = null;
		while (true) {
			const current = (await dependencies.windowFrames()).find((window) => window.id === windowId);
			if (current === undefined || current.pid !== initial.pid) {
				return { requested: { ...requested }, applied: null, verified: false, attempts };
			}
			const frame = current.frame;
			if (framesApproximatelyEqual(requested, frame)) {
				return { requested: { ...requested }, applied: { ...frame }, verified: true, attempts };
			}
			// The window moved off where it was, then held still through a rewrite: the system clamped it there.
			if (
				previous !== null &&
				framesApproximatelyEqual(previous, frame) &&
				!framesApproximatelyEqual(initial.frame, frame)
			) {
				return { requested: { ...requested }, applied: { ...frame }, verified: true, attempts, clamped: true };
			}
			previous = frame;
			if (dependencies.now() >= deadline) {
				return {
					requested: { ...requested },
					applied: { ...frame },
					verified: false,
					attempts,
				};
			}
			applyCorrections(element, requested, frame, dependencies, guard);
			attempts += 1;
			await dependencies.delay(VERIFY_POLL_MILLISECONDS);
		}
	} finally {
		dependencies.release(element);
	}
}

export function framesApproximatelyEqual(expected: Rect, observed: Rect, tolerance = VERIFY_TOLERANCE_POINTS): boolean {
	return (
		positionApproximatelyEqual(expected, observed, tolerance) && sizeApproximatelyEqual(expected, observed, tolerance)
	);
}

function validateFrame(frame: Rect): void {
	if (
		!Number.isFinite(frame.x) ||
		!Number.isFinite(frame.y) ||
		!Number.isFinite(frame.width) ||
		!Number.isFinite(frame.height) ||
		frame.width <= 0 ||
		frame.height <= 0
	) {
		throw new Error("set_window_frame: x/y must be finite and width/height must be finite positive numbers");
	}
}

function applyCorrections(
	element: AXUIElementRef,
	requested: Rect,
	observed: Rect | null,
	dependencies: WindowFrameDependencies,
	beforeWrite: () => void,
): void {
	if (observed === null || !positionApproximatelyEqual(requested, observed, VERIFY_TOLERANCE_POINTS)) {
		beforeWrite();
		dependencies.setPosition(element, requested.x, requested.y);
	}
	if (observed === null || !sizeApproximatelyEqual(requested, observed, VERIFY_TOLERANCE_POINTS)) {
		beforeWrite();
		dependencies.setSize(element, requested.width, requested.height);
	}
}

function positionApproximatelyEqual(expected: Rect, observed: Rect, tolerance: number): boolean {
	return Math.abs(expected.x - observed.x) <= tolerance && Math.abs(expected.y - observed.y) <= tolerance;
}

function sizeApproximatelyEqual(expected: Rect, observed: Rect, tolerance: number): boolean {
	return (
		Math.abs(expected.width - observed.width) <= tolerance && Math.abs(expected.height - observed.height) <= tolerance
	);
}

function setNativePair(
	element: AXUIElementRef,
	attribute: "AXPosition" | "AXSize",
	type: number,
	a: number,
	b: number,
): void {
	const pair = Buffer.alloc(16);
	pair.writeDoubleLE(a, 0);
	pair.writeDoubleLE(b, 8);
	const value = AXValueCreate(type, pair);
	if (value === null) {
		throw new Error(`set_window_frame: AXValueCreate returned null for ${attribute}`);
	}
	try {
		setAttributeValue(element, attribute, value);
	} finally {
		cfRelease(value);
	}
}

const nativeWindowFrameDependencies: WindowFrameDependencies = {
	findWindowElement: copyWindowElementForPid,
	setPosition: (element, x, y) => setNativePair(element, "AXPosition", AX_VALUE_CG_POINT, x, y),
	setSize: (element, width, height) => setNativePair(element, "AXSize", AX_VALUE_CG_SIZE, width, height),
	release: releaseAXElement,
	// An observation can name a window that is not on screen (another Space, an app launched hidden), so the lookup
	// reads the all-Spaces listing; a build without one falls back to the on-screen listing.
	windowFrames: async () => {
		refreshWindowListSnapshot();
		return (
			await openWindowsForTargeting(undefined, { includeOffscreen: true }).catch(
				async () => await openWindowsForTargeting(),
			)
		).map((window) => ({
			id: window.id,
			...(window.owner?.processId === undefined ? {} : { pid: window.owner.processId }),
			frame: { ...window.bounds },
		}));
	},
	now: () => Date.now(),
	delay: async (milliseconds) => await sleep(milliseconds),
};

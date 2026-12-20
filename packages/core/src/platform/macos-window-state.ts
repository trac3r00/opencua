import { setTimeout as delay } from "node:timers/promises";
import type { InputObservation } from "../computer/guarded-interface.js";
import { InputInterrupted, assertInputMayContinue, currentInputScope } from "../computer/input-scope.js";
import { ToolFailure } from "../computer/tool-failure.js";
import type { Rect } from "../types/index.js";
import { displayOverlaps, overlapIsAmbiguous } from "./display-placement.js";
import { setWindowMinimized, windowMinimizedForPid } from "./macos-ffi/accessibility.js";
import { type ScreenFrames, visibleScreenFrames } from "./macos-ffi/screen-frames.js";
import { refreshWindowListSnapshot } from "./macos-ffi/window-list-snapshot.js";
import { observedWindowForPid } from "./macos-open-windows.js";
import { type SetWindowFrameResult, framesApproximatelyEqual, setWindowFrame } from "./macos-window-frame.js";
import { type UserPresence, readUserPresence, userPresentWouldRaise } from "./user-presence.js";

export type WindowAction = "minimize" | "maximize" | "restore";
export type WindowTarget = Pick<InputObservation, "pid" | "bundleId" | "windowId" | "windowBounds" | "minimized">;
export interface WindowStateResult {
	readonly action: WindowAction;
	readonly dispatched: boolean;
	readonly verified: boolean;
	readonly minimized?: boolean;
	readonly frame?: SetWindowFrameResult;
	readonly reason?: string;
}

export interface WindowStateHost {
	presence(): UserPresence;
	minimized(pid: number, id: number): boolean | undefined;
	minimize(pid: number, id: number, value: boolean, beforeWrite: () => void): void;
	bounds(pid: number, id: number): Rect | undefined;
	screens(): readonly ScreenFrames[] | undefined;
	setFrame(pid: number, id: number, frame: Rect, guard: (initial: Rect) => void): Promise<SetWindowFrameResult>;
	delay(ms: number): Promise<void>;
}

const nativeHost: WindowStateHost = {
	presence: readUserPresence,
	minimized: windowMinimizedForPid,
	minimize: setWindowMinimized,
	bounds: (pid, id) => {
		refreshWindowListSnapshot();
		return observedWindowForPid(pid, id)?.bounds;
	},
	screens: visibleScreenFrames,
	setFrame: (pid, id, frame, guard) => setWindowFrame(pid, id, frame, undefined, guard),
	delay,
};

function usableFrame(bounds: Rect, screens: readonly ScreenFrames[] = []): Rect {
	const overlaps = displayOverlaps(
		bounds,
		screens.map(({ frame }, id) => ({ ...frame, id, scaleFactor: 1 })),
	);
	const first = overlaps[0];
	const visible = first && screens[first.display.id]?.visible;
	if (!visible || overlapIsAmbiguous(overlaps)) throw new Error("window_state: no single display owns this window");
	return visible;
}

function unansweredWrite(action: WindowAction, error: unknown): ToolFailure {
	return new ToolFailure(`window_state: ${action} did not finish reliably`, {
		code: "WINDOW_STATE_UNCONFIRMED",
		delivery: "unknown",
		retry: "unsafe",
		hint: "Observe the same window and check its actual state before retrying.",
		evidence: { cause: error instanceof Error ? error.message : String(error) },
	});
}

/** Restore points belong to this host and task, not to whichever window is frontmost later. */
export class WindowStateController {
	private readonly saved = new Map<string, { original: Rect; enlarged: Rect }>();

	constructor(private readonly host: WindowStateHost = nativeHost) {}

	clear(): void {
		this.saved.clear();
	}

	async change(target: WindowTarget, action: WindowAction): Promise<WindowStateResult> {
		const { pid, windowId, windowBounds, bundleId } = target;
		const key = `${pid}:${windowId}:${bundleId}`;
		const host = this.host;
		const check = () => {
			assertInputMayContinue(currentInputScope());
			const presence = host.presence();
			if (presence.present || !presence.away) throw userPresentWouldRaise(action, presence, "window");
		};
		const current = host.bounds(pid, windowId);
		if (!current || !framesApproximatelyEqual(windowBounds, current, 0)) {
			throw new Error("window_state: window or bounds changed; observe the same window again");
		}
		const minimized = host.minimized(pid, windowId);
		if (minimized === undefined || minimized !== (target.minimized === true)) {
			throw new Error("window_state: minimized state unknown or changed; observe again");
		}
		if (action === "minimize" || minimized) {
			if (minimized && action !== "restore") throw new Error("window_state: restore the minimized window first");
			const wanted = action === "minimize";
			check();
			try {
				host.minimize(pid, windowId, wanted, check);
			} catch (error) {
				if (error instanceof InputInterrupted || (error instanceof ToolFailure && error.delivery === "not_sent")) {
					throw error;
				}
				throw unansweredWrite(action, error);
			}
			const deadline = performance.now() + 1_000;
			for (let attempt = 0; attempt <= 25; attempt++) {
				const observed = host.minimized(pid, windowId);
				if (observed === wanted && host.bounds(pid, windowId)) {
					return { action, dispatched: true, verified: true, minimized: observed };
				}
				if (performance.now() >= deadline || currentInputScope()?.interruption?.() !== undefined) break;
				if (attempt < 25) await host.delay(40);
			}
			return { action, dispatched: true, verified: false, reason: "AXMinimized not confirmed; observe again" };
		}

		const saved = this.saved.get(key);
		if (action === "restore") {
			if (!saved) throw new Error("window_state: no saved frame for this window in this task");
			if (!framesApproximatelyEqual(saved.enlarged, current)) {
				throw new Error("window_state: the window has changed since maximize; refusing to undo a later move");
			}
		}
		const usable = usableFrame(current, host.screens());
		const requested = action === "restore" && saved ? saved.original : usable;
		if (action === "maximize" && framesApproximatelyEqual(current, usable)) {
			return { action, dispatched: false, verified: true };
		}
		let dispatched = false;
		const guard = (initial: Rect) => {
			if (!framesApproximatelyEqual(initial, current, 0) || host.minimized(pid, windowId) !== false) {
				throw new Error("window_state: window changed before resize");
			}
			const screens = host.screens();
			if (
				!framesApproximatelyEqual(usable, usableFrame(current, screens), 0) ||
				!framesApproximatelyEqual(usable, usableFrame(requested, screens), 0)
			) {
				throw new Error("window_state: display layout changed");
			}
			check();
			dispatched = true;
		};
		try {
			const frame = await host.setFrame(pid, windowId, requested, guard);
			const applied = frame.applied;
			if (!frame.verified || !applied || !framesApproximatelyEqual(requested, applied)) {
				return { action, dispatched, verified: false, frame, reason: "requested geometry not confirmed" };
			}
			if (action === "maximize") this.saved.set(key, { original: current, enlarged: applied });
			else this.saved.delete(key);
			return { action, dispatched, verified: true, frame };
		} catch (error) {
			if (!dispatched) throw error;
			throw unansweredWrite(action, error);
		}
	}
}

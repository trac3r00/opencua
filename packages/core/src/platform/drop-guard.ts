import { ToolFailure } from "../computer/tool-failure.js";
import type { Point } from "../types/index.js";

/** AppKit apps begin a drag and drop within a few points of the press; this is well past that. */
const DRAG_BEGINS_WITHIN = 8;
/** How long the app is given, once the pointer is that far, to show whether it began one. */
const DRAG_BEGIN_MILLISECONDS = 120;

export interface DropGuardSources {
	/** Rises when any app begins a drag and drop, without saying which (see dragPasteboardChangeCount). */
	readonly dragsBegun: () => number;
	/** Ends a drag and drop of the target app without a drop. */
	readonly cancelDrag: () => Promise<void>;
	readonly sleep: (milliseconds: number) => Promise<void>;
}

/**
 * Keeps a drag that must not finish from dropping what it carries. Letting the button go ends a drag and drop with a
 * drop, so one that has begun is cancelled first, whether the drag was interrupted or is a stroke in a covered window.
 *
 * Such a stroke can be drawn because mouse events posted to a window reach it whatever lies over it, but if the app
 * takes the press for a drag and drop, macOS hands the drop to the window on top (read live: a covered image was
 * dropped on the app over it). So the stroke pauses once just after its start to see whether one began.
 *
 * Create it right before the press: a drag and drop begun earlier cannot be this one. One begun by another app during
 * the drag looks the same as the target's own, so it counts as the target's: a needless cancel only stops this drag,
 * a missed one drops.
 */
export class DropGuard {
	private readonly before: number;
	private settled = false;

	constructor(
		private readonly start: Point,
		private readonly sources: DropGuardSources,
	) {
		this.before = sources.dragsBegun();
	}

	/** For a stroke in a covered window: call before every move and before the release, with where the pointer is. */
	async check(at: Point, releasing: boolean): Promise<void> {
		const away = Math.hypot(at.x - this.start.x, at.y - this.start.y) >= DRAG_BEGINS_WITHIN;
		if (!this.settled && (away || releasing)) {
			this.settled = true;
			await this.sources.sleep(DRAG_BEGIN_MILLISECONDS);
		}
		if (!this.begun()) return;
		throw new ToolFailure(
			"drag cancelled: a drag and drop began during the stroke, and another window covers this one, so a drop would have landed there. macOS does not say which app began it, so the stroke was stopped and Escape was sent to the target app before the button was let go",
			{
				code: "TARGET_COVERED",
				delivery: "unknown",
				retry: "never",
				hint: "The stroke may be partly drawn. Observe the window again. To move items, use the app's own commands or drag between points where this window is on top.",
			},
		);
	}

	/** Call when the drag stops early, before the button is let go. The app may still be handling the last move. */
	async cancel(): Promise<void> {
		if (!this.begun()) await this.sources.sleep(DRAG_BEGIN_MILLISECONDS);
		if (this.begun()) await this.sources.cancelDrag();
	}

	private begun(): boolean {
		return this.sources.dragsBegun() !== this.before;
	}
}

import { ToolFailure } from "../computer/tool-failure.js";
import type { Point } from "../types/index.js";

/** AppKit apps begin a drag and drop within a few points of the press; this is well past that. */
const DRAG_BEGINS_WITHIN = 8;
/** How long the app is given, once the pointer is that far, to show whether it began one. */
const DRAG_BEGIN_MILLISECONDS = 120;

export interface DropGuardSources {
	/** Rises when any app begins a drag and drop (see dragPasteboardChangeCount). */
	readonly dragsBegun: () => number;
	/** Ends a drag and drop without a drop. */
	readonly cancelDrag: () => Promise<void>;
	readonly sleep: (milliseconds: number) => Promise<void>;
}

/**
 * Lets a stroke be drawn in a window other windows cover. Mouse events posted to a window reach it whatever lies over
 * it, but if the app takes the press for a drag and drop, macOS hands the drop to the window on top (read live: a
 * covered image was dropped on the app over it). So the stroke pauses once just after its start, and a drag that has
 * begun is cancelled before the button is let go.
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

	/** Call before every move and before the release, with where the pointer is. */
	async check(at: Point, releasing: boolean): Promise<void> {
		const away = Math.hypot(at.x - this.start.x, at.y - this.start.y) >= DRAG_BEGINS_WITHIN;
		if (!this.settled && (away || releasing)) {
			this.settled = true;
			await this.sources.sleep(DRAG_BEGIN_MILLISECONDS);
		}
		if (this.sources.dragsBegun() === this.before) return;
		await this.sources.cancelDrag();
		throw new ToolFailure(
			"drag cancelled: the app began a drag and drop instead of drawing, and another window covers this one, so the drop would have landed there. It was cancelled before the drop",
			{
				code: "TARGET_COVERED",
				delivery: "unknown",
				retry: "never",
				hint: "Nothing was dropped. Observe the window again. To move items, use the app's own commands or drag between points where this window is on top.",
			},
		);
	}
}

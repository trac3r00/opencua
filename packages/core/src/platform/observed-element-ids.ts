import { type ElementIdAnchor, StableElementIds } from "../accessibility/stable-element-ids.js";
import type { AXTreeElement } from "../accessibility/types.js";
import { CursorKeyedObservations } from "./cursor-observations.js";

/** How many windows keep what their elements are known by; a window read again after that many others starts anew. */
const MAX_WINDOWS = 64;

interface LatestWalk {
	readonly walkIds: ReadonlyMap<number, number>;
	readonly anchors: ReadonlyMap<number, ElementIdAnchor>;
}

export interface ObservedElements {
	/** The elements under ids that stay with them across reads of their window. */
	readonly elements: AXTreeElement[];
	/** The id this read gave the element the walk numbered `walkId`; undefined for one the read does not list. */
	stableId(walkId: number): number | undefined;
}

export interface ElementWalk {
	/** False when the walk stopped at its element or depth budget or its time. */
	readonly complete: boolean;
	/** The observed element this walk is the subtree of, by the id it was observed under. */
	readonly subtreeOf?: number | undefined;
}

/**
 * The element ids one computer answers with, for a process that holds a session. A walk numbers elements by their
 * position in it; here each read of a window is renumbered with the ids its elements already have (see
 * {@link StableElementIds}), and an id is turned back into the position of its element in the app's latest walk,
 * which is what the accessibility layer acts on. Like that walk, the latest one is kept per cursor where cursors have
 * lanes; the ids themselves are one window's, whoever reads it.
 */
export class ObservedElementIds {
	private readonly windows = new Map<string, StableElementIds>();
	/** The lowest unused id of each window ever read, kept after the window itself is forgotten: an id is given once. */
	private readonly nextIds = new Map<string, number>();
	private readonly latest: CursorKeyedObservations<LatestWalk>;

	constructor(shared: (pid: number) => boolean) {
		this.latest = new CursorKeyedObservations<LatestWalk>(shared);
	}

	/** Renumber the elements of the walk that is now `pid`'s latest. `windowId` is undefined for an app-level read. */
	observe(
		pid: number,
		windowId: number | undefined,
		elements: readonly AXTreeElement[],
		walk: ElementWalk,
	): ObservedElements {
		const key = `${pid}:${windowId ?? "app"}`;
		const under = walk.subtreeOf === undefined ? undefined : this.latest.get(pid)?.anchors.get(walk.subtreeOf);
		const assigned = this.window(key).assign(elements, { complete: walk.complete, under });
		this.nextIds.set(key, this.window(key).nextId);
		this.latest.set(pid, { walkIds: assigned.walkIds, anchors: assigned.anchors });
		return { elements: assigned.elements, stableId: (walkId) => assigned.stableIds.get(walkId) };
	}

	/** The position in `pid`'s latest walk of the element observed under `id`. */
	walkId(pid: number, id: number): number {
		const walkId = this.latest.get(pid)?.walkIds.get(id);
		if (walkId === undefined) {
			throw new Error(
				`element ${id} is not part of the current observation of pid ${pid}; observe the app again before acting`,
			);
		}
		return walkId;
	}

	/** The app's latest walk is gone: its ids reach nothing until it is read again. */
	release(pid: number): void {
		this.latest.delete(pid);
	}

	private window(key: string): StableElementIds {
		const known = this.windows.get(key);
		// Read again, a window is the most recent one.
		this.windows.delete(key);
		const ids = known ?? new StableElementIds(this.nextIds.get(key) ?? 0);
		this.windows.set(key, ids);
		const oldest = this.windows.keys().next();
		if (this.windows.size > MAX_WINDOWS && oldest.done !== true) this.windows.delete(oldest.value);
		return ids;
	}
}

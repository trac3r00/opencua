import { isOwnedSurfacePid } from "./owned-surfaces.js";

/** Apps whose windows separate workers drive at the same time, with how many such workers hold each. */
const windowSplitApps = new Map<number, number>();

/**
 * Marks app `pid` as driven window by window by separate workers until the returned release runs: like on an
 * opencua-owned surface, each acting cursor then keeps its own observation, token and session lane there.
 */
export function splitAppByWindow(pid: number): () => void {
	windowSplitApps.set(pid, (windowSplitApps.get(pid) ?? 0) + 1);
	let released = false;
	return () => {
		if (released) return;
		released = true;
		const holders = (windowSplitApps.get(pid) ?? 1) - 1;
		if (holders > 0) windowSplitApps.set(pid, holders);
		else windowSplitApps.delete(pid);
	};
}

/** Whether each acting cursor keeps its own observation and lane for app `pid`. */
export function hasCursorLanes(pid: number): boolean {
	return windowSplitApps.has(pid) || isOwnedSurfacePid(pid);
}

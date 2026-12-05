import type { MacOSWindowInfo } from "./macos-window-target.js";

function contains(outer: MacOSWindowInfo["bounds"], inner: MacOSWindowInfo["bounds"]): boolean {
	return (
		inner.x >= outer.x &&
		inner.y >= outer.y &&
		inner.x + inner.width <= outer.x + outer.width &&
		inner.y + inner.height <= outer.y + outer.height
	);
}

/**
 * The window of app `pid` a helper window (Finder's inline name editor) is drawn over, or undefined when the stacking
 * does not tell. AppKit keeps a child window directly above its parent, so in the WindowServer's front-to-back `order`
 * the host is the first ordinary window of the app behind the helper that contains it. Where the helper lies does not
 * tell on its own: windows of one app overlap, and an editor over one of them lies inside the other's frame as well.
 */
export function hostOfHelperWindow(
	pid: number,
	helper: MacOSWindowInfo,
	windows: readonly MacOSWindowInfo[],
	order: readonly number[] | undefined,
): number | undefined {
	const at = order?.indexOf(helper.id) ?? -1;
	if (order === undefined || at === -1) {
		return undefined;
	}
	const listed = new Map(windows.map((window) => [window.id, window] as const));
	for (const id of order.slice(at + 1)) {
		const window = listed.get(id);
		if (
			window !== undefined &&
			window.owner?.processId === pid &&
			(window.layer ?? 0) === 0 &&
			contains(window.bounds, helper.bounds)
		) {
			return id;
		}
	}
	return undefined;
}

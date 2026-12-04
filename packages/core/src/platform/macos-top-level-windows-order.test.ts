import { describe, expect, it } from "bun:test";
import { vi } from "@opencua/test-support";

import type { ListedWindow } from "./macos-ffi/window-list.js";

function listed(id: number, ownerPid: number, x: number, width: number, onScreen = true): ListedWindow {
	return {
		id,
		ownerPid,
		layer: 0,
		ownerName: `app ${ownerPid}`,
		title: `window ${id}`,
		bounds: { x, y: 0, width, height: 100 },
		onScreen,
	};
}

// The WindowServer draws 1 in front of 2 in front of 3; the all-windows listing keeps its own order, with a window
// parked on another Space between the drawn ones, which is how a real desktop answered.
const front = listed(1, 10, 0, 100);
const middle = listed(2, 20, 50, 100);
const back = listed(3, 30, 0, 200);
const parked = listed(4, 40, 0, 400, false);
const menuBar: ListedWindow = {
	...listed(5, 430, 0, 150),
	ownerName: "Window Server",
	layer: 24,
	bounds: { x: 0, y: 0, width: 150, height: 10 },
};
const native = vi.hoisted(() => ({
	onScreenFrontToBack: [] as readonly ListedWindow[],
	allWindows: [] as readonly ListedWindow[],
}));
native.onScreenFrontToBack = [menuBar, front, middle, back];
native.allWindows = [back, parked, middle, front];

vi.mock("./macos-ffi/window-list.js", () => ({
	listWindows: (options: { readonly onScreenOnly?: boolean } = {}) =>
		options.onScreenOnly === false ? native.allWindows : native.onScreenFrontToBack,
	listOnscreenWindows: () =>
		native.onScreenFrontToBack.map((window) => ({ id: window.id, ownerPid: window.ownerPid, layer: window.layer })),
}));
const actualWorkspace = { ...(await import("./macos-ffi/workspace.js")) };
vi.mock("./macos-ffi/workspace.js", () => ({
	...actualWorkspace,
	findRunningApplication: () => undefined,
	getRunningApplications: () => [{ pid: 10, isActive: true }],
}));
const actualDisplays = { ...(await import("./macos-ffi/display-list.js")) };
vi.mock("./macos-ffi/display-list.js", () => ({
	...actualDisplays,
	onlineDisplayBounds: () => [{ x: 0, y: 0, width: 180, height: 1000 }],
}));

const { listTopLevelWindows } = await import("./macos-top-level-windows.js");

describe("listTopLevelWindows #given an all-windows listing whose order differs from the on-screen front-to-back order", () => {
	it("#when stacking is asked with off-Space windows #then z, covers and the on-display share follow the on-screen order, menu bar included", async () => {
		const windows = await listTopLevelWindows({ includeOffscreen: true, withStacking: true });

		const bar = { id: 5, app: "Window Server" };
		const byFront = { id: 1, app: "app 10" };
		const byMiddle = { id: 2, app: "app 20" };
		expect(new Map(windows.map((window) => [window.id, window.stacking]))).toEqual(
			new Map([
				[1, { z: 0, occludedBy: [bar], visibleFraction: 0.9, frontmost: true }],
				[2, { z: 1, occludedBy: [bar, byFront], visibleFraction: 0.45 }],
				[3, { z: 2, occludedBy: [bar, byFront, byMiddle], visibleFraction: 0.15 }],
				[4, undefined],
			]),
		);
	});
});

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
	spacesAskedFor: [] as number[],
	hiddenAskedFor: [] as number[],
	bundleIdsAskedFor: [] as number[],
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
	applicationIsHidden: (pid: number) => {
		native.hiddenAskedFor.push(pid);
		return false;
	},
	runningBundleId: (pid: number) => {
		native.bundleIdsAskedFor.push(pid);
		return pid === 40 ? "com.apple.Passwords" : undefined;
	},
}));
const actualSpaces = { ...(await import("./macos-ffi/sls-spaces.js")) };
vi.mock("./macos-ffi/sls-spaces.js", () => ({
	...actualSpaces,
	spacesForWindows: (ids: readonly number[]) => {
		native.spacesAskedFor.push(...ids);
		return new Map<number, number[]>();
	},
	managedDisplaySpaces: () => [],
}));
const actualSkyLight = { ...(await import("./macos-ffi/skylight.js")) };
vi.mock("./macos-ffi/skylight.js", () => ({
	...actualSkyLight,
	frontProcessPid: () => 10,
}));
const actualDisplays = { ...(await import("./macos-ffi/display-list.js")) };
vi.mock("./macos-ffi/display-list.js", () => ({
	...actualDisplays,
	onlineDisplayBounds: () => [{ x: 0, y: 0, width: 180, height: 1000 }],
}));

const minimized = vi.fn((_pid: number, id: number) => id === parked.id);
const accessibility = { ...(await import("./macos-ffi/accessibility.js")) };
vi.mock("./macos-ffi/accessibility.js", () => ({
	...accessibility,
	windowMinimizedForPid: minimized,
	focusedWindowIdForPid: () => undefined,
}));
const { listTopLevelWindows } = await import("./macos-top-level-windows.js");

describe("listTopLevelWindows #given an all-windows listing whose order differs from the on-screen front-to-back order", () => {
	const bar = { id: 5, app: "Window Server", unlistedOwnerPid: 430 };
	const byFront = { id: 1, app: "app 10" };
	const byMiddle = { id: 2, app: "app 20" };

	it("checks only undrawn windows of the requested app for minimization, never the whole desktop", async () => {
		minimized.mockClear();
		await listTopLevelWindows({ includeOffscreen: true });
		await listTopLevelWindows({ includeOffscreen: true, ownerPid: 20, focusFor: [20] });
		expect(minimized).not.toHaveBeenCalled();
		const found = await listTopLevelWindows({ includeOffscreen: true, ownerPid: 40, focusFor: [40] });
		expect(found).toMatchObject([{ id: 4, minimized: true }]);
		expect(minimized.mock.calls).toEqual([[40, 4]]);
	});

	it("#when stacking is asked with off-Space windows #then z, covers and the on-display share follow the on-screen order, menu bar included", async () => {
		const windows = await listTopLevelWindows({ includeOffscreen: true, withStacking: true });

		expect(new Map(windows.map((window) => [window.id, window.stacking]))).toEqual(
			new Map([
				[1, { z: 0, occludedBy: [bar], visibleFraction: 0.9, frontmost: true }],
				[2, { z: 1, occludedBy: [bar, byFront], visibleFraction: 0.45 }],
				[3, { z: 2, occludedBy: [bar, byFront, byMiddle], visibleFraction: 0.15 }],
				[4, undefined],
			]),
		);
	});

	it("#when one app is asked for #then its windows come back alone with the stacking they have in the whole listing, and nothing is asked about other apps", async () => {
		native.spacesAskedFor.length = 0;
		native.hiddenAskedFor.length = 0;

		const windows = await listTopLevelWindows({
			includeOffscreen: true,
			withSpaces: true,
			withStacking: true,
			ownerPid: 20,
		});

		expect(windows.map((window) => window.id)).toEqual([2]);
		expect(windows[0]?.stacking).toEqual({ z: 1, occludedBy: [bar, byFront], visibleFraction: 0.45 });
		expect(native.spacesAskedFor).toEqual([2]);
		expect(native.hiddenAskedFor).toEqual([]);
	});

	it("asks for Spaces and hidden state of the acting app and any newly opened windows only, and says which it left out", async () => {
		native.hiddenAskedFor.length = 0;
		native.spacesAskedFor.length = 0;
		const options = { includeOffscreen: true, withSpaces: true };
		await listTopLevelWindows({ ...options, about: { pid: 10, afterId: 4 } });
		expect(native.hiddenAskedFor).toEqual([]);
		await listTopLevelWindows({ ...options, about: { pid: 10, afterId: 3 } });
		const listed = await listTopLevelWindows({ ...options, about: { pid: 40, afterId: 4 } });
		expect(native.hiddenAskedFor).toEqual([40, 40]);
		expect(listed.filter((window) => window.spaceNotAsked !== true).map((window) => window.id)).toEqual([3, 4]);
		expect(listed).toHaveLength(4);
	});

	it("names the masked windows in a listing of the desktop, and looks up no app for one about an action", async () => {
		native.bundleIdsAskedFor.length = 0;
		await listTopLevelWindows({ includeOffscreen: true, withSpaces: true, about: { pid: 10, afterId: 3 } });
		expect(native.bundleIdsAskedFor).toEqual([]);

		const desktop = await listTopLevelWindows({ includeOffscreen: true, withSpaces: true });
		expect(desktop.filter((window) => window.masked === true).map((window) => window.id)).toEqual([parked.id]);
	});

	it("#when every app is asked for #then only an app that draws no window is asked whether it is hidden, and none when nobody wants to know", async () => {
		native.hiddenAskedFor.length = 0;

		await listTopLevelWindows({ includeOffscreen: true, withSpaces: true });
		expect(native.hiddenAskedFor).toEqual([parked.ownerPid]);

		await listTopLevelWindows({ includeOffscreen: true, withSpaces: true, withHidden: false });
		expect(native.hiddenAskedFor).toEqual([parked.ownerPid]);
	});
});

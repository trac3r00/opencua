import { describe, expect, it } from "bun:test";
import { vi } from "@opencua/test-support";

import {
	type TopLevelWindow,
	fillWindowTitles,
	isPrivateBrowserTitle,
	markFocusedWindows,
	markHiddenAppWindows,
	markMaskedWindows,
	markPrivateWindows,
	markStacking,
	placeOnDisplays,
	placeOnSpaces,
} from "./macos-top-level-windows.js";

const BOUNDS = { x: 0, y: 0, width: 400, height: 300 };

function window(id: number, ownerPid: number, title: string): TopLevelWindow {
	return { id, ownerPid, ownerName: `app ${ownerPid}`, title, bounds: BOUNDS };
}

describe("fillWindowTitles #given window titles the WindowServer withheld (no Screen Recording)", () => {
	const listed = [window(1, 10, ""), window(2, 10, ""), window(3, 20, ""), window(4, 30, "Shown")];

	it("#when the apps asked for name their windows #then each untitled window carries its app's title, asking each app once", () => {
		const titlesOfApp = vi.fn((pid: number) =>
			pid === 10
				? new Map([
						[1, "a.txt"],
						[2, "b.txt"],
					])
				: new Map([[3, "Calculator"]]),
		);

		const filled = fillWindowTitles(listed, [10], titlesOfApp);

		expect(filled.map((entry) => entry.title)).toEqual(["a.txt", "b.txt", "", "Shown"]);
		expect(titlesOfApp.mock.calls).toEqual([[10]]);
	});

	it("#when every app is asked #then only apps with an untitled window are asked", () => {
		const titlesOfApp = vi.fn((pid: number) => new Map([[pid === 10 ? 1 : 3, `window of ${pid}`]]));

		const filled = fillWindowTitles(listed, "all", titlesOfApp);

		expect(filled.map((entry) => entry.title)).toEqual(["window of 10", "", "window of 20", "Shown"]);
		expect(titlesOfApp.mock.calls).toEqual([[10], [20]]);
	});

	it("#when an app cannot answer or names a window with nothing #then its windows stay untitled", () => {
		const filled = fillWindowTitles(listed, "all", (pid) => {
			if (pid === 10) {
				throw new Error("the app did not answer within the accessibility messaging timeout");
			}
			return new Map([[3, ""]]);
		});

		expect(filled.map((entry) => entry.title)).toEqual(["", "", "", "Shown"]);
	});
});

describe("markPrivateWindows #given a browser with a private and a regular window showing one site", () => {
	it("#when the app's accessibility titles name the private one #then only it is marked, asking the app once", () => {
		const listed = [window(1, 10, "RPLAY"), window(2, 10, "RPLAY"), window(3, 20, "Other")];
		const titlesOfApp = vi.fn(
			(_pid: number) =>
				new Map([
					[1, "RPLAY - Brave (Private)"],
					[2, "RPLAY - Brave"],
				]),
		);

		const marked = markPrivateWindows(listed, [10], titlesOfApp);

		expect(marked.map((entry) => entry.private === true)).toEqual([true, false, false]);
		expect(titlesOfApp.mock.calls).toEqual([[10]]);
	});

	it.each<[string, boolean]>([
		["Page - Brave (Private)", true],
		["Page - Google Chrome (Incognito)", true],
		["Page - Microsoft Edge InPrivate", true],
		["Page — Private Browsing", true],
		["Private notes - Notes", false],
		["Page - Brave", false],
	])("#when the title is %s #then private is %s", (title, expected) => {
		expect(isPrivateBrowserTitle(title)).toBe(expected);
	});
});

describe("placeOnDisplays #given a main display and a secondary display", () => {
	const displays = [
		{ id: 1, isMain: true, x: 0, y: 0, width: 1728, height: 1117, scaleFactor: 2 },
		{ id: 2, x: 1728, y: 0, width: 2560, height: 1440, scaleFactor: 1 },
	];

	it("#when windows sit on each #then each carries the display holding most of it and that display's scale", () => {
		const offscreen = { ...window(3, 10, "nowhere"), bounds: { x: -5000, y: 0, width: 400, height: 300 } };
		const side = { ...window(2, 10, "side"), bounds: { x: 1600, y: 0, width: 900, height: 300 } };

		const placed = placeOnDisplays([window(1, 10, "main"), side, offscreen], displays);

		expect(placed.map(({ displayId, scaleFactor }) => ({ displayId, scaleFactor }))).toEqual([
			{ displayId: 1, scaleFactor: 2 },
			{ displayId: 2, scaleFactor: 1 },
			{ displayId: undefined, scaleFactor: undefined },
		]);
	});

	it("#when only one display is online, or none can be read #then no window carries a display", () => {
		const listed = [window(1, 10, "main")];

		expect(placeOnDisplays(listed, displays.slice(0, 1))).toEqual(listed);
		expect(placeOnDisplays(listed, undefined)).toEqual(listed);
	});
});

describe("markFocusedWindows #given two apps with two windows each", () => {
	it("#when one app is asked for its focused window #then only that window is marked, and the other app is not asked", () => {
		const focusedWindowOf = vi.fn((pid: number) => (pid === 10 ? 2 : 3));

		const marked = markFocusedWindows(
			[window(1, 10, "a"), window(2, 10, "b"), window(3, 20, "c"), window(4, 20, "d")],
			[10],
			focusedWindowOf,
		);

		expect(marked.map((entry) => entry.focused)).toEqual([undefined, true, undefined, undefined]);
		expect(focusedWindowOf.mock.calls).toEqual([[10]]);
	});

	it("#when the app cannot answer #then nothing is marked", () => {
		const marked = markFocusedWindows([window(1, 10, "a")], [10], () => {
			throw new Error("accessibility did not answer");
		});

		expect(marked.map((entry) => entry.focused)).toEqual([undefined]);
	});
});

describe("placeOnSpaces #given windows spread over two displays' Spaces", () => {
	const displays = [
		{
			displayIdentifier: "main-uuid",
			currentSpaceId: 1,
			spaces: [
				{ id: 1, type: 0 },
				{ id: 2, type: 0 },
			],
		},
		{ displayIdentifier: "side-uuid", currentSpaceId: 7, spaces: [{ id: 7, type: 0 }] },
	];

	it("#when each window's Spaces are known #then it says which display and whether its Space is shown now", () => {
		const placed = placeOnSpaces(
			[window(1, 10, "shown"), window(2, 10, "parked"), window(3, 20, "side"), window(4, 30, "unknown")],
			new Map([
				[1, [1]],
				[2, [2]],
				[3, [7]],
			]),
			displays,
		);

		expect(placed.map((entry) => entry.space)).toEqual([
			{ spaceIds: [1], current: true, display: "main-uuid" },
			{ spaceIds: [2], current: false, display: "main-uuid" },
			{ spaceIds: [7], current: true, display: "side-uuid" },
			undefined,
		]);
	});
});

describe("markStacking #given a listing with a window off screen between drawn ones listed back to front", () => {
	it("#when stacking is marked #then only drawn windows get a place, counted in the drawing order given, and the listing keeps its order", () => {
		const behind = { ...window(3, 30, "behind"), bounds: { x: 50, y: 0, width: 100, height: 100 } };
		const parked = { ...window(2, 20, "parked"), bounds: { x: 0, y: 0, width: 400, height: 400 } };
		const front = { ...window(1, 10, "front"), bounds: { x: 0, y: 0, width: 100, height: 100 } };
		const drawn = (entry: TopLevelWindow, layer = 0) => ({ ...entry, layer, alpha: 1 });
		const menuBar = {
			...window(9, 430, ""),
			ownerName: "Window Server",
			bounds: { x: 0, y: 0, width: 1000, height: 10 },
		};
		const display = { x: 0, y: 0, width: 1000, height: 1000 };

		const marked = markStacking([behind, parked, front], [drawn(menuBar, 24), drawn(front), drawn(behind)], 30, [
			display,
		]);

		expect(marked.map((entry) => [entry.id, entry.stacking])).toEqual([
			[
				3,
				{
					z: 1,
					occludedBy: [
						{ id: 9, app: "Window Server", unlistedOwnerPid: 430 },
						{ id: 1, app: "app 10" },
					],
					visibleFraction: 0.45,
					frontmost: true,
				},
			],
			[2, undefined],
			[1, { z: 0, occludedBy: [{ id: 9, app: "Window Server", unlistedOwnerPid: 430 }], visibleFraction: 0.9 }],
		]);
	});
});

describe("markHiddenAppWindows #given an app the person hid (Cmd-H) among the listed ones", () => {
	it("#when the windows are listed #then each window of the hidden app is marked hidden, asking each app once", () => {
		const listed = [window(1, 10, "Start Page"), window(2, 20, "Docs"), window(3, 10, "Other")];
		const isHidden = vi.fn((pid: number) => pid === 10);

		const marked = markHiddenAppWindows(listed, isHidden);

		expect(marked).toEqual([
			{ ...window(1, 10, "Start Page"), hidden: true },
			window(2, 20, "Docs"),
			{ ...window(3, 10, "Other"), hidden: true },
		]);
		expect(isHidden).toHaveBeenCalledTimes(2);
	});
});

describe("markMaskedWindows #given a password manager window among the listed ones", () => {
	it("#when the windows are listed #then the password manager's window is marked masked and kept", () => {
		const listed = [window(1, 10, "Vault"), window(2, 20, "Docs")];

		const marked = markMaskedWindows(listed, (pid) =>
			pid === 10 ? "com.1password.1password" : "com.apple.TextEdit",
		);

		expect(marked).toEqual([{ ...window(1, 10, "Vault"), masked: true }, window(2, 20, "Docs")]);
	});
});

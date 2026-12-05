import { describe, expect, it } from "bun:test";

import { type DrawnWindow, type StackingBounds, frontWindowCovers, stackWindows } from "./window-stacking.js";

function window(id: number, x: number, y: number, width: number, height: number, ownerPid = id * 10): DrawnWindow {
	return { id, ownerPid, ownerName: `app ${ownerPid}`, layer: 0, alpha: 1, bounds: { x, y, width, height } };
}

function by(...ids: number[]): { id: number; app: string }[] {
	return ids.map((id) => ({ id, app: `app ${id * 10}` }));
}

function stack(
	drawn: readonly DrawnWindow[],
	options: {
		readonly listed?: readonly number[];
		readonly frontmostPid?: number;
		readonly displays?: readonly StackingBounds[];
	} = {},
) {
	return stackWindows(
		drawn,
		new Set(options.listed ?? drawn.map((entry) => entry.id)),
		options.frontmostPid,
		options.displays ?? [],
	);
}

const DISPLAY = { x: 0, y: 0, width: 1000, height: 1000 };

describe("stackWindows #given on-screen app windows listed front to back", () => {
	it("#when one window is alone in front #then it is z 0, covered by nothing and fully visible", () => {
		const stacking = stack([window(1, 0, 0, 800, 600)]);

		expect(stacking.get(1)).toEqual({ z: 0, occludedBy: [], visibleFraction: 1 });
	});

	it("#when a big window sits in front of a small one #then the small one is fully covered", () => {
		const stacking = stack([window(1, 0, 0, 1000, 1000), window(2, 100, 100, 200, 200)]);

		expect(stacking.get(1)).toEqual({ z: 0, occludedBy: [], visibleFraction: 1 });
		expect(stacking.get(2)).toEqual({ z: 1, occludedBy: by(1), visibleFraction: 0 });
	});

	it("#when the window in front covers half of the one behind #then the one behind is half visible", () => {
		const stacking = stack([window(1, 0, 0, 100, 100), window(2, 50, 0, 100, 100)]);

		expect(stacking.get(2)).toEqual({ z: 1, occludedBy: by(1), visibleFraction: 0.5 });
	});

	it("#when two covers overlap each other #then their shared area is subtracted once", () => {
		const stacking = stack([window(1, 0, 0, 50, 100), window(2, 25, 0, 50, 100), window(3, 0, 0, 100, 100)]);

		expect(stacking.get(2)).toEqual({ z: 1, occludedBy: by(1), visibleFraction: 0.5 });
		expect(stacking.get(3)).toEqual({ z: 2, occludedBy: by(1, 2), visibleFraction: 0.25 });
	});

	it("#when two covers overlap at a corner #then the union is exact in both directions", () => {
		const stacking = stack([window(1, 0, 0, 60, 60), window(2, 40, 40, 60, 60), window(3, 0, 0, 100, 100)]);

		expect(stacking.get(3)?.visibleFraction).toBe(0.32);
	});

	it("#when a third of a window shows #then the fraction is rounded to two decimals", () => {
		const stacking = stack([window(1, 0, 0, 200, 100), window(2, 0, 0, 300, 100)]);

		expect(stacking.get(2)?.visibleFraction).toBe(0.33);
	});

	it("#when windows only touch at an edge #then neither occludes the other", () => {
		const stacking = stack([window(1, 0, 0, 100, 100), window(2, 100, 0, 100, 100)]);

		expect(stacking.get(2)).toEqual({ z: 1, occludedBy: [], visibleFraction: 1 });
	});

	it("#when windows sit on a display left of the main one #then negative coordinates cover only what they overlap", () => {
		const stacking = stack([
			window(1, -1920, 0, 1920, 1080),
			window(2, 0, 0, 800, 600),
			window(3, -200, 700, 400, 200),
		]);

		expect(stacking.get(2)).toEqual({ z: 1, occludedBy: [], visibleFraction: 1 });
		expect(stacking.get(3)).toEqual({ z: 2, occludedBy: by(1), visibleFraction: 0.5 });
	});
});

describe("stackWindows #given windows above the app layer in front of the app windows", () => {
	const menuBar: DrawnWindow = { ...window(9, 0, 0, 1000, 25, 430), ownerName: "Window Server", layer: 24 };

	it("#when the menu bar covers the top quarter of a window #then it counts as a cover, named with its app, and takes no z", () => {
		const stacking = stack([menuBar, window(1, 0, 0, 100, 100)], { listed: [1], displays: [DISPLAY] });

		expect(stacking.get(1)).toEqual({ z: 0, occludedBy: [{ id: 9, app: "Window Server" }], visibleFraction: 0.75 });
		expect(stacking.has(9)).toBe(false);
	});

	it("#when another app's floating panel sits on a window #then it covers what it overlaps", () => {
		const panel: DrawnWindow = { ...window(7, 0, 0, 50, 100), layer: 3 };

		const stacking = stack([panel, window(1, 0, 0, 100, 100)], { listed: [1] });

		expect(stacking.get(1)).toEqual({ z: 0, occludedBy: by(7), visibleFraction: 0.5 });
	});

	it("#when the window above is fully transparent #then it covers nothing", () => {
		const clear: DrawnWindow = { ...window(7, 0, 0, 100, 100), layer: 3, alpha: 0 };

		const stacking = stack([clear, window(1, 0, 0, 100, 100)], { listed: [1] });

		expect(stacking.get(1)).toEqual({ z: 0, occludedBy: [], visibleFraction: 1 });
	});

	it("#when the window above spans a whole display, as the Dock's does #then it covers nothing", () => {
		const dock: DrawnWindow = { ...window(28, 0, 0, 1000, 1000, 647), ownerName: "Dock", layer: 20 };

		const stacking = stack([dock, window(1, 0, 0, 100, 100)], { listed: [1], displays: [DISPLAY] });

		expect(stacking.get(1)).toEqual({ z: 0, occludedBy: [], visibleFraction: 1 });
	});

	it("#when a window above the Dock level spans the whole display, as the lock screen #then it covers everything", () => {
		const lock: DrawnWindow = { ...window(30508, 0, 0, 1000, 1000, 400), ownerName: "loginwindow", layer: 2004 };

		const stacking = stack([lock, window(1, 0, 0, 100, 100)], { listed: [1], displays: [DISPLAY] });

		expect(stacking.get(1)).toEqual({
			z: 0,
			occludedBy: [{ id: 30508, app: "loginwindow" }],
			visibleFraction: 0,
		});
	});

	it("#when the window above is the pointer at the cursor level #then it covers nothing", () => {
		const pointer: DrawnWindow = {
			...window(2, 10, 10, 28, 40, 430),
			ownerName: "Window Server",
			layer: 2147483630,
		};

		const stacking = stack([pointer, window(1, 0, 0, 100, 100)], { listed: [1] });

		expect(stacking.get(1)).toEqual({ z: 0, occludedBy: [], visibleFraction: 1 });
	});

	it("#when the window below the app layer is not listed, as desktop widgets #then it covers nothing", () => {
		const widget: DrawnWindow = { ...window(59, 0, 0, 100, 100, 725), layer: -2147483601 };

		const stacking = stack([window(1, 50, 0, 100, 100), widget], { listed: [1] });

		expect(stacking.get(1)).toEqual({ z: 0, occludedBy: [], visibleFraction: 1 });
		expect(stacking.has(59)).toBe(false);
	});

	it("#when a listed window sits above the app layer, as a call banner #then it gets a z and covers what is behind", () => {
		const banner: DrawnWindow = { ...window(5, 0, 0, 100, 50), layer: 21 };

		const stacking = stack([banner, window(1, 0, 0, 100, 100)]);

		expect(stacking.get(5)).toEqual({ z: 0, occludedBy: [], visibleFraction: 1 });
		expect(stacking.get(1)).toEqual({ z: 1, occludedBy: by(5), visibleFraction: 0.5 });
	});
});

describe("stackWindows #given OpenCUA's own overlay windows on screen", () => {
	it("#when the cursor overlay and buddy HUD sit above a window, and a cursor marker sits at the app layer #then none covers it or takes a z", () => {
		const overlay: DrawnWindow = { ...window(70, 0, 0, 100, 100, 700), ownerName: "cursor-overlay", layer: 25 };
		const marker: DrawnWindow = { ...window(71, 0, 0, 100, 100, 700), ownerName: "cursor-overlay" };
		const hud: DrawnWindow = { ...window(72, 0, 0, 100, 40, 701), ownerName: "buddy-hud", layer: 1000 };

		const stacking = stack([overlay, hud, marker, window(1, 0, 0, 100, 100)], { listed: [71, 1] });

		expect(stacking.get(1)).toEqual({ z: 0, occludedBy: [], visibleFraction: 1 });
		expect(stacking.has(71)).toBe(false);
	});
});

describe("stackWindows #given the displays the windows are on", () => {
	it("#when a window hangs half off the only display with nothing on top #then half of it is visible", () => {
		const stacking = stack([window(1, 900, 0, 200, 100)], { displays: [DISPLAY] });

		expect(stacking.get(1)).toEqual({ z: 0, occludedBy: [], visibleFraction: 0.5 });
	});

	it("#when a window spans two displays side by side #then all of it is on screen", () => {
		const right = { x: 1000, y: 0, width: 1000, height: 1000 };

		const stacking = stack([window(1, 900, 0, 200, 100)], { displays: [DISPLAY, right] });

		expect(stacking.get(1)?.visibleFraction).toBe(1);
	});

	it("#when the window in front overlaps only the part off every display #then it covers nothing", () => {
		const stacking = stack([window(2, 1000, 0, 100, 100), window(1, 900, 0, 200, 100)], { displays: [DISPLAY] });

		expect(stacking.get(1)).toEqual({ z: 1, occludedBy: [], visibleFraction: 0.5 });
	});

	it("#when the window in front covers part of the on-screen half #then the fraction is of the whole window", () => {
		const stacking = stack([window(2, 900, 0, 50, 100), window(1, 900, 0, 200, 100)], { displays: [DISPLAY] });

		expect(stacking.get(1)).toEqual({ z: 1, occludedBy: by(2), visibleFraction: 0.25 });
	});
});

describe("stackWindows #given the frontmost app's pid", () => {
	it("#when that app has two windows behind another app's #then only its front window is marked frontmost", () => {
		const stacking = stack(
			[window(1, 0, 0, 100, 100, 7), window(2, 500, 0, 100, 100, 9), window(3, 800, 0, 100, 100, 9)],
			{ frontmostPid: 9 },
		);

		expect([...stacking.values()].filter((entry) => entry.frontmost === true)).toHaveLength(1);
		expect(stacking.get(2)).toEqual({ z: 1, occludedBy: [], visibleFraction: 1, frontmost: true });
		expect(stacking.get(3)?.frontmost).toBeUndefined();
	});

	it("#when that app has no on-screen window #then no window is marked frontmost", () => {
		const stacking = stack([window(1, 0, 0, 100, 100, 7)], { frontmostPid: 9 });

		expect(stacking.get(1)?.frontmost).toBeUndefined();
	});

	it("#when that app owns only a window above the app layer that is not listed #then no window is marked frontmost", () => {
		const panel: DrawnWindow = { ...window(7, 500, 0, 50, 50, 9), layer: 3 };

		const stacking = stack([panel, window(1, 0, 0, 100, 100, 7)], { listed: [1], frontmostPid: 9 });

		expect(stacking.get(1)?.frontmost).toBeUndefined();
	});
});

describe("frontWindowCovers #given every on-screen window front to back and the person's front app", () => {
	const browser = window(1, 0, 0, 800, 600, 10);

	it("#when no window lies in front of the front app's front window #then it has no covers", () => {
		expect(frontWindowCovers([browser, window(2, 0, 0, 800, 600, 20)], 10)).toEqual({
			frontPid: 10,
			windowId: 1,
			covers: [],
		});
	});

	it("#when another app's window lies in front and overlaps it #then that window is a cover, named with its app", () => {
		const sheet = { ...window(7, 100, 100, 400, 300, 20), title: "Save" };

		expect(frontWindowCovers([sheet, browser], 10)).toEqual({
			frontPid: 10,
			windowId: 1,
			covers: [{ id: 7, pid: 20, app: "app 20", title: "Save" }],
		});
	});

	it("#when a window in front does not overlap it #then it is no cover", () => {
		expect(frontWindowCovers([window(7, 900, 0, 100, 100, 20), browser], 10)?.covers).toEqual([]);
	});

	it("#when the window in front belongs to a helper process of an app (its Save panel service) #then the cover names that app", () => {
		const panel = window(8, 100, 100, 400, 300, 77);

		expect(frontWindowCovers([panel, browser], 10, (pid) => (pid === 77 ? 20 : pid))?.covers).toEqual([
			{ id: 8, pid: 20, app: "app 77", title: "" },
		]);
	});

	it("#when the windows in front are OpenCUA's own overlay, the pointer or fully transparent #then none is a cover", () => {
		const overlay = { ...window(3, 0, 0, 800, 600, 30), ownerName: "cursor-overlay", layer: 25 };
		const pointer = { ...window(4, 10, 10, 20, 20, 40), layer: 2147483630 };
		const clear = { ...window(5, 0, 0, 800, 600, 50), alpha: 0 };

		expect(frontWindowCovers([overlay, pointer, clear, browser], 10)?.covers).toEqual([]);
	});

	it("#when the front app shows no ordinary window, or no app is known to be in front #then nothing is answered", () => {
		expect(frontWindowCovers([window(2, 0, 0, 800, 600, 20)], 10)).toBeUndefined();
		expect(frontWindowCovers([browser], undefined)).toBeUndefined();
	});
});

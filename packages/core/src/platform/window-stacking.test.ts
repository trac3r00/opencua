import { describe, expect, it } from "bun:test";

import {
	type DrawnWindow,
	type ScreenStack,
	type StackedWindow,
	type StackingBounds,
	appWindowsSettled,
	raisedOverPerson,
	stackWindows,
} from "./window-stacking.js";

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

		expect(stacking.get(1)).toEqual({
			z: 0,
			occludedBy: [{ id: 9, app: "Window Server", unlistedOwnerPid: 430 }],
			visibleFraction: 0.75,
		});
		expect(stacking.has(9)).toBe(false);
	});

	it("#when another app's floating panel sits on a window #then it covers what it overlaps", () => {
		const panel: DrawnWindow = { ...window(7, 0, 0, 50, 100), layer: 3 };

		const stacking = stack([panel, window(1, 0, 0, 100, 100)], { listed: [1] });

		expect(stacking.get(1)).toEqual({
			z: 0,
			occludedBy: [{ id: 7, app: "app 70", unlistedOwnerPid: 70 }],
			visibleFraction: 0.5,
		});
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
			occludedBy: [{ id: 30508, app: "loginwindow", unlistedOwnerPid: 400 }],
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

const TERMINAL = 10;
const CODE = 30;
const TEXTEDIT = 20;

/** A window on the person's screen: `appPid` is its owner unless a helper process draws it for an app. */
function shown(
	id: number,
	pid: number,
	x: number,
	y: number,
	width: number,
	height: number,
	title = "",
): StackedWindow {
	return { ...window(id, x, y, width, height, pid), title, appPid: pid };
}

function screen(frontPid: number | undefined, ...frontToBack: StackedWindow[]): ScreenStack {
	return { frontPid, windows: frontToBack };
}

describe("raisedOverPerson #given the screen before and after a background action on TextEdit, the person typing in their terminal", () => {
	const terminal = shown(1, TERMINAL, 0, 0, 600, 800, "zsh");
	const code = shown(3, CODE, 600, 0, 600, 800, "main.ts");
	const notes = shown(21, TEXTEDIT, 900, 500, 300, 300, "notes.txt");
	const before = screen(TERMINAL, terminal, code, notes);

	it("#when a document the action opened lands under their terminal but over their editor beside it (wave 11) #then it is named, with the app it covers", () => {
		const letter = shown(22, TEXTEDIT, 700, 100, 400, 400, "letter.txt");

		expect(raisedOverPerson(before, screen(TERMINAL, terminal, letter, code, notes), new Set([TEXTEDIT]))).toEqual([
			{ id: 22, pid: TEXTEDIT, app: "app 20", title: "letter.txt", over: ["app 30"] },
		]);
	});

	it("#when the document comes up over the window they type in #then it is named too", () => {
		const letter = shown(22, TEXTEDIT, 100, 100, 400, 400, "letter.txt");

		expect(raisedOverPerson(before, screen(TERMINAL, letter, terminal, code, notes), new Set([TEXTEDIT]))).toEqual([
			{ id: 22, pid: TEXTEDIT, app: "app 20", title: "letter.txt", over: ["app 10"] },
		]);
	});

	it("#when the document opens behind every window of theirs it overlaps #then nothing is named", () => {
		const letter = shown(22, TEXTEDIT, 700, 100, 400, 400, "letter.txt");

		expect(raisedOverPerson(before, screen(TERMINAL, terminal, code, letter, notes), new Set([TEXTEDIT]))).toEqual(
			[],
		);
	});

	it("#when it opens only over what TextEdit's own window already hid from them #then nothing is named", () => {
		const second = shown(22, TEXTEDIT, 950, 550, 200, 200, "letter.txt");
		const covered = screen(TERMINAL, terminal, notes, code);

		expect(raisedOverPerson(covered, screen(TERMINAL, terminal, second, notes, code), new Set([TEXTEDIT]))).toEqual(
			[],
		);
	});

	it("#when a window that already covered theirs is still where it was #then nothing is named", () => {
		const covering = screen(TERMINAL, terminal, notes, code);

		expect(raisedOverPerson(covering, covering, new Set([TEXTEDIT]))).toEqual([]);
	});

	it("#when the action moved a TextEdit window onto their editor (set_window_frame) #then it is named", () => {
		const moved = { ...notes, bounds: { x: 700, y: 100, width: 300, height: 300 } };
		const covering = screen(TERMINAL, terminal, notes, code);

		expect(raisedOverPerson(covering, screen(TERMINAL, terminal, moved, code), new Set([TEXTEDIT]))).toEqual([
			{ id: 21, pid: TEXTEDIT, app: "app 20", title: "notes.txt", over: ["app 30"] },
		]);
	});

	it("#when the window that newly covers theirs is another app's, not the driven one's #then nothing is named", () => {
		const other = shown(40, 400, 700, 100, 400, 400, "todo");

		expect(raisedOverPerson(before, screen(TERMINAL, terminal, other, code, notes), new Set([TEXTEDIT]))).toEqual([]);
	});

	it("#when a Save panel's service process draws the window for TextEdit #then it counts as TextEdit's", () => {
		const panel = { ...shown(50, 77, 700, 100, 400, 300, "Save"), appPid: TEXTEDIT };

		expect(raisedOverPerson(before, screen(TERMINAL, terminal, panel, code, notes), new Set([TEXTEDIT]))).toEqual([
			{ id: 50, pid: TEXTEDIT, app: "app 77", title: "Save", over: ["app 30"] },
		]);
	});

	it("#when the action handed documents to another app (Finder's Open With) #then that app's new window over theirs is named", () => {
		const preview = shown(60, 600, 700, 100, 400, 400, "scan.pdf");

		expect(
			raisedOverPerson(before, screen(TERMINAL, terminal, preview, code, notes), new Set([TEXTEDIT, 600])),
		).toEqual([{ id: 60, pid: 600, app: "app 600", title: "scan.pdf", over: ["app 30"] }]);
	});

	it("#when the person moved their own window under a TextEdit window meanwhile #then nothing is named: the action raised nothing", () => {
		const covering = screen(TERMINAL, terminal, notes, code);
		const dragged = { ...code, bounds: { x: 800, y: 300, width: 600, height: 800 } };

		expect(raisedOverPerson(covering, screen(TERMINAL, terminal, notes, dragged), new Set([TEXTEDIT]))).toEqual([]);
	});

	it("#when what lies over their window is OpenCUA's own overlay, the pointer or fully transparent #then none is named", () => {
		const overlay = { ...shown(70, TEXTEDIT, 600, 0, 600, 800), ownerName: "cursor-overlay", layer: 25 };
		const pointer = { ...shown(71, TEXTEDIT, 610, 10, 20, 20), layer: 2147483630 };
		const clear = { ...shown(72, TEXTEDIT, 600, 0, 600, 800), alpha: 0 };

		expect(
			raisedOverPerson(
				before,
				screen(TERMINAL, overlay, pointer, clear, terminal, code, notes),
				new Set([TEXTEDIT]),
			),
		).toEqual([]);
	});

	it("#when the driven app is the person's own front app #then nothing is named: its windows are theirs", () => {
		const own = screen(TEXTEDIT, notes, terminal, code);
		const letter = shown(22, TEXTEDIT, 100, 100, 400, 400, "letter.txt");

		expect(raisedOverPerson(own, screen(TEXTEDIT, letter, notes, terminal, code), new Set([TEXTEDIT]))).toEqual([]);
	});
});

describe("appWindowsSettled #given two reads of the screen a moment apart", () => {
	const terminal = shown(1, TERMINAL, 0, 0, 600, 800);
	const notes = shown(21, TEXTEDIT, 900, 500, 300, 300);
	const letter = shown(22, TEXTEDIT, 700, 100, 400, 400);

	it("#when the app's windows are the same, in the same places, between the same windows #then they have settled", () => {
		expect(
			appWindowsSettled(screen(TERMINAL, terminal, notes), screen(TERMINAL, terminal, notes), new Set([TEXTEDIT])),
		).toBe(true);
	});

	it("#when one opened, moved in front of another app's window, or changed its frame #then they have not", () => {
		const first = screen(TERMINAL, terminal, notes);
		const grown = { ...notes, bounds: { ...notes.bounds, height: 400 } };

		for (const next of [
			screen(TERMINAL, terminal, letter, notes),
			screen(TERMINAL, notes, terminal),
			screen(TERMINAL, terminal, grown),
		]) {
			expect(appWindowsSettled(first, next, new Set([TEXTEDIT]))).toBe(false);
		}
	});

	it("#when only another app's window changed #then the app's own have settled", () => {
		const moved = { ...terminal, bounds: { ...terminal.bounds, x: 40 } };

		expect(
			appWindowsSettled(screen(TERMINAL, terminal, notes), screen(TERMINAL, moved, notes), new Set([TEXTEDIT])),
		).toBe(true);
	});
});

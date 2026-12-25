import { afterEach, describe, expect, it } from "bun:test";
import { vi } from "@opencua/test-support";
import type { ListedWindow } from "./window-list.js";
import * as windowListing from "./window-list.js";
import { drawnWindowId, eventWindow, eventWindowId, findShell } from "./window-shell.js";

function listed(id: number, bounds: ListedWindow["bounds"], partial: Partial<ListedWindow> = {}): ListedWindow {
	return { id, ownerPid: 1641, layer: 8, ownerName: "Agent", title: "", bounds, onScreen: true, alpha: 1, ...partial };
}

const SHELL = listed(413, { x: 3635, y: 227, width: 410, height: 368 });
const CONTENT = listed(412, { x: 3710, y: 302, width: 260, height: 218 }, { onScreen: false });

afterEach(() => {
	vi.restoreAllMocks();
});

describe("#given an alert macOS 27 draws in a glass shell #when its two windows are matched #then they are one window", () => {
	it("knows the alert by its shell, and hands events to the window inside it", () => {
		vi.spyOn(windowListing, "listWindows").mockReturnValue([SHELL, CONTENT]);

		expect(drawnWindowId(412)).toBe(413);
		expect(eventWindowId(413)).toBe(412);
		expect(eventWindow({ id: 413, bounds: { ...SHELL.bounds, x: 3735 } })).toEqual({
			id: 412,
			bounds: { ...CONTENT.bounds, x: 3810 },
		});
	});

	it("leaves a window that is drawn itself alone", () => {
		const window = listed(77, { x: 0, y: 0, width: 800, height: 600 });
		const list = vi.spyOn(windowListing, "listWindows").mockReturnValue([window]);

		expect([drawnWindowId(77), drawnWindowId(77)]).toEqual([77, 77]);
		expect(list).toHaveBeenCalledTimes(1);
		expect(eventWindow(window)).toBe(window);
	});

	it.each([
		["of another app", { ownerPid: 5 }, {}],
		["at another level", { layer: 0 }, {}],
		["that is off screen too", { onScreen: false }, {}],
		["with an uneven margin", { bounds: { ...SHELL.bounds, width: 500 } }, {}],
		["around a window on screen", {}, { onScreen: true }],
	])("does not take a window %s for a shell", (_what, shell, content) => {
		expect(
			findShell(412, [
				{ ...SHELL, ...shell },
				{ ...CONTENT, ...content },
			]),
		).toBeUndefined();
	});
});

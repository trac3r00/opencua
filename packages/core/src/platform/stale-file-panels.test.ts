import { describe, expect, it, mock } from "bun:test";
import type { ListedWindow } from "./macos-ffi/window-list.js";

let listed: readonly ListedWindow[] | undefined = [];
mock.module("./macos-ffi/window-list.js", () => ({ listWindows: () => listed }));

const { staleFilePanels } = await import("./stale-file-panels.js");

function window(id: number, title: string, onScreen: boolean): ListedWindow {
	return {
		id,
		ownerPid: 42,
		layer: 0,
		ownerName: "TextEdit",
		title,
		bounds: { x: 0, y: 0, width: 600, height: 400 },
		onScreen,
	};
}

describe("staleFilePanels #given TextEdit's windows, with Save and Open panels left from earlier runs", () => {
	it("#when listed #then only the Open and Save panels no display draws are named, by window id", () => {
		listed = [
			window(10, "RUTC Schedule", true),
			window(11, "Save", false),
			window(12, "Open", false),
			window(13, "Save", true),
			window(14, "Untitled", false),
		];

		expect(staleFilePanels(42)).toEqual([
			{ windowId: 11, title: "Save" },
			{ windowId: 12, title: "Open" },
		]);
	});

	it("#when the window list cannot be read #then none is named", () => {
		listed = undefined;

		expect(staleFilePanels(42)).toEqual([]);
	});
});

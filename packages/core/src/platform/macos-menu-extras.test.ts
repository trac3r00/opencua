import { describe, expect, it } from "bun:test";
import { createNativeMenuExtrasSource } from "./macos-menu-extras.js";
import type { SystemUiElement, SystemUiSnapshot, SystemUiSource } from "./system-ui.js";

function element(id: number, kind: SystemUiElement["kind"], label: string, actions: string[]): SystemUiElement {
	return {
		id,
		role: kind === "menu_item" ? "AXMenuItem" : "AXMenuBarItem",
		label,
		value: null,
		frame: { x: id, y: 0, width: 24, height: 24 },
		actions,
		children: [],
		kind,
		owner: "MenuBarAgent",
		pid: 649,
	};
}

function setup() {
	const acted: Array<readonly [SystemUiSnapshot, number, string]> = [];
	let reads = 0;
	const source: SystemUiSource = {
		read: async (target) => {
			reads += 1;
			return {
				target,
				elements: [
					element(0, "app_menu", "File", ["AXPress"]),
					element(1, "extra", "Wi-Fi", ["AXShowMenu", "AXPress"]),
					element(2, "menu_item", "Wi-Fi Settings…", ["AXPress"]),
					element(3, "extra", "Live activity", []),
				],
				truncated: reads > 1,
				unanswered: [],
			};
		},
		act: async (snapshot, elementId, action) => {
			acted.push([snapshot, elementId, action]);
		},
		close: () => undefined,
	};
	return { extras: createNativeMenuExtrasSource(source), acted };
}

describe("menu extras source #given the menu bar as the system UI source reads it #when read #then only the extras a press can open are items", () => {
	it("leaves out the app's menus, menu items and extras that advertise no press", async () => {
		const { extras } = setup();

		const snapshot = await extras.read();

		expect(snapshot.items.map(({ id, label }) => [id, label])).toEqual([[1, "Wi-Fi"]]);
		expect(snapshot.truncated).toBe(false);
	});

	it("presses an observed item through the menu bar observation it came from", async () => {
		const { extras, acted } = setup();
		const snapshot = await extras.read();

		await extras.act(snapshot, 1);

		expect(acted.map(([menuBar, id, action]) => [menuBar.target, id, action])).toEqual([["menubar", 1, "AXPress"]]);
	});

	it("refuses an id that is not one of the items, and a snapshot it did not read", async () => {
		const { extras, acted } = setup();
		const snapshot = await extras.read();

		await expect(extras.act(snapshot, 2)).rejects.toThrow("limited to observed menu extras");
		await expect(extras.act({ items: snapshot.items, truncated: false }, 1)).rejects.toThrow("stale");
		expect(acted).toEqual([]);
	});
});

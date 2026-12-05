import { describe, expect, it } from "bun:test";
import { menuBarPathOf } from "./menu-path.js";
import type { AXTreeElement } from "./types.js";

function element(id: number, role: string, label: string | null, children: number[] = []): AXTreeElement {
	return {
		id,
		role,
		label,
		value: null,
		frame: { x: 0, y: 0, width: 10, height: 10 },
		actions: ["AXPress"],
		children,
	};
}

const tree: AXTreeElement[] = [
	element(1, "AXMenuBar", null, [2]),
	element(2, "AXMenuBarItem", "Edit", [3]),
	element(3, "AXMenu", null, [4, 5]),
	element(4, "AXMenuItem", "Undo Move of 4 Items"),
	element(5, "AXMenuItem", "Find", [6]),
	element(6, "AXMenu", null, [7]),
	element(7, "AXMenuItem", "Find…"),
	element(8, "AXMenu", null, [9]),
	element(9, "AXMenuItem", "Open in New Tab"),
];

describe("#given an observed menu bar", () => {
	it("#when a menu item lies under a menu bar item #then its path names every menu from the bar down", () => {
		expect(menuBarPathOf(tree, 4)).toEqual(["Edit", "Undo Move of 4 Items"]);
		expect(menuBarPathOf(tree, 7)).toEqual(["Edit", "Find", "Find…"]);
	});

	it("#when the item belongs to a context menu or is no menu item #then it has no menu bar path", () => {
		expect(menuBarPathOf(tree, 9)).toBeUndefined();
		expect(menuBarPathOf(tree, 2)).toBeUndefined();
		expect(menuBarPathOf(tree, 42)).toBeUndefined();
	});
});

import type { AXTreeElement } from "./types.js";

/**
 * The invoke_menu path of an observed menu bar item (["Edit", "Undo"]): the titles from its menu bar item down to it.
 * Undefined for an element that is no menu item, for a context menu's item and for an item with an untitled ancestor.
 */
export function menuBarPathOf(elements: readonly AXTreeElement[], id: number): string[] | undefined {
	const parentOf = new Map<number, AXTreeElement>();
	for (const element of elements) {
		for (const child of element.children) parentOf.set(child, element);
	}
	let current = elements.find((element) => element.id === id);
	if (current?.role !== "AXMenuItem") return undefined;
	const titles: string[] = [];
	while (current !== undefined) {
		if (current.role === "AXMenuItem" || current.role === "AXMenuBarItem") {
			if (current.label === null || current.label === "") return undefined;
			titles.unshift(current.label);
			if (current.role === "AXMenuBarItem") return titles;
		}
		current = parentOf.get(current.id);
	}
	return undefined;
}

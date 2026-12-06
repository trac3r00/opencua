import type { AXTreeElement } from "../accessibility/types.js";
import { createNativeSystemUiSource } from "./macos-system-ui.js";
import type { SystemUiSnapshot, SystemUiSource } from "./system-ui.js";

export interface MenuExtraSnapshot {
	/** The process that hosts the items, when one process hosts them all; each item of a system read names its own. */
	readonly pid?: number;
	readonly items: readonly AXTreeElement[];
	readonly truncated: boolean;
}

/**
 * The menu extras a press can open, from every process that hosts one (see createSystemUiSource): Apple's own, which
 * macOS 26 moved out of Control Center, and each app's status item. An item is pressed only while the read that listed
 * it is the newest one.
 */
export function createNativeMenuExtrasSource(source: SystemUiSource = createNativeSystemUiSource()) {
	const menuBars = new WeakMap<MenuExtraSnapshot, SystemUiSnapshot>();

	return {
		async read(): Promise<MenuExtraSnapshot> {
			const menuBar = await source.read("menubar");
			const snapshot: MenuExtraSnapshot = {
				items: menuBar.elements.filter(
					(element) => element.kind === "extra" && element.actions.includes("AXPress"),
				),
				truncated: menuBar.truncated,
			};
			menuBars.set(snapshot, menuBar);
			return snapshot;
		},

		async act(snapshot: MenuExtraSnapshot, elementId: number): Promise<void> {
			const menuBar = menuBars.get(snapshot);
			if (menuBar === undefined) throw new Error("Menu extras snapshot is stale or was not observed by this source");
			if (!snapshot.items.some((item) => item.id === elementId)) {
				throw new Error("Actions are limited to observed menu extras");
			}
			await source.act(menuBar, elementId, "AXPress");
		},
	};
}

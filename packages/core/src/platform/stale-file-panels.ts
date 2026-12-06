import { type ListedWindow, listWindows } from "./macos-ffi/window-list.js";

/** The titles AppKit gives its Open and Save panels. */
const FILE_PANEL_TITLES: ReadonlySet<string> = new Set(["Open", "Save"]);

/** An Open or Save panel an app keeps as a window that no display draws. */
export interface StaleFilePanel {
	readonly windowId: number;
	readonly title: string;
}

/**
 * The Open and Save panels among an app's listed windows that the WindowServer draws nowhere. AppKit lays out every
 * panel it keeps on each layout pass; an app holding a dozen left over from earlier runs spent minutes there (read live:
 * TextEdit inside -[NSSavePanel accessoryWindowOfViewWillUpdateConstraintsIfNeeded:] with ~15 of them), answering no
 * accessibility. Titles come from the WindowServer, which withholds them without Screen Recording: then none is named.
 */
export function staleFilePanelsAmong(windows: readonly ListedWindow[]): readonly StaleFilePanel[] {
	return windows
		.filter((window) => FILE_PANEL_TITLES.has(window.title) && window.onScreen === false)
		.map((window) => ({ windowId: window.id, title: window.title }));
}

/** {@link staleFilePanelsAmong} for app `pid`, read from the WindowServer now; none when the listing is unreadable. */
export function staleFilePanels(pid: number): readonly StaleFilePanel[] {
	return staleFilePanelsAmong(listWindows({ onScreenOnly: false, ownerPid: pid }) ?? []);
}

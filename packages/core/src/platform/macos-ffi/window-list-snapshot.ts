import { AsyncLocalStorage } from "node:async_hooks";
import type { ListedWindow } from "./window-list.js";

/**
 * One read of an app's state asks the WindowServer for its window list several times (which window to read, whether
 * it is on screen, which system prompts are up), and each answer costs a full fetch whose time swings with the
 * WindowServer's load. Inside a snapshot every caller of the same list gets the first answer, so a read sees one
 * consistent desktop and pays for it once. Keyed by whether the list is on-screen only.
 */
const snapshots = new AsyncLocalStorage<Map<boolean, readonly ListedWindow[] | undefined>>();

/** Run `work` with the window lists it reads shared across its whole async flow. */
export function withWindowListSnapshot<T>(work: () => Promise<T>): Promise<T> {
	return snapshots.run(new Map(), work);
}

/** Forget what the current snapshot has read, for a caller that waits for the desktop to change. */
export function refreshWindowListSnapshot(): void {
	snapshots.getStore()?.clear();
}

/** Whether the calling async flow is inside a snapshot. */
export function inWindowListSnapshot(): boolean {
	return snapshots.getStore() !== undefined;
}

/** `read()` once per snapshot for this list; outside a snapshot, every call reads. */
export function snapshottedList(
	onScreenOnly: boolean,
	read: () => readonly ListedWindow[] | undefined,
): readonly ListedWindow[] | undefined {
	const store = snapshots.getStore();
	if (store === undefined) {
		return read();
	}
	if (!store.has(onScreenOnly)) {
		store.set(onScreenOnly, read());
	}
	return store.get(onScreenOnly);
}

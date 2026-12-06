import { stableElementKey } from "./stable-element-key.js";
import type { AXTreeElement, AxTreeChangeSummary, AxTreeChanges } from "./types.js";

export type { AxTreeChangeSummary, AxTreeChanges };

export function diffAxTreesByKey(
	previous: readonly AXTreeElement[],
	current: readonly AXTreeElement[],
): AxTreeChangeSummary {
	return summarizeAxTreeChanges(diffAxTreeChanges(previous, current));
}

/** The counts of an element-level diff: what {@link diffAxTreesByKey} reports for the same two trees. */
export function summarizeAxTreeChanges(changes: AxTreeChanges): AxTreeChangeSummary {
	return { added: changes.added.length, removed: changes.removed.length, changed: changes.changed.length };
}

/**
 * Elements sharing one content key are compared as a multiset: a second row that looks like
 * an existing one is an addition, and a row that disappears is a removal, instead of both
 * collapsing into one entry.
 */
function groupByKey(elements: readonly AXTreeElement[]): Map<string, AXTreeElement[]> {
	const groups = new Map<string, AXTreeElement[]>();
	for (const element of elements) {
		const key = stableElementKey(element);
		const group = groups.get(key);
		if (group === undefined) {
			groups.set(key, [element]);
		} else {
			group.push(element);
		}
	}
	return groups;
}

/** What an action changes about an element that stays the same element: its value, and whether it is selected. */
function elementState(element: AXTreeElement | undefined): string {
	return `${element?.value ?? ""}${element?.selected === true ? "\u0000selected" : ""}`;
}

/**
 * Diff two accessibility snapshots into the actual elements that were added,
 * removed, and changed, matched by content identity ({@link stableElementKey})
 * rather than positional id so reordered/renumbered trees do not produce
 * spurious changes. This is the element-level counterpart of
 * {@link diffAxTreesByKey}: the token-efficient observation the model reads to
 * see *what* changed, not just *how much*.
 */
export function diffAxTreeChanges(
	previous: readonly AXTreeElement[],
	current: readonly AXTreeElement[],
): AxTreeChanges {
	const before = groupByKey(previous);
	const after = groupByKey(current);
	const added: AXTreeElement[] = [];
	const changed: Array<{ before: AXTreeElement; after: AXTreeElement }> = [];
	for (const [key, group] of after) {
		const prior = before.get(key);
		const paired = Math.min(prior?.length ?? 0, group.length);
		for (let index = 0; index < paired; index += 1) {
			const beforeElement = prior?.[index];
			const afterElement = group[index];
			if (
				beforeElement !== undefined &&
				afterElement !== undefined &&
				elementState(beforeElement) !== elementState(afterElement)
			) {
				changed.push({ before: beforeElement, after: afterElement });
			}
		}
		for (let index = paired; index < group.length; index += 1) {
			const element = group[index];
			if (element !== undefined) added.push(element);
		}
	}
	const removed: AXTreeElement[] = [];
	for (const [key, group] of before) {
		for (let index = after.get(key)?.length ?? 0; index < group.length; index += 1) {
			const element = group[index];
			if (element !== undefined) removed.push(element);
		}
	}

	return { added, removed, changed };
}

/**
 * {@link diffAxTreeChanges} for two snapshots whose ids stay with their element across reads (see StableElementIds):
 * an id only one of them has was added or removed, and an id both have changed when its value or selection did. An
 * element that only moved is the same element, so it is listed as nothing.
 */
export function diffAxTreeChangesById(
	previous: readonly AXTreeElement[],
	current: readonly AXTreeElement[],
): AxTreeChanges {
	const before = new Map(previous.map((element) => [element.id, element] as const));
	const after = new Set(current.map((element) => element.id));
	const added: AXTreeElement[] = [];
	const changed: Array<{ before: AXTreeElement; after: AXTreeElement }> = [];
	for (const element of current) {
		const prior = before.get(element.id);
		if (prior === undefined) {
			added.push(element);
		} else if (elementState(prior) !== elementState(element)) {
			changed.push({ before: prior, after: element });
		}
	}
	return { added, removed: previous.filter((element) => !after.has(element.id)), changed };
}

export function diffAxTrees(
	previous: readonly AXTreeElement[],
	current: readonly AXTreeElement[],
): AxTreeChangeSummary {
	const previousById = new Map(previous.map((element) => [element.id, element]));
	const currentById = new Map(current.map((element) => [element.id, element]));
	let added = 0;
	let changed = 0;
	for (const element of current) {
		const prior = previousById.get(element.id);
		if (prior === undefined) {
			added += 1;
		} else if (elementSignature(prior) !== elementSignature(element)) {
			changed += 1;
		}
	}
	let removed = 0;
	for (const element of previous) {
		if (!currentById.has(element.id)) {
			removed += 1;
		}
	}
	return { added, removed, changed };
}

function elementSignature(element: AXTreeElement): string {
	const frame = `${element.frame.x},${element.frame.y},${element.frame.width},${element.frame.height}`;
	return [element.role, element.label ?? "", elementState(element), frame].join("|");
}

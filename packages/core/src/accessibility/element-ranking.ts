import type { AXTreeElement } from "./types.js";

export function readingOrder(left: AXTreeElement, right: AXTreeElement): number {
	const vertical = left.frame.y - right.frame.y;
	if (vertical !== 0) {
		return vertical;
	}
	const horizontal = left.frame.x - right.frame.x;
	if (horizontal !== 0) {
		return horizontal;
	}
	return left.id - right.id;
}

/** Only descendants of a web area lose the native-control ranking bonus. */
export function webPageElementIds(elements: readonly AXTreeElement[]): ReadonlySet<number> | undefined {
	const inside = new Set<number>();
	const pending: number[] = [];
	// Mark on enqueue: duplicate references and cycles never grow the stack beyond the distinct ids.
	const enqueue = (children: readonly number[]) => {
		for (const id of children) {
			if (inside.has(id)) continue;
			inside.add(id);
			pending.push(id);
		}
	};
	for (const element of elements) {
		if (element.role === "AXWebArea") enqueue(element.children);
	}
	if (pending.length === 0) return undefined;
	let byId: Map<number, AXTreeElement> | undefined;
	if (!elements.every((element, index) => element.id === index)) {
		byId = new Map<number, AXTreeElement>();
		for (const element of elements) byId.set(element.id, element);
	}
	for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
		const element = byId === undefined ? elements[id] : byId.get(id);
		if (element !== undefined) enqueue(element.children);
	}
	return inside;
}

/** Past this many, bounded selection loses to a full sort: each insertion may shift every kept item. */
const BOUNDED_SELECTION_MAX = 32;

/** The first `limit` items in stable `compare` order, without sorting the rest for a short near-miss list. */
export function firstInOrder<T>(items: readonly T[], compare: (left: T, right: T) => number, limit: number): T[] {
	if (limit > BOUNDED_SELECTION_MAX) {
		return [...items].sort(compare).slice(0, limit);
	}
	const kept: T[] = [];
	for (const item of items) {
		// After every kept item it does not precede, so equal items keep their input order.
		let at = kept.length;
		for (
			let previous = kept[at - 1];
			previous !== undefined && compare(item, previous) < 0;
			previous = kept[at - 1]
		) {
			at -= 1;
		}
		if (at >= limit) continue;
		kept.splice(at, 0, item);
		if (kept.length > limit) kept.pop();
	}
	return kept;
}

import type { AXTreeElement } from "./types.js";

/**
 * Element ids that outlive one walk. A walk numbers the elements it meets, so an element that appears early in the
 * tree renumbers every element after it; these ids name the element instead.
 *
 * An element is known by what it is and where it sits: its role and label, its place among the siblings that share
 * both, and its parent. A row or cell without a label is known by the first text under it, so the row of a file
 * stays that row when rows above it come and go. Its value is no part of it: a field keeps its id while it is typed
 * into.
 *
 * An id is given once. It never names another role or label, and an element that has gone keeps its id for when it
 * comes back (a sheet that opens again) for {@link RETAINED_READS} reads; after that it is a new element. A new
 * element gets the next id above every id given so far, so the first read of a window numbers it as the walk did.
 */

/** How many reads a child that left its parent is remembered for. */
const RETAINED_READS = 32;

/** A row, a cell or an item of a list is the repeated unit of a list: its text is what tells one from the next. */
const NAMED_BY_TEXT_ROLES: ReadonlySet<string> = new Set(["AXRow", "AXCell"]);
const NAMED_BY_TEXT_PARENTS: ReadonlySet<string> = new Set(["AXList"]);
/** Roles whose value is the text they show. */
const TEXT_VALUE_ROLES: ReadonlySet<string> = new Set(["AXStaticText", "AXTextField"]);
const MAX_NAME_LENGTH = 120;

const KEY_BREAK = "\u0000";
const UNNUMBERED = -1;

/** The children an element was read with, and the ones it is remembered to have had. */
interface Place {
	readonly children: Map<string, Known>;
	/** The children of the latest whole read, in its order. */
	present: readonly Known[];
}

interface Known {
	id: number;
	readonly role: string;
	readonly label: string | null;
	place: Place;
	/** The read that last held it. */
	seen: number;
}

/** An element of an earlier read, under which a read of its subtree is numbered. */
export type ElementIdAnchor = Readonly<Pick<Known, "id" | "role" | "label">>;

export interface ElementIdAssignment {
	/** The elements under their stable ids, in the order they were given. */
	readonly elements: AXTreeElement[];
	/** The walk's own id of each element, by its stable id. */
	readonly walkIds: ReadonlyMap<number, number>;
	/** The stable id of each element, by the walk's own id. */
	readonly stableIds: ReadonlyMap<number, number>;
	/** What a later read of an element's subtree is numbered under, by its stable id. */
	readonly anchors: ReadonlyMap<number, ElementIdAnchor>;
}

export interface ElementIdRead {
	/**
	 * False when the walk stopped early (its element or depth budget, its time): an element it did not list may still
	 * be there, so nothing is counted as gone.
	 */
	readonly complete: boolean;
	/** The element this read is the subtree of; without it the read is of the whole window. */
	readonly under?: ElementIdAnchor | undefined;
}

function emptyPlace(): Place {
	return { children: new Map(), present: [] };
}

function shownText(element: AXTreeElement): string | null {
	if (element.label !== null && element.label !== "") return element.label;
	return TEXT_VALUE_ROLES.has(element.role) && element.value !== null && element.value !== "" ? element.value : null;
}

export class StableElementIds {
	private readonly top = emptyPlace();
	/** The elements this window has numbered: an anchor that is another window's is not among them. */
	private readonly anchored = new WeakMap<ElementIdAnchor, Known>();
	private reads = 0;

	/** `next` is the lowest id this window has not used: a window read anew after it was forgotten goes on from it. */
	constructor(private next = 0) {}

	get nextId(): number {
		return this.next;
	}

	assign(elements: readonly AXTreeElement[], read: ElementIdRead): ElementIdAssignment {
		this.reads += 1;
		const byWalkId = new Map(elements.map((element) => [element.id, element] as const));
		const held = new Set<number>();
		for (const element of elements) {
			for (const child of element.children) {
				if (byWalkId.has(child)) held.add(child);
			}
		}
		const known = new Map<number, Known>();
		const roots = elements.filter((element) => !held.has(element.id));
		const anchored = read.under === undefined ? undefined : this.anchored.get(read.under);
		const subtreeRoot = roots[0];
		if (read.under !== undefined && subtreeRoot !== undefined) {
			// A subtree's walk starts at the element it is the subtree of.
			const same = anchored?.role === subtreeRoot.role && anchored.label === (subtreeRoot.label ?? null);
			const root = same && anchored !== undefined ? anchored : this.newcomer(subtreeRoot, emptyPlace());
			root.seen = this.reads;
			known.set(subtreeRoot.id, root);
			this.placeChildren(root.place, subtreeRoot, byWalkId, known, read.complete);
			this.placeAll(emptyPlace(), null, roots.slice(1), byWalkId, known, read.complete);
		} else {
			this.placeAll(this.top, null, roots, byWalkId, known, read.complete);
		}

		const walkIds = new Map<number, number>();
		const stableIds = new Map<number, number>();
		const anchors = new Map<number, ElementIdAnchor>();
		// Numbered in walk order, so a window read for the first time has the walk's own ids.
		for (const element of elements) {
			const entry = known.get(element.id);
			if (entry === undefined) continue;
			if (entry.id === UNNUMBERED) {
				entry.id = this.next;
				this.next += 1;
			}
			walkIds.set(entry.id, element.id);
			stableIds.set(element.id, entry.id);
			anchors.set(entry.id, entry);
			this.anchored.set(entry, entry);
		}
		return {
			elements: elements.flatMap((element) => {
				const id = stableIds.get(element.id);
				return id === undefined
					? []
					: [
							{
								...element,
								id,
								children: element.children.flatMap((child) => {
									const childId = stableIds.get(child);
									return childId === undefined ? [] : [childId];
								}),
							},
						];
			}),
			walkIds,
			stableIds,
			anchors,
		};
	}

	private newcomer(element: AXTreeElement, place: Place): Known {
		return { id: UNNUMBERED, role: element.role, label: element.label ?? null, place, seen: this.reads };
	}

	private placeChildren(
		place: Place,
		parent: AXTreeElement,
		byWalkId: ReadonlyMap<number, AXTreeElement>,
		known: Map<number, Known>,
		complete: boolean,
	): void {
		const children = parent.children.flatMap((id) => {
			const child = byWalkId.get(id);
			// An element is placed once: a tree that lists it twice, or under itself, is not walked again.
			return child === undefined || known.has(id) ? [] : [child];
		});
		// A read that stopped early lists no children for an element it did not go into.
		if (children.length === 0 && !complete) return;
		this.placeAll(place, parent, children, byWalkId, known, complete);
	}

	/** Match `children` to the children `place` is known to have, in order, and go on into each. */
	private placeAll(
		place: Place,
		parent: AXTreeElement | null,
		children: readonly AXTreeElement[],
		byWalkId: ReadonlyMap<number, AXTreeElement>,
		known: Map<number, Known>,
		complete: boolean,
	): void {
		const seenKeys = new Map<string, number>();
		const keys = children.map((child) => {
			const key = elementKey(child, parent, byWalkId);
			const nth = seenKeys.get(key) ?? 0;
			seenKeys.set(key, nth + 1);
			return `${key}${KEY_BREAK}${nth}`;
		});
		const matched = keys.map((key) => place.children.get(key));
		const relabelled = complete ? relabelledInPlace(place.present, children, matched) : undefined;
		const now = children.map((child, index) => {
			const entry = matched[index] ?? this.newcomer(child, emptyPlace());
			const earlier = relabelled?.get(index);
			// What the element held under its other label is still its own. One that comes back with children of its own
			// remembered (a sheet that opens as another closes) keeps those. Two elements never share a place: both can be
			// in the tree at once.
			if (earlier !== undefined && entry.place.children.size === 0) {
				[entry.place, earlier.place] = [earlier.place, entry.place];
			}
			entry.seen = this.reads;
			place.children.set(keys[index] ?? "", entry);
			known.set(child.id, entry);
			return entry;
		});
		if (complete) {
			place.present = now;
			for (const [key, entry] of place.children) {
				if (this.reads - entry.seen > RETAINED_READS) place.children.delete(key);
			}
		}
		children.forEach((child, index) => {
			const entry = now[index];
			if (entry !== undefined) this.placeChildren(entry.place, child, byWalkId, known, complete);
		});
	}
}

/** What an element is, apart from where it sits: its role and label, and for an unlabelled row its first text. */
function elementKey(
	element: AXTreeElement,
	parent: AXTreeElement | null,
	byWalkId: ReadonlyMap<number, AXTreeElement>,
): string {
	const label = element.label ?? "";
	const byText =
		label === "" &&
		(NAMED_BY_TEXT_ROLES.has(element.role) || (parent !== null && NAMED_BY_TEXT_PARENTS.has(parent.role)));
	return `${element.role}${KEY_BREAK}${label}${KEY_BREAK}${byText ? firstTextUnder(element, byWalkId) : ""}`;
}

function firstTextUnder(element: AXTreeElement, byWalkId: ReadonlyMap<number, AXTreeElement>): string {
	const visited = new Set<number>([element.id]);
	const pending = [...element.children].reverse();
	for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
		const child = byWalkId.get(id);
		if (child === undefined || visited.has(id)) continue;
		visited.add(id);
		const text = shownText(child);
		if (text !== null) return text.slice(0, MAX_NAME_LENGTH);
		pending.push(...[...child.children].reverse());
	}
	return "";
}

function listUnder<K, V>(lists: Map<K, V[]>, key: K, value: V): void {
	const list = lists.get(key);
	if (list === undefined) {
		lists.set(key, [value]);
	} else {
		list.push(value);
	}
}

/**
 * The children that are an old child under another label, by their position in `children`: one that left and one
 * that arrived (new, or back after it had gone), of one role, alone between the same two children that stayed. A
 * window whose title changed and a cell whose label follows its text are that. A row that scrolled out as another
 * scrolled in is not: the two are not in one place.
 */
function relabelledInPlace(
	before: readonly Known[],
	children: readonly AXTreeElement[],
	matched: readonly (Known | undefined)[],
): ReadonlyMap<number, Known> | undefined {
	const was = new Set(before);
	const stayed = new Set(matched.filter((entry): entry is Known => entry !== undefined && was.has(entry)));
	if (stayed.size === before.length || stayed.size === matched.length) return undefined;
	const goneAfter = new Map<Known | null, Known[]>();
	let last: Known | null = null;
	for (const entry of before) {
		if (stayed.has(entry)) {
			last = entry;
		} else {
			listUnder(goneAfter, last, entry);
		}
	}
	const newAfter = new Map<Known | null, number[]>();
	last = null;
	matched.forEach((entry, index) => {
		if (entry !== undefined && stayed.has(entry)) {
			last = entry;
		} else {
			listUnder(newAfter, last, index);
		}
	});
	const successors = new Map<number, Known>();
	for (const [neighbour, indexes] of newAfter) {
		const left = goneAfter.get(neighbour);
		const index = indexes[0];
		const predecessor = left?.[0];
		if (indexes.length !== 1 || left?.length !== 1 || index === undefined || predecessor === undefined) continue;
		if (children[index]?.role === predecessor.role) successors.set(index, predecessor);
	}
	return successors;
}

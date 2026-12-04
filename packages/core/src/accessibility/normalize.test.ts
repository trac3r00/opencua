import { describe, expect, it } from "bun:test";

import { normalizeAxTree } from "./normalize.js";
import type { AXTreeElement } from "./types.js";

function el(partial: Partial<AXTreeElement> & { id: number; role: string }): AXTreeElement {
	return {
		label: null,
		value: null,
		frame: { x: 0, y: 0, width: 10, height: 10 },
		actions: [],
		children: [],
		...partial,
	};
}

describe("#given a tree with non-descriptive noise #when normalized #then noise is dropped and ids are preserved", () => {
	it("keeps descriptive nodes and containers with kept descendants, dropping the rest", () => {
		const tree: AXTreeElement[] = [
			el({ id: 0, role: "AXWindow", label: "Main", children: [1, 2] }),
			el({ id: 1, role: "AXGroup", children: [3] }),
			el({ id: 2, role: "AXUnknown" }),
			el({ id: 3, role: "AXButton", label: "OK", actions: ["AXPress"] }),
		];

		const result = normalizeAxTree(tree);

		expect(result.map((element) => element.id)).toEqual([0, 1, 3]);
		expect(result.find((element) => element.id === 0)?.children).toEqual([1]);
	});
});

describe("#given a container whose only child is noise #when normalized #then the empty container is dropped too", () => {
	it("drops a group that has no kept descendants", () => {
		const tree: AXTreeElement[] = [el({ id: 0, role: "AXGroup", children: [1] }), el({ id: 1, role: "AXUnknown" })];

		expect(normalizeAxTree(tree)).toEqual([]);
	});
});

describe("#given seeded generated trees #when normalized #then the result is the recursive keep rule's", () => {
	// An element is kept when it is descriptive or a later-listed element it names as a child is kept; ids decide
	// membership, and a child id survives only when it is kept and names a listed element.
	function reference(elements: readonly AXTreeElement[]): AXTreeElement[] {
		const descriptive = (element: AXTreeElement): boolean =>
			element.role !== "" && (element.label !== null || element.value !== null || element.actions.length > 0);
		const keptAt = new Map<number, boolean>();
		const isKept = (index: number): boolean => {
			const known = keptAt.get(index);
			if (known !== undefined) return known;
			const element = elements[index];
			const kept =
				element !== undefined &&
				(descriptive(element) ||
					element.children.some((childId) =>
						elements.some((child, at) => at > index && child.id === childId && isKept(at)),
					));
			keptAt.set(index, kept);
			return kept;
		};
		const keptIds = new Set(elements.filter((_, index) => isKept(index)).map((element) => element.id));
		return elements
			.filter((element) => keptIds.has(element.id))
			.map((element) => ({
				...element,
				children: element.children.filter(
					(childId) => keptIds.has(childId) && elements.some((listed) => listed.id === childId),
				),
			}));
	}

	it("matches the reference for 400 trees: empty, single, deep chains, noise, dangling and repeated ids", () => {
		let state = 7;
		const next = (count: number): number => {
			state = (Math.imul(state, 1103515245) + 12345) >>> 0;
			return (state >>> 16) % count;
		};
		const roles = ["", "AXGroup", "AXButton", "AXUnknown"];
		for (let index = 0; index < 400; index += 1) {
			const size = [0, 1, 2, 8, 30][index % 5] ?? 0;
			const chain = index % 7 === 0;
			const tree: AXTreeElement[] = [];
			for (let id = 0; id < size; id += 1) {
				// Preorder, as the walker lists them: a deep chain, or each element under an earlier one.
				const parent = tree[chain ? id - 1 : next(Math.max(1, id))];
				if (id > 0 && parent !== undefined) parent.children.push(id);
				tree.push(
					el({
						id: next(10) === 0 ? next(Math.max(1, id)) : id,
						role: roles[next(roles.length)] ?? "",
						label: next(5) === 0 ? "Label" : null,
						value: next(9) === 0 ? "" : null,
						actions: next(8) === 0 ? ["AXPress"] : [],
					}),
				);
			}
			// Children that name nothing listed, and children listed before their parent.
			const stray = tree[next(Math.max(1, tree.length))];
			if (stray !== undefined) stray.children.push(size + 5, next(Math.max(1, size)));
			expect(normalizeAxTree(tree)).toEqual(reference(tree));
		}
	});
});

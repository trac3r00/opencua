import { expect, it } from "bun:test";
import { webPageElementIds } from "./element-ranking.js";
import type { AXTreeElement } from "./types.js";

function node(id: number, children: number[], role = "AXGroup"): AXTreeElement {
	return {
		id,
		role,
		children,
		label: null,
		value: null,
		actions: [],
		frame: { x: 0, y: 0, width: 1, height: 1 },
	};
}

it("keeps discovery order across web roots, shared descendants, cycles and missing children", () => {
	const elements = [
		node(0, [1, 2], "AXWebArea"),
		node(1, [4, 2]),
		node(2, [1, 5]),
		node(3, [2, 6], "AXWebArea"),
		node(4, []),
		node(5, [0]),
		node(6, [7, 7, 1_000_000_000]),
		node(7, [6]),
		node(8, [0, 3]),
	];
	expect(Array.from(webPageElementIds(elements) ?? [])).toEqual([1, 2, 6, 7, 1_000_000_000, 5, 0, 4]);
});

it("resolves reordered, sparse and repeated ids by the last listed element, not by position", () => {
	const elements = [
		node(0, [1, 80], "AXWebArea"),
		node(1, [3]),
		node(80, [4]),
		node(3, []),
		node(1, [80, 5]),
		node(4, [1]),
		node(5, []),
	];
	expect(Array.from(webPageElementIds(elements) ?? [])).toEqual([1, 80, 4, 5]);
});

it("finds the same descendants in a large walk before and after sparse renumbering", () => {
	const size = 8191;
	for (const stride of [1, 7]) {
		const elements = Array.from({ length: size }, (_, i) => {
			const children = i < 4095 ? [(i * 2 + 1) * stride, (i * 2 + 2) * stride] : [];
			return node(i * stride, children, i === 0 ? "AXWebArea" : "AXGroup");
		});
		expect(webPageElementIds(elements)).toEqual(new Set(elements.slice(1).map((element) => element.id)));
	}
});

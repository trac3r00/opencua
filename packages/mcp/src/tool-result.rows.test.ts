import { describe, expect, it } from "bun:test";
import type { AXTreeElement, AppState } from "@opencua/core";
import { seededPicker } from "./seeded-tool-results.js";
import { stateResult } from "./tool-result.js";

/**
 * A row as the table format defines it when every element has its own whole row (a read that names its own element
 * budget, a diff): seven tab-separated columns, line breaks and tabs in text folded to a space.
 */
function referenceRow(element: AXTreeElement): string {
	const cell = (value: string | null): string => (value ?? "").replace(/[\t\r\n]+/g, " ");
	const frame = [element.frame.x, element.frame.y, element.frame.width, element.frame.height].map(Math.round);
	return [
		String(element.id),
		element.role.replace(/^AX/, ""),
		cell(element.label),
		cell(element.value),
		frame.join(","),
		element.actions.map((action) => action.replace(/^AX/, "")).join(","),
		element.children.join(","),
	].join("\t");
}

const base: AppState = {
	app: "Fixture",
	bundleId: "test.fixture",
	pid: 1234,
	frontmost: true,
	axAvailable: true,
	elements: [],
	screenshotBase64: "",
	screenshotWidth: 100,
	screenshotHeight: 100,
	display: { width: 100, height: 100, scaleFactor: 1 },
};

function payloadOf(state: AppState): Record<string, unknown> {
	const text = stateResult(state, "token", "table", undefined, false).content.at(-1);
	return text?.type === "text" ? JSON.parse(text.text) : {};
}

it("omits only wholly redundant static text in the same sibling group", () => {
	const element = (id: number, role: string, label: string | null, children: number[] = []): AXTreeElement => ({
		id,
		role,
		label,
		value: null,
		actions: [],
		frame: { x: 0, y: 0, width: 10, height: 10 },
		children,
	});
	const elements = [
		element(1, "AXWindow", "Parent", [2, 3, 4, 5, 6, 7, 8]),
		element(2, "AXButton", "Save"),
		element(3, "AXStaticText", "Save"),
		element(4, "AXImage", "Parent"),
		{ ...element(5, "AXStaticText", "Save"), value: "pending" },
		{ ...element(6, "AXStaticText", "Save"), actions: ["AXPress"] },
		{ ...element(7, "AXUnknown", null), value: "Save" },
		element(8, "AXStaticText", null),
		element(9, "AXStaticText", "Save"),
		element(10, "AXStaticText", "Save"),
		element(11, "AXStaticText", "Open"),
		element(12, "AXButton", "Open"),
	];
	const text = stateResult({ ...base, elements }, "token", "table").content.at(-1);
	const rows: string[] = text?.type === "text" ? JSON.parse(text.text).element_rows : [];
	expect(rows.map((row) => row.split("\t")[0])).toEqual(["1", "2", "5", "6", "8", "9", "10", "12"]);
	expect(rows[0]).toEndWith("\t2,5,6,8");
});

describe("#given 400 seeded trees #when written as table rows #then each row equals the column reference", () => {
	it("matches the reference for full trees and diff-only changes, with breaks, prefixes and odd frames", () => {
		const { next, pick } = seededPicker(4242);
		const texts = [null, "", "Save", "tab\there", "two\r\nlines", "\n", "AXLabel", " spaced  out "];
		const roles = ["AXButton", "Button", "AX", "AXAXRow", "ax", "", "AXStaticText"];
		const numbers = [0, -0, -0.4, 0.5, -0.5, 2.5, 1e21, 13.999];
		const element = (id: number): AXTreeElement => ({
			id,
			role: pick(roles),
			label: pick(texts),
			value: pick(texts),
			frame: { x: pick(numbers), y: pick(numbers), width: pick(numbers), height: pick(numbers) },
			actions: Array.from({ length: next(3) }, () => pick(["AXPress", "Raise", "AXShowMenu", "AX"])),
			children: Array.from({ length: next(4) }, () => next(50)),
		});
		for (let index = 0; index < 400; index += 1) {
			const elements = Array.from({ length: pick([0, 1, 2, 9]) }, (_, id) => element(id));
			expect(payloadOf({ ...base, elements })["element_rows"]).toEqual(elements.map(referenceRow));
			const changed = elements.slice(1).map((after, at) => ({ before: element(100 + at), after }));
			const diff = payloadOf({
				...base,
				treeOmitted: true,
				axChanges: { added: elements, removed: elements.slice(0, 1), changed },
			})["axChanges"];
			// A diff with nothing in it is not listed: the summary's zeros say so.
			expect(diff).toEqual(
				elements.length === 0
					? undefined
					: {
							added: elements.map(referenceRow),
							removed: elements.slice(0, 1).map(referenceRow),
							changed: changed.map((entry) => ({
								before: referenceRow(entry.before),
								after: referenceRow(entry.after),
							})),
						},
			);
		}
	});
});

import { describe, expect, it } from "bun:test";
import type { AXTreeElement } from "../accessibility/types.js";
import { withCursorIdentity } from "../computer/cursor-scope.js";
import { ObservedElementIds } from "./observed-element-ids.js";

const PID = 1234;

/** Buttons under one window, numbered as a walk numbers them: the window is 0 and each button its position after it. */
function walked(...labels: readonly string[]): AXTreeElement[] {
	const frame = { x: 0, y: 0, width: 10, height: 10 };
	return [
		{
			id: 0,
			role: "AXWindow",
			label: "Doc",
			value: null,
			frame,
			actions: [],
			children: labels.map((_label, index) => index + 1),
		},
		...labels.map((label, index) => ({
			id: index + 1,
			role: "AXButton",
			label,
			value: null,
			frame,
			actions: ["AXPress"],
			children: [],
		})),
	];
}

const idOf = (elements: readonly AXTreeElement[], label: string): number =>
	elements.find((element) => element.label === label)?.id ?? -1;
const whole = { complete: true } as const;

describe("observed element ids #given a window read twice #when an element appeared ahead of the others #then an id still reaches its element in the latest walk", () => {
	it("answers the latest walk's position for the id the first read gave", () => {
		const ids = new ObservedElementIds(() => false);
		const first = ids.observe(PID, 99, walked("Save", "Cancel"), whole);

		const second = ids.observe(PID, 99, walked("Replace", "Save", "Cancel"), whole);

		expect(idOf(second.elements, "Cancel")).toBe(idOf(first.elements, "Cancel"));
		expect(ids.walkId(PID, idOf(second.elements, "Cancel"))).toBe(3);
		expect(ids.walkId(PID, idOf(second.elements, "Replace"))).toBe(1);
		expect(second.stableId(1)).toBe(idOf(second.elements, "Replace"));
	});

	it("refuses an id the latest read did not list, in the words a stale ref is known by", () => {
		const ids = new ObservedElementIds(() => false);
		const first = ids.observe(PID, 99, walked("Save", "Cancel"), whole);
		const cancel = idOf(first.elements, "Cancel");

		ids.observe(PID, 99, walked("Save"), whole);

		expect(() => ids.walkId(PID, cancel)).toThrow(`element ${cancel} is not part of the current observation`);
		expect(() => ids.walkId(PID, 77)).toThrow("is not part of the current observation");
	});

	it("refuses every id of an app that was never read or whose read was let go", () => {
		const ids = new ObservedElementIds(() => false);

		expect(() => ids.walkId(PID, 0)).toThrow("is not part of the current observation");

		ids.observe(PID, 99, walked("Save"), whole);
		ids.release(PID);

		expect(() => ids.walkId(PID, 0)).toThrow("is not part of the current observation");
	});
});

describe("observed element ids #given two windows of one app #when each is read #then each keeps its own ids", () => {
	it("numbers each window from 0 and gives a window its ids back when it is read again", () => {
		const ids = new ObservedElementIds(() => false);
		const document = ids.observe(PID, 99, walked("Save", "Cancel"), whole);

		const sheet = ids.observe(PID, 100, walked("Replace", "Keep Both", "Stop"), whole);
		const again = ids.observe(PID, 99, walked("Print", "Save", "Cancel"), whole);

		expect(sheet.elements.map((element) => element.id)).toEqual([0, 1, 2, 3]);
		expect(idOf(again.elements, "Save")).toBe(idOf(document.elements, "Save"));
		expect(idOf(again.elements, "Print")).toBe(3);
	});

	it("never gives an id of a window it forgot to another element of that window", () => {
		const ids = new ObservedElementIds(() => false);
		ids.observe(PID, 99, walked("Save", "Cancel"), whole);
		for (let window = 1000; window < 1100; window += 1) ids.observe(PID, window, walked("Stop"), whole);

		const again = ids.observe(PID, 99, walked("Print"), whole);

		expect(Math.min(...again.elements.map((element) => element.id))).toBeGreaterThan(2);
	});
});

describe("observed element ids #given a subtree read of an observed element #when it is numbered #then its ids are the window's", () => {
	it("resolves the subtree's root through the latest walk and keeps the ids of what it holds", () => {
		const ids = new ObservedElementIds(() => false);
		ids.observe(PID, 99, walked("Save"), whole);
		const full = ids.observe(PID, 99, walked("Replace", "Save", "Cancel"), whole);
		const frame = { x: 0, y: 0, width: 10, height: 10 };
		const subtree: AXTreeElement[] = [
			{ id: 0, role: "AXButton", label: "Cancel", value: null, frame, actions: ["AXPress"], children: [] },
		];

		const read = ids.observe(PID, 99, subtree, { complete: true, subtreeOf: idOf(full.elements, "Cancel") });

		expect(read.elements.map((element) => element.id)).toEqual([idOf(full.elements, "Cancel")]);
		expect(ids.walkId(PID, idOf(full.elements, "Cancel"))).toBe(0);
	});
});

describe("observed element ids #given two cursors on one shared window #when each reads it #then each id reaches the element in its own cursor's walk", () => {
	it("keeps one latest walk per cursor and the same ids for both", () => {
		const ids = new ObservedElementIds((pid) => pid === PID);
		const left = withCursorIdentity("left", () => ids.observe(PID, 99, walked("Save", "Cancel"), whole));

		const right = withCursorIdentity("right", () => ids.observe(PID, 99, walked("Replace", "Save", "Cancel"), whole));

		const cancel = idOf(left.elements, "Cancel");
		expect(idOf(right.elements, "Cancel")).toBe(cancel);
		expect(withCursorIdentity("left", () => ids.walkId(PID, cancel))).toBe(2);
		expect(withCursorIdentity("right", () => ids.walkId(PID, cancel))).toBe(3);
	});
});

import { describe, expect, it } from "bun:test";
import { activeSpacesByDisplay, displayOverlaps, overlapIsAmbiguous } from "./display-placement.js";

function row(displayIdentifier: string, currentSpaceId: number) {
	return { displayIdentifier, currentSpaceId, spaces: [{ id: currentSpaceId, type: 0 }] };
}

describe("activeSpacesByDisplay", () => {
	const uuid = (id: number) => ["left", "right"][id - 1];

	it("does not broadcast the last UUID left during disconnect to unrelated or unidentified displays", () => {
		expect([...activeSpacesByDisplay([1, 2, 3], uuid, [row("RIGHT", 31)])]).toEqual([[2, 31]]);
		expect([...activeSpacesByDisplay([1, 3], uuid, [row("gone", 31)])]).toEqual([]);
	});

	it("shares only the WindowServer's single Main inventory", () => {
		expect([...activeSpacesByDisplay([1, 2, 3], uuid, [row("Main", 31)])]).toEqual([
			[1, 31],
			[2, 31],
			[3, 31],
		]);
	});

	it("does not pick a winner among stale, duplicated or conflicting rows", () => {
		const stale = { ...row("right", 31), currentSpaceId: 32 };
		expect([...activeSpacesByDisplay([1, 2], uuid, [row("left", 1), row("LEFT", 2), stale])]).toEqual([]);
		expect([...activeSpacesByDisplay([1, 2], () => "left", [row("left", 1)])]).toEqual([]);
		expect([...activeSpacesByDisplay([1, 2], uuid, [row("left", 1), row("right", 1)])]).toEqual([]);
	});
});

it("keeps separated global point rectangles disjoint across gaps, scales and negative origins", () => {
	const displays = [
		{ id: 1, x: 0, y: 0, width: 800, height: 600, scaleFactor: 2, isMain: true },
		{ id: 2, x: -1100, y: -200, width: 1000, height: 800, scaleFactor: 1, isMain: false },
	];
	expect(displayOverlaps({ x: -100, y: 0, width: 100, height: 100 }, displays)).toEqual([]);
	const spans = displayOverlaps({ x: -200, y: 0, width: 200, height: 100 }, displays);
	expect(spans.map(({ display }) => display.id)).toEqual([2]);
	expect(overlapIsAmbiguous(displayOverlaps({ x: -200, y: 0, width: 300, height: 100 }, displays))).toBe(true);
});

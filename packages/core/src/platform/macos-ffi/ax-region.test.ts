import { describe, expect, it } from "bun:test";
import {
	type RegionAxElement,
	readAxSummaryAtRegion,
	sampleRegionPoints,
	summarizeRegionAxElements,
} from "./ax-region.js";

describe("sampleRegionPoints", () => {
	it("#given a large region #when sampled #then the centers of a 3 by 3 grid are read", () => {
		const points = sampleRegionPoints({ x: 100, y: 200, width: 300, height: 90 });
		expect(points).toEqual([
			{ x: 150, y: 215 },
			{ x: 250, y: 215 },
			{ x: 350, y: 215 },
			{ x: 150, y: 245 },
			{ x: 250, y: 245 },
			{ x: 350, y: 245 },
			{ x: 150, y: 275 },
			{ x: 250, y: 275 },
			{ x: 350, y: 275 },
		]);
	});

	it("#given a grid larger than 3 #when sampled #then no more than nine points are read", () => {
		expect(sampleRegionPoints({ x: 0, y: 0, width: 1000, height: 1000 }, 10)).toHaveLength(9);
	});

	it("#given a tiny region #when sampled #then only its center is read", () => {
		expect(sampleRegionPoints({ x: 10, y: 20, width: 4, height: 6 })).toEqual([{ x: 12, y: 23 }]);
	});

	it("#given a thin strip #when sampled #then the points run along its long side only", () => {
		expect(sampleRegionPoints({ x: 0, y: 0, width: 300, height: 4 })).toEqual([
			{ x: 50, y: 2 },
			{ x: 150, y: 2 },
			{ x: 250, y: 2 },
		]);
	});
});

describe("summarizeRegionAxElements", () => {
	it("#given no elements #then the summary is empty", () => {
		expect(summarizeRegionAxElements([])).toBe("");
	});

	it("#given repeated elements #then each distinct role, title and value is named once in read order", () => {
		const save: RegionAxElement = { role: "AXButton", title: "Save" };
		const search: RegionAxElement = { role: "AXTextField", title: "Search", value: "hello" };
		expect(summarizeRegionAxElements([save, search, save, { role: "AXGroup" }, search])).toBe(
			'AXButton "Save"; AXTextField "Search" = "hello"; AXGroup',
		);
	});

	it("#given more distinct elements than the limit #then the rest are counted", () => {
		const elements = ["A", "B", "C"].map((title) => ({ role: "AXButton", title }));
		expect(summarizeRegionAxElements(elements, 2)).toBe('AXButton "A"; AXButton "B"; +1 more');
	});

	it("#given a document-long value #then only its start is kept on one line", () => {
		const summary = summarizeRegionAxElements([{ role: "AXTextArea", value: `line one\n${"x".repeat(200)}` }]);
		expect(summary).toBe(`AXTextArea = "line one ${"x".repeat(71)}..."`);
	});
});

describe("readAxSummaryAtRegion", () => {
	it("#given a probe #when a region is read #then every sampled point is probed and the elements summarized", async () => {
		const probed: Array<readonly [number, number]> = [];
		const region = { x: 0, y: 0, width: 90, height: 90 };
		const summary = await readAxSummaryAtRegion(region, (x, y) => {
			probed.push([x, y]);
			if (x < 30) return { role: "AXButton", title: "Save" };
			return x < 60 ? { role: "AXTextField", title: "Search", value: "hello" } : undefined;
		});
		expect(probed).toEqual(sampleRegionPoints(region).map(({ x, y }) => [x, y] as const));
		expect(summary).toBe('AXButton "Save"; AXTextField "Search" = "hello"');
	});

	it("#given a probe that fails partway #when a region is read #then the read stops and keeps what it found", async () => {
		let calls = 0;
		const summary = await readAxSummaryAtRegion({ x: 0, y: 0, width: 90, height: 90 }, () => {
			calls += 1;
			if (calls === 3) throw new Error("AXUIElementCopyAttributeValue failed with AXError -25204");
			return { role: "AXStaticText", value: `cell ${calls}` };
		});
		expect(calls).toBe(3);
		expect(summary).toBe('AXStaticText = "cell 1"; AXStaticText = "cell 2"');
	});
});

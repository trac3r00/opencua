import { describe, expect, it } from "bun:test";
import { forAll } from "@opencua/test-support";
import type { Gen } from "@opencua/test-support";

import type { Rect } from "../types/index.js";
import {
	computeZoomRegion,
	createFoveatedWarp,
	intersectGridCell,
	screenPointToZoom,
	warpRgbaBuffer,
	zoomPointToScreen,
} from "./visual-grounding.js";

const EPSILON = 1e-9;

function closeTo(actual: number, expected: number): void {
	expect(Math.abs(actual - expected)).toBeLessThanOrEqual(EPSILON * Math.max(1, Math.abs(expected)));
}

/** Each pixel's red byte is its column and green byte its row, so a copied pixel names its source. */
function coordinateImage(width: number, height: number): Uint8ClampedArray {
	const rgba = new Uint8ClampedArray(width * height * 4);
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) rgba.set([x, y, 7, 255], (y * width + x) * 4);
	}
	return rgba;
}

describe("computeZoomRegion", () => {
	it("#given a Retina screen #when zooming on a target #then the crop is the target in capture pixels", () => {
		const region = computeZoomRegion(
			{ x: 0, y: 0, width: 1440, height: 900 },
			{ x: 100, y: 50, width: 200, height: 100 },
			2,
		);
		expect(region.crop).toEqual({ x: 200, y: 100, width: 400, height: 200 });
		expect(region.clamped).toBe(false);
	});

	it("#given a display left of the main one #when zooming #then the crop is relative to that display's origin", () => {
		const region = computeZoomRegion(
			{ x: -1920, y: 0, width: 1920, height: 1080 },
			{ x: -1000, y: 100, width: 50, height: 50 },
		);
		expect(region.crop).toEqual({ x: 920, y: 100, width: 50, height: 50 });
	});

	it("#given a fractional target #when zooming #then the crop covers every pixel the target touches", () => {
		const region = computeZoomRegion(
			{ x: 0, y: 0, width: 100, height: 100 },
			{ x: 10.25, y: 0, width: 1, height: 1 },
			2,
		);
		expect(region.crop).toEqual({ x: 20, y: 0, width: 3, height: 2 });
	});

	it("#given a target past the bottom-right edge #when zooming #then it slides on screen keeping its size", () => {
		const region = computeZoomRegion(
			{ x: 0, y: 0, width: 100, height: 100 },
			{ x: 90, y: 95, width: 20, height: 20 },
			2,
		);
		expect(region.crop).toEqual({ x: 160, y: 160, width: 40, height: 40 });
		expect(region.clamped).toBe(true);
	});

	it("#given a target above the top-left corner #when zooming #then it slides down and right and says it was clamped", () => {
		const region = computeZoomRegion({ x: 0, y: 0, width: 100, height: 100 }, { x: -3, y: -20, width: 5, height: 5 });
		expect(region.crop).toEqual({ x: 0, y: 0, width: 5, height: 5 });
		expect(region.clamped).toBe(true);
	});

	it("#given a target larger than the screen #when zooming #then the crop is the whole capture", () => {
		const region = computeZoomRegion(
			{ x: 0, y: 0, width: 100, height: 50 },
			{ x: -10, y: -10, width: 500, height: 500 },
			2,
		);
		expect(region.crop).toEqual({ x: 0, y: 0, width: 200, height: 100 });
		expect(region.clamped).toBe(true);
	});

	it("#given an empty target #when zooming #then the crop is still one pixel", () => {
		const region = computeZoomRegion({ x: 0, y: 0, width: 10, height: 10 }, { x: 4, y: 4, width: 0, height: 0 });
		expect(region.crop).toEqual({ x: 4, y: 4, width: 1, height: 1 });
	});

	it.each([
		["zero scale", { x: 0, y: 0, width: 10, height: 10 }, { x: 0, y: 0, width: 1, height: 1 }, 0],
		["NaN scale", { x: 0, y: 0, width: 10, height: 10 }, { x: 0, y: 0, width: 1, height: 1 }, Number.NaN],
		["empty screen", { x: 0, y: 0, width: 0, height: 10 }, { x: 0, y: 0, width: 1, height: 1 }, 1],
		["negative target", { x: 0, y: 0, width: 10, height: 10 }, { x: 0, y: 0, width: -1, height: 1 }, 1],
		[
			"infinite target",
			{ x: 0, y: 0, width: 10, height: 10 },
			{ x: Number.POSITIVE_INFINITY, y: 0, width: 1, height: 1 },
			1,
		],
	])("#given %s #when zooming #then it throws a RangeError", (_name, screen, target, scale) => {
		expect(() => computeZoomRegion(screen, target, scale)).toThrow(RangeError);
	});

	it("#given a crop #when mapping its corners back #then they land on the target's screen corners", () => {
		const region = computeZoomRegion(
			{ x: 0, y: 0, width: 1440, height: 900 },
			{ x: 100, y: 50, width: 200, height: 100 },
			2,
		);
		expect(zoomPointToScreen({ x: 0, y: 0 }, region)).toEqual({ x: 100, y: 50 });
		expect(zoomPointToScreen({ x: 400, y: 200 }, region)).toEqual({ x: 300, y: 150 });
	});

	interface ZoomCase {
		readonly screen: Rect;
		readonly target: Rect;
		readonly scale: number;
		readonly fx: number;
		readonly fy: number;
	}
	const zoomCase: Gen<ZoomCase> = (random) => {
		const screen = {
			x: random.int(-4000, 4000),
			y: random.int(-2000, 2000),
			width: random.int(1, 3000),
			height: random.int(1, 2000),
		};
		const target = {
			x: screen.x + random.int(-200, screen.width + 200) + random.next(),
			y: screen.y + random.int(-200, screen.height + 200) + random.next(),
			width: random.pick([0, 1, random.int(1, 400), random.int(1, 5000)]) + random.next(),
			height: random.pick([0, 1, random.int(1, 400), random.int(1, 5000)]) + random.next(),
		};
		return { screen, target, scale: random.pick([1, 1.5, 2, 3]), fx: random.next(), fy: random.next() };
	};

	it("#given any screen and target #when zooming #then the crop is an integer box inside the capture and covers an unclamped target", () => {
		forAll(zoomCase, ({ screen, target, scale }) => {
			const { crop, clamped } = computeZoomRegion(screen, target, scale);
			for (const value of [crop.x, crop.y, crop.width, crop.height]) expect(Number.isInteger(value)).toBe(true);
			expect(crop.x).toBeGreaterThanOrEqual(0);
			expect(crop.y).toBeGreaterThanOrEqual(0);
			expect(crop.width).toBeGreaterThanOrEqual(1);
			expect(crop.height).toBeGreaterThanOrEqual(1);
			expect(crop.x + crop.width).toBeLessThanOrEqual(Math.max(1, Math.round(screen.width * scale)));
			expect(crop.y + crop.height).toBeLessThanOrEqual(Math.max(1, Math.round(screen.height * scale)));
			if (clamped) return;
			const region = computeZoomRegion(screen, target, scale);
			const topLeft = screenPointToZoom({ x: target.x, y: target.y }, region);
			const bottomRight = screenPointToZoom({ x: target.x + target.width, y: target.y + target.height }, region);
			expect(topLeft.x).toBeGreaterThanOrEqual(-1e-6);
			expect(topLeft.y).toBeGreaterThanOrEqual(-1e-6);
			expect(bottomRight.x).toBeLessThanOrEqual(crop.width + 1e-6);
			expect(bottomRight.y).toBeLessThanOrEqual(crop.height + 1e-6);
		});
	});

	it("#given any crop #when a crop pixel is mapped to the screen and back #then it returns to itself", () => {
		forAll(zoomCase, ({ screen, target, scale, fx, fy }) => {
			const region = computeZoomRegion(screen, target, scale);
			const pixel = { x: fx * region.crop.width, y: fy * region.crop.height };
			const back = screenPointToZoom(zoomPointToScreen(pixel, region), region);
			expect(Math.abs(back.x - pixel.x)).toBeLessThanOrEqual(1e-6);
			expect(Math.abs(back.y - pixel.y)).toBeLessThanOrEqual(1e-6);
		});
	});
});

describe("createFoveatedWarp", () => {
	it("#given a warp #when reading its maps #then they run strictly upward from 0 to the image size", () => {
		const warp = createFoveatedWarp(320, 200, 100, 150);
		expect(warp.mapX.length).toBe(321);
		expect(warp.mapY.length).toBe(201);
		expect(warp.mapX[0]).toBe(0);
		expect(warp.mapX[320]).toBe(320);
		expect(warp.mapY[200]).toBe(200);
		for (let i = 1; i < warp.mapX.length; i++) expect(warp.mapX[i] ?? 0).toBeGreaterThan(warp.mapX[i - 1] ?? 0);
	});

	it("#given magnification 3 #when comparing pixel spans #then the focus pixel is about three times a far one", () => {
		const warp = createFoveatedWarp(1000, 10, 500, 5, { sigma: 0.05, magnification: 3 });
		const span = (i: number): number => (warp.mapX[i + 1] ?? 0) - (warp.mapX[i] ?? 0);
		expect(span(499) / span(0)).toBeGreaterThan(2.9);
		expect(span(499) / span(0)).toBeLessThanOrEqual(3);
	});

	it("#given magnification 1 #when warping #then every point stays where it was", () => {
		const warp = createFoveatedWarp(64, 48, 10, 10, { magnification: 1 });
		for (let i = 0; i <= 64; i++) closeTo(warp.mapX[i] ?? Number.NaN, i);
		const moved = warp.warpPoint(12.5, 40.25);
		closeTo(moved.x, 12.5);
		closeTo(moved.y, 40.25);
	});

	it("#given points off the image #when warping or unwarping #then they clamp to its edges", () => {
		const warp = createFoveatedWarp(100, 80, 50, 40);
		expect(warp.warpPoint(-5, 500)).toEqual({ x: 0, y: 80 });
		expect(warp.unwarpPoint(1000, -1)).toEqual({ x: 100, y: 0 });
	});

	it("#given a focus off the image #when creating a warp #then the focus clamps onto it", () => {
		expect(createFoveatedWarp(100, 80, -20, 900).focus).toEqual({ x: 0, y: 80 });
	});

	it.each([
		["zero width", () => createFoveatedWarp(0, 10, 0, 0)],
		["fractional height", () => createFoveatedWarp(10, 2.5, 0, 0)],
		["magnification below 1", () => createFoveatedWarp(10, 10, 5, 5, { magnification: 0.5 })],
		["zero sigma", () => createFoveatedWarp(10, 10, 5, 5, { sigma: 0 })],
		["NaN focus", () => createFoveatedWarp(10, 10, Number.NaN, 5)],
	])("#given %s #when creating a warp #then it throws a RangeError", (_name, create) => {
		expect(create).toThrow(RangeError);
	});

	interface WarpCase {
		readonly width: number;
		readonly height: number;
		readonly focusX: number;
		readonly focusY: number;
		readonly sigma: number;
		readonly magnification: number;
		readonly fx: number;
		readonly fy: number;
	}
	const warpCase: Gen<WarpCase> = (random) => {
		const width = random.pick([1, 2, random.int(1, 50), random.int(1, 2000)]);
		const height = random.pick([1, 2, random.int(1, 50), random.int(1, 2000)]);
		return {
			width,
			height,
			focusX: random.next() * width,
			focusY: random.next() * height,
			sigma: random.pick([0.01, 0.12, 0.5, 2]),
			magnification: random.pick([1, 1.5, 3, 8, 20]),
			fx: random.next(),
			fy: random.next(),
		};
	};

	it("#given any warp #when a point is warped and unwarped #then it returns to itself, both ways", () => {
		forAll(warpCase, ({ width, height, focusX, focusY, sigma, magnification, fx, fy }) => {
			const warp = createFoveatedWarp(width, height, focusX, focusY, { sigma, magnification });
			const point = { x: fx * width, y: fy * height };
			const there = warp.warpPoint(point.x, point.y);
			const back = warp.unwarpPoint(there.x, there.y);
			expect(Math.abs(back.x - point.x)).toBeLessThanOrEqual(1e-7 * Math.max(1, width));
			expect(Math.abs(back.y - point.y)).toBeLessThanOrEqual(1e-7 * Math.max(1, height));
			const source = warp.unwarpPoint(point.x, point.y);
			const again = warp.warpPoint(source.x, source.y);
			expect(Math.abs(again.x - point.x)).toBeLessThanOrEqual(1e-7 * Math.max(1, width));
			expect(Math.abs(again.y - point.y)).toBeLessThanOrEqual(1e-7 * Math.max(1, height));
		});
	});

	it("#given any warp #when reading its maps #then both run strictly upward and end at the image size", () => {
		forAll(warpCase, ({ width, height, focusX, focusY, sigma, magnification }) => {
			const warp = createFoveatedWarp(width, height, focusX, focusY, { sigma, magnification });
			for (const [map, length] of [
				[warp.mapX, width],
				[warp.mapY, height],
			] as const) {
				expect(map[0]).toBe(0);
				expect(map[length]).toBe(length);
				for (let i = 1; i <= length; i++) expect(map[i] ?? 0).toBeGreaterThan(map[i - 1] ?? 0);
			}
		});
	});
});

describe("warpRgbaBuffer", () => {
	it("#given magnification 1 #when warping pixels #then the image is unchanged", () => {
		const image = coordinateImage(40, 30);
		const warp = createFoveatedWarp(40, 30, 20, 15, { magnification: 1 });
		expect(warpRgbaBuffer(image, 40, 30, warp)).toEqual(image);
	});

	it("#given a magnifying warp #when warping pixels #then source order is kept and the focus takes more pixels than the edge", () => {
		const [width, height] = [120, 90];
		const warp = createFoveatedWarp(width, height, 60, 45, { sigma: 0.1, magnification: 4 });
		const output = warpRgbaBuffer(coordinateImage(width, height), width, height, warp);
		const columnsOfRow = Array.from({ length: width }, (_, x) => output[(10 * width + x) * 4] ?? -1);
		for (let x = 1; x < width; x++) expect(columnsOfRow[x] ?? 0).toBeGreaterThanOrEqual(columnsOfRow[x - 1] ?? 0);
		const copies = (column: number): number => columnsOfRow.filter((source) => source === column).length;
		expect(copies(60)).toBeGreaterThan(1);
		expect(copies(60)).toBeGreaterThan(copies(2));
		for (let pixel = 0; pixel < width * height; pixel++) {
			const [x, y] = [output[pixel * 4] ?? -1, output[pixel * 4 + 1] ?? -1];
			expect(x).toBeLessThan(width);
			expect(y).toBeLessThan(height);
			expect(output[pixel * 4 + 2]).toBe(7);
			expect(output[pixel * 4 + 3]).toBe(255);
		}
	});

	it("#given a click on the warped image #when it is unwarped #then the source pixel there is the one shown", () => {
		const [width, height] = [100, 100];
		const warp = createFoveatedWarp(width, height, 30, 70, { magnification: 5 });
		const output = warpRgbaBuffer(coordinateImage(width, height), width, height, warp);
		for (const [cx, cy] of [
			[30, 70],
			[5, 95],
			[64, 12],
		] as const) {
			const source = warp.unwarpPoint(cx + 0.5, cy + 0.5);
			expect(output[(cy * width + cx) * 4]).toBe(Math.floor(source.x));
			expect(output[(cy * width + cx) * 4 + 1]).toBe(Math.floor(source.y));
		}
	});

	it("#given a buffer of the wrong length or a warp for another size #when warping #then it throws a RangeError", () => {
		const warp = createFoveatedWarp(4, 4, 2, 2);
		expect(() => warpRgbaBuffer(new Uint8ClampedArray(4 * 4 * 3), 4, 4, warp)).toThrow(RangeError);
		expect(() => warpRgbaBuffer(new Uint8ClampedArray(5 * 4 * 4), 5, 4, warp)).toThrow(RangeError);
	});
});

describe("intersectGridCell", () => {
	const column = { x: 200, y: 10, width: 80, height: 20 };
	const row = { x: 10, y: 100, width: 60, height: 24 };

	it("#given a column and a row header #when intersecting #then the cell is the column's x span over the row's y span", () => {
		expect(intersectGridCell(column, row)).toEqual({
			x: 240,
			y: 112,
			box: { x: 200, y: 100, width: 80, height: 24 },
			diagnostics: [],
			fallback: false,
		});
	});

	it("#given a column header wider than the table #when intersecting #then the cell is clipped to the table", () => {
		const cell = intersectGridCell(column, row, { x: 0, y: 0, width: 250, height: 400 });
		expect(cell.box).toEqual({ x: 200, y: 100, width: 50, height: 24 });
		expect(cell.diagnostics).toEqual(["column-clipped-to-table"]);
		expect(cell.fallback).toBe(false);
	});

	it("#given a row header beyond the table #when intersecting #then the row falls back to the table's height", () => {
		const cell = intersectGridCell(column, { ...row, y: 900 }, { x: 0, y: 0, width: 400, height: 300 });
		expect(cell.box).toEqual({ x: 200, y: 0, width: 80, height: 300 });
		expect(cell.diagnostics).toEqual(["row-outside-table"]);
		expect(cell.fallback).toBe(true);
	});

	it("#given swapped headers #when intersecting #then it says the column header is below the row header", () => {
		expect(intersectGridCell(row, column).diagnostics).toEqual(["column-header-below-row-header"]);
	});

	it.each([
		["an empty column header", { ...column, width: 0 }, row, undefined],
		["a NaN row header", column, { ...row, y: Number.NaN }, undefined],
		["an empty table", column, row, { x: 0, y: 0, width: 10, height: 0 }],
	])("#given %s #when intersecting #then it throws a RangeError", (_name, columnBox, rowBox, table) => {
		expect(() => intersectGridCell(columnBox, rowBox, table)).toThrow(RangeError);
	});

	it("#given headers inside the table #when intersecting #then the centre lies in both header spans and the table", () => {
		const cellCase: Gen<{ table: Rect; column: Rect; row: Rect }> = (random) => {
			const table = {
				x: random.int(-500, 500),
				y: random.int(-500, 500),
				width: random.int(20, 900),
				height: random.int(20, 900),
			};
			const columnX = table.x + random.int(0, table.width - 1);
			const rowY = table.y + random.int(1, table.height - 1);
			return {
				table,
				column: { x: columnX, y: table.y, width: random.int(1, table.x + table.width - columnX), height: 1 },
				row: { x: table.x, y: rowY, width: 10, height: random.int(1, table.y + table.height - rowY) },
			};
		};
		forAll(cellCase, ({ table, column: columnBox, row: rowBox }) => {
			const cell = intersectGridCell(columnBox, rowBox, table);
			expect(cell.fallback).toBe(false);
			expect(cell.diagnostics).toEqual([]);
			expect(cell.x).toBeGreaterThanOrEqual(columnBox.x);
			expect(cell.x).toBeLessThanOrEqual(columnBox.x + columnBox.width);
			expect(cell.y).toBeGreaterThanOrEqual(rowBox.y);
			expect(cell.y).toBeLessThanOrEqual(rowBox.y + rowBox.height);
			expect(cell.x).toBeLessThanOrEqual(table.x + table.width);
			expect(cell.y).toBeLessThanOrEqual(table.y + table.height);
		});
	});
});

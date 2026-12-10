import type { Point, Rect } from "../types/index.js";
import { assertFrameSize, assertRgbaFrame } from "./visual-diff.js";
import type { RgbaPixels } from "./visual-diff.js";

function assertRect(name: string, rect: Rect, minimumSize: "positive" | "non-negative"): void {
	const sizes = [rect.width, rect.height];
	const sized = minimumSize === "positive" ? sizes.every((size) => size > 0) : sizes.every((size) => size >= 0);
	if (![rect.x, rect.y, ...sizes].every(Number.isFinite) || !sized) {
		throw new RangeError(`${name} must be finite with a ${minimumSize} size, got ${JSON.stringify(rect)}`);
	}
}

/** A crop of a Retina capture that a model looks at closely, and the map back to screen points. */
export interface ZoomRegion {
	/** Integer pixel box inside the capture of `screenBounds`. */
	readonly crop: Rect;
	/** The captured area, in global logical screen points. */
	readonly screenBounds: Rect;
	/** Capture pixels per screen point (2 on Retina). */
	readonly scaleFactor: number;
	/** The target was moved or shrunk to fit inside the screen. */
	readonly clamped: boolean;
}

/** One axis of the crop: covers every pixel the target touches, then slides and shrinks it into `[0, extent)`. */
function cropSpan(start: number, length: number, extent: number) {
	const first = Math.floor(start);
	const wanted = Math.max(1, Math.ceil(start + length) - first);
	const fitted = Math.min(wanted, extent);
	return {
		start: Math.min(Math.max(first, 0), extent - fitted),
		length: fitted,
		clamped: first < 0 || first + wanted > extent,
	};
}

/**
 * The pixel box to crop from a capture of `screenBounds` so that it covers `targetRegion` (both in screen points). A
 * target partly or wholly off the screen is slid onto it, and one larger than the screen shrinks to the screen.
 */
export function computeZoomRegion(screenBounds: Rect, targetRegion: Rect, scaleFactor = 1): ZoomRegion {
	assertRect("screenBounds", screenBounds, "positive");
	assertRect("targetRegion", targetRegion, "non-negative");
	if (!(Number.isFinite(scaleFactor) && scaleFactor > 0)) {
		throw new RangeError(`scaleFactor must be positive, got ${scaleFactor}`);
	}
	const captureWidth = Math.max(1, Math.round(screenBounds.width * scaleFactor));
	const captureHeight = Math.max(1, Math.round(screenBounds.height * scaleFactor));
	const x = cropSpan((targetRegion.x - screenBounds.x) * scaleFactor, targetRegion.width * scaleFactor, captureWidth);
	const y = cropSpan(
		(targetRegion.y - screenBounds.y) * scaleFactor,
		targetRegion.height * scaleFactor,
		captureHeight,
	);
	return {
		crop: { x: x.start, y: y.start, width: x.length, height: y.length },
		screenBounds,
		scaleFactor,
		clamped: x.clamped || y.clamped,
	};
}

/** A pixel of the cropped image, mapped back to the global screen point it shows. */
export function zoomPointToScreen(point: Point, region: ZoomRegion): Point {
	return {
		x: region.screenBounds.x + (region.crop.x + point.x) / region.scaleFactor,
		y: region.screenBounds.y + (region.crop.y + point.y) / region.scaleFactor,
	};
}

/** A global screen point, as a pixel of the cropped image: the inverse of {@link zoomPointToScreen}. */
export function screenPointToZoom(point: Point, region: ZoomRegion): Point {
	return {
		x: (point.x - region.screenBounds.x) * region.scaleFactor - region.crop.x,
		y: (point.y - region.screenBounds.y) * region.scaleFactor - region.crop.y,
	};
}

export interface FoveatedWarpOptions {
	/** Width of the magnified band: the Gaussian's standard deviation as a fraction of the axis length. Default 0.12. */
	readonly sigma?: number;
	/** How many output pixels a source pixel at the focus gets, relative to one in the far periphery. Default 3. */
	readonly magnification?: number;
}

/**
 * A separable fisheye that keeps the image size: pixels near the focus take more output pixels, far ones fewer. Every
 * point maps one to one, so a click on the warped image is unwarped to the exact source point.
 */
export interface FoveatedWarp {
	readonly width: number;
	readonly height: number;
	readonly focus: Point;
	/** `mapX[i]` is where the left edge of source column `i` lands; strictly increasing, from 0 to `width`. */
	readonly mapX: Float64Array;
	/** `mapY[j]` is where the top edge of source row `j` lands; strictly increasing, from 0 to `height`. */
	readonly mapY: Float64Array;
	warpPoint(x: number, y: number): Point;
	unwarpPoint(warpedX: number, warpedY: number): Point;
}

/** Cumulative 1D Gaussian-bump density over `length` pixels, scaled so the last edge lands at `length`. */
function densityMap(length: number, focus: number, sigma: number, magnification: number): Float64Array {
	const map = new Float64Array(length + 1);
	const spread = 2 * (sigma * length) ** 2;
	let total = 0;
	for (let i = 0; i < length; i++) {
		const offset = i + 0.5 - focus;
		total += 1 + (magnification - 1) * Math.exp(-(offset * offset) / spread);
		map[i + 1] = total;
	}
	for (let i = 1; i < length; i++) map[i] = ((map[i] ?? 0) * length) / total;
	map[length] = length;
	return map;
}

function clampTo(value: number, max: number): number {
	return Math.min(Math.max(value, 0), max);
}

/** Piecewise-linear forward map of a source coordinate through `map`. */
function forward(map: Float64Array, source: number): number {
	const length = map.length - 1;
	const at = clampTo(source, length);
	const cell = Math.min(Math.floor(at), length - 1);
	const left = map[cell] ?? 0;
	return left + (at - cell) * ((map[cell + 1] ?? left) - left);
}

/** Exact inverse of {@link forward}: binary search for the source cell, then invert its linear piece. */
function inverse(map: Float64Array, warped: number): number {
	const length = map.length - 1;
	const at = clampTo(warped, length);
	let low = 0;
	let high = length - 1;
	while (low < high) {
		const middle = (low + high + 1) >> 1;
		if ((map[middle] ?? 0) <= at) low = middle;
		else high = middle - 1;
	}
	const left = map[low] ?? 0;
	return low + (at - left) / ((map[low + 1] ?? left + 1) - left);
}

/** FoveaFocus: a warp of a `width` x `height` image that magnifies around (`focusX`, `focusY`). */
export function createFoveatedWarp(
	width: number,
	height: number,
	focusX: number,
	focusY: number,
	options: FoveatedWarpOptions = {},
): FoveatedWarp {
	assertFrameSize(width, height);
	const sigma = options.sigma ?? 0.12;
	const magnification = options.magnification ?? 3;
	if (!(Number.isFinite(sigma) && sigma > 0)) throw new RangeError(`sigma must be positive, got ${sigma}`);
	if (!(Number.isFinite(magnification) && magnification >= 1)) {
		throw new RangeError(`magnification must be at least 1, got ${magnification}`);
	}
	if (!Number.isFinite(focusX) || !Number.isFinite(focusY)) {
		throw new RangeError(`focus must be finite, got (${focusX}, ${focusY})`);
	}
	const focus = { x: clampTo(focusX, width), y: clampTo(focusY, height) };
	const mapX = densityMap(width, focus.x, sigma, magnification);
	const mapY = densityMap(height, focus.y, sigma, magnification);
	return {
		width,
		height,
		focus,
		mapX,
		mapY,
		warpPoint: (x, y) => ({ x: forward(mapX, x), y: forward(mapY, y) }),
		unwarpPoint: (warpedX, warpedY) => ({ x: inverse(mapX, warpedX), y: inverse(mapY, warpedY) }),
	};
}

/** For each output pixel along one axis, the source pixel its centre unwarps into. */
function sourceIndices(map: Float64Array): Int32Array {
	const length = map.length - 1;
	const indices = new Int32Array(length);
	for (let i = 0; i < length; i++) indices[i] = Math.min(length - 1, Math.floor(inverse(map, i + 0.5)));
	return indices;
}

/** The warped image: each output pixel copies the source pixel its centre unwarps into (nearest, no blending). */
export function warpRgbaBuffer(rgba: RgbaPixels, width: number, height: number, warp: FoveatedWarp): Uint8ClampedArray {
	assertRgbaFrame(rgba, width, height);
	if (warp.width !== width || warp.height !== height) {
		throw new RangeError(`warp is for ${warp.width}x${warp.height}, frame is ${width}x${height}`);
	}
	const columns = sourceIndices(warp.mapX);
	const rows = sourceIndices(warp.mapY);
	const output = new Uint8ClampedArray(rgba.length);
	for (let y = 0; y < height; y++) {
		const sourceRow = (rows[y] ?? 0) * width;
		for (let x = 0; x < width; x++) {
			const from = (sourceRow + (columns[x] ?? 0)) * 4;
			output.set(rgba.subarray(from, from + 4), (y * width + x) * 4);
		}
	}
	return output;
}

/** Why a grid cell is less certain than two clean headers make it. */
export type GridCellDiagnostic =
	| "column-clipped-to-table"
	| "row-clipped-to-table"
	| "column-outside-table"
	| "row-outside-table"
	| "column-header-below-row-header";

export interface GridCell {
	/** The cell's centre, where a click goes. */
	readonly x: number;
	readonly y: number;
	readonly box: Rect;
	readonly diagnostics: readonly GridCellDiagnostic[];
	/** A header missed the table, so the cell spans the whole table on that axis and its centre is a guess there. */
	readonly fallback: boolean;
}

type SpanFit = "inside" | "clipped" | "outside";

interface Span {
	readonly start: number;
	readonly length: number;
}

function fitSpan(header: Span, table: Span | undefined): { readonly span: Span; readonly fit: SpanFit } {
	if (table === undefined) return { span: header, fit: "inside" };
	const start = Math.max(header.start, table.start);
	const end = Math.min(header.start + header.length, table.start + table.length);
	if (end <= start) return { span: table, fit: "outside" };
	if (start === header.start && end === header.start + header.length) return { span: header, fit: "inside" };
	return { span: { start, length: end - start }, fit: "clipped" };
}

function diagnose(axis: "column" | "row", fit: SpanFit): GridCellDiagnostic | undefined {
	switch (fit) {
		case "inside":
			return undefined;
		case "clipped":
			return `${axis}-clipped-to-table`;
		case "outside":
			return `${axis}-outside-table`;
		default: {
			const unreachable: never = fit;
			return unreachable;
		}
	}
}

/**
 * Compositional structure grounding: a table cell is where its column header's x span meets its row header's y span.
 * With `tableBounds`, each span is clipped to the table, and a header that misses the table falls back to its span.
 */
export function intersectGridCell(columnHeaderBox: Rect, rowHeaderBox: Rect, tableBounds?: Rect): GridCell {
	assertRect("columnHeaderBox", columnHeaderBox, "positive");
	assertRect("rowHeaderBox", rowHeaderBox, "positive");
	if (tableBounds !== undefined) assertRect("tableBounds", tableBounds, "positive");
	const column = fitSpan(
		{ start: columnHeaderBox.x, length: columnHeaderBox.width },
		tableBounds && { start: tableBounds.x, length: tableBounds.width },
	);
	const row = fitSpan(
		{ start: rowHeaderBox.y, length: rowHeaderBox.height },
		tableBounds && { start: tableBounds.y, length: tableBounds.height },
	);
	const diagnostics: GridCellDiagnostic[] = [];
	for (const found of [diagnose("column", column.fit), diagnose("row", row.fit)]) {
		if (found !== undefined) diagnostics.push(found);
	}
	if (columnHeaderBox.y + columnHeaderBox.height / 2 > rowHeaderBox.y + rowHeaderBox.height / 2) {
		diagnostics.push("column-header-below-row-header");
	}
	const box = { x: column.span.start, y: row.span.start, width: column.span.length, height: row.span.length };
	return {
		x: box.x + box.width / 2,
		y: box.y + box.height / 2,
		box,
		diagnostics,
		fallback: column.fit === "outside" || row.fit === "outside",
	};
}

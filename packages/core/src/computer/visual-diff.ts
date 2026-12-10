import type { Rect } from "../types/index.js";

/** RGBA pixels, four bytes per pixel, rows top to bottom: a decoded screenshot. */
export type RgbaPixels = Uint8Array | Uint8ClampedArray;

export function assertFrameSize(width: number, height: number): void {
	if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) {
		throw new RangeError(`frame size must be positive integers, got ${width}x${height}`);
	}
}

/** Throws a RangeError unless `rgba` holds exactly `width` x `height` RGBA pixels. */
export function assertRgbaFrame(rgba: RgbaPixels, width: number, height: number): void {
	assertFrameSize(width, height);
	if (rgba.length !== width * height * 4) {
		throw new RangeError(`a ${width}x${height} RGBA frame has ${width * height * 4} bytes, got ${rgba.length}`);
	}
}

/** Rec. 601 luma of the pixel whose red byte is at `offset`; alpha is ignored. */
function luma(rgba: RgbaPixels, offset: number): number {
	return 0.299 * (rgba[offset] ?? 0) + 0.587 * (rgba[offset + 1] ?? 0) + 0.114 * (rgba[offset + 2] ?? 0);
}

/** One area that changed between two frames, in frame pixels. Regions are indexed top to bottom, then left to right. */
export interface DiffRegion {
	readonly index: number;
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
	readonly changedPixels: number;
}

export interface VisualDiff {
	/** Changed pixels left after noise removal, over all pixels of the frame. */
	readonly changedRatio: number;
	readonly totalChangedPixels: number;
	readonly regions: readonly DiffRegion[];
	/** Nothing but OS noise moved: the screen has settled. */
	readonly quiescent: boolean;
}

export interface VisualDiffOptions {
	/** A pixel changed when its luma moved by at least this much (0-255). Default 16. */
	readonly lumaThreshold?: number;
	/** ...or when one colour channel moved by at least this much (0-255): a hue change at equal luma. Default 48. */
	readonly channelThreshold?: number;
	/** Pixel rectangles whose changes are OS noise, such as {@link menuBarClockMask}. */
	readonly noiseMasks?: readonly Rect[];
	/** A region narrower or shorter than this many pixels is a blinking caret or antialiasing, and dropped. Default 6. */
	readonly minRegionExtent?: number;
	/** Changed pixels this close always join one region; ones more than twice this apart never do. Default 8. */
	readonly mergeDistance?: number;
	/** The frames are quiescent when at most this fraction of pixels changed after noise removal. Default 0. */
	readonly quiescentRatio?: number;
}

/** Where the macOS menu-bar clock is drawn on a full-screen capture `frameWidth` pixels wide. */
export function menuBarClockMask(frameWidth: number, scaleFactor: number): Rect {
	// The clock and the status items beside it, under the notch-height menu bar (37 pt) as well as the 24 pt one.
	const width = Math.min(frameWidth, Math.ceil(220 * scaleFactor));
	return { x: frameWidth - width, y: 0, width, height: Math.ceil(40 * scaleFactor) };
}

function noiseMask(masks: readonly Rect[], width: number, height: number): Uint8Array | undefined {
	if (masks.length === 0) return undefined;
	const mask = new Uint8Array(width * height);
	for (const rect of masks) {
		const x0 = Math.max(0, Math.floor(rect.x));
		const y0 = Math.max(0, Math.floor(rect.y));
		const x1 = Math.min(width, Math.ceil(rect.x + rect.width));
		const y1 = Math.min(height, Math.ceil(rect.y + rect.height));
		for (let y = y0; y < y1; y++) mask.fill(1, y * width + x0, y * width + Math.max(x0, x1));
	}
	return mask;
}

/** Changed-pixel count and exact bounding box of every tile of the merge grid. */
interface TileGrid {
	readonly columns: number;
	readonly rows: number;
	readonly count: Int32Array;
	/** Per tile: minX, minY, maxX, maxY. */
	readonly box: Int32Array;
}

interface FramePair {
	readonly before: RgbaPixels;
	readonly after: RgbaPixels;
	readonly width: number;
	readonly height: number;
}

function changedTiles({ before, after, width, height }: FramePair, options: VisualDiffOptions): TileGrid {
	const lumaThreshold = options.lumaThreshold ?? 16;
	const channelThreshold = options.channelThreshold ?? 48;
	const tile = Math.max(1, Math.floor(options.mergeDistance ?? 8));
	const mask = noiseMask(options.noiseMasks ?? [], width, height);
	const columns = Math.ceil(width / tile);
	const rows = Math.ceil(height / tile);
	const grid: TileGrid = {
		columns,
		rows,
		count: new Int32Array(columns * rows),
		box: new Int32Array(columns * rows * 4),
	};
	for (let y = 0; y < height; y++) {
		for (let x = 0; x < width; x++) {
			const pixel = y * width + x;
			if (mask !== undefined && mask[pixel] === 1) continue;
			const offset = pixel * 4;
			const channel = Math.max(
				Math.abs((before[offset] ?? 0) - (after[offset] ?? 0)),
				Math.abs((before[offset + 1] ?? 0) - (after[offset + 1] ?? 0)),
				Math.abs((before[offset + 2] ?? 0) - (after[offset + 2] ?? 0)),
			);
			if (channel < channelThreshold && Math.abs(luma(before, offset) - luma(after, offset)) < lumaThreshold)
				continue;
			const cell = Math.floor(y / tile) * columns + Math.floor(x / tile);
			const at = cell * 4;
			const seen = grid.count[cell] ?? 0;
			grid.count[cell] = seen + 1;
			grid.box[at] = seen === 0 ? x : Math.min(grid.box[at] ?? x, x);
			grid.box[at + 1] = seen === 0 ? y : Math.min(grid.box[at + 1] ?? y, y);
			grid.box[at + 2] = Math.max(grid.box[at + 2] ?? x, x);
			grid.box[at + 3] = Math.max(grid.box[at + 3] ?? y, y);
		}
	}
	return grid;
}

/** Joins 8-connected changed tiles into regions with the exact bounding box of their changed pixels. */
function tileRegions(grid: TileGrid): Omit<DiffRegion, "index">[] {
	const visited = new Uint8Array(grid.count.length);
	const queue = new Int32Array(grid.count.length);
	const regions: Omit<DiffRegion, "index">[] = [];
	for (let start = 0; start < grid.count.length; start++) {
		if (visited[start] === 1 || (grid.count[start] ?? 0) === 0) continue;
		visited[start] = 1;
		queue[0] = start;
		let head = 0;
		let tail = 1;
		let [minX, minY, maxX, maxY, pixels] = [Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY, -1, -1, 0];
		while (head < tail) {
			const cell = queue[head++] ?? 0;
			const at = cell * 4;
			pixels += grid.count[cell] ?? 0;
			minX = Math.min(minX, grid.box[at] ?? minX);
			minY = Math.min(minY, grid.box[at + 1] ?? minY);
			maxX = Math.max(maxX, grid.box[at + 2] ?? maxX);
			maxY = Math.max(maxY, grid.box[at + 3] ?? maxY);
			const column = cell % grid.columns;
			const row = (cell - column) / grid.columns;
			for (let dy = -1; dy <= 1; dy++) {
				for (let dx = -1; dx <= 1; dx++) {
					const c = column + dx;
					const r = row + dy;
					if (c < 0 || r < 0 || c >= grid.columns || r >= grid.rows) continue;
					const next = r * grid.columns + c;
					if (visited[next] === 1 || (grid.count[next] ?? 0) === 0) continue;
					visited[next] = 1;
					queue[tail++] = next;
				}
			}
		}
		regions.push({ x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1, changedPixels: pixels });
	}
	return regions;
}

/**
 * Evidence-first comparison of the frames before and after an action: what changed on screen, with the menu-bar clock
 * (or any other mask) and caret-sized blinks removed, regardless of what the action meant to do. Run at 10 Hz on
 * successive frames, `quiescent` says when the screen has settled.
 */
export function computeVisualDiff(
	beforeRgba: RgbaPixels,
	afterRgba: RgbaPixels,
	width: number,
	height: number,
	options: VisualDiffOptions = {},
): VisualDiff {
	assertRgbaFrame(beforeRgba, width, height);
	assertRgbaFrame(afterRgba, width, height);
	const minExtent = options.minRegionExtent ?? 6;
	const regions = tileRegions(changedTiles({ before: beforeRgba, after: afterRgba, width, height }, options))
		.filter((region) => region.width >= minExtent && region.height >= minExtent)
		.sort((a, b) => a.y - b.y || a.x - b.x)
		.map((region, index): DiffRegion => ({ index, ...region }));
	const totalChangedPixels = regions.reduce((sum, region) => sum + region.changedPixels, 0);
	const changedRatio = totalChangedPixels / (width * height);
	return { changedRatio, totalChangedPixels, regions, quiescent: changedRatio <= (options.quiescentRatio ?? 0) };
}

// SSIM stabilisers for 8-bit luma (Wang et al. 2004: K1 = 0.01, K2 = 0.03, L = 255).
const SSIM_C1 = (0.01 * 255) ** 2;
const SSIM_C2 = (0.03 * 255) ** 2;

/**
 * Structural similarity in [0, 1] of the luma patch around a click point in two frames: 1 when the target still looks
 * the same, low when something else moved under the pointer between observation and click.
 */
export function computeLocalPatchSsim(
	beforeRgba: RgbaPixels,
	afterRgba: RgbaPixels,
	width: number,
	height: number,
	centerX: number,
	centerY: number,
	patchRadius = 8,
): number {
	assertRgbaFrame(beforeRgba, width, height);
	assertRgbaFrame(afterRgba, width, height);
	if (!Number.isInteger(patchRadius) || patchRadius < 1) {
		throw new RangeError(`patchRadius must be a positive integer, got ${patchRadius}`);
	}
	if (!(centerX >= 0 && centerX < width && centerY >= 0 && centerY < height)) {
		throw new RangeError(`patch centre (${centerX}, ${centerY}) is outside the ${width}x${height} frame`);
	}
	const cx = Math.floor(centerX);
	const cy = Math.floor(centerY);
	const x0 = Math.max(0, cx - patchRadius);
	const x1 = Math.min(width - 1, cx + patchRadius);
	const y0 = Math.max(0, cy - patchRadius);
	const y1 = Math.min(height - 1, cy + patchRadius);
	let [sumA, sumB, sumAA, sumBB, sumAB] = [0, 0, 0, 0, 0];
	for (let y = y0; y <= y1; y++) {
		for (let x = x0; x <= x1; x++) {
			const offset = (y * width + x) * 4;
			const a = luma(beforeRgba, offset);
			const b = luma(afterRgba, offset);
			sumA += a;
			sumB += b;
			sumAA += a * a;
			sumBB += b * b;
			sumAB += a * b;
		}
	}
	const n = (x1 - x0 + 1) * (y1 - y0 + 1);
	const meanA = sumA / n;
	const meanB = sumB / n;
	const varianceA = sumAA / n - meanA * meanA;
	const varianceB = sumBB / n - meanB * meanB;
	const covariance = sumAB / n - meanA * meanB;
	const ssim =
		((2 * meanA * meanB + SSIM_C1) * (2 * covariance + SSIM_C2)) /
		((meanA * meanA + meanB * meanB + SSIM_C1) * (varianceA + varianceB + SSIM_C2));
	return Math.min(1, Math.max(0, ssim));
}

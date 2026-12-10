import { describe, expect, it } from "bun:test";
import { forAll } from "@opencua/test-support";
import type { Gen } from "@opencua/test-support";

import type { Rect } from "../types/index.js";
import { computeLocalPatchSsim, computeVisualDiff, menuBarClockMask } from "./visual-diff.js";

const WIDTH = 120;
const HEIGHT = 80;

function solid(width: number, height: number, rgb: readonly [number, number, number]): Uint8ClampedArray {
	const rgba = new Uint8ClampedArray(width * height * 4);
	for (let pixel = 0; pixel < width * height; pixel++) rgba.set([...rgb, 255], pixel * 4);
	return rgba;
}

function paint(
	rgba: Uint8ClampedArray,
	width: number,
	rect: Rect,
	rgb: readonly [number, number, number],
): Uint8ClampedArray {
	const copy = new Uint8ClampedArray(rgba);
	for (let y = rect.y; y < rect.y + rect.height; y++) {
		for (let x = rect.x; x < rect.x + rect.width; x++) copy.set([...rgb, 255], (y * width + x) * 4);
	}
	return copy;
}

const GREY = [128, 128, 128] as const;
const WHITE = [255, 255, 255] as const;

describe("computeVisualDiff", () => {
	const before = solid(WIDTH, HEIGHT, GREY);

	it("#given identical frames #when diffing #then nothing changed and the screen is quiescent", () => {
		expect(computeVisualDiff(before, new Uint8ClampedArray(before), WIDTH, HEIGHT)).toEqual({
			changedRatio: 0,
			totalChangedPixels: 0,
			regions: [],
			quiescent: true,
		});
	});

	it("#given one block repainted #when diffing #then one region is its exact box", () => {
		const after = paint(before, WIDTH, { x: 30, y: 40, width: 20, height: 10 }, WHITE);
		expect(computeVisualDiff(before, after, WIDTH, HEIGHT)).toEqual({
			changedRatio: 200 / (WIDTH * HEIGHT),
			totalChangedPixels: 200,
			regions: [{ index: 0, x: 30, y: 40, width: 20, height: 10, changedPixels: 200 }],
			quiescent: false,
		});
	});

	it("#given a caret blink #when diffing #then the thin bar is dropped as noise", () => {
		const after = paint(before, WIDTH, { x: 60, y: 20, width: 2, height: 16 }, WHITE);
		const diff = computeVisualDiff(before, after, WIDTH, HEIGHT);
		expect(diff.regions).toEqual([]);
		expect(diff.quiescent).toBe(true);
	});

	it("#given the menu-bar clock ticked #when its mask is passed #then the change is ignored", () => {
		const after = paint(before, WIDTH, { x: 100, y: 2, width: 15, height: 10 }, WHITE);
		expect(computeVisualDiff(before, after, WIDTH, HEIGHT).quiescent).toBe(false);
		const masked = computeVisualDiff(before, after, WIDTH, HEIGHT, { noiseMasks: [menuBarClockMask(WIDTH, 0.5)] });
		expect(masked.regions).toEqual([]);
		expect(masked.quiescent).toBe(true);
	});

	it("#given two far blocks and two near ones #when diffing #then far ones are separate regions in reading order and near ones merge", () => {
		let after = paint(before, WIDTH, { x: 80, y: 50, width: 10, height: 10 }, WHITE);
		after = paint(after, WIDTH, { x: 5, y: 5, width: 10, height: 10 }, WHITE);
		after = paint(after, WIDTH, { x: 18, y: 5, width: 10, height: 10 }, WHITE);
		const { regions } = computeVisualDiff(before, after, WIDTH, HEIGHT);
		expect(regions).toEqual([
			{ index: 0, x: 5, y: 5, width: 23, height: 10, changedPixels: 200 },
			{ index: 1, x: 80, y: 50, width: 10, height: 10, changedPixels: 100 },
		]);
	});

	it("#given a hue change at equal luma #when diffing #then the channel delta still flags it", () => {
		const red = solid(WIDTH, HEIGHT, [255, 0, 0]);
		const green = paint(red, WIDTH, { x: 0, y: 0, width: 10, height: 10 }, [0, 130, 0]);
		expect(computeVisualDiff(red, green, WIDTH, HEIGHT).totalChangedPixels).toBe(100);
		expect(computeVisualDiff(red, green, WIDTH, HEIGHT, { channelThreshold: 256 }).totalChangedPixels).toBe(0);
	});

	it("#given a faint flicker below both thresholds #when diffing #then nothing changed", () => {
		const after = paint(before, WIDTH, { x: 0, y: 0, width: 50, height: 50 }, [133, 133, 133]);
		expect(computeVisualDiff(before, after, WIDTH, HEIGHT).totalChangedPixels).toBe(0);
	});

	it("#given a small change and a tolerant quiescence ratio #when diffing #then the screen counts as settled", () => {
		const after = paint(before, WIDTH, { x: 0, y: 0, width: 8, height: 8 }, WHITE);
		expect(computeVisualDiff(before, after, WIDTH, HEIGHT, { quiescentRatio: 0.01 }).quiescent).toBe(true);
	});

	it("#given frames of the wrong size #when diffing #then it throws a RangeError", () => {
		expect(() => computeVisualDiff(before, solid(10, 10, GREY), WIDTH, HEIGHT)).toThrow(RangeError);
		expect(() => computeVisualDiff(before, before, 0, HEIGHT)).toThrow(RangeError);
	});

	interface DiffCase {
		readonly width: number;
		readonly height: number;
		readonly blocks: readonly Rect[];
	}
	const diffCase: Gen<DiffCase> = (random, size) => {
		const width = random.int(8, 160);
		const height = random.int(8, 120);
		const block = (): Rect => {
			const w = random.int(1, Math.min(width, 30));
			const h = random.int(1, Math.min(height, 30));
			return { x: random.int(0, width - w), y: random.int(0, height - h), width: w, height: h };
		};
		return { width, height, blocks: Array.from({ length: random.int(0, Math.min(6, size)) }, block) };
	};

	it("#given random repainted blocks #when diffing #then counts add up, regions stay in frame in reading order, and every caret-proof block is covered", () => {
		forAll(diffCase, ({ width, height, blocks }) => {
			const start = solid(width, height, GREY);
			const end = blocks.reduce((frame, rect) => paint(frame, width, rect, WHITE), start);
			const diff = computeVisualDiff(start, end, width, height);
			expect(diff.totalChangedPixels).toBe(diff.regions.reduce((sum, region) => sum + region.changedPixels, 0));
			expect(diff.changedRatio).toBeGreaterThanOrEqual(0);
			expect(diff.changedRatio).toBeLessThanOrEqual(1);
			expect(diff.quiescent).toBe(diff.regions.length === 0);
			diff.regions.forEach((region, index) => {
				expect(region.index).toBe(index);
				expect(region.x + region.width).toBeLessThanOrEqual(width);
				expect(region.y + region.height).toBeLessThanOrEqual(height);
				expect(region.width).toBeGreaterThanOrEqual(6);
				expect(region.height).toBeGreaterThanOrEqual(6);
				const previous = diff.regions[index - 1];
				if (previous !== undefined)
					expect(previous.y < region.y || (previous.y === region.y && previous.x <= region.x)).toBe(true);
			});
			for (const rect of blocks.filter((block) => block.width >= 6 && block.height >= 6)) {
				const covering = diff.regions.some(
					(region) =>
						region.x <= rect.x &&
						region.y <= rect.y &&
						region.x + region.width >= rect.x + rect.width &&
						region.y + region.height >= rect.y + rect.height,
				);
				expect(covering).toBe(true);
			}
		});
	});
});

describe("menuBarClockMask", () => {
	it("#given a Retina full-screen capture #when masking the clock #then the mask hugs the top-right corner", () => {
		expect(menuBarClockMask(2880, 2)).toEqual({ x: 2440, y: 0, width: 440, height: 80 });
	});

	it("#given a capture narrower than the clock area #when masking #then the mask is the full width", () => {
		expect(menuBarClockMask(100, 2)).toEqual({ x: 0, y: 0, width: 100, height: 80 });
	});
});

describe("computeLocalPatchSsim", () => {
	const textured = (seed: number): Uint8ClampedArray => {
		const rgba = new Uint8ClampedArray(WIDTH * HEIGHT * 4);
		for (let pixel = 0; pixel < WIDTH * HEIGHT; pixel++) {
			const value = ((pixel * 37 + seed * 101) ^ (pixel >> 3)) & 0xff;
			rgba.set([value, value, value, 255], pixel * 4);
		}
		return rgba;
	};

	it("#given the same frame #when comparing the click patch #then similarity is 1", () => {
		const frame = textured(1);
		expect(computeLocalPatchSsim(frame, new Uint8ClampedArray(frame), WIDTH, HEIGHT, 60, 40)).toBe(1);
	});

	it("#given the patch inverted under the pointer #when comparing #then similarity is near 0", () => {
		const frame = textured(1);
		const inverted = frame.map((value, index) => (index % 4 === 3 ? value : 255 - value));
		expect(computeLocalPatchSsim(frame, inverted, WIDTH, HEIGHT, 60, 40)).toBeLessThan(0.05);
	});

	it("#given a slight brightness shift #when comparing #then similarity stays high", () => {
		const frame = textured(1);
		const brighter = frame.map((value, index) => (index % 4 === 3 ? value : Math.min(255, value + 4)));
		expect(computeLocalPatchSsim(frame, brighter, WIDTH, HEIGHT, 60, 40)).toBeGreaterThan(0.95);
	});

	it("#given a button that moved away from the click point #when comparing #then similarity drops below a fence", () => {
		const page = solid(WIDTH, HEIGHT, WHITE);
		const button = paint(page, WIDTH, { x: 50, y: 30, width: 20, height: 20 }, [20, 90, 200]);
		const moved = paint(page, WIDTH, { x: 90, y: 30, width: 20, height: 20 }, [20, 90, 200]);
		expect(computeLocalPatchSsim(button, moved, WIDTH, HEIGHT, 52, 32)).toBeLessThan(0.5);
	});

	it("#given a click in the corner #when comparing #then the patch is clipped to the frame", () => {
		const frame = textured(3);
		expect(computeLocalPatchSsim(frame, textured(4), WIDTH, HEIGHT, 0, 0, 4)).toBeGreaterThanOrEqual(0);
		expect(computeLocalPatchSsim(frame, frame, WIDTH, HEIGHT, WIDTH - 0.5, HEIGHT - 0.5, 4)).toBe(1);
	});

	it.each([
		["a centre left of the frame", -1, 10, 8],
		["a centre at the far edge", WIDTH, 10, 8],
		["a NaN centre", Number.NaN, 10, 8],
		["a zero radius", 10, 10, 0],
		["a fractional radius", 10, 10, 1.5],
	])("#given %s #when comparing #then it throws a RangeError", (_name, x, y, radius) => {
		const frame = textured(1);
		expect(() => computeLocalPatchSsim(frame, frame, WIDTH, HEIGHT, x, y, radius)).toThrow(RangeError);
	});

	it("#given any two frames and click point #when comparing #then similarity is in [0, 1], symmetric, and 1 against itself", () => {
		const ssimCase: Gen<{ a: number; b: number; x: number; y: number; radius: number }> = (random) => ({
			a: random.int(0, 50),
			b: random.int(0, 50),
			x: random.next() * WIDTH,
			y: random.next() * HEIGHT,
			radius: random.int(1, 20),
		});
		forAll(ssimCase, ({ a, b, x, y, radius }) => {
			const [first, second] = [textured(a), textured(b)];
			const forward = computeLocalPatchSsim(first, second, WIDTH, HEIGHT, x, y, radius);
			expect(forward).toBeGreaterThanOrEqual(0);
			expect(forward).toBeLessThanOrEqual(1);
			expect(Math.abs(forward - computeLocalPatchSsim(second, first, WIDTH, HEIGHT, x, y, radius))).toBeLessThan(
				1e-12,
			);
			expect(computeLocalPatchSsim(first, first, WIDTH, HEIGHT, x, y, radius)).toBe(1);
		});
	});
});

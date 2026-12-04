import { describe, expect, it } from "bun:test";

import { exhaustive, forAll, gen } from "@opencua/test-support";

import type { Point, Rect } from "../types/index.js";
import {
	type ScreenshotViewport,
	resolveWindowScreenshotSize,
	screenRectToScreenshot,
	screenshotPointToScreen,
} from "./viewport.js";

const CASES = 200;

describe("viewport properties", () => {
	it.failing(
		"#given any positive finite window size #when resolveWindowScreenshotSize runs #then both edges are integers of at least 1 (invariant inv-237)",
		() => {
			const edge = gen.oneOf(
				gen.float(0.01, 0.49),
				gen.float(0.5, 10),
				gen.float(1, 1e6),
				gen.pick([0.3, 1, 2560, 2561, 1e6]),
			);
			const run = forAll(
				gen.tuple(edge, edge),
				([width, height]) => {
					const size = resolveWindowScreenshotSize({ width, height });
					expect(Number.isInteger(size.width) && size.width >= 1).toBe(true);
					expect(Number.isInteger(size.height) && size.height >= 1).toBe(true);
				},
				{ cases: CASES },
			);
			expect(run.cases).toBe(CASES);
		},
	);

	it.failing(
		"#given any input point #when screenshotPointToScreen runs #then the result is finite and inside windowBounds (invariant inv-240)",
		() => {
			const coord = gen.oneOf(
				gen.float(-5000, 5000),
				gen.pick([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -1]),
			);
			const pointGen = gen.map(gen.tuple(coord, coord), ([x, y]): Point => ({ x, y }));
			const rectGen = gen.map(
				gen.tuple(gen.float(-3000, 3000), gen.float(-3000, 3000), gen.float(1, 3000), gen.float(1, 3000)),
				([x, y, width, height]): Rect => ({ x, y, width, height }),
			);
			const generator = gen.tuple(pointGen, rectGen, gen.int(1, 2560), gen.int(1, 2560));
			const run = forAll(
				generator,
				([point, windowBounds, screenshotWidth, screenshotHeight]) => {
					const viewport: ScreenshotViewport = { windowBounds, screenshotWidth, screenshotHeight };
					const result = screenshotPointToScreen(point, viewport);
					expect(Number.isFinite(result.x) && Number.isFinite(result.y)).toBe(true);
					expect(result.x >= windowBounds.x && result.x <= windowBounds.x + windowBounds.width).toBe(true);
					expect(result.y >= windowBounds.y && result.y <= windowBounds.y + windowBounds.height).toBe(true);
				},
				{ cases: CASES },
			);
			expect(run.cases).toBe(CASES);
		},
	);

	it.failing(
		"#given invalid screenshot dimensions #when screenRectToScreenshot runs #then it throws instead of returning non-finite fields (invariant inv-242)",
		() => {
			const dims = [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 100];
			const run = exhaustive<[number, number]>([dims, dims], (screenshotWidth, screenshotHeight) => {
				if (screenshotWidth === 100 && screenshotHeight === 100) return true;
				const viewport: ScreenshotViewport = {
					windowBounds: { x: 0, y: 0, width: 100, height: 100 },
					screenshotWidth,
					screenshotHeight,
				};
				expect(() => screenRectToScreenshot({ x: 10, y: 10, width: 20, height: 20 }, viewport)).toThrow();
				return true;
			});
			expect(run.cases).toBe(25);
		},
	);

	it.failing(
		"#given a positive window and positive maxLongEdge #when resolveWindowScreenshotSize runs #then the long edge never exceeds maxLongEdge (invariant inv-238)",
		() => {
			const generator = gen.tuple(
				gen.oneOf(gen.float(0.1, 1e5), gen.pick([10.5, 1, 2560.4])),
				gen.oneOf(gen.float(0.1, 1e5), gen.pick([1, 0.5])),
				gen.oneOf(gen.float(0.1, 5000), gen.pick([0.5, 10.5, 2560.4, 1])),
			);
			const run = forAll(
				generator,
				([width, height, maxLongEdge]) => {
					const size = resolveWindowScreenshotSize({ width, height }, maxLongEdge);
					expect(Math.max(size.width, size.height)).toBeLessThanOrEqual(maxLongEdge);
				},
				{ cases: CASES },
			);
			expect(run.cases).toBe(CASES);
		},
	);

	it("#given any positive finite window #when resolveWindowScreenshotSize runs #then each edge is within one pixel of the ideal aspect-preserving size (invariant inv-239)", () => {
		const generator = gen.oneOf(
			gen.tuple(gen.float(2561, 1e6), gen.float(0.01, 10)),
			gen.tuple(gen.float(0.01, 10), gen.float(2561, 1e6)),
			gen.tuple(gen.float(0.5, 1e6), gen.float(0.5, 1e6)),
		);
		const run = forAll(
			generator,
			([width, height]) => {
				const size = resolveWindowScreenshotSize({ width, height });
				const scale = Math.min(1, 2560 / Math.max(width, height));
				expect(Math.abs(size.width - width * scale)).toBeLessThanOrEqual(1);
				expect(Math.abs(size.height - height * scale)).toBeLessThanOrEqual(1);
			},
			{ cases: CASES },
		);
		expect(run.cases).toBe(CASES);
	});
});

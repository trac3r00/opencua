import { describe, expect, it } from "bun:test";
import { forAllAsync, gen } from "@opencua/test-support";
import type { Gen } from "@opencua/test-support";

import type { Point } from "../types/index.js";
import { resolveScreenPoint } from "./coordinate.js";
import type { ComputerInterface } from "./interface.js";
import { resolveWindowScreenshotSize } from "./viewport.js";
import type { ScreenshotViewport } from "./viewport.js";

interface Case {
	readonly viewport: ScreenshotViewport | undefined;
	readonly pid: number;
	readonly a: Point;
	readonly b: Point;
}

function fakeComputer(viewport: ScreenshotViewport | undefined): ComputerInterface {
	const fake = {
		getScreenshotViewport: async (_pid: number): Promise<ScreenshotViewport | undefined> => viewport,
	};
	return fake as unknown as ComputerInterface;
}

const coord: Gen<number> = gen.oneOf(
	gen.int(-5000, 5000),
	gen.pick([0, -1, 1, -100000, 100000, 0.5, 1280]),
	gen.float(-2000, 2000),
);

const caseGen: Gen<Case> = (random, size) => {
	const windowBounds = {
		x: random.int(-5000, 5000),
		y: random.int(-5000, 5000),
		width: random.pick([1, 2, 5000, random.int(1, 5000)]),
		height: random.pick([1, 2, 5000, random.int(1, 5000)]),
	};
	const derived = random.bool();
	const shot = derived
		? resolveWindowScreenshotSize({ width: windowBounds.width, height: windowBounds.height })
		: { width: random.int(1, 1280), height: random.int(1, 1280) };
	const viewport: ScreenshotViewport | undefined = random.bool(0.15)
		? undefined
		: { windowBounds, screenshotWidth: shot.width, screenshotHeight: shot.height };
	const inRange = (limit: number): number => random.int(0, limit);
	const point = (): Point =>
		random.bool(0.6) && viewport !== undefined
			? { x: inRange(viewport.screenshotWidth), y: inRange(viewport.screenshotHeight) }
			: { x: coord(random, size), y: coord(random, size) };
	return { viewport, pid: random.int(-1, 99999), a: point(), b: point() };
};

describe("resolveScreenPoint", () => {
	it("#given a window screenshot viewport or none #when resolving model points #then they land inside the window with corners mapped and monotonic order kept, or pass through unchanged (fix 51df21c)", async () => {
		const run = await forAllAsync(
			caseGen,
			async ({ viewport, pid, a, b }) => {
				const computer = fakeComputer(viewport);
				const ra = await resolveScreenPoint(computer, pid, a);
				const rb = await resolveScreenPoint(computer, pid, b);
				if (viewport === undefined) {
					expect(ra).toEqual(a);
					expect(rb).toEqual(b);
					return;
				}
				const w = viewport.windowBounds;
				for (const r of [ra, rb]) {
					expect(r.x).toBeGreaterThanOrEqual(w.x - 1);
					expect(r.x).toBeLessThanOrEqual(w.x + w.width + 1);
					expect(r.y).toBeGreaterThanOrEqual(w.y - 1);
					expect(r.y).toBeLessThanOrEqual(w.y + w.height + 1);
				}
				const tl = await resolveScreenPoint(computer, pid, { x: 0, y: 0 });
				const br = await resolveScreenPoint(computer, pid, {
					x: viewport.screenshotWidth,
					y: viewport.screenshotHeight,
				});
				expect(Math.abs(tl.x - w.x)).toBeLessThanOrEqual(1);
				expect(Math.abs(tl.y - w.y)).toBeLessThanOrEqual(1);
				expect(Math.abs(br.x - (w.x + w.width))).toBeLessThanOrEqual(1);
				expect(Math.abs(br.y - (w.y + w.height))).toBeLessThanOrEqual(1);
				if (a.x <= b.x) expect(ra.x).toBeLessThanOrEqual(rb.x);
				if (a.x >= b.x) expect(ra.x).toBeGreaterThanOrEqual(rb.x);
				if (a.y <= b.y) expect(ra.y).toBeLessThanOrEqual(rb.y);
				if (a.y >= b.y) expect(ra.y).toBeGreaterThanOrEqual(rb.y);
			},
			{ cases: 300 },
		);
		expect(run.cases).toBe(300);
	});
});

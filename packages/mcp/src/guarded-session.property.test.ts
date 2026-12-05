import { expect, it } from "bun:test";
import type { InputObservation } from "@opencua/core";
import { forAll, gen } from "@opencua/test-support";
import type { Gen } from "@opencua/test-support";
import { observedPointToScreen } from "./guarded-session.js";

interface Bounds {
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
}

interface PointCase {
	readonly w: number;
	readonly h: number;
	readonly bounds: Bounds;
	readonly px: number;
	readonly py: number;
}

function below(value: number): number {
	const view = new DataView(new ArrayBuffer(8));
	view.setFloat64(0, value);
	view.setBigUint64(0, view.getBigUint64(0) - 1n);
	return view.getFloat64(0);
}

function observation(w: number, h: number, bounds: Bounds): InputObservation {
	return {
		generation: 1,
		pid: 1,
		bundleId: "test.fixture",
		windowId: 1,
		windowBounds: bounds,
		screenshotViewport: { width: w, height: h, bounds },
		observedElementIds: new Set<number>(),
	};
}

const dimension: Gen<number> = gen.oneOf(gen.int(1, 4000), gen.float(1, 4000));

const general: Gen<PointCase> = (random, size) => {
	const w = dimension(random, size);
	const h = dimension(random, size);
	const bounds: Bounds = {
		x: random.int(-3000, 3000),
		y: random.int(-2000, 2000),
		width: 1 + random.next() * 2999,
		height: 1 + random.next() * 1999,
	};
	const edge = random.bool(0.4);
	return {
		w,
		h,
		bounds,
		px: edge ? below(w) : random.next() * below(w),
		py: edge ? below(h) : random.next() * below(h),
	};
};

const reproducer: Gen<PointCase> = gen.constant({
	w: 1,
	h: 1,
	bounds: { x: 1000, y: 0, width: 1, height: 1 },
	px: 0.9999999999999999,
	py: 0,
});

const cases: Gen<PointCase> = (random, size) => (random.bool(0.1) ? reproducer(random, size) : general(random, size));

it("#given an accepted viewport point #when observedPointToScreen maps it #then the screen point lies inside the half-open window rectangle (fix c13b0f4)", () => {
	const run = forAll(
		cases,
		(c) => {
			const screen = observedPointToScreen(observation(c.w, c.h, c.bounds), { x: c.px, y: c.py });
			expect(screen.x).toBeGreaterThanOrEqual(c.bounds.x);
			expect(screen.x).toBeLessThan(c.bounds.x + c.bounds.width);
			expect(screen.y).toBeGreaterThanOrEqual(c.bounds.y);
			expect(screen.y).toBeLessThan(c.bounds.y + c.bounds.height);
		},
		{ cases: 1000 },
	);
	expect(run.cases).toBe(1000);
});

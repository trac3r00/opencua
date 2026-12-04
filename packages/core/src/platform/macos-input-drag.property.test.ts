import { describe, expect, it } from "bun:test";
import { exhaustive, forAll, gen } from "@opencua/test-support";
import type { Gen } from "@opencua/test-support";
import type { Point } from "../types/index.js";
import {
	interpolatePointDrag,
	interpolatePointEased,
	pointerTravelDuration,
	scrollEventPlan,
} from "./macos-input-drag.js";

const scrollIntegers: number[] = [];
for (let value = -400; value <= 400; value += 1) {
	if (Math.abs(value) > 4) scrollIntegers.push(value);
}

const signed = (magnitude: number, negative: boolean): number => (negative ? -magnitude : magnitude);

const pointOf = (coordinate: Gen<number>): Gen<Point> =>
	gen.map(gen.tuple<[number, number]>(coordinate, coordinate), ([x, y]): Point => ({ x, y }));

describe("#given scrollEventPlan", () => {
	it("#given integer units with 4 < |units| <= 400 #when the scroll plan is built #then no delta is zero (invariant inv-840)", () => {
		const run = exhaustive([scrollIntegers], (units: number) => {
			const deltas = scrollEventPlan(units);
			expect(deltas.every((delta) => delta !== 0)).toBe(true);
		});
		expect(run.cases).toBe(792);
	});

	it("#given finite units with |units| > 4 #when the scroll plan is built #then every delta has the sign of units or is zero (invariant inv-839)", () => {
		const magnitude = gen.oneOf(
			gen.pick([4.2, 4.0000001, 8.4, 16.49, 312.0001, 320.9, 1e15, 1e300]),
			gen.float(4.0001, 500),
			gen.map(gen.float(0.7, 300), (exponent) => 10 ** exponent),
		);
		const run = forAll(gen.tuple(magnitude, gen.bool()), ([size, negative]) => {
			const units = signed(size, negative);
			const deltas = scrollEventPlan(units);
			expect(deltas.every((delta) => delta === 0 || Math.sign(delta) === Math.sign(units))).toBe(true);
		});
		expect(run.cases).toBe(200);
	});
});

describe("#given pointerTravelDuration", () => {
	it.failing(
		"#given points including non-finite coordinates #when travel duration is computed #then it is 0 or in [120, 600], symmetric and never NaN (invariant inv-843)",
		() => {
			const coordinate = gen.oneOf(
				gen.pick([0, -0, 1, -1, 1e308, -1e308, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]),
				gen.float(-5000, 5000),
				gen.int(-5000, 5000),
			);
			const point = pointOf(coordinate);
			const run = forAll(gen.tuple(point, point), ([from, to]) => {
				const duration = pointerTravelDuration(from, to);
				expect(Number.isNaN(duration)).toBe(false);
				expect(duration === 0 || (duration >= 120 && duration <= 600)).toBe(true);
				expect(pointerTravelDuration(to, from)).toBe(duration);
			});
			expect(run.cases).toBe(200);
		},
	);
});

describe("#given eased and drag point interpolation", () => {
	it("#given finite points and progress in [0,1] under both drag profiles #when interpolated #then endpoints are exact and coordinates stay between rounded ends (invariant inv-844)", () => {
		const coordinate = gen.oneOf(
			gen.int(-1_000_000, 1_000_000),
			gen.map(gen.int(-4_000_000, 4_000_000), (value) => value / 4),
			gen.pick([0, -0, 1_000_000, -1_000_000]),
		);
		const point = pointOf(coordinate);
		const progress = gen.oneOf(gen.pick([0, 1, 0.5]), gen.float(0, 1));
		const previous = process.env["OPENCUA_DRAG_PROFILE"];
		const between = (value: number, a: number, b: number): boolean =>
			value >= Math.min(a, b) && value <= Math.max(a, b);
		const samePoint = (a: Point, b: Point): boolean => a.x === b.x && a.y === b.y;
		try {
			const run = forAll(gen.tuple(point, point, progress, gen.bool()), ([from, to, t, lognormal]) => {
				process.env["OPENCUA_DRAG_PROFILE"] = lognormal ? "lognormal" : "smoothstep";
				const rFrom = { x: Math.round(from.x), y: Math.round(from.y) };
				const rTo = { x: Math.round(to.x), y: Math.round(to.y) };
				for (const interpolate of [interpolatePointEased, interpolatePointDrag]) {
					expect(samePoint(interpolate(from, to, 0), rFrom)).toBe(true);
					expect(samePoint(interpolate(from, to, 1), rTo)).toBe(true);
					const mid = interpolate(from, to, t);
					expect(between(mid.x, rFrom.x, rTo.x)).toBe(true);
					expect(between(mid.y, rFrom.y, rTo.y)).toBe(true);
				}
			});
			expect(run.cases).toBe(200);
		} finally {
			if (previous === undefined) Reflect.deleteProperty(process.env, "OPENCUA_DRAG_PROFILE");
			else process.env["OPENCUA_DRAG_PROFILE"] = previous;
		}
	});
});

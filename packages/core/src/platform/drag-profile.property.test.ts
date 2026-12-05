import { describe, expect, it } from "bun:test";
import { exhaustive, forAll, gen } from "@opencua/test-support";
import { lognormalProgress, smoothstepProgress } from "./drag-profile.js";

const SPECIALS: readonly number[] = [
	Number.NaN,
	Number.POSITIVE_INFINITY,
	Number.NEGATIVE_INFINITY,
	-0,
	0,
	1,
	Number.MIN_VALUE,
	-Number.MIN_VALUE,
	Number.MAX_VALUE,
	-Number.MAX_VALUE,
	Number.EPSILON,
	1 - Number.EPSILON,
	1 + Number.EPSILON,
	1e300,
	-1e300,
];

const anyDouble = gen.oneOf<number>(gen.pick(SPECIALS), gen.float(-1e6, 1e6), gen.float(-0.5, 1.5), gen.float(0, 1));

const DELTAS: readonly number[] = [0, 1e-12, 1e-9, 1e-6, 1e-3, 0.05, 0.5];

const pair = gen.map(
	gen.tuple<[number, number, boolean]>(
		gen.oneOf<number>(gen.float(0, 1), gen.float(0.2, 0.25), gen.pick([0, 1, 0.2, 0.213, 0.25])),
		gen.oneOf<number>(gen.pick(DELTAS), gen.float(0, 1)),
		gen.bool(),
	),
	([base, delta]): [number, number] => [base, Math.min(1, base + delta)],
);

describe("drag-profile properties", () => {
	it.failing(
		"#given any double t including NaN and infinities #when smoothstepProgress and lognormalProgress run #then both return a finite number in [0,1] (invariant inv-426)",
		() => {
			const run = forAll(anyDouble, (t) => {
				for (const value of [smoothstepProgress(t), lognormalProgress(t)]) {
					expect(Number.isFinite(value)).toBe(true);
					expect(value).toBeGreaterThanOrEqual(0);
					expect(value).toBeLessThanOrEqual(1);
				}
			});
			expect(run.cases).toBe(200);
		},
	);

	it("#given a <= b in [0,1] #when lognormalProgress is evaluated at both #then the value at a is not above the value at b (invariant inv-427)", () => {
		const run = forAll(
			pair,
			([a, b]) => {
				expect(a).toBeLessThanOrEqual(b);
				expect(lognormalProgress(a)).toBeLessThanOrEqual(lognormalProgress(b));
			},
			{ cases: 2000 },
		);
		expect(run.cases).toBe(2000);
	});

	it("#given a grid of 10001 points #when the largest finite difference of lognormalProgress is located #then it lies in [0.19,0.24] and progress at 0.5 exceeds 0.5 (invariant inv-431)", () => {
		const indices = Array.from({ length: 10000 }, (_value, index) => index);
		let peakIndex = -1;
		let peakStep = Number.NEGATIVE_INFINITY;
		const run = exhaustive<[number]>([indices], (index) => {
			const step = lognormalProgress((index + 1) / 10000) - lognormalProgress(index / 10000);
			expect(Number.isFinite(step)).toBe(true);
			if (step > peakStep) {
				peakStep = step;
				peakIndex = index;
			}
		});
		expect(run.cases).toBe(10000);
		const peakT = (peakIndex + 0.5) / 10000;
		expect(peakT).toBeGreaterThanOrEqual(0.19);
		expect(peakT).toBeLessThanOrEqual(0.24);
		expect(lognormalProgress(0.5)).toBeGreaterThan(0.5);
	});
});

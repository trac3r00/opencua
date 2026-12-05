import { describe, expect, it } from "bun:test";
import { exhaustive, forAll, gen } from "@opencua/test-support";
import { HUMAN_BASE_MILLISECONDS, humanBaseForText, humanCharacterDelay } from "./typing-rhythm.js";

const CHARS = ["a", "k", " ", "\n", ".", "+", "é", "😀", "\r", "q"] as const;

describe("typing-rhythm properties", () => {
	it.failing(
		"#given finite non-negative base and floor including fractions #when humanCharacterDelay is computed #then the result is a whole number of milliseconds (invariant inv-1062)",
		() => {
			const run = forAll(
				gen.tuple<[number, number | undefined, number, string, string]>(
					gen.oneOf(gen.pick([0.4, 1, 1.5, 60, 250.7]), gen.float(0, 500)),
					gen.oneOf<number | undefined>(
						gen.constant<number | undefined>(undefined),
						gen.pick<number | undefined>([0, 4, 4.5, 0.4, 100.25]),
						gen.float(0, 400),
					),
					gen.float(0, 1),
					gen.pick(CHARS),
					gen.pick(CHARS),
				),
				([base, floor, value, previous, next]) => {
					const delay = humanCharacterDelay(previous, next, base, () => value, floor);
					expect(Number.isInteger(delay)).toBe(true);
				},
			);
			expect(run.cases).toBe(200);
		},
	);

	it.failing(
		"#given numeric base and floor including NaN negative and Infinity #when humanCharacterDelay is computed with any random value #then the result is finite and non-negative (invariant inv-1063)",
		() => {
			const run = exhaustive<[number, number | undefined, number]>(
				[
					[Number.NaN, -10, 0, 5, 60, Number.POSITIVE_INFINITY],
					[Number.NaN, -5, 0, 4, Number.POSITIVE_INFINITY, undefined],
					[0, 0.5, 0.99, Number.NaN, -1, 2],
				],
				(base, floor, value) => {
					const delay = humanCharacterDelay("a", "b", base, () => value, floor);
					expect(Number.isFinite(delay)).toBe(true);
					expect(delay).toBeGreaterThanOrEqual(0);
				},
			);
			expect(run.cases).toBe(216);
		},
	);

	it("#given a base of zero and a positive floor #when humanCharacterDelay is computed #then the delay is zero (invariant inv-1065)", () => {
		const run = forAll(
			gen.tuple<[number, number, string | undefined, string]>(
				gen.oneOf(gen.float(0.001, 1000), gen.pick([0.001, 1, 4, 1000])),
				gen.float(0, 1),
				gen.oneOf<string | undefined>(
					gen.constant<string | undefined>(undefined),
					gen.pick<string | undefined>(CHARS),
				),
				gen.pick(CHARS),
			),
			([floor, value, previous, next]) => {
				expect(humanCharacterDelay(previous, next, 0, () => value, floor)).toBe(0);
			},
		);
		expect(run.cases).toBe(200);
	});

	it.failing(
		"#given lengths including NaN fractions and negatives and integer pacing #when humanBaseForText is computed #then it is an integer within pacing and max of pacing and the typist base and non-increasing in length (invariant inv-1066)",
		() => {
			const run = forAll(
				gen.tuple<[number, number, number]>(
					gen.oneOf(
						gen.int(-10, 10_000_000),
						gen.pick([Number.NaN, 0.5, 4615.5, 4616, -0.5]),
						gen.float(-10, 20000),
					),
					gen.oneOf(gen.int(0, 500), gen.pick([0, 4, 60, 61])),
					gen.int(0, 100_000),
				),
				([length, pacing, extra]) => {
					const base = humanBaseForText(length, pacing);
					expect(Number.isInteger(base)).toBe(true);
					expect(base).toBeGreaterThanOrEqual(pacing);
					expect(base).toBeLessThanOrEqual(Math.max(pacing, HUMAN_BASE_MILLISECONDS));
					expect(humanBaseForText(length + extra, pacing)).toBeLessThanOrEqual(base);
				},
			);
			expect(run.cases).toBe(200);
		},
	);

	it.failing(
		"#given a hand key before a string that is not a single hand key #when humanCharacterDelay is computed at base 100 and jitter 1 #then the cross hand factor applies (invariant inv-1068)",
		() => {
			const run = exhaustive<[string, string]>(
				[
					["a", "q", "y", "k"],
					["", "qw", "as", "yu", "+", "😀", "é"],
				],
				(previous, next) => {
					expect(humanCharacterDelay(previous, next, 100, () => 0.5, 0)).toBe(100);
				},
			);
			expect(run.cases).toBe(28);
		},
	);
});

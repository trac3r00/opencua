import { expect, it } from "bun:test";
import { exhaustive, forAll, gen } from "@opencua/test-support";

import { parseAppUsageBlocks } from "./app-usage.js";

const COUNT_TEXTS = [
	"0",
	"7",
	"10",
	"-3",
	"1e3",
	"0x10",
	"0b11",
	"5.0",
	"9007199254740993",
	"1e21",
	"-0",
	"(null)",
	"abc",
	"",
] as const;

it.failing(
	"#given count text of any form #when parsed #then useCount is absent or a non-negative safe integer in plain decimal (invariant inv-406)",
	() => {
		const run = exhaustive<[string]>([COUNT_TEXTS], (count) => {
			const output = `kMDItemLastUsedDate = 2026-06-10 09:05:57 +0000\nkMDItemUseCount = ${count}`;
			const usage = parseAppUsageBlocks(output, ["/A.app"]).get("/A.app");
			const useCount = usage?.useCount;
			if (useCount === undefined) return;
			expect(/^\d+$/.test(count)).toBe(true);
			expect(Number.isSafeInteger(useCount)).toBe(true);
			expect(useCount >= 0).toBe(true);
			expect(Object.is(useCount, -0)).toBe(false);
		});
		expect(run.cases).toBe(COUNT_TEXTS.length);
	},
);

const NAMES = ["kMDItemLastUsedDate", "kMDItemUseCount", "kMDItemOther", "x"] as const;
const DATES = ["2026-06-10 09:05:57 +0000", "2024-01-01", "garbage é한😀", "a=b"] as const;

it("#given pairs with permuted attribute names #when parsed #then lastUsedDate comes from the first line and useCount from the second (invariant inv-405)", () => {
	const pairGen = gen.tuple<[string, string, string, number]>(
		gen.pick(NAMES),
		gen.pick(NAMES),
		gen.pick(DATES),
		gen.int(0, 100000),
	);
	const run = forAll(gen.array(pairGen, { min: 1, max: 5 }), (pairs) => {
		const paths = pairs.map((_, index) => `/A${index}.app`);
		const output = pairs
			.map(([first, second, date, count]) => `${first} = ${date}\n${second}   = ${count}`)
			.join("\n");
		const usage = parseAppUsageBlocks(output, paths);
		pairs.forEach(([, , date, count], index) => {
			expect(usage.get(`/A${index}.app`)).toEqual({ lastUsedDate: date, useCount: count });
		});
	});
	expect(run.cases).toBe(200);
});

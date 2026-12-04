import { describe, expect, it, mock } from "bun:test";
import { forAll, gen } from "@opencua/test-support";

const noop = (): null => null;

mock.module("./koffi.js", () => ({
	koffi: { load: () => ({ func: () => () => 0 }) },
}));
mock.module("./corefoundation.js", () => ({
	cfArrayLength: () => 0,
	cfArrayValueAt: noop,
	cfDictionaryValue: noop,
	cfRelease: () => undefined,
	fromCFNumber: () => 0,
	fromCFString: () => "",
	isCFArray: () => false,
	isCFDictionary: () => false,
	isCFNumber: () => false,
	isCFString: () => false,
	toCFInt32Number: noop,
	withCFArray: noop,
	withCFString: noop,
}));

const { parseWindowSpaceResults } = await import("./sls-spaces.js");

const sameValueZero = (a: number, b: number): boolean => a === b || (Number.isNaN(a) && Number.isNaN(b));

describe("parseWindowSpaceResults properties", () => {
	it("#given window ids and space lists of independent lengths #when parsing #then only aligned non-empty pairs appear and nothing throws (invariant inv-783)", () => {
		const spaceList = gen.array(gen.int(1, 9), { min: 0, max: 3 });
		const run = forAll(gen.tuple(gen.int(0, 10), gen.array(spaceList, { min: 0, max: 10 })), ([count, spaces]) => {
			const windowIds = Array.from({ length: count }, (_, index) => index + 1);
			const result = parseWindowSpaceResults(windowIds, spaces);
			const expected: [number, number[]][] = [];
			for (let index = 0; index < Math.min(count, spaces.length); index += 1) {
				const list = spaces[index];
				if (list !== undefined && list.length > 0) expected.push([index + 1, [...list]]);
			}
			expect(Array.from(result.entries())).toEqual(expected);
		});
		expect(run.cases).toBe(200);
	});

	it("#given unvalidated window and space ids #when parsing #then ids pass through unfiltered with SameValueZero keys (invariant inv-786)", () => {
		const windowGen = gen.pick([Number.NaN, 0, -0, -1, 1.5, 1, 2, Number.POSITIVE_INFINITY]);
		const spaceGen = gen.array(gen.pick([-1, 0, 0.5, Number.NaN, 3, 1e20]), { min: 0, max: 3 });
		const run = forAll(gen.array(gen.tuple(windowGen, spaceGen), { min: 0, max: 12 }), (pairs) => {
			const windowIds = pairs.map(([id]) => id);
			const spaces = pairs.map(([, list]) => list);
			const result = parseWindowSpaceResults(windowIds, spaces);
			const keys: number[] = [];
			for (const [id, list] of pairs) {
				if (list.length > 0 && !keys.some((key) => sameValueZero(key, id))) keys.push(id);
			}
			expect(result.size).toBe(keys.length);
			for (const key of keys) {
				let last: number[] | undefined;
				for (const [id, list] of pairs) if (list.length > 0 && sameValueZero(id, key)) last = list;
				const actual = result.get(key);
				expect(actual?.length).toBe(last?.length);
				const reference = last ?? [];
				for (let index = 0; index < reference.length; index += 1) {
					expect(Object.is(actual?.[index], reference[index])).toBe(true);
				}
			}
		});
		expect(run.cases).toBe(200);
	});
});

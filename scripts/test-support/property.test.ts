import { afterEach, describe, expect, it } from "bun:test";
import { exhaustive, forAll, forAllAsync, gen, mulberry32 } from "./property.js";

function inlineReference(seed: number): () => number {
	let state = seed;
	return () => {
		state += 0x6d2b79f5;
		let value = Math.imul(state ^ (state >>> 15), state | 1);
		value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
		return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
	};
}

function messageOf(run: () => unknown): string {
	try {
		run();
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
	return "";
}

afterEach(() => {
	Reflect.deleteProperty(process.env, "PROPERTY_SEED");
	Reflect.deleteProperty(process.env, "PROPERTY_CASES");
});

describe("mulberry32", () => {
	it("#given the generator the existing property tests copy inline #when both run from one seed #then the streams match", () => {
		for (const seed of [0, 1, 20261107, 20261108, 0x5eedc0de, 0xffffffff]) {
			const shared = mulberry32(seed);
			const inline = inlineReference(seed);
			for (let index = 0; index < 500; index += 1) expect(shared.next()).toBe(inline());
		}
	});

	it("#given an inclusive range #when 5000 integers are drawn #then every value is inside it and both ends appear", () => {
		const random = mulberry32(7);
		const seen = new Set<number>();
		for (let index = 0; index < 5000; index += 1) seen.add(random.int(-2, 3));
		expect([...seen].sort((left, right) => left - right)).toEqual([-2, -1, 0, 1, 2, 3]);
	});

	it("#given no values #when one is picked #then it refuses instead of returning undefined", () => {
		expect(() => mulberry32(1).pick([])).toThrow("pick needs at least one value");
	});
});

describe("forAll", () => {
	it("#given a property that holds #when it runs #then it reports the seed and the number of cases checked", () => {
		let executed = 0;
		const campaign = forAll(gen.int(0, 9), () => {
			executed += 1;
		});
		expect(campaign).toEqual({ seed: 0x0c0a5eed, cases: 200 });
		expect(executed).toBe(200);
	});

	it("#given one seed #when the same campaign runs twice #then it draws the same values", () => {
		const draws = (): number[][] => {
			const seen: number[][] = [];
			forAll(gen.array(gen.int(0, 1000)), (value) => seen.push(value), { seed: 42, cases: 50 });
			return seen;
		};
		expect(draws()).toEqual(draws());
	});

	it("#given a property false for long arrays #when it fails #then the message names the seed, the case and the smallest failing size", () => {
		const message = messageOf(() =>
			forAll(gen.array(gen.constant(1), { min: 0 }), (value) => value.length < 3, { seed: 5, cases: 100 }),
		);
		expect(message).toContain("seed 5");
		expect(message).toMatch(/property failed at case \d+ of 100/);
		expect(message).toContain("property returned false");
		const size = Number(/size (\d+)/.exec(message)?.[1]);
		expect(size).toBeGreaterThanOrEqual(3);
		expect(message).toContain("input: [");
	});

	it("#given a property that throws #when it fails #then the original message and cause are kept", () => {
		const boom = new Error("boom");
		let caught: unknown;
		try {
			forAll(gen.bool(), () => {
				throw boom;
			});
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(Error);
		expect(caught instanceof Error ? caught.message : "").toContain("boom");
		expect(caught instanceof Error ? caught.cause : undefined).toBe(boom);
	});

	it("#given PROPERTY_SEED and PROPERTY_CASES #when a campaign runs #then they override its own options", () => {
		process.env["PROPERTY_SEED"] = "99";
		process.env["PROPERTY_CASES"] = "7";
		expect(forAll(gen.bool(), () => true, { seed: 1, cases: 3 })).toEqual({ seed: 99, cases: 7 });
	});

	it("#given a malformed PROPERTY_CASES #when a campaign runs #then it refuses instead of ignoring it", () => {
		process.env["PROPERTY_CASES"] = "many";
		expect(() => forAll(gen.bool(), () => true)).toThrow('PROPERTY_CASES must be a non-negative integer, got "many"');
	});

	it("#given an async property #when it rejects for one value #then forAllAsync rejects with that input", async () => {
		const run = forAllAsync(
			gen.int(0, 50),
			async (value) => {
				await Promise.resolve();
				if (value === 13) throw new Error("unlucky");
			},
			{ seed: 3, cases: 2000 },
		);
		await expect(run).rejects.toThrow("input: 13");
	});
});

describe("generators", () => {
	it("#given bounds on arrays and strings #when values are drawn at every size #then lengths stay inside the bounds", () => {
		const shape = gen.record({
			list: gen.array(gen.int(0, 5), { min: 2, max: 6 }),
			text: gen.string({ chars: "ab", min: 1, max: 4 }),
			pair: gen.tuple(gen.pick(["x", "y"]), gen.float(-1, 1)),
			mapped: gen.map(gen.int(1, 3), (value) => value * 10),
			either: gen.oneOf(gen.constant("left"), gen.constant("right")),
		});
		const campaign = forAll(shape, (value) => {
			expect(value.list.length).toBeGreaterThanOrEqual(2);
			expect(value.list.length).toBeLessThanOrEqual(6);
			expect(value.text).toMatch(/^[ab]{1,4}$/);
			expect(["x", "y"]).toContain(value.pair[0]);
			expect(Math.abs(value.pair[1])).toBeLessThanOrEqual(1);
			expect([10, 20, 30]).toContain(value.mapped);
			expect(["left", "right"]).toContain(value.either);
		});
		expect(campaign.cases).toBe(200);
	});
});

describe("exhaustive", () => {
	it("#given three finite domains #when every combination is checked #then the count is their product and each appears once", () => {
		const seen = new Set<string>();
		const run = exhaustive<[number, string, boolean]>(
			[
				[1, 2, 3],
				["a", "b"],
				[true, false],
			],
			(count, letter, flag) => {
				seen.add(`${count}${letter}${flag}`);
			},
		);
		expect(run.cases).toBe(12);
		expect(seen.size).toBe(12);
	});

	it("#given a property false for one combination #when it runs #then the message shows that combination", () => {
		const message = messageOf(() =>
			exhaustive<[number, number]>(
				[
					[0, 1, 2],
					[0, 1, 2],
				],
				(left, right) => left + right !== 4,
			),
		);
		expect(message).toContain("input: [ 2, 2 ]");
		expect(message).toContain("combination 9");
	});

	it("#given an empty domain #when it runs #then it refuses instead of passing on zero cases", () => {
		expect(() => exhaustive<[number, string]>([[1], []], () => true)).toThrow("every domain to be non-empty");
	});
});

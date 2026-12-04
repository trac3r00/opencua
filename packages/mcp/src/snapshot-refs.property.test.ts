import { describe, expect, it } from "bun:test";
import { type Gen, exhaustive, forAll, gen } from "@opencua/test-support";
import { StaleElementRef, resolveSnapshotRefs, withSnapshotRefs } from "./snapshot-refs.js";
import { textResult } from "./tool-result.js";

function namesSafeId(field: string, entry: unknown): boolean {
	if (typeof entry === "string") {
		const match = /^(\d+)\t/.exec(entry);
		if (match === null) return false;
		const id = Number(match[1]);
		return Number.isSafeInteger(id) && id >= 0;
	}
	if (field === "element_rows") return false;
	if (typeof entry === "object" && entry !== null && "id" in entry) {
		const raw: unknown = entry.id;
		const id = typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : raw;
		return typeof id === "number" && Number.isSafeInteger(id) && id >= 0;
	}
	return false;
}

const jsonGen =
	(depth: number): Gen<unknown> =>
	(random, size) => {
		const kind = depth <= 0 ? random.int(0, 3) : random.int(0, 5);
		if (kind === 0) return null;
		if (kind === 1) return random.int(-5, 5);
		if (kind === 2) return gen.string({ max: 6 })(random, size);
		if (kind === 3) return random.bool();
		if (kind === 4) return gen.array(jsonGen(depth - 1), { max: 3 })(random, size);
		const keys = gen.array(gen.pick(["element_index", "id", "__proto__", "a", "observation_token"]), { max: 3 })(
			random,
			size,
		);
		return Object.fromEntries(keys.map((key) => [key, jsonGen(depth - 1)(random, size)]));
	};

describe("snapshot refs properties", () => {
	it.failing(
		"#given payload entries of many id shapes #when projecting refs #then the format appears iff a safe non-negative id is named (invariant inv-1555)",
		() => {
			const fields = ["elements", "matches", "element_rows"];
			const entries: unknown[] = [
				"9\tx",
				"\tfoo",
				" \tx",
				"-1\t",
				"1e3\t",
				"0x10\t",
				"99999999999999999999\tx",
				`${"1".repeat(400)}\t`,
				{ id: 9 },
				{ id: -1 },
				{ id: "7" },
				{ id: 1.5 },
				{ id: 2 ** 53 },
			];
			const run = exhaustive<[string, unknown]>([fields, entries], (field, entry) => {
				const result = withSnapshotRefs(textResult(JSON.stringify({ observation_token: "t", [field]: [entry] })));
				const item = result.content[0];
				const text = item !== undefined && item.type === "text" ? item.text : "{}";
				const parsed: unknown = JSON.parse(text);
				const has = typeof parsed === "object" && parsed !== null && "element_ref_format" in parsed;
				expect(has).toBe(namesSafeId(field, entry));
			});
			expect(run.cases).toBe(39);
		},
	);

	it.failing(
		"#given arbitrary or very deep JSON #when resolving #then only StaleElementRef is thrown and input is unchanged (invariant inv-1552)",
		() => {
			const inputGen: Gen<{ readonly value: unknown; readonly deep: boolean }> = (random, size) => {
				if (random.bool(0.2)) {
					let value: unknown = {};
					for (let level = 0; level < 200000; level += 1) value = { a: value };
					return { value, deep: true };
				}
				return { value: jsonGen(4)(random, size), deep: false };
			};
			const run = forAll(
				inputGen,
				({ value, deep }) => {
					const before = deep ? "" : JSON.stringify(value);
					let out: unknown;
					try {
						out = resolveSnapshotRefs(value);
					} catch (error) {
						expect(error).toBeInstanceOf(StaleElementRef);
						return;
					}
					if (typeof value !== "object" || value === null || Array.isArray(value))
						expect(Object.is(out, value)).toBe(true);
					if (!deep) expect(JSON.stringify(value)).toBe(before);
				},
				{ cases: 100 },
			);
			expect(run.cases).toBe(100);
		},
	);
});

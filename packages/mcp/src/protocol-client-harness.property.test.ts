import { describe, expect, it } from "bun:test";
import { forAll, gen } from "@opencua/test-support";
import type { Gen } from "@opencua/test-support";

const { jsonText, jsonPayload } = await import("./protocol-client-harness.js");

const scalar: Gen<unknown> = gen.oneOf<unknown>(
	gen.constant(null),
	gen.constant(undefined),
	gen.bool(),
	gen.int(-1000, 1000),
	gen.pick([0, -0, Number.MAX_SAFE_INTEGER, 1e300]),
	gen.string(),
);

const textItem: Gen<unknown> = gen.oneOf<unknown>(
	gen.map(gen.string(), (text) => ({ type: "text", text })),
	gen.map(gen.pick<unknown>([42, undefined, null, true, {}, [], 0]), (text) => ({ type: "text", text })),
	gen.map(gen.pick(['{"a":1}', "[]", "null", "not json", "", "{}", '"s"']), (text) => ({ type: "text", text })),
	gen.constant({ type: "text" }),
	gen.constant({ type: "image", data: "x" }),
	scalar,
);

const resultValue: Gen<unknown> = gen.oneOf<unknown>(
	scalar,
	gen.map(gen.array(textItem, { max: 5 }), (content) => ({ content })),
	gen.map(scalar, (content) => ({ content })),
	gen.constant({}),
	gen.constant([]),
);

const keyGen: Gen<string> = gen.oneOf(
	gen.pick(["__proto__", "constructor", "", "0", "10", "1", "toString", "a"]),
	gen.string({ max: 6 }),
);

function jsonValue(depth: number): Gen<unknown> {
	const leaf = gen.oneOf<unknown>(gen.constant(null), gen.bool(), gen.int(-1000000, 1000000), gen.string({ max: 8 }));
	if (depth <= 0) return leaf;
	return gen.oneOf<unknown>(leaf, gen.array(jsonValue(depth - 1), { max: 3 }), jsonObject(depth - 1));
}

function jsonObject(depth: number): Gen<Record<string, unknown>> {
	return gen.map(gen.array(gen.tuple(keyGen, jsonValue(depth)), { max: 5 }), (pairs) => {
		const out: Record<string, unknown> = {};
		for (const [key, value] of pairs) {
			Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true });
		}
		return out;
	});
}

describe("protocol-client-harness properties", () => {
	it.failing(
		"#given arbitrary tool results #when jsonText returns #then the value is a string (invariant inv-1469)",
		() => {
			const run = forAll(resultValue, (value) => {
				let returned: unknown;
				try {
					returned = jsonText(value);
				} catch {
					return true;
				}
				expect(typeof returned).toBe("string");
				return true;
			});
			expect(run.cases).toBe(200);
		},
	);

	it("#given a plain JSON object #when it is wrapped as text and passed to jsonPayload #then the result deep-equals the object (invariant inv-1472)", () => {
		const run = forAll(jsonObject(2), (object) => {
			const text = JSON.stringify(object);
			const back = jsonPayload({ content: [{ type: "text", text }] });
			expect(JSON.stringify(back)).toBe(text);
			expect(Object.keys(back)).toEqual(Object.keys(JSON.parse(text)));
			return true;
		});
		expect(run.cases).toBe(200);
	});
});

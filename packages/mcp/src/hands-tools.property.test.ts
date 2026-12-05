import { describe, expect, it } from "bun:test";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { exhaustive, forAll, gen } from "@opencua/test-support";
import type { Gen } from "@opencua/test-support";
import type { RunHandsChunk } from "./guarded-session.js";
import { handsChunksFrom } from "./hands-tools.js";

type HandsInput = Parameters<typeof handsChunksFrom>[0];

const clickAt: Gen<Record<string, unknown>> = gen.map(gen.tuple(gen.int(-5, 5000), gen.int(-5, 5000)), ([x, y]) => ({
	type: "click",
	x,
	y,
}));

describe("handsChunksFrom properties", () => {
	it("#given click steps with arbitrary element_index x y target find #when handsChunksFrom accepts them #then no step has target or find and every click is located (invariant inv-1336)", () => {
		const step: Gen<Record<string, unknown>> = (random) => {
			const value: Record<string, unknown> = { type: "click" };
			if (random.bool()) value["element_index"] = random.int(0, 40);
			if (random.bool()) value["x"] = random.int(-10, 3000);
			if (random.bool()) value["y"] = random.int(-10, 3000);
			if (random.bool(0.3)) value["target"] = random.pick(["OK button", "", "é한😀"]);
			if (random.bool(0.3)) value["find"] = random.pick(["Save", "", "x"]);
			return value;
		};
		const run = forAll(gen.array(step, { min: 1, max: 5 }), (pointer) => {
			let chunks: RunHandsChunk[] | undefined;
			try {
				chunks = handsChunksFrom({ pointer }, "run_hands");
			} catch {
				return;
			}
			for (const chunk of chunks) {
				for (const s of [...chunk.keyboard, ...chunk.pointer]) {
					const rec: Record<string, unknown> = { ...s };
					expect(rec["target"]).toBeUndefined();
					expect(rec["find"]).toBeUndefined();
					if (rec["type"] === "click") {
						expect(rec["element_index"] !== undefined || (rec["x"] !== undefined && rec["y"] !== undefined)).toBe(
							true,
						);
					}
				}
			}
		});
		expect(run.cases).toBe(200);
	});

	it("#given one disallowed pointer step at a random position #when handsChunksFrom rejects it #then the message names the true chunk and step index (invariant inv-1337)", () => {
		const shape = gen.tuple(gen.bool(), gen.int(0, 4), gen.int(0, 5), gen.int(0, 4));
		const run = forAll(shape, ([chunked, chunkIndex, stepIndex, after]) => {
			const pointer: Record<string, unknown>[] = [];
			for (let k = 0; k < stepIndex + after + 1; k += 1) {
				pointer.push(k === stepIndex ? { type: "type_text", text: "x" } : { type: "click", x: k, y: k + 1 });
			}
			let input: HandsInput;
			let path: string;
			if (chunked) {
				const chunks: { pointer: Record<string, unknown>[] }[] = [];
				for (let c = 0; c < chunkIndex; c += 1) chunks.push({ pointer: [{ type: "click", x: 1, y: 2 }] });
				chunks.push({ pointer });
				input = { chunks };
				path = `chunks[${chunkIndex}].pointer[${stepIndex}]`;
			} else {
				input = { pointer };
				path = `pointer[${stepIndex}]`;
			}
			let message = "";
			try {
				handsChunksFrom(input, "run_hands");
			} catch (error) {
				message = error instanceof Error ? error.message : String(error);
			}
			expect(message).toContain(`: ${path} `);
		});
		expect(run.cases).toBe(200);
	});

	it("#given arbitrary unknown lane contents #when handsChunksFrom throws #then the error is an McpError with InvalidParams (invariant inv-1339)", () => {
		const element: Gen<unknown> = gen.oneOf<unknown>(
			gen.constant(null),
			gen.constant(1),
			gen.constant("s"),
			gen.constant([]),
			gen.constant({}),
			gen.constant({ type: "nope" }),
			gen.constant({ type: "click" }),
			clickAt,
			clickAt,
			clickAt,
			clickAt,
		);
		const lanes = gen.tuple(gen.array(element, { max: 6 }), gen.array(element, { max: 6 }), gen.bool());
		const run = forAll(lanes, ([keyboard, pointer, chunked]) => {
			const input: HandsInput = chunked ? { chunks: [{ keyboard, pointer }] } : { keyboard, pointer };
			try {
				handsChunksFrom(input, "run_hands");
			} catch (error) {
				expect(error).toBeInstanceOf(McpError);
				if (error instanceof McpError) expect(error.code).toBe(ErrorCode.InvalidParams);
			}
		});
		expect(run.cases).toBe(200);
	});

	it("#given every combination of vision fields #when handsChunksFrom maps vision #then keys exist only for defined fields with unchanged values (invariant inv-1340)", () => {
		const run = exhaustive(
			[
				[false, true],
				[undefined, true, false],
				[undefined, 0, 50],
				[undefined, 0, 10],
			] as const,
			(present, screenshot, settle, max) => {
				const vision: { include_screenshot?: boolean; settle_ms?: number; max_elements?: number } = {
					...(screenshot === undefined ? {} : { include_screenshot: screenshot }),
					...(settle === undefined ? {} : { settle_ms: settle }),
					...(max === undefined ? {} : { max_elements: max }),
				};
				const chunks = handsChunksFrom(present ? { vision } : {}, "run_hands");
				const chunk = chunks[0];
				expect(chunk).toBeDefined();
				if (chunk === undefined) return;
				expect("vision" in chunk).toBe(present);
				if (!present) return;
				const expected: Record<string, unknown> = {
					...(screenshot === undefined ? {} : { includeScreenshot: screenshot }),
					...(settle === undefined ? {} : { settleMs: settle }),
					...(max === undefined ? {} : { maxElements: max }),
				};
				const actual: Record<string, unknown> = { ...chunk.vision };
				expect(Object.keys(actual).sort()).toEqual(Object.keys(expected).sort());
				expect(actual).toEqual(expected);
			},
		);
		expect(run.cases).toBe(54);
	});
});

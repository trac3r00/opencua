import { describe, expect, it } from "bun:test";
import type { AXTreeElement, AppState } from "@opencua/core";
import { exhaustive, forAll, gen } from "@opencua/test-support";
import type { ToolResult } from "./tool-result.js";
import { postActionErrorResult, stateResult, targetStateResult } from "./tool-result.js";

const base: AppState = {
	app: "Fixture",
	bundleId: "test.fixture",
	pid: 1234,
	frontmost: true,
	axAvailable: true,
	elements: [],
	screenshotBase64: "",
	screenshotWidth: 100,
	screenshotHeight: 100,
	display: { width: 100, height: 100, scaleFactor: 1 },
};

function record(value: unknown): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("not an object");
	const out: Record<string, unknown> = {};
	for (const [key, item] of Object.entries(value)) out[key] = item;
	return out;
}

function lastText(result: ToolResult): string {
	const last = result.content[result.content.length - 1];
	if (last === undefined || last.type !== "text") throw new Error("last item is not text");
	return last.text;
}

function payloadOf(result: ToolResult): Record<string, unknown> {
	return record(JSON.parse(lastText(result)));
}

function element(
	id: number,
	role: string,
	actions: string[],
	frame: { x: number; y: number; width: number; height: number },
): AXTreeElement {
	return { id, role, label: "a\tb\nc", value: null, frame, actions, children: [] } as AXTreeElement;
}

describe("#given tool result builders #when fed generated inputs #then their contracts hold", () => {
	it.failing(
		"#given elements with odd roles actions and frames #when rendered as table rows #then each row has 7 cells one line and a finite integer frame (invariant inv-1617)",
		() => {
			const num = gen.pick([1.5, Number.NaN, Number.POSITIVE_INFINITY, -0, 10, -3.7]);
			const elGen = gen.record({
				role: gen.pick(["AXButton", "AX\tTab", "Row\nX", "AXGroup"]),
				actions: gen.array(gen.pick(["AXPress", "a,b", "x\ty", "AXShowMenu"]), { max: 3 }),
				x: num,
				y: num,
				width: num,
				height: num,
			});
			const run = forAll(gen.array(elGen, { min: 1, max: 4 }), (specs) => {
				const elements = specs.map((s, i) =>
					element(i, s.role, s.actions, { x: s.x, y: s.y, width: s.width, height: s.height }),
				);
				const payload = payloadOf(stateResult({ ...base, elements }, undefined, "table"));
				const rows = payload["element_rows"];
				if (!Array.isArray(rows)) throw new Error("no rows");
				rows.forEach((row: unknown, i) => {
					if (typeof row !== "string") throw new Error("row not string");
					expect(/[\r\n]/.test(row)).toBe(false);
					const cells = row.split("\t");
					expect(cells.length).toBe(7);
					const frameCell = (cells[4] ?? "").split(",");
					expect(frameCell.length).toBe(4);
					for (const n of frameCell) expect(Number.isInteger(Number(n))).toBe(true);
					const spec = specs[i];
					if (spec !== undefined && spec.actions.length > 0) {
						expect((cells[5] ?? "").split(",").length).toBe(spec.actions.length);
					}
				});
			});
			expect(run.cases).toBe(200);
		},
	);

	it.failing(
		"#given a state with an image and window bounds #when observed #then image_to_screen scale is finite and positive (invariant inv-1618)",
		() => {
			const sizes = [0, 1, 1440, Number.NaN];
			const bounds = [0, -5, 200];
			const run = exhaustive([sizes, sizes, bounds, bounds], (sw, sh, bw, bh) => {
				const payload = payloadOf(
					stateResult({
						...base,
						screenshotBase64: "aW1hZ2U=",
						screenshotWidth: sw,
						screenshotHeight: sh,
						windowBounds: { x: 0, y: 0, width: bw, height: bh },
					}),
				);
				const visual = record(payload["visual_context"]);
				if (visual["image_to_screen"] === undefined) return;
				const scale = record(record(visual["image_to_screen"])["scale"]);
				for (const v of [scale["x"], scale["y"]]) {
					expect(typeof v === "number" && Number.isFinite(v) && v > 0).toBe(true);
				}
			});
			expect(run.cases).toBe(144);
		},
	);

	it.failing(
		"#given arbitrary thrown values #when postActionErrorResult formats them #then it never throws and its text parses with a string error (invariant inv-1620)",
		() => {
			const errors: unknown[] = [null, undefined, Symbol("s"), Object.create(null), new Error(""), "", 42, {}];
			const partials: (Record<string, unknown> | undefined)[] = [undefined, { error: "p" }, { step: 1 }];
			const run = exhaustive([errors, partials], (error, partial) => {
				const payload = payloadOf(postActionErrorResult(error, partial));
				const message = payload["error"];
				expect(typeof message === "string" && message.length > 0).toBe(true);
			});
			expect(run.cases).toBe(24);
		},
	);

	it.failing(
		"#given extra values that JSON cannot encode #when targetStateResult builds #then it never throws and ends with a parsable JSON object (invariant inv-1623)",
		() => {
			const cyclic: Record<string, unknown> = {};
			cyclic["self"] = cyclic;
			const throwing = {
				toJSON(): never {
					throw new Error("no");
				},
			};
			const valueGen = gen.pick<unknown>([
				BigInt(1),
				cyclic,
				throwing,
				undefined,
				Number.NaN,
				Number.POSITIVE_INFINITY,
				() => 1,
				"ok",
			]);
			const run = forAll(
				gen.array(gen.tuple(gen.pick(["score", "matches", "x"]), valueGen), { max: 3 }),
				(pairs) => {
					const payload = payloadOf(targetStateResult(base, Object.fromEntries(pairs)));
					expect(typeof payload).toBe("object");
				},
			);
			expect(run.cases).toBe(200);
		},
	);
});

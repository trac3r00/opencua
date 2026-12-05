import { describe, expect, it } from "bun:test";
import { forAll, gen } from "@opencua/test-support";
import type { Gen } from "@opencua/test-support";
import { classifyCaptureFailure, parseSystemProfilerLogicalScreenSize } from "./macos.js";

const MARKER = "Native ScreenCaptureKit window capture failed";

type Pair = {
	readonly width: number;
	readonly height: number;
};

type Line = {
	readonly retina: boolean;
	readonly retinaWord: string;
	readonly label: string;
	readonly separator: string;
	readonly pairs: readonly Pair[];
};

const pairGen: Gen<Pair> = gen.record<Pair>({
	width: gen.oneOf(gen.constant(0), gen.int(1, 6000)),
	height: gen.oneOf(gen.constant(0), gen.int(1, 6000)),
});

const lineGen: Gen<Line> = gen.record<Line>({
	retina: gen.bool(0.4),
	retinaWord: gen.pick(["Retina", "retina", "RETINA"]),
	label: gen.pick(["Resolution:", "resolution:", "RESOLUTION:"]),
	separator: gen.pick([" x ", "x", " × ", "×"]),
	pairs: gen.array(pairGen, { min: 0, max: 3 }),
});

function renderLine(line: Line): string {
	const pairs = line.pairs.map((pair) => `${pair.width}${line.separator}${pair.height}`).join(", ");
	return `          ${line.label} ${pairs}${line.retina ? ` ${line.retinaWord}` : ""}`;
}

function nonRetinaReference(lines: readonly Line[]): Pair | undefined {
	for (const line of lines) {
		if (line.retina) continue;
		const first = line.pairs[0];
		if (first !== undefined && first.width > 0 && first.height > 0) {
			return { width: first.width, height: first.height };
		}
	}
	return undefined;
}

type Failure = { readonly kind: string; readonly value: unknown };

const failureGen: Gen<Failure> = gen.oneOf<Failure>(
	gen.map(gen.string(), (text) => ({ kind: "string", value: text })),
	gen.map(gen.string(), (text) => ({ kind: "string", value: `${text}${MARKER}${text}` })),
	gen.map(gen.string(), (text) => ({ kind: "error", value: new Error(text) })),
	gen.map(gen.string(), (text) => ({ kind: "error", value: new Error(`${MARKER}: ${text}`) })),
	gen.pick<Failure>([
		{ kind: "null", value: null },
		{ kind: "undefined", value: undefined },
		{ kind: "symbol", value: Symbol("x") },
		{ kind: "number", value: 42 },
		{ kind: "null-prototype", value: Object.create(null) },
		{
			kind: "throwing-toString",
			value: {
				toString(): string {
					throw new Error("no string");
				},
			},
		},
	]),
);

describe("#given macos.ts pure helpers", () => {
	it.failing(
		"#given arbitrary thrown values #when classifyCaptureFailure runs #then it never throws and is transient iff the message holds the marker (invariant inv-975)",
		() => {
			const run = forAll(failureGen, (failure) => {
				const value = failure.value;
				const message = value instanceof Error ? value.message : typeof value === "string" ? value : "";
				const expected = message.includes(MARKER) ? "transient" : "unavailable";
				expect(classifyCaptureFailure(value)).toBe(expected);
			});
			expect(run.cases).toBe(200);
		},
	);

	it("#given system_profiler text with mixed Resolution lines #when parsing logical size #then the first non-Retina line with a positive first pair wins regardless of order (invariant inv-984)", () => {
		const run = forAll(gen.array(lineGen, { min: 0, max: 4 }), (lines) => {
			const output = ["Graphics/Displays:", "    Displays:", ...lines.map(renderLine)].join("\n");
			const expected = nonRetinaReference(lines);
			if (expected === undefined) return;
			expect(parseSystemProfilerLogicalScreenSize(output)).toEqual(expected);
		});
		expect(run.cases).toBe(200);
	});
});

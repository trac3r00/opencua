import { expect, it, mock } from "bun:test";
import * as childProcess from "node:child_process";
import { forAll, forAllAsync, gen } from "@opencua/test-support";

const state = { finderOutput: "" };

mock.module("node:child_process", () => ({
	...childProcess,
	execFile: (file: string, ...rest: unknown[]) => {
		const callback = rest[rest.length - 1];
		if (typeof callback === "function") {
			const stdout = file === "osascript" ? state.finderOutput : "Resolution: 1920 x 1080\n";
			callback(null, { stdout, stderr: "" });
		}
	},
}));

const { getMacOSLogicalScreenSize, parseSystemProfilerLogicalScreenSize } = await import("./macos.js");

function isPositiveSafeSize(size: { width: number; height: number } | undefined): boolean {
	if (size === undefined) return true;
	return Number.isSafeInteger(size.width) && Number.isSafeInteger(size.height) && size.width >= 1 && size.height >= 1;
}

it("#given synthetic system_profiler output #when parsing the logical screen size #then logical points are returned for Retina and plain displays (fix bfa3508)", () => {
	const run = forAll(
		gen.record({
			w: gen.int(320, 8000),
			h: gen.int(320, 8000),
			mode: gen.pick(["ui2", "ui3", "retina2", "plain"]),
			sep: gen.pick(["x", "×", " x ", "×  "]),
			indent: gen.pick(["", "  ", "\t    "]),
			noise: gen.bool(),
		}),
		({ w, h, mode, sep, indent, noise }) => {
			const lines: string[] = noise ? ["Graphics/Displays:", "    Chipset Model: Apple M2", "    Displays:"] : [];
			if (mode === "ui2" || mode === "ui3") {
				const s = mode === "ui2" ? 2 : 3;
				lines.push(`${indent}Resolution: ${w * s}${sep}${h * s} Retina`);
				lines.push(`${indent}UI Looks like: ${w}${sep}${h} @ ${s}x`);
			} else if (mode === "retina2") {
				lines.push(`${indent}Resolution: ${w * 2}${sep}${h * 2} Retina`);
			} else {
				lines.push(`${indent}Resolution: ${w}${sep}${h}`);
			}
			if (noise) lines.push("    Main Display: Yes");
			expect(parseSystemProfilerLogicalScreenSize(`${lines.join("\n")}\n`)).toEqual({ width: w, height: h });
		},
		{ cases: 200 },
	);
	expect(run.cases).toBe(200);
});

it("#given a single-size Resolution line #when the fallback parser resolves it #then the size is positive integers with the input aspect ratio and only Retina lines are halved (invariant inv-983)", () => {
	const run = forAll(
		gen.record({ width: gen.int(1, 10000), height: gen.int(1, 10000), retina: gen.bool() }),
		({ width, height, retina }) => {
			const result = parseSystemProfilerLogicalScreenSize(
				`Resolution: ${width} x ${height}${retina ? " Retina" : ""}\n`,
			);
			expect(result).toBeDefined();
			if (result === undefined) return;
			expect(Number.isSafeInteger(result.width) && result.width >= 1).toBe(true);
			expect(Number.isSafeInteger(result.height) && result.height >= 1).toBe(true);
			expect(result.width * height).toBe(result.height * width);
			if (!retina) {
				expect(result).toEqual({ width, height });
			} else {
				const halved = result.width * 2 === width && result.height * 2 === height;
				const same = result.width === width && result.height === height;
				expect(halved || same).toBe(true);
			}
		},
		{ cases: 200 },
	);
	expect(run.cases).toBe(200);
});

it.failing(
	"#given arbitrary numeric screen size text #when sizeFromMatch or positiveSize build a size #then the size is undefined or positive safe integers (invariant inv-982)",
	async () => {
		const run = await forAllAsync(
			gen.record({
				finder: gen.bool(),
				right: gen.pick(["0.4", "0.49", "0.5", "1", "1512", `1${"0".repeat(400)}`]),
				bottom: gen.pick(["0.4", "0.49", "0.5", "1", "982"]),
				digits: gen.string({ chars: "0123456789", min: 1, max: 400 }),
				height: gen.int(1, 99999),
			}),
			async ({ finder, right, bottom, digits, height }) => {
				if (finder) {
					state.finderOutput = `0, 0, ${right}, ${bottom}\n`;
					expect(isPositiveSafeSize(await getMacOSLogicalScreenSize())).toBe(true);
				} else {
					const parsed = parseSystemProfilerLogicalScreenSize(`UI Looks like: ${digits} x ${height} @ 2x\n`);
					expect(isPositiveSafeSize(parsed)).toBe(true);
				}
			},
			{ cases: 200, maxSize: 400 },
		);
		expect(run.cases).toBe(200);
	},
);

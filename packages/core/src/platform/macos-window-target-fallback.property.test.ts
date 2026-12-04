import { describe, expect, it, mock } from "bun:test";
import { promisify } from "node:util";
import { forAllAsync, gen } from "@opencua/test-support";
import type { Gen } from "@opencua/test-support";
import type { MacOSWindowInfo } from "./macos-window-target.js";

interface Bounds {
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
}

const state = { calls: 0, stdout: "", fail: false };

function fakeExecFile(): void {
	throw new Error("fakeExecFile called without promisify");
}
Object.defineProperty(fakeExecFile, promisify.custom, {
	value: (): Promise<{ stdout: string; stderr: string }> => {
		state.calls += 1;
		if (state.fail) return Promise.reject(new Error("lookup failed"));
		return Promise.resolve({ stdout: state.stdout, stderr: "" });
	},
});

mock.module("node:child_process", () => ({ execFile: fakeExecFile }));
mock.module("./exec-util.js", () => ({
	execFileStdout: (result: unknown): string =>
		typeof result === "object" && result !== null && "stdout" in result && typeof result.stdout === "string"
			? result.stdout
			: "",
}));

const { selectSystemEventsTargetWindow } = await import("./macos-window-target-fallback.js");

function reset(stdout: string, fail: boolean): void {
	state.calls = 0;
	state.stdout = stdout;
	state.fail = fail;
}

function toWindow(id: number, bounds: Bounds): MacOSWindowInfo {
	return { id, pid: 1, bounds: { ...bounds } } as unknown as MacOSWindowInfo;
}

function row(bounds: Bounds): string {
	return `${bounds.x}\t${bounds.y}\t${bounds.width}\t${bounds.height}`;
}

function contains(bounds: Bounds, point: { readonly x: number; readonly y: number }): boolean {
	return (
		point.x >= bounds.x &&
		point.x <= bounds.x + bounds.width &&
		point.y >= bounds.y &&
		point.y <= bounds.y + bounds.height
	);
}

const boundsGen: Gen<Bounds> = gen.record<{ x: number; y: number; width: number; height: number }>({
	x: gen.int(-2000, 2000),
	y: gen.int(-2000, 2000),
	width: gen.int(3, 3000),
	height: gen.int(3, 3000),
});

describe("selectSystemEventsTargetWindow", () => {
	it("#given no candidate windows #when selecting for any pid and position #then it resolves undefined without a System Events lookup (fix 46b16f1)", async () => {
		const pidGen = gen.oneOf(gen.int(1, 99999), gen.pick([0, 1, -1, 2147483647, Number.MAX_SAFE_INTEGER]));
		const positionGen = gen.oneOf<{ x: number; y: number } | undefined>(
			gen.constant(undefined),
			gen.record<{ x: number; y: number }>({ x: gen.float(-1e6, 1e6), y: gen.float(-1e6, 1e6) }),
		);
		const run = await forAllAsync(gen.tuple(pidGen, positionGen, gen.bool()), async ([pid, position, fail]) => {
			reset("0\t0\t100\t100", fail);
			const result = await selectSystemEventsTargetWindow([], pid, position);
			expect(result).toBeUndefined();
			expect(state.calls).toBe(0);
		});
		expect(run.cases).toBe(200);
	});

	it("#given a position outside every System Events window #when selecting #then the first row window is still returned and does not contain the position (invariant inv-952)", async () => {
		const run = await forAllAsync(
			gen.tuple(gen.array(boundsGen, { min: 1, max: 5 }), gen.int(1, 1000), gen.int(-500, 500)),
			async ([rows, offset, dy]) => {
				const first = rows[0];
				if (first === undefined) throw new Error("empty rows");
				const right = Math.max(...rows.map((b) => b.x + b.width));
				const point = { x: right + offset, y: first.y + dy };
				reset(rows.map(row).join("\n"), false);
				const result = await selectSystemEventsTargetWindow([toWindow(7, first)], 42, point);
				expect(result?.id).toBe(7);
				expect(result?.bounds).toEqual(first);
				expect(result !== undefined && contains(result.bounds, point)).toBe(false);
			},
		);
		expect(run.cases).toBe(200);
	});

	it("#given two visible windows within tolerance of the matched bounds #when selecting in either order #then the first in array order is returned (invariant inv-954)", async () => {
		const delta = gen.int(-2, 2);
		const run = await forAllAsync(
			gen.tuple(boundsGen, gen.tuple(delta, delta, delta, delta), gen.tuple(delta, delta, delta, delta), gen.bool()),
			async ([target, da, db, swap]) => {
				const a = toWindow(1, {
					x: target.x + da[0],
					y: target.y + da[1],
					width: target.width + da[2],
					height: target.height + da[3],
				});
				const b = toWindow(2, {
					x: target.x + db[0],
					y: target.y + db[1],
					width: target.width + db[2],
					height: target.height + db[3],
				});
				const windows = swap ? [b, a] : [a, b];
				reset(row(target), false);
				const result = await selectSystemEventsTargetWindow(windows, 42);
				expect(result?.id).toBe(swap ? 2 : 1);
			},
		);
		expect(run.cases).toBe(200);
	});

	it("#given a malformed four field first row followed by valid rows #when selecting without a position #then it resolves undefined instead of falling through (invariant inv-955)", async () => {
		const malformed = gen.pick([
			"a\tb\tc\td",
			"missing value\tmissing value\tmissing value\tmissing value",
			"x\t1\t2\t3\t4",
			"é\t한\t😀\tz",
		]);
		const run = await forAllAsync(
			gen.tuple(malformed, gen.array(boundsGen, { min: 1, max: 4 })),
			async ([bad, rows]) => {
				reset([bad, ...rows.map(row)].join("\n"), false);
				const windows = rows.map((b, index) => toWindow(index + 10, b));
				const result = await selectSystemEventsTargetWindow(windows, 42);
				expect(result).toBeUndefined();
			},
		);
		expect(run.cases).toBe(200);
	});
});

import { describe, expect, it } from "bun:test";
import { forAllAsync, gen } from "@opencua/test-support";
import type { Gen } from "@opencua/test-support";
import type { MacOSWindowInfo } from "./macos-window-target.js";

interface Bounds {
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
}

const state = { calls: 0, frames: [] as readonly (Bounds | undefined)[], fail: false };

/** The frames the app reports over accessibility; a failed read answers none, as the real reader does. */
const framesOf = (_pid: number): readonly (Bounds | undefined)[] => {
	state.calls += 1;
	return state.fail ? [] : state.frames;
};

const { selectAccessibilityTargetWindow } = await import("./macos-window-target-fallback.js");

function reset(frames: readonly (Bounds | undefined)[], fail: boolean): void {
	state.calls = 0;
	state.frames = frames;
	state.fail = fail;
}

function toWindow(id: number, bounds: Bounds): MacOSWindowInfo {
	return { id, pid: 1, bounds: { ...bounds } } as unknown as MacOSWindowInfo;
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

describe("selectAccessibilityTargetWindow", () => {
	it("never binds the covering app by frame, even if the target window is missing", async () => {
		const bounds = { x: 5, y: 7, width: 800, height: 600 };
		const cover = { id: 7, owner: { processId: 77 }, bounds };
		const own = { id: 9, owner: { processId: 42 }, bounds };
		reset([bounds], false);
		expect(await selectAccessibilityTargetWindow([cover], 42, undefined, framesOf)).toBeUndefined();
		expect(state.calls).toBe(0);
		expect(await selectAccessibilityTargetWindow([cover, own], 42, undefined, framesOf)).toEqual({ id: 9, bounds });
	});

	it("#given no candidate windows #when selecting for any pid and position #then it resolves undefined without an accessibility lookup (fix 46b16f1)", async () => {
		const pidGen = gen.oneOf(gen.int(1, 99999), gen.pick([0, 1, -1, 2147483647, Number.MAX_SAFE_INTEGER]));
		const positionGen = gen.oneOf<{ x: number; y: number } | undefined>(
			gen.constant(undefined),
			gen.record<{ x: number; y: number }>({ x: gen.float(-1e6, 1e6), y: gen.float(-1e6, 1e6) }),
		);
		const run = await forAllAsync(gen.tuple(pidGen, positionGen, gen.bool()), async ([pid, position, fail]) => {
			reset([{ x: 0, y: 0, width: 100, height: 100 }], fail);
			const result = await selectAccessibilityTargetWindow([], pid, position, framesOf);
			expect(result).toBeUndefined();
			expect(state.calls).toBe(0);
		});
		expect(run.cases).toBe(200);
	});

	it("#given a position outside every window the app reports #when selecting #then the first row window is still returned and does not contain the position (invariant inv-952)", async () => {
		const run = await forAllAsync(
			gen.tuple(gen.array(boundsGen, { min: 1, max: 5 }), gen.int(1, 1000), gen.int(-500, 500)),
			async ([rows, offset, dy]) => {
				const first = rows[0];
				if (first === undefined) throw new Error("empty rows");
				const right = Math.max(...rows.map((b) => b.x + b.width));
				const point = { x: right + offset, y: first.y + dy };
				reset(rows, false);
				const result = await selectAccessibilityTargetWindow([toWindow(7, first)], 42, point, framesOf);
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
				reset([target], false);
				const result = await selectAccessibilityTargetWindow(windows, 42, undefined, framesOf);
				expect(result?.id).toBe(swap ? 2 : 1);
			},
		);
		expect(run.cases).toBe(200);
	});

	it("#given a first window whose frame the app does not answer, followed by readable ones #when selecting without a position #then it resolves undefined instead of falling through (invariant inv-955)", async () => {
		const run = await forAllAsync(gen.array(boundsGen, { min: 1, max: 4 }), async (rows) => {
			reset([undefined, ...rows], false);
			const windows = rows.map((b, index) => toWindow(index + 10, b));
			const result = await selectAccessibilityTargetWindow(windows, 42, undefined, framesOf);
			expect(result).toBeUndefined();
		});
		expect(run.cases).toBe(200);
	});
});

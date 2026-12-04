import { describe, expect, it } from "bun:test";
import { type Gen, forAll, forAllAsync, gen } from "@opencua/test-support";
import type { Rect } from "../types/index.js";
import type { AXUIElementRef } from "./macos-ffi/accessibility.js";
import { type WindowFrameDependencies, framesApproximatelyEqual, setWindowFrame } from "./macos-window-frame.js";

type Field = "x" | "y" | "width" | "height";

interface Recorder {
	readonly dependencies: WindowFrameDependencies;
	readonly positions: [number, number][];
	readonly sizes: [number, number][];
}

function fake(options: {
	readonly start: number;
	readonly extra: number;
	readonly jitter: number;
	readonly onPoll?: (call: number) => void;
}): Recorder {
	const element: AXUIElementRef = {};
	const positions: [number, number][] = [];
	const sizes: [number, number][] = [];
	let clock = options.start;
	let calls = 0;
	const guard = (): void => {
		if (positions.length + sizes.length > 10_000) throw new Error("iteration cap exceeded");
	};
	return {
		positions,
		sizes,
		dependencies: {
			findWindowElement: () => element,
			setPosition: (_element, x, y) => {
				positions.push([x, y]);
				guard();
			},
			setSize: (_element, width, height) => {
				sizes.push([width, height]);
				guard();
			},
			release: () => undefined,
			windowFrames: async () => {
				calls += 1;
				options.onPoll?.(calls);
				return [{ id: 71, pid: 42, frame: { x: -5000, y: -5000, width: 1, height: 1 } }];
			},
			now: () => {
				clock += options.jitter;
				return clock;
			},
			delay: async (milliseconds) => {
				clock += milliseconds + options.extra;
			},
		},
	};
}

describe("setWindowFrame termination", () => {
	it("#given a monotonic fake clock advanced by delay and frames that never match #when setWindowFrame runs #then attempts stay within 1 plus ceil(timeout over poll) plus 1 (invariant inv-935)", async () => {
		const run = await forAllAsync(
			gen.tuple(
				gen.oneOf(gen.constant(0), gen.float(-1e6, 1e6)),
				gen.pick([0, 0, 0, 1, 7.5, 1000]),
				gen.pick([0, 0, 0.5, 3]),
			),
			async ([start, extra, jitter]) => {
				const recorder = fake({ start, extra, jitter });
				const result = await setWindowFrame(
					42,
					71,
					{ x: 10, y: 20, width: 800, height: 600 },
					recorder.dependencies,
				);
				expect(result.verified).toBe(false);
				expect(result.attempts).toBeLessThanOrEqual(1 + Math.ceil(1000 / 40) + 1);
			},
			{ cases: 60 },
		);
		expect(run.cases).toBe(60);
	});
});

describe("setWindowFrame requested snapshot", () => {
	it.failing(
		"#given a caller that mutates requested between polls #when corrections are applied #then every setter argument is finite and sizes are positive (invariant inv-939)",
		async () => {
			const run = await forAllAsync(
				gen.tuple(
					gen.pick<Field>(["x", "y", "width", "height"]),
					gen.pick([Number.NaN, -1, 0, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]),
				),
				async ([key, bad]) => {
					const requested: Record<Field, number> = { x: 10, y: 20, width: 800, height: 600 };
					const recorder = fake({
						start: 0,
						extra: 0,
						jitter: 0,
						onPoll: (call) => {
							if (call >= 2) requested[key] = bad;
						},
					});
					const frame: Rect = requested;
					await setWindowFrame(42, 71, frame, recorder.dependencies);
					for (const [x, y] of recorder.positions) {
						expect(Number.isFinite(x) && Number.isFinite(y)).toBe(true);
					}
					for (const [width, height] of recorder.sizes) {
						expect(Number.isFinite(width) && Number.isFinite(height) && width > 0 && height > 0).toBe(true);
					}
				},
				{ cases: 40 },
			);
			expect(run.cases).toBe(40);
		},
	);
});

const field: Gen<number> = gen.oneOf(
	gen.float(-1e6, 1e6),
	gen.pick([0, -0, 2, -2, 1e308, -1e308, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NaN]),
);
const finiteField: Gen<number> = gen.oneOf(gen.float(-1e6, 1e6), gen.pick([0, -0, 2, 1e308, -1e308]));
const rectOf = (source: Gen<number>): Gen<Rect> =>
	gen.map(gen.tuple(source, source, source, source), ([x, y, width, height]) => ({ x, y, width, height }));
const tolerance = gen.pick([-1, -0.0001, 0, 1, 2, 1e9, Number.POSITIVE_INFINITY, Number.NaN]);

describe("framesApproximatelyEqual laws", () => {
	it("#given rects and tolerances including NaN infinities and negatives #when compared #then reflexive on finite, symmetric, monotonic, false on NaN or negative tolerance (invariant inv-940)", () => {
		const run = forAll(
			gen.tuple(rectOf(field), rectOf(field), rectOf(finiteField), tolerance, gen.pick([0, 0.5, 2, 1e9])),
			([a, b, finite, t, grow]) => {
				if (!Number.isNaN(t) && t >= 0 && framesApproximatelyEqual(finite, finite, t) !== true) return false;
				if (framesApproximatelyEqual(a, b, t) !== framesApproximatelyEqual(b, a, t)) return false;
				if (framesApproximatelyEqual(a, b, t) && !framesApproximatelyEqual(a, b, t + grow)) return false;
				const anyNaN = [a.x, a.y, a.width, a.height, b.x, b.y, b.width, b.height, t].some(Number.isNaN);
				if (anyNaN && framesApproximatelyEqual(a, b, t)) return false;
				if (t < 0 && framesApproximatelyEqual(a, b, t)) return false;
				return true;
			},
			{ cases: 500 },
		);
		expect(run.cases).toBe(500);
	});
});

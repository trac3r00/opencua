import { expect, it } from "bun:test";
import { forAll, gen } from "@opencua/test-support";
import type { Gen } from "@opencua/test-support";
import { closedLoopCorrection, remainingSamples, retargetSamples } from "./retarget.js";
import type { MotionSample } from "./retarget.js";

interface Pt {
	readonly x: number;
	readonly y: number;
}

const coordInt: Gen<number> = gen.int(-100, 100);
const coordExtreme: Gen<number> = gen.pick([0, 1, -1, 1e308, -1e308, 1e-320]);

function sortedSamples(coord: Gen<number>, min: number): Gen<MotionSample[]> {
	return (random, size) => {
		const n = random.int(min, min + Math.min(size, 20));
		let t = random.pick([0, -1, 0.5, 1000]);
		const out: MotionSample[] = [];
		for (let i = 0; i < n; i += 1) {
			if (i > 0) t += random.pick([0, 0, 0.01, 0.05, 0.1, 1]);
			out.push({ t, x: coord(random, size), y: coord(random, size), heading: (random.next() * 2 - 1) * Math.PI });
		}
		return out;
	};
}

function lastOf(samples: readonly MotionSample[]): MotionSample {
	const last = samples.at(-1);
	if (last === undefined) throw new Error("expected non-empty samples");
	return last;
}

const fromOffset: Gen<number> = gen.pick([-2, -0.5, -0.05, -0.01, 0, 0.5]);
const nonZeroInt: Gen<number> = gen.pick([-50, -3, -1, 1, 2, 7, 60]);

it.failing(
	"#given a move and a located target far from planned #when closedLoopCorrection returns a result #then its last sample equals located (invariant inv-230)",
	() => {
		const run = forAll(
			gen.record<{ samples: MotionSample[]; px: number; py: number; ox: number; oy: number }>({
				samples: sortedSamples(coordInt, 1),
				px: coordInt,
				py: coordInt,
				ox: nonZeroInt,
				oy: nonZeroInt,
			}),
			({ samples, px, py, ox, oy }) => {
				const planned: Pt = { x: px, y: py };
				const located: Pt = { x: px + ox, y: py + oy };
				const result = closedLoopCorrection(samples, planned, located);
				if (result === undefined) return;
				const end = lastOf(result.samples);
				expect(end.x).toBe(located.x);
				expect(end.y).toBe(located.y);
			},
		);
		expect(run.cases).toBe(200);
	},
);

it("#given sorted samples and a target offset #when retargetSamples blends #then the blend weight is in [0,1] and non-decreasing in t (invariant inv-232)", () => {
	const run = forAll(
		gen.record<{ samples: MotionSample[]; off: number; dx: number; dy: number }>({
			samples: sortedSamples(coordInt, 1),
			off: fromOffset,
			dx: nonZeroInt,
			dy: coordInt,
		}),
		({ samples, off, dx, dy }) => {
			const last = lastOf(samples);
			const from = last.t + off;
			const out = retargetSamples(samples, from, { x: last.x + dx, y: last.y + dy });
			expect(out.length).toBe(samples.length);
			let previous = Number.NEGATIVE_INFINITY;
			for (let i = 0; i < samples.length; i += 1) {
				const a = samples[i];
				const b = out[i];
				if (a === undefined || b === undefined) throw new Error("missing sample");
				const w = (b.x - a.x) / dx;
				expect(w).toBeGreaterThanOrEqual(-1e-9);
				expect(w).toBeLessThanOrEqual(1 + 1e-9);
				expect(w).toBeGreaterThanOrEqual(previous - 1e-9);
				previous = w;
			}
		},
	);
	expect(run.cases).toBe(200);
});

it("#given sorted samples and a moved target #when retargetSamples bends the tail #then headings after from follow the bent path and are finite (invariant inv-233)", () => {
	const run = forAll(
		gen.record<{ samples: MotionSample[]; off: number; dx: number; dy: number }>({
			samples: sortedSamples(coordInt, 1),
			off: fromOffset,
			dx: nonZeroInt,
			dy: coordInt,
		}),
		({ samples, off, dx, dy }) => {
			const last = lastOf(samples);
			const from = last.t + off;
			const out = retargetSamples(samples, from, { x: last.x + dx, y: last.y + dy });
			out.forEach((sample, index) => {
				expect(Number.isFinite(sample.heading)).toBe(true);
				const prev = out[index - 1];
				if (sample.t <= from || prev === undefined) return;
				if (prev.x === sample.x && prev.y === sample.y) return;
				expect(sample.heading).toBe(Math.atan2(sample.y - prev.y, sample.x - prev.x));
			});
		},
	);
	expect(run.cases).toBe(200);
});

function samplesWithElapsed(min: number): Gen<{ samples: MotionSample[]; elapsed: number }> {
	return (random, size) => {
		const samples = sortedSamples(coordInt, min)(random, size);
		const first = samples[0];
		const last = samples.at(-1);
		const choices: number[] = [-5, 0];
		if (first !== undefined && last !== undefined) {
			choices.push(first.t - 1, last.t + 1, last.t, first.t + (last.t - first.t) * random.next());
			const at = samples[random.int(0, samples.length - 1)];
			if (at !== undefined) choices.push(at.t, at.t, at.t + 0.005);
		}
		return { samples, elapsed: random.pick(choices) };
	};
}

it("#given sorted samples and any elapsed #when remainingSamples runs #then the result is empty or starts at t 0 with strictly positive non-decreasing later t and the right length (invariant inv-234)", () => {
	const run = forAll(samplesWithElapsed(0), ({ samples, elapsed }) => {
		const out = remainingSamples(samples, elapsed);
		if (out.length === 0) return;
		const count = samples.filter((s) => s.t > elapsed).length;
		expect(out.length).toBe(count + 1);
		expect(out[0]?.t).toBe(0);
		let previous = 0;
		for (const sample of out.slice(1)) {
			expect(sample.t).toBeGreaterThan(0);
			expect(sample.t).toBeGreaterThanOrEqual(previous);
			previous = sample.t;
		}
	});
	expect(run.cases).toBe(200);
});

it("#given sorted samples and elapsed #when remainingSamples interpolates #then the current position lies between the bracketing samples and equals the first sample before the move (invariant inv-235)", () => {
	const run = forAll(samplesWithElapsed(1), ({ samples, elapsed }) => {
		const out = remainingSamples(samples, elapsed);
		const next = samples.find((s) => s.t > elapsed);
		if (next === undefined) {
			expect(out.length).toBe(0);
			return;
		}
		const before = [...samples].reverse().find((s) => s.t <= elapsed) ?? next;
		const current = out[0];
		if (current === undefined) throw new Error("missing current");
		const eps = 1e-9;
		expect(current.x).toBeGreaterThanOrEqual(Math.min(before.x, next.x) - eps);
		expect(current.x).toBeLessThanOrEqual(Math.max(before.x, next.x) + eps);
		expect(current.y).toBeGreaterThanOrEqual(Math.min(before.y, next.y) - eps);
		expect(current.y).toBeLessThanOrEqual(Math.max(before.y, next.y) + eps);
		const first = samples[0];
		if (first !== undefined && elapsed < first.t) {
			expect(current.x).toBe(first.x);
			expect(current.y).toBe(first.y);
		}
	});
	expect(run.cases).toBe(200);
});

function finiteSample(s: MotionSample): boolean {
	return Number.isFinite(s.t) && Number.isFinite(s.x) && Number.isFinite(s.y) && Number.isFinite(s.heading);
}

it.failing(
	"#given finite inputs including extreme magnitudes #when the three functions run #then they never throw, outputs are finite and closedLoopCorrection respects its contract (invariant inv-236)",
	() => {
		const run = forAll(
			gen.record<{
				samples: MotionSample[];
				off: number;
				tx: number;
				ty: number;
				px: number;
				py: number;
				hasLocated: boolean;
				threshold: number;
				elapsed: number;
			}>({
				samples: sortedSamples(coordExtreme, 0),
				off: fromOffset,
				tx: coordExtreme,
				ty: coordExtreme,
				px: coordExtreme,
				py: coordExtreme,
				hasLocated: gen.bool(0.8),
				threshold: gen.pick([1, 0, -1, Number.NaN, 1e308]),
				elapsed: gen.pick([-5, 0, 0.5, 1000, 1001]),
			}),
			({ samples, off, tx, ty, px, py, hasLocated, threshold, elapsed }) => {
				const target: Pt = { x: tx, y: ty };
				const planned: Pt = { x: px, y: py };
				const lastT = samples.at(-1)?.t ?? 0;
				for (const s of retargetSamples(samples, lastT + off, target)) expect(finiteSample(s)).toBe(true);
				for (const s of remainingSamples(samples, elapsed)) expect(finiteSample(s)).toBe(true);
				const located = hasLocated ? target : undefined;
				const result = closedLoopCorrection(samples, planned, located, threshold);
				const expectUndefined =
					samples.length === 0 ||
					located === undefined ||
					Math.hypot(located.x - planned.x, located.y - planned.y) < threshold;
				expect(result === undefined).toBe(expectUndefined);
				if (result === undefined) return;
				const first = samples[0];
				if (first !== undefined) {
					expect(result.from).toBeGreaterThanOrEqual(first.t);
					expect(result.from).toBeLessThanOrEqual(lastT);
				}
				for (const s of result.samples) expect(finiteSample(s)).toBe(true);
			},
		);
		expect(run.cases).toBe(200);
	},
);

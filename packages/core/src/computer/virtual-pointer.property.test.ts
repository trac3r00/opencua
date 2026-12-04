import { describe, expect, it } from "bun:test";

import { exhaustive, forAll, gen } from "@opencua/test-support";

import { VirtualPointer, VirtualPointerSet } from "./virtual-pointer.js";

const pidDomain: readonly number[] = [
	0,
	-0,
	1,
	-1,
	1.5,
	Number.NaN,
	Number.POSITIVE_INFINITY,
	Number.NEGATIVE_INFINITY,
	2 ** 31,
	Number.MAX_VALUE,
	12345,
];

const coordinate = gen.oneOf<number>(
	gen.int(-100000, 100000),
	gen.float(-1e6, 1e6),
	gen.pick([0, -0, Number.MAX_VALUE, -Number.MAX_VALUE, Number.MIN_VALUE, 2 ** 53]),
);

describe("virtual pointer properties", () => {
	it("#given any two pids #when forPid is called repeatedly #then equal pids share one instance and unequal pids get distinct instances (invariant inv-245)", () => {
		const run = exhaustive<[number, number]>([pidDomain, pidDomain], (a, b) => {
			const set = new VirtualPointerSet({ x: 0, y: 0 });
			const first = set.forPid(a);
			const other = set.forPid(b);
			const again = set.forPid(a);
			if (first !== again) return false;
			const samePid = a === b || (Number.isNaN(a) && Number.isNaN(b));
			return samePid ? first === other : first !== other;
		});
		expect(run.cases).toBe(pidDomain.length * pidDomain.length);
	});

	it("#given a seed mutated after construction #when forPid creates a new pointer #then it starts at the seed value current at that call (invariant inv-247)", () => {
		const run = forAll(gen.tuple(coordinate, coordinate, coordinate, coordinate), ([x0, y0, x1, y1]) => {
			const seed = { x: x0, y: y0 };
			const set = new VirtualPointerSet(seed);
			const early = set.forPid(1);
			seed.x = x1;
			seed.y = y1;
			const late = set.forPid(2);
			const e = early.position();
			const l = late.position();
			return Object.is(e.x, x0) && Object.is(e.y, y0) && Object.is(l.x, x1) && Object.is(l.y, y1);
		});
		expect(run.cases).toBe(200);
	});

	it("#given a finite seed and finite moveTo points #when position is read #then it is finite and equals the last point exactly (invariant inv-249)", () => {
		const run = forAll(
			gen.tuple(coordinate, coordinate, gen.array(gen.tuple(coordinate, coordinate), { min: 0, max: 8 })),
			([sx, sy, moves]) => {
				const pointer = new VirtualPointer({ x: sx, y: sy });
				let ex = sx;
				let ey = sy;
				for (const [mx, my] of moves) {
					pointer.moveTo({ x: mx, y: my });
					ex = mx;
					ey = my;
				}
				const p = pointer.position();
				return Number.isFinite(p.x) && Number.isFinite(p.y) && Object.is(p.x, ex) && Object.is(p.y, ey);
			},
		);
		expect(run.cases).toBe(200);
	});
});

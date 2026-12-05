import { describe, expect, it } from "bun:test";

import { forAll } from "@opencua/test-support";
import type { Gen, Random } from "@opencua/test-support";

import type { Point } from "../types/index.js";
import { resolveTargetWindow } from "./macos-window-target.js";
import type { MacOSWindowInfo, TargetWindowPolicy } from "./macos-window-target.js";

type OwnerSpec = "null" | "none" | number;

interface Bounds {
	x: number;
	y: number;
	width: number;
	height: number;
}

function makeWindow(id: number, owner: OwnerSpec, bounds: Bounds): MacOSWindowInfo {
	if (owner === "none") return { id, bounds };
	if (owner === "null") return { id, bounds, owner: null };
	return { id, bounds, owner: { processId: owner } };
}

function shuffle<T>(random: Random, values: readonly T[]): T[] {
	const copy = [...values];
	for (let index = copy.length - 1; index > 0; index -= 1) {
		const other = random.int(0, index);
		const left = copy[index] as T;
		copy[index] = copy[other] as T;
		copy[other] = left;
	}
	return copy;
}

interface FixCase {
	readonly windows: readonly MacOSWindowInfo[];
	readonly pid: number;
	readonly position: Point | undefined;
}

const fixGen: Gen<FixCase> = (random, size) => {
	const count = random.int(0, Math.min(6, size));
	const sizes = [-5, 0, 10, 50, 300];
	const windows = Array.from({ length: count }, () =>
		makeWindow(random.int(1, 8), random.pick<OwnerSpec>(["null", "none", 1, 2, 3]), {
			x: random.int(-50, 200),
			y: random.int(-50, 200),
			width: random.pick(sizes),
			height: random.pick(sizes),
		}),
	);
	const pid = random.int(1, 3);
	let position: Point | undefined;
	if (random.bool()) {
		const host = windows.length > 0 && random.bool(0.7) ? random.pick(windows) : undefined;
		position =
			host === undefined
				? { x: random.int(-60, 400), y: random.int(-60, 400) }
				: {
						x: host.bounds.x + Math.floor(host.bounds.width / 2),
						y: host.bounds.y + Math.floor(host.bounds.height / 2),
					};
	}
	return { windows, pid, position };
};

interface OverlapCase {
	readonly windows: readonly MacOSWindowInfo[];
	readonly onscreen: readonly number[];
}

const overlapGen: Gen<OverlapCase> = (random) => {
	const count = random.int(2, 5);
	const windows = Array.from({ length: count }, (_, index) =>
		makeWindow((index + 1) * 10, 1, {
			x: random.int(0, 99),
			y: random.int(0, 99),
			width: random.int(101, 300),
			height: random.int(101, 300),
		}),
	);
	return {
		windows: shuffle(random, windows),
		onscreen: shuffle(
			random,
			windows.map((window) => window.id),
		),
	};
};

interface PermutationCase {
	readonly windows: readonly MacOSWindowInfo[];
	readonly shuffled: readonly MacOSWindowInfo[];
	readonly onscreen: readonly number[];
	readonly position: Point | undefined;
}

const permutationGen: Gen<PermutationCase> = (random, size) => {
	const count = random.int(0, Math.min(6, size));
	const windows = Array.from({ length: count }, (_, index) =>
		makeWindow(index + 1, random.bool(0.8) ? 1 : 2, {
			x: random.int(0, 100),
			y: random.int(0, 100),
			width: random.int(50, 200),
			height: random.int(50, 200),
		}),
	);
	const onscreen = shuffle(
		random,
		windows.map((window) => window.id).filter(() => random.bool(0.8)),
	);
	const position = random.bool() ? { x: random.int(0, 220), y: random.int(0, 220) } : undefined;
	return { windows, shuffled: shuffle(random, windows), onscreen, position };
};

interface ResolvedCase {
	readonly windows: readonly MacOSWindowInfo[];
	readonly pid: number;
	readonly onscreen: readonly number[];
	readonly windowId: number | undefined;
	readonly policy: TargetWindowPolicy;
}

const resolvedGen: Gen<ResolvedCase> = (random, size) => {
	const count = random.int(0, Math.min(6, size));
	const dims = [-1, 0, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 10, 100];
	const windows = Array.from({ length: count }, (_, index) =>
		makeWindow(index + 1, random.pick<OwnerSpec>(["null", "none", 1, 2]), {
			x: random.pick([0, 5, Number.NaN]),
			y: random.pick([0, 5, Number.NaN]),
			width: random.pick(dims),
			height: random.pick(dims),
		}),
	);
	const onscreen = shuffle(
		random,
		windows.map((window) => window.id).filter(() => random.bool(0.7)),
	);
	const windowId = random.bool() ? random.int(0, count + 1) : undefined;
	const policy: TargetWindowPolicy = random.bool() ? { allowOffscreen: true } : {};
	return { windows, pid: random.int(1, 2), onscreen, windowId, policy };
};

interface EdgeCase {
	readonly windows: readonly MacOSWindowInfo[];
	readonly onscreen: readonly number[];
	readonly position: Point;
}

const edgeGen: Gen<EdgeCase> = (random) => {
	const ax = random.int(-200, 200);
	const aw = random.int(1, 400);
	const a = makeWindow(1, 1, { x: ax, y: 0, width: aw, height: 100 });
	const b = makeWindow(2, 1, { x: ax + aw, y: 0, width: random.int(1, 400), height: 100 });
	return {
		windows: random.bool() ? [a, b] : [b, a],
		onscreen: random.bool() ? [1, 2] : [2, 1],
		position: { x: ax + aw, y: random.int(0, 100) },
	};
};

describe("macos-window-target properties", () => {
	it("#given windows where some have null or missing owner #when resolving a target for a pid #then it never throws and matches the result with ownerless entries removed (fix 889446a)", () => {
		const run = forAll(fixGen, ({ windows, pid, position }) => {
			const onscreen = windows.map((window) => window.id);
			const owned = windows.filter((window) => window.owner !== null && window.owner !== undefined);
			const result = resolveTargetWindow(windows, pid, onscreen, position);
			expect(result).toEqual(resolveTargetWindow(owned, pid, onscreen, position));
			if (result.kind === "resolved") {
				const match = owned.some(
					(window) =>
						window.id === result.window.id &&
						window.owner?.processId === pid &&
						window.bounds.width > 0 &&
						window.bounds.height > 0,
				);
				expect(match).toBe(true);
			}
		});
		expect(run.cases).toBe(200);
	});

	it("#given several overlapping on-screen windows of a pid #when resolving with a position in the overlap #then the frontmost window in onscreenWindowIds is chosen (invariant inv-958)", () => {
		const run = forAll(overlapGen, ({ windows, onscreen }) => {
			const result = resolveTargetWindow(windows, 1, onscreen, { x: 100, y: 100 });
			expect(result.kind).toBe("resolved");
			expect(result.kind === "resolved" ? result.window.id : -1).toBe(onscreen[0] ?? -2);
		});
		expect(run.cases).toBe(200);
	});

	it("#given windows with unique ids #when the windows array is permuted #then resolveTargetWindow returns the same result (invariant inv-959)", () => {
		const run = forAll(permutationGen, ({ windows, shuffled, onscreen, position }) => {
			expect(resolveTargetWindow(shuffled, 1, onscreen, position)).toEqual(
				resolveTargetWindow(windows, 1, onscreen, position),
			);
		});
		expect(run.cases).toBe(200);
	});

	it.failing(
		"#given windows with malformed owners and dimensions #when a window is resolved #then it belongs to pid, has finite positive size and is on screen unless allowed (invariant inv-961)",
		() => {
			const run = forAll(resolvedGen, ({ windows, pid, onscreen, windowId, policy }) => {
				const result = resolveTargetWindow(windows, pid, onscreen, undefined, windowId, policy);
				if (result.kind !== "resolved") return;
				const source = windows.find((window) => window.id === result.window.id);
				expect(source?.owner?.processId).toBe(pid);
				const { width, height } = result.window.bounds;
				expect(Number.isFinite(width) && width > 0 && Number.isFinite(height) && height > 0).toBe(true);
				if (windowId === undefined || policy.allowOffscreen !== true) {
					expect(onscreen.includes(result.window.id)).toBe(true);
				}
			});
			expect(run.cases).toBe(200);
		},
	);

	it("#given two abutting on-screen windows #when the position lies on the shared edge #then both contain it and the frontmost in onscreenWindowIds wins (invariant inv-964)", () => {
		const run = forAll(edgeGen, ({ windows, onscreen, position }) => {
			const result = resolveTargetWindow(windows, 1, onscreen, position);
			expect(result.kind === "resolved" ? result.window.id : -1).toBe(onscreen[0] ?? -2);
		});
		expect(run.cases).toBe(200);
	});
});

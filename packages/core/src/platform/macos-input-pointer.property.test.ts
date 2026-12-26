import { afterAll, expect, it, mock, spyOn } from "bun:test";
import { exhaustive, forAll, forAllAsync, gen } from "@opencua/test-support";
import type { Gen } from "@opencua/test-support";

import type { DragOptions, Point, Rect } from "../types/index.js";
import type { MousePost } from "./macos-input-pointer.js";

let clock = 0;
let slept = 0;

mock.module("node:timers/promises", () => ({
	setTimeout: async (milliseconds: number) => {
		const step = Math.max(1, Math.ceil(milliseconds));
		clock += step;
		slept += step;
	},
}));

const { postDragSequence, primerPosition, gesturePrimerSettleMilliseconds } = await import("./macos-input-pointer.js");
const { dragSteps, pointerTravelDuration } = await import("./macos-input-drag.js");

const nowSpy = spyOn(performance, "now").mockImplementation(() => clock);

afterAll(() => {
	nowSpy.mockRestore();
});

interface Recorded {
	readonly kind: string;
	readonly position: Point;
}

function resetClock(): void {
	clock = 0;
	slept = 0;
}

function recorder(throwOnDrag = -1): { events: Recorded[]; post: MousePost } {
	const events: Recorded[] = [];
	let drags = 0;
	const post: MousePost = async (kind, position) => {
		events.push({ kind, position });
		if (kind === "drag") {
			drags += 1;
			if (drags === throwOnDrag) throw new Error("drag failed");
		}
	};
	return { events, post };
}

function dragOptions(from: Point, to: Point, waypoints: Point[], duration: number | undefined): DragOptions {
	return duration === undefined ? { from, to, waypoints } : { from, to, waypoints, duration };
}

function wellFormed(events: readonly Recorded[]): void {
	expect(events[0]?.kind).toBe("down");
	expect(events.at(-1)?.kind).toBe("up");
	expect(events.filter((event) => event.kind === "down")).toHaveLength(1);
	expect(events.filter((event) => event.kind === "up")).toHaveLength(1);
	expect(events.slice(1, -1).every((event) => event.kind === "drag")).toBe(true);
}

/** The moves reach every corner exactly, in path order; other samples may lie between two corners. */
function expectCornersInOrder(events: readonly Recorded[], corners: readonly Point[]): void {
	let reached = 0;
	for (const { kind, position } of events) {
		const corner = corners[reached];
		if (kind === "drag" && position.x === corner?.x && position.y === corner.y) reached += 1;
	}
	expect(reached).toBe(corners.length);
}

const intPoint: Gen<Point> = gen.record({ x: gen.int(-2000, 2000), y: gen.int(-2000, 2000) });

it("paces dense default paths without collapsing corners after a delayed post", async () => {
	resetClock();
	const sent: number[] = [];
	const { events, post } = recorder();
	const from = { x: 0, y: 0 };
	const waypoints = Array.from({ length: 20 }, (_, x) => ({ x, y: x % 2 }));
	await postDragSequence(
		async (...event) => {
			await post(...event);
			if (event[0] !== "drag") return;
			sent.push(clock);
			if (sent.length === 2) clock += 40;
		},
		{ from, waypoints, to: from },
		undefined,
	);
	expect(sent.length).toBeGreaterThanOrEqual(21);
	for (const [i, time] of sent.entries()) expect(time - (sent[i - 1] ?? 0)).toBeGreaterThanOrEqual(16);
	expectCornersInOrder(events, [...waypoints, from]);
});

it("does not stretch a default path of many short segments and one long one", async () => {
	resetClock();
	const { events, post } = recorder();
	const waypoints = Array.from({ length: 20 }, (_, index) => ({ x: index + 1, y: index % 2 }));
	const to = { x: 200, y: 0 };
	await postDragSequence(post, { from: { x: 0, y: 0 }, waypoints, to }, undefined);
	expect(clock).toBe(336);
	expectCornersInOrder(events, [...waypoints, to]);
});

it.each([1875, 1876, 4000])("keeps a default path of %i segments within the 30 second limit", async (segments) => {
	resetClock();
	const { events, post } = recorder();
	const corners = Array.from({ length: segments }, (_, index) => ({ x: index + 1, y: index % 2 }));
	const to = { x: segments, y: (segments - 1) % 2 };
	await postDragSequence(post, { from: { x: 0, y: 0 }, waypoints: corners.slice(0, -1), to }, undefined);
	expect(clock).toBe(30_000);
	wellFormed(events);
	expectCornersInOrder(events, corners);
});

it("#given any default path with waypoints #when it is dragged #then every corner is posted in order within the planned duration", async () => {
	const run = await forAllAsync(
		gen.record({ from: intPoint, to: intPoint, waypoints: gen.array(intPoint, { min: 1, max: 30 }) }),
		async ({ from, to, waypoints }) => {
			resetClock();
			const { events, post } = recorder();
			await postDragSequence(post, { from, to, waypoints }, undefined);
			const corners = [...waypoints, to];
			let distance = 0;
			let previous = from;
			for (const corner of corners) {
				distance += Math.hypot(corner.x - previous.x, corner.y - previous.y);
				previous = corner;
			}
			const planned = Math.max(pointerTravelDuration({ x: 0, y: 0 }, { x: distance, y: 0 }), 16 * corners.length);
			expect(clock).toBeLessThanOrEqual(planned + 16);
			wellFormed(events);
			expectCornersInOrder(events, corners);
		},
		{ cases: 150 },
	);
	expect(run.cases).toBe(150);
});

it("#given drag options with waypoints and a fake gesture clock #when postDragSequence runs #then sleep stays within duration plus one tick and bad durations reject before pressing (fix 329256f)", async () => {
	const run = await forAllAsync(
		gen.record({
			from: intPoint,
			to: intPoint,
			waypoints: gen.array(intPoint, { max: 20 }),
			duration: gen.oneOf(
				gen.float(0, 50),
				gen.float(0, 30000),
				gen.pick([0, 0.5, 1, 30000]),
				gen.pick([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -1, -0.001, 30000.5, 1e9]),
			),
		}),
		async ({ from, to, waypoints, duration }) => {
			resetClock();
			const { events, post } = recorder();
			const valid = Number.isFinite(duration) && duration >= 0 && duration <= 30000;
			if (!valid) {
				let failure: unknown;
				try {
					await postDragSequence(post, { from, to, waypoints, duration }, undefined);
				} catch (error) {
					failure = error;
				}
				expect(failure).toBeInstanceOf(RangeError);
				expect(events.some((event) => event.kind === "down")).toBe(false);
				return;
			}
			await postDragSequence(post, { from, to, waypoints, duration }, undefined);
			expect(slept).toBeLessThanOrEqual(duration + 1);
			wellFormed(events);
			expect(events.filter((event) => event.kind === "drag").length).toBeGreaterThanOrEqual(1);
			expect(events.at(-1)?.position).toEqual(to);
		},
		{ cases: 150 },
	);
	expect(run.cases).toBe(150);
});

it.failing(
	"#given finite or non-finite points and odd durations #when postDragSequence completes #then the drag count is an integer between the segment count and dragSteps plus segments (invariant inv-859)",
	async () => {
		const anyPoint: Gen<Point> = gen.oneOf(
			intPoint,
			gen.pick<Point>([
				{ x: Number.NaN, y: 0 },
				{ x: 1e308, y: -1e308 },
				{ x: -1e308, y: 1e308 },
				{ x: 0, y: 0 },
			]),
		);
		const run = await forAllAsync(
			gen.record({
				from: anyPoint,
				to: anyPoint,
				waypoints: gen.array(anyPoint, { max: 4 }),
				duration: gen.pick<number | undefined>([undefined, 0, -5, Number.NaN, Number.POSITIVE_INFINITY, 1e9]),
			}),
			async ({ from, to, waypoints, duration }) => {
				resetClock();
				const { events, post } = recorder();
				try {
					await postDragSequence(post, dragOptions(from, to, waypoints, duration), undefined);
				} catch {
					expect(events).toHaveLength(0);
					return;
				}
				const drags = events.filter((event) => event.kind === "drag").length;
				const segments = waypoints.length + 1;
				expect(Number.isInteger(drags)).toBe(true);
				expect(drags).toBeGreaterThanOrEqual(segments);
				if (duration !== undefined) {
					expect(drags).toBeLessThanOrEqual(dragSteps(duration) + segments);
				}
			},
			{ cases: 200 },
		);
		expect(run.cases).toBe(200);
	},
);

it.failing(
	"#given any OPENCUA_GESTURE_PRIMER_SETTLE_MS string #when gesturePrimerSettleMilliseconds reads it #then the result is a non-negative safe integer no larger than the timer limit (invariant inv-854)",
	() => {
		const key = "OPENCUA_GESTURE_PRIMER_SETTLE_MS";
		const saved = process.env[key];
		try {
			const run = exhaustive(
				[
					[
						"",
						"  ",
						"40",
						"0",
						"-0",
						" 5 ",
						"-1",
						"abc",
						"Infinity",
						"0x10",
						"1e3",
						"2147483647",
						"2147483648",
						"99999999999",
						"9007199254740993",
						"1e21",
					],
				] as const,
				(raw: string) => {
					process.env[key] = raw;
					const value = gesturePrimerSettleMilliseconds();
					expect(Number.isSafeInteger(value)).toBe(true);
					expect(value).toBeGreaterThanOrEqual(0);
					expect(value).toBeLessThanOrEqual(2 ** 31 - 1);
				},
			);
			expect(run.cases).toBe(16);
		} finally {
			if (saved === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = saved;
			}
		}
	},
);

it("#given layouts of finite rects with extreme coordinates #when primerPosition picks a point #then it is finite and outside every rect edges inclusive (invariant inv-855)", () => {
	const coordinate: Gen<number> = gen.oneOf(
		gen.int(-5000, 5000),
		gen.pick([1e308, -1e308, 2 ** 53, -(2 ** 53), 0, -1, -2561, 5]),
	);
	const extent: Gen<number> = gen.oneOf(gen.int(0, 5000), gen.pick([0, 1, 2 ** 53, 1e308, 2 ** 54]));
	const rect: Gen<Rect> = gen.record({ x: coordinate, y: coordinate, width: extent, height: extent });
	const run = forAll(
		gen.record({ displays: gen.array(rect, { min: 1, max: 3 }), windows: gen.array(rect, { max: 3 }) }),
		(layout) => {
			const point = primerPosition(layout);
			if (point === undefined) return;
			expect(Number.isFinite(point.x) && Number.isFinite(point.y)).toBe(true);
			const clear = [...layout.displays, ...layout.windows].every(
				(r) => point.x < r.x || point.x > r.x + r.width || point.y < r.y || point.y > r.y + r.height,
			);
			expect(clear).toBe(true);
		},
		{ cases: 400 },
	);
	expect(run.cases).toBe(400);
});

it("#given a drag that completes or is stopped by checkpoint or a failing drag post #when postDragSequence runs #then exactly one down comes first and one up last with only drags between (invariant inv-857)", async () => {
	const run = await forAllAsync(
		gen.record({
			from: intPoint,
			to: intPoint,
			waypoints: gen.array(intPoint, { max: 4 }),
			mode: gen.pick(["none", "checkpoint", "drag"] as const),
			k: gen.int(1, 8),
		}),
		async ({ from, to, waypoints, mode, k }) => {
			resetClock();
			const { events, post } = recorder(mode === "drag" ? k : -1);
			let calls = 0;
			const checkpoint = (): void => {
				calls += 1;
				if (mode === "checkpoint" && calls === k) throw new Error("stopped");
			};
			let failed = false;
			try {
				await postDragSequence(post, { from, to, waypoints, duration: 0 }, undefined, undefined, checkpoint);
			} catch {
				failed = true;
			}
			if (mode === "none") expect(failed).toBe(false);
			wellFormed(events);
		},
		{ cases: 200 },
	);
	expect(run.cases).toBe(200);
});

it("keeps the lines between waypoints straight", async () => {
	resetClock();
	const { events, post } = recorder();
	await postDragSequence(
		post,
		dragOptions({ x: 0, y: 0 }, { x: 300, y: 300 }, [{ x: 300, y: 0 }], undefined),
		undefined,
	);
	const offLine = events.map(({ position }) => Math.min(Math.abs(position.y), Math.abs(position.x - 300)));
	expect(Math.max(...offLine)).toBe(0);
});

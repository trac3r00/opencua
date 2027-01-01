import { describe, expect, it, mock } from "bun:test";
import { type Gen, forAll } from "@opencua/test-support";
import type { FocusWatchOptions } from "./macos-focus-watch.js";

type Probe = NonNullable<FocusWatchOptions["physicalInput"]>;

interface FakeTimer {
	readonly id: number;
	at: number;
	readonly every: number | null;
	readonly run: () => void;
	active: boolean;
	unref(): FakeTimer;
}

const clock: { now: number; seq: number; timers: FakeTimer[] } = { now: 0, seq: 0, timers: [] };

function schedule(run: () => void, delay: number, every: number | null): FakeTimer {
	clock.seq += 1;
	const timer: FakeTimer = {
		id: clock.seq,
		at: clock.now + delay,
		every,
		run,
		active: true,
		unref() {
			return timer;
		},
	};
	clock.timers.push(timer);
	return timer;
}

function cancel(handle: unknown): void {
	const found = clock.timers.find((timer) => timer === handle);
	if (found !== undefined) found.active = false;
}

function advanceTo(target: number, inclusive: boolean): void {
	while (true) {
		let next: FakeTimer | undefined;
		for (const timer of clock.timers) {
			if (!timer.active) continue;
			if (inclusive ? timer.at > target : timer.at >= target) continue;
			if (next === undefined || timer.at < next.at || (timer.at === next.at && timer.id < next.id)) next = timer;
		}
		if (next === undefined) break;
		clock.now = next.at;
		if (next.every === null) next.active = false;
		else next.at += next.every;
		next.run();
	}
	clock.now = target;
}

function withFakeTimers(body: () => void): void {
	const saved = {
		setInterval: globalThis.setInterval,
		setTimeout: globalThis.setTimeout,
		clearInterval: globalThis.clearInterval,
		clearTimeout: globalThis.clearTimeout,
	};
	clock.timers = [];
	globalThis.setInterval = ((run: () => void, ms: number) => schedule(run, ms, ms)) as unknown as typeof setInterval;
	globalThis.setTimeout = ((run: () => void, ms: number) => schedule(run, ms, null)) as unknown as typeof setTimeout;
	globalThis.clearInterval = cancel as unknown as typeof clearInterval;
	globalThis.clearTimeout = cancel as unknown as typeof clearTimeout;
	try {
		body();
	} finally {
		globalThis.setInterval = saved.setInterval;
		globalThis.setTimeout = saved.setTimeout;
		globalThis.clearInterval = saved.clearInterval;
		globalThis.clearTimeout = saved.clearTimeout;
		clock.timers = [];
	}
}

const PREVIOUS = Buffer.from([0, 0, 0, 1]);
const TARGET = Buffer.from([0, 0, 0, 2]);

function same(left: Uint8Array, right: Uint8Array): boolean {
	return left.length === right.length && left.every((value, index) => value === right[index]);
}

const sky: { front: Uint8Array | null; targetSeen: number; restores: unknown[] } = {
	front: null,
	targetSeen: 0,
	restores: [],
};

mock.module("./macos-ffi/skylight.js", () => ({
	frontProcessSerialNumber: () => {
		if (sky.front !== null && same(sky.front, TARGET)) sky.targetSeen += 1;
		return sky.front;
	},
	processSerialNumbersMatch: (left: Uint8Array, right: Uint8Array) => same(left, right),
	restoreFrontProcessNoWindows: (guard: { readonly previousPsn: Uint8Array }) => {
		sky.restores.push(guard);
		sky.front = guard.previousPsn;
	},
}));

mock.module("./macos-ffi/event-flags.js", () => ({ readHidKeyDown: () => false }));
mock.module("./macos-physical-intent.js", () => ({
	hidPhysicalInputProbe: {},
	secondsSinceKeyDown: () => 10,
	TYPING_PAUSE_SECONDS: 0.8,
}));

const { watchForFocusSteal } = await import("./macos-focus-watch.js");

function reset(): void {
	sky.front = PREVIOUS;
	sky.targetSeen = 0;
	sky.restores = [];
}

/** How long a press holds the button down: longer than the 50 ms the devices are sampled at after the poll window. */
const PRESS_MILLISECONDS = 80;

interface Timeline {
	readonly t0: number;
	readonly flip: number;
	/** When the mouse button goes down, for PRESS_MILLISECONDS; before 0 is before the watch began. */
	readonly mouse: number | null;
	readonly command: readonly [number, number] | null;
	readonly deliberate: boolean;
}

const timelineGen: Gen<Timeline> = (random) => {
	const t0 = random.pick([0, 1, 17, 1_000_000, random.int(0, 100_000)]);
	if (random.bool()) {
		const flip = random.int(1, 790);
		if (flip >= 50 && random.bool()) {
			const duration = random.int(50, flip);
			const start = random.int(0, flip - duration);
			return { t0, flip, mouse: null, command: [start, start + duration], deliberate: true };
		}
		return { t0, flip, mouse: random.int(0, flip), command: null, deliberate: true };
	}
	return {
		t0,
		flip: random.int(1, 299),
		mouse: random.bool() ? null : random.int(-800, -PRESS_MILLISECONDS - 1),
		command: null,
		deliberate: false,
	};
};

const QUIET: Probe = {
	mouseButtonDown: () => false,
	switchKeyDown: () => false,
	pointer: () => ({ x: 640, y: 480 }),
	targetAt: () => undefined,
};

function probeFor(timeline: Timeline): Probe {
	const relative = (): number => clock.now - timeline.t0;
	return {
		...QUIET,
		switchKeyDown: () =>
			timeline.command !== null && relative() >= timeline.command[0] && relative() <= timeline.command[1],
		mouseButtonDown: () =>
			timeline.mouse !== null && relative() >= timeline.mouse && relative() <= timeline.mouse + PRESS_MILLISECONDS,
	};
}

describe("watchForFocusSteal properties", () => {
	it("a slow pointer hit test cannot restore over a changed or unknown front", () => {
		for (let i = 0; i < 100; i += 1) {
			reset();
			withFakeTimers(() => {
				clock.now = 0;
				watchForFocusSteal(
					{ previousPsn: PREVIOUS, targetPsn: TARGET },
					{
						physicalInput: {
							...QUIET,
							targetAt: () => {
								sky.front = i % 2 === 0 ? null : Buffer.from([0, 0, 0, 3]);
								return undefined;
							},
						},
						nowMilliseconds: () => clock.now,
					},
				);
				sky.front = TARGET;
				advanceTo(10, true);
				sky.front = TARGET;
				advanceTo(1000, true);
				expect(sky.restores).toEqual([]);
			});
		}
	});

	it("#given a timeline of physical input and a target taking the front #when the watch runs on a fake clock #then deliberate switches are never restored and background steals are (fix ff683f8)", () => {
		const run = forAll(
			timelineGen,
			(timeline) => {
				reset();
				withFakeTimers(() => {
					clock.now = timeline.t0;
					watchForFocusSteal(
						{ previousPsn: PREVIOUS, targetPsn: TARGET },
						{ physicalInput: probeFor(timeline), nowMilliseconds: () => clock.now },
					);
					advanceTo(timeline.t0 + timeline.flip, false);
					sky.front = TARGET;
					advanceTo(timeline.t0 + 1000, true);
				});
				if (timeline.deliberate) {
					expect(sky.restores.length).toBe(0);
					expect(sky.targetSeen).toBe(1);
				} else {
					expect(sky.restores.length).toBeGreaterThanOrEqual(1);
				}
			},
			{ cases: 150 },
		);
		expect(run.cases).toBe(150);
	});

	it("#given two overlapping watches where one judges the switch deliberate #when that watch stops #then the other keeps its timers and restores later steals (invariant inv-829)", () => {
		const gapGen: Gen<readonly [number, number]> = (random) => {
			const first = random.int(1, 280);
			const tick = Math.ceil(first / 10) * 10;
			return [first, random.int(tick + 1, 295)];
		};
		const run = forAll(
			gapGen,
			([first, second]) => {
				reset();
				const guardA = { previousPsn: PREVIOUS, targetPsn: TARGET };
				const guardB = { previousPsn: PREVIOUS, targetPsn: TARGET };
				withFakeTimers(() => {
					clock.now = 0;
					watchForFocusSteal(guardA, {
						physicalInput: { ...QUIET, switchKeyDown: () => true },
						nowMilliseconds: () => clock.now,
					});
					watchForFocusSteal(guardB, { physicalInput: QUIET, nowMilliseconds: () => clock.now });
					advanceTo(first, false);
					sky.front = TARGET;
					advanceTo(second, false);
					sky.front = TARGET;
					advanceTo(1000, true);
				});
				expect(sky.restores.length).toBeGreaterThanOrEqual(2);
				expect(sky.restores.every((guard) => guard === guardB)).toBe(true);
			},
			{ cases: 100 },
		);
		expect(run.cases).toBe(100);
	});
});

import { describe, expect, it } from "bun:test";

import {
	type AxEventWaiter,
	AxEventWatches,
	type AxObserverHandle,
	createAxEventWaiter,
	isAxObserverAvailable,
	waitForAxQuiet,
} from "./ax-observer.js";

/** Observers whose events are queued by the test and delivered by the next drain, on a clock the test moves. */
function fakeObservers() {
	const clock = { value: 1_000 };
	const queued = new Map<number, number>();
	const onEvents = new Map<number, () => void>();
	const opened: number[] = [];
	const closed: number[] = [];
	const watches = new AxEventWatches(
		(pid, onEvent): AxObserverHandle => {
			opened.push(pid);
			onEvents.set(pid, onEvent);
			return {
				drain(milliseconds: number): void {
					clock.value += milliseconds;
					for (let event = queued.get(pid) ?? 0; event > 0; event -= 1) onEvent();
					queued.set(pid, 0);
				},
				close(): void {
					closed.push(pid);
				},
			};
		},
		() => clock.value,
	);
	return { clock, watches, opened, closed, send: (pid: number, events = 1) => queued.set(pid, events) };
}

function scriptedWaiter(drains: readonly number[], clock: { value: number }): AxEventWaiter {
	let call = 0;
	return {
		drain(milliseconds: number): number {
			clock.value += milliseconds;
			const result = drains[call] ?? 0;
			call += 1;
			return result;
		},
		release(): void {},
	};
}

describe("#given a waiter that reports no events #when the quiet period runs #then it returns after one window", () => {
	it("costs a single quiet window", () => {
		const clock = { value: 0 };
		const waiter = scriptedWaiter([0], clock);

		const outcome = waitForAxQuiet(waiter, { quietMs: 60, deadlineMs: 300, now: () => clock.value });

		expect(outcome).toEqual({ quiet: true, events: 0, elapsedMs: 60 });
	});
});

describe("#given a waiter that keeps reporting events #when the deadline elapses #then it reports the busy outcome", () => {
	it("starts a full quiet window when activity interrupts the remaining wait", () => {
		const clock = { value: 0 };
		const waiter = scriptedWaiter([1, 0], clock);
		const outcome = waitForAxQuiet(waiter, {
			quietMs: 40,
			alreadyQuietMs: 15,
			deadlineMs: 300,
			now: () => clock.value,
		});
		expect(outcome).toEqual({ quiet: true, events: 1, elapsedMs: 65 });
	});

	it("keeps waiting until the deadline and reports not quiet", () => {
		const clock = { value: 0 };
		const waiter = scriptedWaiter([1, 1, 1, 1, 1, 1], clock);

		const outcome = waitForAxQuiet(waiter, { quietMs: 60, deadlineMs: 150, now: () => clock.value });

		expect(outcome.quiet).toBe(false);
		expect(outcome.events).toBeGreaterThanOrEqual(3);
		expect(outcome.elapsedMs).toBeLessThanOrEqual(151);
	});
});

describe("#given a waiter that goes quiet after activity #when the quiet period runs #then it settles after the activity", () => {
	it("adds up the events seen before quiet", () => {
		const clock = { value: 0 };
		const waiter = scriptedWaiter([3, 0], clock);

		const outcome = waitForAxQuiet(waiter, { quietMs: 60, deadlineMs: 300, now: () => clock.value });

		expect(outcome).toEqual({ quiet: true, events: 3, elapsedMs: 120 });
	});
});

describe("#given a settle deadline that is already spent #when the quiet period runs #then it returns immediately", () => {
	it("does not drain", () => {
		const clock = { value: 0 };
		const waiter = scriptedWaiter([5], clock);

		const outcome = waitForAxQuiet(waiter, { quietMs: 60, deadlineMs: 0, now: () => clock.value });

		expect(outcome).toEqual({ quiet: true, events: 0, elapsedMs: 0 });
		expect(clock.value).toBe(0);
	});
});

describe("#given an unusable application id #when a waiter is requested #then none is created", () => {
	it.each([0, -1, 1.5, Number.NaN])("returns null for pid %s", (pid) => {
		expect(createAxEventWaiter(pid)).toBeNull();
	});
});

describe("AxEventWatches #given an app read again #when its observer is kept #then a read knows how long the app has been quiet", () => {
	it("keeps one observer per app and dates its last event to the drain that delivered it", () => {
		const { clock, watches, opened, send } = fakeObservers();
		const first = watches.watch(42);
		if (first === null) throw new Error("no watch");
		expect(first.lastEventAt()).toBe(1_000);
		send(42, 2);
		clock.value = 1_500;
		expect(first.drain(0)).toBe(2);
		expect(first.lastEventAt()).toBe(1_500);
		first.release();

		clock.value = 2_000;
		const second = watches.watch(42);
		expect(second?.drain(0)).toBe(0);
		expect(second?.lastEventAt()).toBe(1_500);
		expect(opened).toEqual([42]);
	});

	it("counts events from each waiter's own start, so two reads at once both see an event either one delivered", () => {
		const { watches, send } = fakeObservers();
		const one = watches.watch(42);
		const two = watches.watch(42);
		send(42, 3);

		expect(one?.drain(0)).toBe(3);
		expect(two?.drain(0)).toBe(3);
		expect(one?.drain(0)).toBe(0);
		expect(one?.drain(-1)).toBe(0);
	});

	it("stops counting for a released waiter, and releasing twice holds the observer once", () => {
		const { clock, watches, closed, send } = fakeObservers();
		const waiter = watches.watch(42);
		waiter?.release();
		waiter?.release();
		send(42);
		expect(waiter?.drain(0)).toBe(0);

		clock.value += 60_001;
		watches.watch(7)?.release();
		expect(closed).toEqual([42]);
	});

	it("closes an observer nobody read for a minute, but never one a read still holds", () => {
		const { clock, watches, closed, opened } = fakeObservers();
		watches.watch(1)?.release();
		const held = watches.watch(2);
		clock.value += 60_001;
		watches.watch(3);

		expect(closed).toEqual([1]);
		held?.release();
		watches.watch(1);
		expect(opened).toEqual([1, 2, 3, 1]);
	});

	it("keeps at most sixteen idle observers, closing the oldest first", () => {
		const { watches, closed } = fakeObservers();
		for (let pid = 1; pid <= 17; pid += 1) watches.watch(pid)?.release();

		expect(closed).toEqual([1]);
	});

	it("opens nothing for an unusable pid, and answers none when the app cannot be observed", () => {
		const { watches, opened } = fakeObservers();
		for (const pid of [0, -1, 1.5, Number.NaN]) expect(watches.watch(pid)).toBeNull();
		expect(opened).toEqual([]);
		expect(new AxEventWatches(() => null).watch(42)).toBeNull();
	});
});

describe("#given this macOS host #when the observer is probed #then the platform calls are present", () => {
	it("reports availability", () => {
		expect(isAxObserverAvailable()).toBe(true);
	});
});

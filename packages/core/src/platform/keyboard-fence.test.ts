import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { vi } from "@opencua/test-support";

import {
	KEYBOARD_FENCE_DEADLINE_MS,
	KEYBOARD_FENCE_QUIET_MS,
	KEYBOARD_FENCE_REACTION_MS,
	PendingWrites,
	WRITE_SETTLE_DEADLINE_MS,
	WRITE_SETTLE_REACTION_MS,
	awaitAccessibilityWriteSettled,
	awaitKeyboardFence,
} from "./keyboard-fence.js";
import { AxEventWatches } from "./macos-ffi/ax-observer.js";

/** A simulated app: its accessibility notifications fire at the given times on a virtual clock. */
function simulatedApp(eventTimes: readonly number[]) {
	let time = 0;
	let released = 0;
	const pending = [...eventTimes];
	const clock = {
		now: () => time,
		sleep: async (milliseconds: number) => {
			time += milliseconds;
		},
	};
	const waiter = {
		// Like CFRunLoopRunInMode, a drain returns as soon as one notification was handled.
		drain(milliseconds: number): number {
			const until = time + milliseconds;
			const next = pending[0];
			if (next !== undefined && next <= until) {
				pending.shift();
				time = Math.max(time, next);
				return 1;
			}
			time = until;
			return 0;
		},
		release() {
			released += 1;
		},
	};
	return {
		clock,
		waiter,
		released: () => released,
		advance: (ms: number) => {
			time += ms;
		},
	};
}

describe("#given text typed through accessibility after keyboard input", () => {
	it("#when no key was posted to the app #then typing proceeds at once without subscribing", async () => {
		const app = simulatedApp([]);
		const openWaiter = vi.fn(() => app.waiter);

		const outcome = await awaitKeyboardFence(undefined, openWaiter, app.clock);

		expect(outcome.waited).toBe(false);
		expect(openWaiter).not.toHaveBeenCalled();
	});

	it("#when the keys were posted long ago #then typing proceeds at once", async () => {
		const app = simulatedApp([]);
		app.advance(10_000);
		const openWaiter = vi.fn(() => app.waiter);

		const outcome = await awaitKeyboardFence(0, openWaiter, app.clock);

		expect(outcome.waited).toBe(false);
		expect(openWaiter).not.toHaveBeenCalled();
	});

	it("#when the app handles Cmd+A after a delay #then typing waits until the selection change has landed and settled", async () => {
		// given: Cmd+A posted at t=0, the app reports its selection change at t=70 and a value echo at t=90
		const app = simulatedApp([70, 90]);

		// when
		const outcome = await awaitKeyboardFence(0, () => app.waiter, app.clock);

		// then: the write happens only after the last reaction plus one quiet window
		expect(outcome.events).toBe(2);
		expect(app.clock.now()).toBeGreaterThanOrEqual(90 + KEYBOARD_FENCE_QUIET_MS);
		expect(app.released()).toBe(1);
	});

	it("#when the app never reports anything #then typing waits out the reaction window and no longer", async () => {
		const app = simulatedApp([]);

		const outcome = await awaitKeyboardFence(0, () => app.waiter, app.clock);

		expect(outcome.events).toBe(0);
		expect(app.clock.now()).toBe(KEYBOARD_FENCE_REACTION_MS);
		expect(app.released()).toBe(1);
	});

	it("#when the app keeps reporting changes #then the wait is capped by the deadline", async () => {
		const chatter = Array.from({ length: 100 }, (_, index) => 10 + index * 10);
		const app = simulatedApp(chatter);

		await awaitKeyboardFence(0, () => app.waiter, app.clock);

		expect(app.clock.now()).toBe(KEYBOARD_FENCE_DEADLINE_MS);
		expect(app.released()).toBe(1);
	});

	it("#when accessibility notifications are unavailable #then typing waits out the rest of the reaction window", async () => {
		const app = simulatedApp([]);
		app.advance(40);

		const outcome = await awaitKeyboardFence(0, () => null, app.clock);

		expect(outcome.waited).toBe(true);
		expect(app.clock.now()).toBe(KEYBOARD_FENCE_REACTION_MS);
	});
});

describe("#given a text write made through accessibility #when the next action is about to run", () => {
	it("#then it waits until the app has reported the change and gone quiet", async () => {
		// TextEdit reports the edit ~100 ms after the write returns; a key sent before that closes or saves
		// the document as if nothing had changed.
		const app = simulatedApp([100, 120]);

		const outcome = await awaitAccessibilityWriteSettled(() => app.waiter, app.clock);

		expect(outcome.events).toBe(2);
		expect(app.clock.now()).toBeGreaterThanOrEqual(120 + KEYBOARD_FENCE_QUIET_MS);
		expect(app.released()).toBe(1);
	});

	it("#then an app that reports nothing is given the reaction window and no more", async () => {
		const app = simulatedApp([]);

		await awaitAccessibilityWriteSettled(() => app.waiter, app.clock);

		expect(app.clock.now()).toBe(WRITE_SETTLE_REACTION_MS);
	});

	it("#then a chatty app cannot hold the next action past the deadline", async () => {
		const app = simulatedApp(Array.from({ length: 100 }, (_, index) => 10 + index * 10));

		await awaitAccessibilityWriteSettled(() => app.waiter, app.clock);

		expect(app.clock.now()).toBe(WRITE_SETTLE_DEADLINE_MS);
	});
});

describe("#given a text write that no wait followed #when the next input to that app is about to go out", () => {
	it("#then input right after it waits until the app has taken the write in", async () => {
		const app = simulatedApp([100]);
		const writes = new PendingWrites(() => app.waiter, app.clock);
		writes.note(7);
		app.advance(30);

		await writes.settle(7);

		expect(app.clock.now()).toBe(100 + KEYBOARD_FENCE_QUIET_MS);
		expect(app.released()).toBe(1);
	});

	it.each([15, 75])("credits %i ms of quiet since a read delivered the write event", async (quiet) => {
		const app = simulatedApp([]);
		let pending = true;
		const watches = new AxEventWatches(
			(_pid, notify) => ({
				drain(ms) {
					app.advance(ms);
					if (pending) notify();
					pending = false;
				},
				close() {},
			}),
			() => 1_000_000 + app.clock.now(),
		);
		const writes = new PendingWrites((pid) => watches.watch(pid), app.clock);
		writes.note(7);
		app.advance(100);
		const reader = watches.watch(7);
		expect(reader?.drain(0)).toBe(1);
		reader?.release();
		app.advance(quiet);

		await writes.settle(7);

		expect(app.clock.now()).toBe(100 + Math.max(quiet, KEYBOARD_FENCE_QUIET_MS));
	});

	it("#then the time a read already took counts, and an app that stayed silent through it holds nothing back", async () => {
		const app = simulatedApp([]);
		const writes = new PendingWrites(() => app.waiter, app.clock);
		writes.note(7);
		app.advance(WRITE_SETTLE_REACTION_MS + 20);

		await writes.settle(7);

		expect(app.clock.now()).toBe(WRITE_SETTLE_REACTION_MS + 20);
		expect(app.released()).toBe(1);
	});

	it("#then input to another app does not wait, and a write is waited for once", async () => {
		const app = simulatedApp([]);
		const writes = new PendingWrites(() => app.waiter, app.clock);
		writes.note(7);

		await writes.settle(8);
		expect(app.clock.now()).toBe(0);
		await writes.settle(7);
		await writes.settle(7);

		expect(app.clock.now()).toBe(WRITE_SETTLE_REACTION_MS);
		expect(app.released()).toBe(1);
	});
});

describe("#given a text write #when no input to that app follows it", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it("#then its waiter is released at the deadline without another call", () => {
		const app = simulatedApp([]);
		const writes = new PendingWrites(() => app.waiter, app.clock);
		writes.note(7);

		vi.advanceTimersByTime(WRITE_SETTLE_DEADLINE_MS - 1);
		expect(app.released()).toBe(0);
		vi.advanceTimersByTime(1);

		expect(app.released()).toBe(1);
	});

	it("#then a later write keeps its waiter for its own deadline, not the earlier write's", () => {
		const app = simulatedApp([]);
		const writes = new PendingWrites(() => app.waiter, app.clock);
		writes.note(7);
		vi.advanceTimersByTime(WRITE_SETTLE_DEADLINE_MS - 1);
		writes.note(7);
		expect(app.released()).toBe(1);

		vi.advanceTimersByTime(WRITE_SETTLE_DEADLINE_MS - 1);
		expect(app.released()).toBe(1);
		vi.advanceTimersByTime(1);

		expect(app.released()).toBe(2);
	});
});

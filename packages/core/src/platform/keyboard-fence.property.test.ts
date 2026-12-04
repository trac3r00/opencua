import { expect, it, mock } from "bun:test";
import { forAllAsync, gen } from "@opencua/test-support";
import type { AxEventWaiter } from "./macos-ffi/ax-observer.js";

const deadlines: number[] = [];

mock.module("./macos-ffi/ax-observer.js", () => ({
	waitForAxQuiet: (_waiter: AxEventWaiter, options: { quietMs: number; deadlineMs: number; now: () => number }) => {
		deadlines.push(options.deadlineMs);
		return { events: 0 };
	},
}));

const { awaitKeyboardFence, awaitAccessibilityWriteSettled } = await import("./keyboard-fence.js");

interface Step {
	readonly advance: number;
	readonly result: number;
}

function fakeEnv(start: number, step: (timeout: number, call: number) => Step) {
	let time = start;
	let calls = 0;
	const clock = {
		now: () => time,
		sleep: async (milliseconds: number) => {
			time += milliseconds;
		},
	};
	const waiter: AxEventWaiter = {
		drain(milliseconds: number): number {
			calls += 1;
			if (calls > 1000) {
				throw new Error(`drain called more than 1000 times (timeout ${milliseconds})`);
			}
			const next = step(milliseconds, calls);
			time += next.advance;
			return next.result;
		},
		release() {},
	};
	return { clock, waiter, calls: () => calls };
}

it.failing(
	"#given a fence with keys posted in the future #when awaitKeyboardFence runs #then elapsedMs stays within the deadline (invariant inv-514)",
	async () => {
		const run = await forAllAsync(
			gen.tuple(gen.int(-1000, 100_000), gen.bool()),
			async ([offset, useWaiter]) => {
				const env = fakeEnv(10_000, (timeout) => ({ advance: timeout, result: 0 }));
				const outcome = await awaitKeyboardFence(10_000 + offset, () => (useWaiter ? env.waiter : null), env.clock);
				expect(outcome.elapsedMs).toBeLessThanOrEqual(400);
			},
			{ cases: 100 },
		);
		expect(run.cases).toBe(100);
	},
);

it.failing(
	"#given a non-finite lastKeyboardInputAt #when awaitKeyboardFence runs #then it terminates promptly with finite elapsedMs (invariant inv-515)",
	async () => {
		const run = await forAllAsync(
			gen.tuple(gen.pick([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]), gen.bool()),
			async ([at, useWaiter]) => {
				const env = fakeEnv(10_000, (timeout) => ({ advance: Number.isFinite(timeout) ? timeout : 40, result: 0 }));
				const outcome = await awaitKeyboardFence(at, () => (useWaiter ? env.waiter : null), env.clock);
				expect(Number.isFinite(outcome.elapsedMs)).toBe(true);
				expect(env.calls()).toBeLessThanOrEqual(10);
			},
			{ cases: 30 },
		);
		expect(run.cases).toBe(30);
	},
);

it.failing(
	"#given a first drain that overruns while hearing an event #when a fence runs #then waitForAxQuiet gets a positive deadline or is skipped (invariant inv-518)",
	async () => {
		const run = await forAllAsync(
			gen.tuple(gen.int(0, 1000), gen.bool()),
			async ([overrun, fence]) => {
				deadlines.length = 0;
				const env = fakeEnv(10_000, (timeout, call) =>
					call === 1 ? { advance: overrun, result: 1 } : { advance: timeout, result: 0 },
				);
				if (fence) {
					await awaitKeyboardFence(10_000, () => env.waiter, env.clock);
				} else {
					await awaitAccessibilityWriteSettled(() => env.waiter, env.clock);
				}
				for (const deadline of deadlines) {
					expect(deadline).toBeGreaterThan(0);
				}
			},
			{ cases: 100 },
		);
		expect(run.cases).toBe(100);
	},
);

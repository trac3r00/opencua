import { describe, expect, it, mock } from "bun:test";

import { exhaustive, forAll, gen } from "@opencua/test-support";

import type { AxEventWaiter } from "./ax-observer.js";

mock.module("./koffi.js", () => ({ koffi: {} }));
mock.module("./corefoundation.js", () => ({ cfRelease: () => {}, toCFString: () => ({}) }));
mock.module("./ax-timeout.js", () => ({ resolveAxMessagingTimeoutSeconds: () => 0 }));

const { waitForAxQuiet } = await import("./ax-observer.js");

const CALL_LIMIT = 5000;

describe("waitForAxQuiet properties", () => {
	it.failing(
		"#given any deadline quiet window and clock with an always noisy waiter #when waitForAxQuiet runs #then it terminates (invariant inv-625)",
		() => {
			const run = forAll(
				gen.record<{ deadlineMs: number; quietMs: number; clock: string }>({
					deadlineMs: gen.pick([Number.NaN, Number.POSITIVE_INFINITY, 1, 50, 300, 1e6]),
					quietMs: gen.pick([Number.NaN, -5, 0, 1, 60, Number.POSITIVE_INFINITY]),
					clock: gen.pick(["advance", "nan", "frozen"]),
				}),
				(input) => {
					const clock = { value: 0 };
					let calls = 0;
					const waiter: AxEventWaiter = {
						drain(milliseconds: number): number {
							calls += 1;
							if (calls > CALL_LIMIT) {
								throw new Error(`did not terminate after ${CALL_LIMIT} drains`);
							}
							if (input.clock === "advance") clock.value += milliseconds;
							return 1;
						},
						release(): void {},
					};
					const now = (): number => (input.clock === "nan" ? Number.NaN : clock.value);
					const outcome = waitForAxQuiet(waiter, { quietMs: input.quietMs, deadlineMs: input.deadlineMs, now });
					expect(typeof outcome.quiet).toBe("boolean");
				},
				{ cases: 100 },
			);
			expect(run.cases).toBe(100);
		},
	);

	it.failing(
		"#given any quietMs and deadlineMs #when waitForAxQuiet drains #then the window is finite and within [1, max(1, min(quietMs, remaining))] (invariant inv-626)",
		() => {
			const run = forAll(
				gen.record<{ quietMs: number; deadlineMs: number }>({
					quietMs: gen.pick([Number.NaN, -10, 0, 0.5, 1, 60, Number.POSITIVE_INFINITY]),
					deadlineMs: gen.pick([1, 50, 300, Number.POSITIVE_INFINITY]),
				}),
				(input) => {
					const windows: number[] = [];
					const waiter: AxEventWaiter = {
						drain(milliseconds: number): number {
							windows.push(milliseconds);
							return 0;
						},
						release(): void {},
					};
					waitForAxQuiet(waiter, { quietMs: input.quietMs, deadlineMs: input.deadlineMs, now: () => 0 });
					const first = windows[0];
					expect(first).toBeDefined();
					const value = first ?? Number.NaN;
					const upper = Math.max(1, Math.min(input.quietMs, input.deadlineMs));
					expect(Number.isFinite(value)).toBe(true);
					expect(value).toBeGreaterThanOrEqual(1);
					expect(value).toBeLessThanOrEqual(upper);
				},
				{ cases: 100 },
			);
			expect(run.cases).toBe(100);
		},
	);

	it.failing(
		"#given an arbitrary clock sequence and a finite noisy prefix #when waitForAxQuiet returns #then elapsedMs is finite non-negative and not quiet implies elapsedMs at least deadlineMs (invariant inv-628)",
		() => {
			const run = forAll(
				gen.record<{ prefix: number; times: number[]; deadlineMs: number }>({
					prefix: gen.int(0, 5),
					times: gen.array(gen.float(-1000, 1000), { min: 1, max: 8 }),
					deadlineMs: gen.float(1, 500),
				}),
				(input) => {
					let calls = 0;
					let tick = 0;
					const waiter: AxEventWaiter = {
						drain(): number {
							calls += 1;
							return calls <= input.prefix ? 1 : 0;
						},
						release(): void {},
					};
					const now = (): number => {
						const value = input.times[tick % input.times.length] ?? 0;
						tick += 1;
						return value;
					};
					const outcome = waitForAxQuiet(waiter, { quietMs: 60, deadlineMs: input.deadlineMs, now });
					expect(Number.isFinite(outcome.elapsedMs)).toBe(true);
					expect(outcome.elapsedMs).toBeGreaterThanOrEqual(0);
					if (!outcome.quiet) {
						expect(outcome.elapsedMs).toBeGreaterThanOrEqual(input.deadlineMs);
					}
				},
				{ cases: 200 },
			);
			expect(run.cases).toBe(200);
		},
	);

	it("#given a non-positive deadline and any quietMs #when waitForAxQuiet runs #then it reports quiet with zero events and zero elapsed without draining (invariant inv-630)", () => {
		const run = exhaustive<[number, number]>(
			[
				[Number.NEGATIVE_INFINITY, -1e9, -1, -0.5, 0, -0],
				[Number.NaN, -1, 0, 60, Number.POSITIVE_INFINITY],
			],
			(deadlineMs, quietMs) => {
				let calls = 0;
				const waiter: AxEventWaiter = {
					drain(): number {
						calls += 1;
						return 5;
					},
					release(): void {},
				};
				const outcome = waitForAxQuiet(waiter, { quietMs, deadlineMs, now: () => 42 });
				expect(calls).toBe(0);
				expect(outcome).toEqual({ quiet: true, events: 0, elapsedMs: 0 });
			},
		);
		expect(run.cases).toBe(30);
	});
});

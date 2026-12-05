import { describe, expect, it, mock } from "bun:test";
import type { AxEventWaiter } from "@opencua/core";
import { exhaustive, forAll, gen } from "@opencua/test-support";

interface QuietOptions {
	readonly quietMs: number;
	readonly deadlineMs: number;
	readonly now: () => number;
}

let quietImpl: (options: QuietOptions) => { readonly events: number } = () => ({ events: 0 });

mock.module("@opencua/core", () => ({
	createAxEventWaiter: () => null,
	waitForAxQuiet: (_waiter: unknown, options: QuietOptions) => quietImpl(options),
}));

const { settleDeferredOutcome } = await import("./deferred-settle.js");

function fakeWaiter(drain: (timeoutMs: number) => number, release: () => void): AxEventWaiter {
	return { drain, release } as unknown as AxEventWaiter;
}

function tickingClock(): () => number {
	let t = 0;
	return () => {
		t += 1;
		return t;
	};
}

describe("settleDeferredOutcome properties", () => {
	it.failing(
		"#given a frozen clock and a silent waiter #when settleDeferredOutcome runs #then the drain loop terminates (invariant inv-1262)",
		() => {
			quietImpl = () => ({ events: 0 });
			const run = forAll(
				gen.float(0.001, 1000),
				(deadlineMs) => {
					let calls = 0;
					const waiter = fakeWaiter(
						() => {
							calls += 1;
							if (calls >= 10000) throw new Error("guard");
							return 0;
						},
						() => {},
					);
					settleDeferredOutcome(1, { waiterFactory: () => waiter, now: () => 0, deadlineMs });
					expect(calls).toBeLessThan(10000);
				},
				{ cases: 20 },
			);
			expect(run.cases).toBe(20);
		},
	);

	it.failing(
		"#given arbitrary injected clocks #when settleDeferredOutcome returns #then settleMs is a non-negative finite integer within deadline plus one quiet window (invariant inv-1263)",
		() => {
			quietImpl = () => ({ events: 0 });
			const run = forAll(
				gen.record({
					deadlineMs: gen.int(-10, 1000),
					script: gen.array(gen.oneOf(gen.int(-100, 2000), gen.pick([Number.NaN, Number.POSITIVE_INFINITY])), {
						min: 4,
						max: 4,
					}),
				}),
				({ deadlineMs, script }) => {
					let i = 0;
					const now = (): number => {
						const value = script[i] ?? 0;
						i += 1;
						return value;
					};
					const waiter = fakeWaiter(
						() => 1,
						() => {},
					);
					const result = settleDeferredOutcome(1, { waiterFactory: () => waiter, now, deadlineMs, quietMs: 15 });
					expect(Number.isInteger(result.settleMs)).toBe(true);
					expect(result.settleMs).toBeGreaterThanOrEqual(0);
					expect(result.settleMs).toBeLessThanOrEqual(Math.max(0, deadlineMs) + 15);
				},
			);
			expect(run.cases).toBe(200);
		},
	);

	it.failing(
		"#given scripted drain results #when settleDeferredOutcome returns #then events is a non-negative integer equal to drained plus quiet events (invariant inv-1264)",
		() => {
			const run = forAll(
				gen.record({
					drains: gen.array(gen.pick([-1, 0, 1, 5, Number.NaN, 0.5]), { min: 0, max: 20 }),
					quietEvents: gen.int(0, 3),
				}),
				({ drains, quietEvents }) => {
					let quietCalled = false;
					quietImpl = () => {
						quietCalled = true;
						return { events: quietEvents };
					};
					let i = 0;
					let sum = 0;
					const waiter = fakeWaiter(
						() => {
							const value = drains[i] ?? 0;
							i += 1;
							sum += value;
							return value;
						},
						() => {},
					);
					const result = settleDeferredOutcome(1, {
						waiterFactory: () => waiter,
						now: tickingClock(),
						deadlineMs: 100,
					});
					const expected = sum + (quietCalled ? quietEvents : 0);
					expect(Object.is(result.events, expected)).toBe(true);
					expect(Number.isInteger(result.events)).toBe(true);
					expect(result.events).toBeGreaterThanOrEqual(0);
				},
			);
			expect(run.cases).toBe(200);
		},
	);

	it.failing(
		"#given quietMs and deadlineMs edge values #when the waiter is drained #then every drain timeout is finite positive and at most min of quiet and deadline (invariant inv-1265)",
		() => {
			quietImpl = () => ({ events: 0 });
			const run = exhaustive<[number, number]>(
				[
					[-5, 0, 0.5, 15, Number.NaN, Number.POSITIVE_INFINITY],
					[0, 1, 100, Number.POSITIVE_INFINITY],
				],
				(quietMs, deadlineMs) => {
					const timeouts: number[] = [];
					const waiter = fakeWaiter(
						(timeoutMs) => {
							timeouts.push(timeoutMs);
							return timeouts.length >= 3 ? 1 : 0;
						},
						() => {},
					);
					settleDeferredOutcome(1, { waiterFactory: () => waiter, now: tickingClock(), quietMs, deadlineMs });
					for (const t of timeouts) {
						expect(Number.isFinite(t)).toBe(true);
						expect(t).toBeGreaterThan(0);
						expect(t).toBeLessThanOrEqual(Math.min(quietMs, deadlineMs));
					}
				},
			);
			expect(run.cases).toBe(24);
		},
	);

	it.failing(
		"#given scripted waiters including throwing drains and releases #when settleDeferredOutcome runs #then release is called once per created waiter and the call never throws (invariant inv-1267)",
		() => {
			quietImpl = () => ({ events: 0 });
			const run = forAll(
				gen.record({
					factoryNull: gen.bool(0.2),
					script: gen.array(gen.pick(["zero", "one", "throw"]), { min: 0, max: 10 }),
					releaseThrows: gen.bool(0.3),
					deadlineMs: gen.int(0, 50),
				}),
				({ factoryNull, script, releaseThrows, deadlineMs }) => {
					let releases = 0;
					let i = 0;
					const waiter = fakeWaiter(
						() => {
							const step = script[i] ?? "zero";
							i += 1;
							if (step === "throw") throw new Error("drain failed");
							return step === "one" ? 1 : 0;
						},
						() => {
							releases += 1;
							if (releaseThrows) throw new Error("release failed");
						},
					);
					let threw = false;
					try {
						settleDeferredOutcome(1, {
							waiterFactory: () => (factoryNull ? null : waiter),
							now: tickingClock(),
							deadlineMs,
						});
					} catch {
						threw = true;
					}
					expect(threw).toBe(false);
					expect(releases).toBe(factoryNull ? 0 : 1);
				},
			);
			expect(run.cases).toBe(200);
		},
	);
});

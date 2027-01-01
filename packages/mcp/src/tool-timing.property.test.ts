import { describe, expect, it } from "bun:test";
import { exhaustive, forAll, forAllAsync, gen } from "@opencua/test-support";
import type { Gen } from "@opencua/test-support";
import type { ToolContent, ToolResult } from "./tool-result.js";
import { type HeartbeatTimer, TimingHeartbeat, ToolUsageRegistry, mergeTiming } from "./tool-timing.js";

type Timing = Parameters<typeof mergeTiming>[1];
type Op = "start" | "stop" | "tick" | "resolve" | "throw" | "clock";

const texts: readonly string[] = [
	"plain",
	"",
	"{",
	'{"a":1}',
	'{"a":1,"a":2}',
	'{"__proto__":{"x":1},"k":"v"}',
	'{"timing_ms":{"capture":3}}',
	'{"timing_ms":[1,2]}',
	'{"timing_ms":"s"}',
	'{"timing_ms":null}',
	'{"timing_ms":7}',
	"[1,2]",
	"3",
	"null",
	'"s"',
	`${'{"a":'.repeat(40)}1${"}".repeat(40)}`,
	'{"é한😀":[{"n":-0.5}]}',
];

const contentGen: Gen<ToolContent> = gen.oneOf<ToolContent>(
	gen.map(gen.pick(texts), (text): ToolContent => ({ type: "text", text })),
	gen.map(gen.string(), (text): ToolContent => ({ type: "text", text })),
	gen.constant<ToolContent>({ type: "image", data: "aW1hZ2U=", mimeType: "image/png" }),
);

const numberGen = gen.pick([0, 1.5, -0, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 1e308, 42]);

const timingGen: Gen<Timing> = gen.map(
	gen.tuple(numberGen, numberGen, gen.bool()),
	([total, handler, has]): Timing => (has ? { total, handler } : { total }),
);

const resultGen: Gen<ToolResult> = gen.map(
	gen.tuple(gen.array(contentGen, { max: 5 }), gen.pick([0, 1, 2])),
	([content, flag]): ToolResult => (flag === 0 ? { content } : { content, isError: flag === 1 }),
);

const sanitize = (value: number): number => (Number.isFinite(value) ? Math.max(0, value) : 0);

describe("tool-timing properties", () => {
	it("#given any tool result and timing #when mergeTiming runs #then it never throws, never mutates inputs, keeps isError and grows content by at most one (invariant inv-1653)", () => {
		const run = forAll(
			gen.tuple(resultGen, timingGen),
			([result, timing]) => {
				const resultBefore = structuredClone(result);
				const timingBefore = structuredClone(timing);
				const out = mergeTiming(result, timing);
				expect(result).toEqual(resultBefore);
				expect(timing).toEqual(timingBefore);
				expect("isError" in out).toBe("isError" in result);
				expect(out.isError).toBe(result.isError);
				const grown = out.content.length - result.content.length;
				expect(grown === 0 || grown === 1).toBe(true);
			},
			{ cases: 300 },
		);
		expect(run.cases).toBe(300);
	});

	it("#given any record sequence including huge or non-finite values #when snapshot is taken #then counters add up and every number is finite and non-negative (invariant inv-1650)", () => {
		const recordGen = gen.tuple<[string, number, boolean, number]>(
			gen.pick(["a", "b", "c"]),
			gen.pick([0, 1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -5, 1e308, 2.5]),
			gen.bool(),
			gen.pick([0, 1, 0.1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -7, 1e308, 3]),
		);
		const run = forAll(
			gen.array(recordGen, { max: 2000 }),
			(records) => {
				const registry = new ToolUsageRegistry(() => 5);
				for (const [name, duration, isError, bytes] of records) registry.record(name, duration, isError, bytes);
				const snap = registry.snapshot();
				expect(snap.calls).toBe(records.length);
				expect(snap.errors).toBeLessThanOrEqual(snap.calls);
				const tools = Object.values(snap.by_tool);
				expect(tools.reduce((sum, tool) => sum + tool.calls, 0)).toBe(snap.calls);
				expect(tools.reduce((sum, tool) => sum + tool.errors, 0)).toBe(snap.errors);
				expect(tools.reduce((sum, tool) => sum + tool.bytes, 0)).toBe(snap.total_bytes);
				const numbers = [
					snap.calls,
					snap.errors,
					snap.total_bytes,
					snap.p50_ms,
					snap.p95_ms,
					snap.max_ms,
					snap.slowest_ms,
					...tools.flatMap((tool) => [tool.calls, tool.errors, tool.bytes, tool.p50_ms, tool.max_ms]),
				];
				for (const value of numbers) {
					expect(Number.isFinite(value)).toBe(true);
					expect(value).toBeGreaterThanOrEqual(0);
				}
			},
			{ cases: 100, maxSize: 300 },
		);
		expect(run.cases).toBe(100);
	});

	it("#given random record sequences #when snapshot is taken #then quantiles are ordered, bounded by max and drawn from the samples (invariant inv-1652)", () => {
		const recordGen = gen.tuple<[string, number]>(
			gen.pick(["a", "b", "c"]),
			gen.oneOf(
				gen.pick([Number.NaN, -5, 0, 1.5, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -0]),
				gen.float(0, 5000),
			),
		);
		const run = forAll(
			gen.array(recordGen, { max: 1500 }),
			(records) => {
				const registry = new ToolUsageRegistry(() => 0);
				for (const [name, duration] of records) registry.record(name, duration, false, 0);
				const snap = registry.snapshot();
				expect(snap.p50_ms).toBeGreaterThanOrEqual(0);
				expect(snap.p50_ms).toBeLessThanOrEqual(snap.p95_ms);
				expect(snap.p95_ms).toBeLessThanOrEqual(snap.max_ms);
				expect(snap.max_ms).toBe(snap.slowest_ms);
				for (const tool of Object.values(snap.by_tool)) expect(tool.p50_ms).toBeLessThanOrEqual(tool.max_ms);
				if (records.length <= 512) {
					for (const tool of Object.values(snap.by_tool)) expect(tool.max_ms).toBeLessThanOrEqual(snap.max_ms);
					const values = records.map(([, duration]) => sanitize(duration));
					if (values.length > 0) {
						expect(values.includes(snap.p50_ms)).toBe(true);
						expect(values.includes(snap.p95_ms)).toBe(true);
					}
				}
			},
			{ cases: 40, maxSize: 1500 },
		);
		expect(run.cases).toBe(40);
	});

	it("#given random start stop tick resolve throw and clock sequences #when a heartbeat runs #then scheduling, cancelling and sends obey the lifecycle and a throwing send never blocks later sends (invariant inv-1656)", async () => {
		const ops: readonly Op[] = ["start", "stop", "tick", "resolve", "throw", "clock"];
		const run = await forAllAsync(
			gen.tuple<[string | number | undefined, Op[], number[]]>(
				gen.pick<string | number | undefined>(["t", 0, undefined]),
				gen.array(gen.pick(ops), { max: 30 }),
				gen.array(gen.pick([0, 500, 1000, 2500, -3000, 1e6, Number.NaN]), { min: 30, max: 30 }),
			),
			async ([token, sequence, clocks]) => {
				let clock = 0;
				let clockIndex = 0;
				let callback: (() => void) | undefined;
				let scheduled = 0;
				let scheduledAfterStop = false;
				let timer: HeartbeatTimer | undefined;
				const cancels: HeartbeatTimer[] = [];
				const resolvers: (() => void)[] = [];
				let inFlight = false;
				let throwNext = false;
				let sendCalls = 0;
				let stopped = false;
				const sent: number[] = [];
				const heartbeat = new TimingHeartbeat({
					progressToken: token,
					now: () => clock,
					schedule: (cb) => {
						scheduled++;
						if (stopped) scheduledAfterStop = true;
						callback = cb;
						const made: HeartbeatTimer = {};
						timer = made;
						return made;
					},
					cancel: (t) => {
						cancels.push(t);
					},
					send: (notification) => {
						sendCalls++;
						if (throwNext) {
							throwNext = false;
							throw new Error("sync send failure");
						}
						sent.push(notification.params.progress);
						return new Promise<void>((resolve) => {
							resolvers.push(resolve);
						});
					},
				});
				for (const op of sequence) {
					if (op === "start") heartbeat.start();
					else if (op === "stop") {
						heartbeat.stop();
						stopped = true;
					} else if (op === "throw") throwNext = true;
					else if (op === "clock") {
						clock = clocks[clockIndex % clocks.length] ?? 0;
						clockIndex++;
					} else if (op === "resolve") {
						const resolve = resolvers.shift();
						if (resolve !== undefined) {
							resolve();
							await Promise.resolve();
							await Promise.resolve();
							await Promise.resolve();
							inFlight = false;
						}
					} else if (callback !== undefined) {
						const before = sendCalls;
						let threw = false;
						try {
							callback();
						} catch {
							threw = true;
						}
						const called = sendCalls > before;
						if (stopped || inFlight) expect(called).toBe(false);
						else {
							expect(called).toBe(true);
							expect(threw).toBe(false);
							// A synchronous failure never creates a pending promise, even when the
							// timer isolates it. Only a resolver represents an outstanding send.
							inFlight = resolvers.length > 0;
						}
					}
					expect(scheduled).toBeLessThanOrEqual(1);
					if (token === undefined) expect(scheduled).toBe(0);
					expect(scheduledAfterStop).toBe(false);
					expect(cancels.length).toBeLessThanOrEqual(1);
					if (cancels.length === 1) expect(cancels[0]).toBe(timer);
					let previous = 0;
					for (const progress of sent) {
						expect(Number.isInteger(progress)).toBe(true);
						expect(progress).toBeGreaterThan(previous);
						previous = progress;
					}
				}
			},
			{ cases: 150 },
		);
		expect(run.cases).toBe(150);
	});

	it("#given a small fixed domain of timing shapes #when merged into an empty result #then the timing text is appended once (invariant inv-1653)", () => {
		const run = exhaustive<[number, boolean]>(
			[
				[0, 1.5, Number.NaN],
				[true, false],
			],
			(total, flag) => {
				const result: ToolResult = { content: [], isError: flag };
				const out = mergeTiming(result, { total });
				expect(out.content.length).toBe(1);
				expect(out.isError).toBe(flag);
				expect(result.content.length).toBe(0);
			},
		);
		expect(run.cases).toBe(6);
	});
});

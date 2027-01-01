import { describe, expect, it } from "bun:test";
import { seededTiming, seededToolResult } from "./seeded-tool-results.js";
import { withSnapshotRefs } from "./snapshot-refs.js";
import type { ToolContent, ToolResult } from "./tool-result.js";
import {
	type HeartbeatTimer,
	TimingHeartbeat,
	ToolUsageRegistry,
	finishToolResult,
	installToolTiming,
	mergeTiming,
} from "./tool-timing.js";

/** Timing goes into the last text item holding a JSON object; without one, it becomes its own text item. */
function referenceMergeTiming(result: ToolResult, timing: Record<string, number | undefined>): ToolResult {
	const content: ToolContent[] = [...result.content];
	const flag = result.isError === undefined ? {} : { isError: result.isError };
	for (let index = content.length - 1; index >= 0; index--) {
		const item = content[index];
		if (item?.type !== "text") continue;
		let parsed: unknown;
		try {
			parsed = JSON.parse(item.text);
		} catch {
			continue;
		}
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) continue;
		const existing = Object.fromEntries(Object.entries(parsed));
		const prior = existing["timing_ms"];
		const timing_ms = { ...(typeof prior === "object" && prior !== null ? prior : {}), ...timing };
		content[index] = { type: "text", text: JSON.stringify({ ...existing, timing_ms }) };
		return { content, ...flag };
	}
	const timingText: ToolContent = { type: "text", text: JSON.stringify({ timing_ms: timing }) };
	if (content.some((item) => item.type === "text")) content.unshift(timingText);
	else content.push(timingText);
	return { content, ...flag };
}

describe("#given 400 seeded tool results #when timing and refs are applied #then the bytes equal the reference", () => {
	it("merges timing exactly as the reference does", () => {
		for (let seed = 1; seed <= 400; seed += 1) {
			const result = seededToolResult(seed);
			const timing = seededTiming(seed);
			expect(JSON.stringify(mergeTiming(result, timing))).toBe(JSON.stringify(referenceMergeTiming(result, timing)));
		}
	});

	it("finishes a result in one pass to the bytes of refs projected over merged timing", () => {
		for (let seed = 1; seed <= 400; seed += 1) {
			const result = seededToolResult(seed);
			const timing = seededTiming(seed);
			expect(JSON.stringify(finishToolResult(result, timing))).toBe(
				JSON.stringify(withSnapshotRefs(referenceMergeTiming(result, timing))),
			);
		}
	});
});

describe("#given a tool usage registry #when samples exceed its bounded ring #then counters remain exact", () => {
	it("reports independent tail latency for each tool using only its latest 512 samples", () => {
		const registry = new ToolUsageRegistry();
		for (let i = 0; i < 512; i++) registry.record("read", 900, false, 10);
		for (let i = 1; i <= 512; i++) registry.record("read", i, false, 10);
		registry.record("write", 20, true, 2);
		expect(registry.snapshot().by_tool).toMatchObject({
			read: { calls: 1024, bytes: 10240, p50_ms: 256, p95_ms: 487, max_ms: 512 },
			write: { calls: 1, errors: 1, p50_ms: 20, p95_ms: 20, max_ms: 20 },
		});
	});

	it("retains exact calls, errors, and bytes after eviction", () => {
		const registry = new ToolUsageRegistry(() => 123);
		for (let index = 0; index < 600; index++) registry.record("capture", index, index % 3 === 0, 2);

		expect(registry.snapshot()).toMatchObject({
			since: 123,
			calls: 600,
			errors: 200,
			total_bytes: 1200,
			by_tool: { capture: { calls: 600, errors: 200, bytes: 1200 } },
		});
	});
});

describe("#given recorded latencies #when snapshotting #then quantiles use nearest rank", () => {
	it("reports p50 and p95 from sorted samples", () => {
		const registry = new ToolUsageRegistry();
		for (let duration = 1; duration <= 20; duration++) registry.record("read", duration, false, 0);

		expect(registry.snapshot()).toMatchObject({ p50_ms: 10, p95_ms: 19 });
	});
});

describe("#given JSON tool output #when timing is merged #then existing capture timing remains", () => {
	it("preserves structured results, metadata and text annotations through both timing paths", () => {
		for (const text of ['{"ok":true}', "plain text"]) {
			const item = { type: "text" as const, text, annotations: { priority: 0.5 } };
			const result = { content: [item], structuredContent: { value: 42 }, _meta: { source: "driver" } };
			for (const finish of [mergeTiming, finishToolResult]) {
				const timed = finish(result, { total: 1 });
				expect(timed).toMatchObject({ structuredContent: result.structuredContent, _meta: result._meta });
				expect(timed.content.at(-1)).toMatchObject({ annotations: item.annotations });
			}
		}
	});

	it("merges timing into the final JSON object", () => {
		const result = mergeTiming(
			{ content: [{ type: "text", text: '{"ok":true,"timing_ms":{"capture":12}}' }] },
			{ total: 20, handler: 8 },
		);

		expect(JSON.parse(result.content[0]?.type === "text" ? result.content[0].text : "{}")).toEqual({
			ok: true,
			timing_ms: { capture: 12, total: 20, handler: 8 },
		});
	});
});

describe("#given text and image content #when timing is merged #then content is preserved", () => {
	it("prepends timing so the original final text item stays the payload", () => {
		const result = mergeTiming(
			{
				content: [
					{ type: "text", text: "plain response" },
					{ type: "image", data: "aW1hZ2U=", mimeType: "image/png" },
				],
			},
			{ total: 9 },
		);

		expect(result.content).toEqual([
			{ type: "text", text: '{"timing_ms":{"total":9}}' },
			{ type: "text", text: "plain response" },
			{ type: "image", data: "aW1hZ2U=", mimeType: "image/png" },
		]);
	});

	it("keeps a JSON array payload last instead of replacing it with timing", () => {
		const result = mergeTiming({ content: [{ type: "text", text: '[{"worker_id":"w1"}]' }] }, { total: 4 });

		expect(result.content).toEqual([
			{ type: "text", text: '{"timing_ms":{"total":4}}' },
			{ type: "text", text: '[{"worker_id":"w1"}]' },
		]);
	});
});

describe("#given an error result #when timing is merged #then the error flag is preserved", () => {
	it("keeps isError true", () => {
		expect(mergeTiming({ content: [], isError: true }, { total: 1 }).isError).toBe(true);
	});
});

describe("#given a progress token #when a heartbeat runs #then progress increases without overlap and stops once", () => {
	it("sends increasing progress and cancels exactly once", async () => {
		let now = 0;
		let callback: (() => void) | undefined;
		let clears = 0;
		let active = false;
		const sent: number[] = [];
		let releaseFirst: (() => void) | undefined;
		const heartbeat = new TimingHeartbeat({
			progressToken: "token",
			send: (notification) => {
				expect(notification.method).toBe("notifications/progress");
				expect(notification.params.progressToken).toBe("token");
				if (active) throw new Error("overlapping heartbeat send");
				active = true;
				sent.push(notification.params.progress);
				if (sent.length === 1) {
					return new Promise<void>((resolve) => {
						releaseFirst = () => {
							active = false;
							resolve();
						};
					});
				}
				active = false;
				return undefined;
			},
			now: () => now,
			schedule: (fn, _delayMs): HeartbeatTimer => {
				callback = fn;
				return {};
			},
			cancel: (_timer) => {
				clears++;
			},
		});

		heartbeat.start();
		now = 1000;
		callback?.();
		callback?.();
		releaseFirst?.();
		await Promise.resolve();
		now = 2000;
		callback?.();
		await Promise.resolve();
		heartbeat.stop();
		heartbeat.stop();
		callback?.();

		expect(sent).toEqual([1, 2]);
		expect(clears).toBe(1);
	});

	it("recovers after both synchronous and asynchronous send failures", async () => {
		let tick: (() => void) | undefined;
		let sends = 0;
		const heartbeat = new TimingHeartbeat({
			progressToken: 0,
			now: () => Number.NaN,
			schedule: (fn) => {
				tick = fn;
				return {};
			},
			cancel: () => {},
			send: () => {
				sends++;
				if (sends === 1) throw new Error("disconnected");
				if (sends === 2) return Promise.reject(new Error("rejected"));
				return undefined;
			},
		});
		heartbeat.start();
		tick?.();
		tick?.();
		await Promise.resolve();
		tick?.();
		heartbeat.stop();
		tick?.();
		expect(sends).toBe(3);
	});

	it("does not schedule without a progress token", () => {
		let schedules = 0;
		const heartbeat = new TimingHeartbeat({
			progressToken: undefined,
			send: () => undefined,
			schedule: () => {
				schedules++;
				return {};
			},
		});

		heartbeat.start();

		expect(schedules).toBe(0);
	});
});

describe("#given installToolTiming #when tools run #then replies carry trace_id, separated timing phases, and metadata-only traces", () => {
	it("records trace_id, handler/format/total timings, per-app stats and wrong-window failures without screen content", async () => {
		const registered = new Map<string, (...args: unknown[]) => Promise<ToolResult>>();
		const fakeServer = {
			registerTool: (name: string, _config: unknown, callback: (...args: unknown[]) => Promise<ToolResult>) => {
				registered.set(name, callback);
			},
		};
		const usage = new ToolUsageRegistry(() => 500);
		installToolTiming(fakeServer as never, usage);

		fakeServer.registerTool("click", { inputSchema: {} }, async () => ({
			content: [
				{
					type: "text",
					text: JSON.stringify({
						actionDispatched: true,
						effect: "confirmed",
						ocrText: "secret-screen-payload",
					}),
				},
			],
		}));
		fakeServer.registerTool("type_text", { inputSchema: {} }, async () => ({
			isError: true,
			content: [
				{
					type: "text",
					text: JSON.stringify({
						actionDispatched: false,
						effect: "refused",
						reason: "window-changed",
					}),
				},
			],
		}));

		const okRes = await registered.get("click")?.({ app: "System Settings" }, { _meta: { traceId: "tr_custom_1" } });
		const okBody = JSON.parse(okRes?.content[0]?.type === "text" ? okRes.content[0].text : "{}") as Record<
			string,
			unknown
		>;
		expect(okBody["trace_id"]).toBe("tr_custom_1");
		expect(okBody["timing_ms"]).toMatchObject({
			handler: expect.any(Number),
			format: expect.any(Number),
			total: expect.any(Number),
			bytes: expect.any(Number),
		});

		const errRes = await registered.get("type_text")?.({ app: "System Settings" }, {});
		const errBody = JSON.parse(errRes?.content[0]?.type === "text" ? errRes.content[0].text : "{}") as Record<
			string,
			unknown
		>;
		expect(errBody["trace_id"]).toEqual(expect.stringMatching(/^tr_[0-9a-f]{12}$/));

		const baseSnap = usage.snapshot();
		expect(baseSnap.by_app).toBeUndefined();
		expect(baseSnap.recent_traces).toBeUndefined();

		const tracedSnap = usage.snapshot({ includeTraces: true });
		expect(tracedSnap.by_app?.["System Settings"]).toMatchObject({
			calls: 2,
			errors: 1,
			wrong_window: 1,
		});
		expect(tracedSnap.recent_traces).toHaveLength(2);
		expect(tracedSnap.recent_traces?.[0]).toMatchObject({
			trace_id: "tr_custom_1",
			tool: "click",
			app: "System Settings",
			ok: true,
			effect: "confirmed",
			verified: true,
		});
		expect(tracedSnap.recent_traces?.[1]).toMatchObject({
			tool: "type_text",
			app: "System Settings",
			ok: false,
			reason: "window-changed",
			wrong_window: true,
		});
		expect(JSON.stringify(tracedSnap.recent_traces)).not.toContain("secret-screen-payload");
	});
});

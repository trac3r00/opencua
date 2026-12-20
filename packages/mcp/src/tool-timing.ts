import { randomBytes } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { RequestHandlerExtra } from "@modelcontextprotocol/sdk/shared/protocol.js";
import { McpError } from "@modelcontextprotocol/sdk/types.js";
import type { CallToolResult, ServerNotification, ServerRequest } from "@modelcontextprotocol/sdk/types.js";
import {
	parseJsonObject,
	resolveSnapshotRefs,
	withSnapshotRefFormat,
	withSnapshotRefText,
	withSnapshotRefs,
} from "./snapshot-refs.js";
import { failurePayload } from "./tool-errors.js";
import type { ToolContent, ToolResult } from "./tool-result.js";

const MAX_SAMPLES = 512;
const MAX_TRACES = 128;

export interface ToolTraceEntry {
	readonly trace_id: string;
	readonly tool: string;
	readonly app?: string;
	readonly started_at: string;
	readonly handler_ms: number;
	readonly format_ms: number;
	readonly total_ms: number;
	readonly bytes: number;
	readonly ok: boolean;
	readonly effect?: string;
	readonly verified?: boolean;
	readonly reason?: string;
	readonly interrupted?: boolean;
	readonly wrong_window?: boolean;
}

export interface AppUsageSnapshot {
	readonly calls: number;
	readonly errors: number;
	readonly wrong_window: number;
	readonly p50_ms: number;
	readonly p95_ms: number;
	readonly max_ms: number;
}

type ToolStats = {
	calls: number;
	errors: number;
	bytes: number;
	samples: number[];
	sampleIndex: number;
};

type ToolSnapshot = {
	calls: number;
	errors: number;
	p50_ms: number;
	p95_ms: number;
	max_ms: number;
	bytes: number;
};

function emptyStats(): ToolStats {
	return { calls: 0, errors: 0, bytes: 0, samples: [], sampleIndex: 0 };
}

function addSample(stats: ToolStats, duration: number, isError: boolean, bytes: number): void {
	stats.calls++;
	stats.errors += Number(isError);
	stats.bytes += bytes;
	if (stats.samples.length < MAX_SAMPLES) {
		stats.samples.push(duration);
		return;
	}
	stats.samples[stats.sampleIndex] = duration;
	stats.sampleIndex = (stats.sampleIndex + 1) % MAX_SAMPLES;
}

function snapshotTool(stats: ToolStats): ToolSnapshot {
	const sorted = [...stats.samples].sort((left, right) => left - right);
	return {
		calls: stats.calls,
		errors: stats.errors,
		p50_ms: sorted[Math.ceil(0.5 * sorted.length) - 1] ?? 0,
		p95_ms: sorted[Math.ceil(0.95 * sorted.length) - 1] ?? 0,
		max_ms: sorted.at(-1) ?? 0,
		bytes: stats.bytes,
	};
}

type AppStats = ToolStats & { wrongWindow: number };

export class ToolUsageRegistry {
	private readonly startedAt: number;
	private readonly tools = new Map<string, ToolStats>();
	private readonly apps = new Map<string, AppStats>();
	private readonly traceRing: ToolTraceEntry[] = [];
	private readonly overall = emptyStats();

	constructor(now: () => number = Date.now) {
		this.startedAt = now();
	}

	record(name: string, durationMs: number, isError: boolean, bytes: number): void {
		const duration = Number.isFinite(durationMs) ? Math.max(0, durationMs) : 0;
		const byteCount = Number.isSafeInteger(bytes) && bytes >= 0 ? bytes : 0;
		let stats = this.tools.get(name);
		if (stats === undefined) {
			stats = emptyStats();
			this.tools.set(name, stats);
		}
		addSample(stats, duration, isError, byteCount);
		addSample(this.overall, duration, isError, byteCount);
	}

	recordTrace(entry: ToolTraceEntry): void {
		if (this.traceRing.length >= MAX_TRACES) {
			this.traceRing.shift();
		}
		this.traceRing.push(entry);
		if (entry.app !== undefined && entry.app.length > 0) {
			let appStats = this.apps.get(entry.app);
			if (appStats === undefined) {
				appStats = { ...emptyStats(), wrongWindow: 0 };
				this.apps.set(entry.app, appStats);
			}
			addSample(appStats, entry.total_ms, !entry.ok, entry.bytes);
			if (entry.wrong_window === true) {
				appStats.wrongWindow += 1;
			}
		}
	}

	traces(): readonly ToolTraceEntry[] {
		return [...this.traceRing];
	}

	snapshot(options?: { readonly includeTraces?: boolean }): {
		since: number;
		calls: number;
		errors: number;
		total_bytes: number;
		p50_ms: number;
		p95_ms: number;
		max_ms: number;
		slowest_ms: number;
		by_tool: Record<string, ToolSnapshot>;
		by_app?: Record<string, AppUsageSnapshot>;
		recent_traces?: readonly ToolTraceEntry[];
	} {
		const byTool = Object.fromEntries([...this.tools].map(([name, stats]) => [name, snapshotTool(stats)]));
		const { bytes, ...overall } = snapshotTool(this.overall);
		const base = {
			since: this.startedAt,
			...overall,
			total_bytes: bytes,
			slowest_ms: overall.max_ms,
			by_tool: byTool,
		};
		if (options?.includeTraces !== true) {
			return base;
		}
		const byApp = Object.fromEntries(
			[...this.apps].map(([app, stats]) => {
				const snap = snapshotTool(stats);
				return [
					app,
					{
						calls: snap.calls,
						errors: snap.errors,
						wrong_window: stats.wrongWindow,
						p50_ms: snap.p50_ms,
						p95_ms: snap.p95_ms,
						max_ms: snap.max_ms,
					},
				];
			}),
		);
		return {
			...base,
			by_app: byApp,
			recent_traces: [...this.traceRing],
		};
	}
}

type Timing = {
	total: number;
	handler?: number;
	bytes?: number;
	[key: string]: number | undefined;
};

/** The payload timing merges into: the last text item that holds a JSON object, parsed. */
function timedPayload(
	content: readonly ToolContent[],
): { readonly index: number; readonly payload: Record<string, unknown> } | undefined {
	for (let index = content.length - 1; index >= 0; index--) {
		const item = content[index];
		if (item?.type !== "text") continue;
		const payload = parseJsonObject(item.text);
		if (payload !== undefined) return { index, payload };
	}
	return undefined;
}

function withTiming(payload: Record<string, unknown>, timing: Timing): Record<string, unknown> {
	const existing = payload["timing_ms"];
	return {
		...payload,
		timing_ms: { ...(typeof existing === "object" && existing !== null ? existing : {}), ...timing },
	};
}

/** A result with no JSON object gets timing as its own text, ahead of the original last text item when there is one. */
function withTimingText(result: ToolResult, timing: Timing): ToolResult {
	const timingText = { type: "text" as const, text: JSON.stringify({ timing_ms: timing }) };
	// Keep the original last text item last: clients that select the final text block still see the payload.
	const content = result.content.some((item) => item.type === "text")
		? [timingText, ...result.content]
		: [...result.content, timingText];
	return { ...result, content };
}

export function mergeTiming(result: ToolResult, timing: Timing): ToolResult {
	const found = timedPayload(result.content);
	if (found === undefined) return withTimingText(result, timing);
	const content = [...result.content];
	content[found.index] = {
		...content[found.index],
		type: "text",
		text: JSON.stringify(withTiming(found.payload, timing)),
	};
	return { ...result, content };
}

/**
 * What a wrapped tool answers: `withSnapshotRefs(mergeTiming(result, timing))`, byte for byte, with the payload parsed
 * and serialized once instead of twice. An observation's payload is most of its cost to answer.
 */
export function finishToolResult(result: ToolResult, timing: Timing, traceId?: string): ToolResult {
	const found = timedPayload(result.content);
	if (found === undefined) return withSnapshotRefs(withTimingText(result, timing));
	const withMeta = withTiming(found.payload, timing);
	const enriched = traceId === undefined ? withMeta : { ...withMeta, trace_id: traceId };
	const content = result.content.map(
		(item, index): ToolContent =>
			index === found.index
				? { ...item, type: "text", text: JSON.stringify(withSnapshotRefFormat(enriched)) }
				: withSnapshotRefText(item),
	);
	return { ...result, content };
}

export type HeartbeatTimer = { readonly unref?: () => unknown };
export type HeartbeatNotification = {
	method: "notifications/progress";
	params: { progressToken: string | number; progress: number };
};
export type HeartbeatSend = (notification: HeartbeatNotification) => void | Promise<void>;
export type HeartbeatScheduler = (callback: () => void, delayMs: number) => HeartbeatTimer;
export type HeartbeatCanceller = (timer: HeartbeatTimer) => void;
export type TimingHeartbeatOptions = {
	progressToken: string | number | undefined;
	send: HeartbeatSend;
	now?: () => number;
	schedule?: HeartbeatScheduler;
	cancel?: HeartbeatCanceller;
};

export type ToolUsageSnapshot = ReturnType<ToolUsageRegistry["snapshot"]>;

export class TimingHeartbeat {
	private timer: HeartbeatTimer | undefined;
	private stopped = false;
	private sending = false;
	private progress = 0;
	private readonly progressToken: string | number | undefined;
	private readonly send: HeartbeatSend;
	private readonly now: () => number;
	private readonly schedule: HeartbeatScheduler;
	private readonly cancel: HeartbeatCanceller;

	constructor(options: TimingHeartbeatOptions) {
		this.progressToken = options.progressToken;
		this.send = options.send;
		this.now = options.now ?? Date.now;
		this.schedule = options.schedule ?? ((callback, delayMs) => setInterval(callback, delayMs));
		this.cancel = options.cancel ?? ((timer) => clearInterval(timer as ReturnType<typeof setInterval>));
	}

	start(): void {
		if (this.progressToken === undefined || this.timer !== undefined || this.stopped) return;
		const progressToken = this.progressToken;
		const startedAt = this.now();
		this.timer = this.schedule(async () => {
			if (this.stopped || this.sending) return;
			this.sending = true;
			const elapsed = Math.floor((this.now() - startedAt) / 1000);
			this.progress = Math.max(this.progress + 1, Number.isFinite(elapsed) ? elapsed : 0);
			try {
				await this.send({
					method: "notifications/progress",
					params: { progressToken, progress: this.progress },
				});
			} catch {
				// Progress is advisory. A disconnected listener must not stop later ticks.
			} finally {
				this.sending = false;
			}
		}, 1000);
		this.timer.unref?.();
	}

	stop(): void {
		if (this.stopped) return;
		this.stopped = true;
		if (this.timer !== undefined) {
			this.cancel(this.timer);
			this.timer = undefined;
		}
	}
}

type ToolInvocationExtra = RequestHandlerExtra<ServerRequest, ServerNotification> | undefined;

function progressTokenFrom(extra: ToolInvocationExtra): string | number | undefined {
	const token = extra?._meta?.progressToken;
	return typeof token === "string" || typeof token === "number" ? token : undefined;
}

function resultBytes(result: CallToolResult): number {
	return result.content.reduce((total, item) => {
		if (item.type === "text") return total + Buffer.byteLength(item.text);
		if (item.type === "image") return total + Buffer.byteLength(item.data);
		return total;
	}, 0);
}

function traceIdFrom(extra: ToolInvocationExtra): string {
	const meta = extra?._meta as Record<string, unknown> | undefined;
	const supplied = meta?.["traceId"] ?? meta?.["trace_id"];
	if (typeof supplied === "string" && supplied.trim().length > 0) {
		return supplied.trim();
	}
	return `tr_${randomBytes(6).toString("hex")}`;
}

function appNameFromInput(input: unknown): string | undefined {
	if (typeof input !== "object" || input === null || Array.isArray(input)) return undefined;
	const rec = input as Record<string, unknown>;
	const app = rec["app"] ?? rec["name"];
	return typeof app === "string" && app.trim().length > 0 ? app.trim() : undefined;
}

const WRONG_WINDOW_REASONS = new Set([
	"window-missing",
	"window-changed",
	"window-bounds-changed",
	"token-observation-mismatch",
	"control-handoff",
]);

function roundTenth(ms: number): number {
	return Math.round(Math.max(0, ms) * 10) / 10;
}

function extractTraceOutcome(result: ToolResult): {
	readonly effect?: string;
	readonly verified?: boolean;
	readonly reason?: string;
	readonly interrupted?: boolean;
	readonly wrong_window?: boolean;
} {
	const found = timedPayload(result.content);
	if (found === undefined) return {};
	const payload = found.payload;
	const effect = typeof payload["effect"] === "string" ? payload["effect"] : undefined;
	const reason =
		typeof payload["reason"] === "string"
			? payload["reason"]
			: typeof payload["refused"] === "string"
				? payload["refused"]
				: undefined;
	const verification =
		typeof payload["verification"] === "object" && payload["verification"] !== null
			? (payload["verification"] as Record<string, unknown>)
			: undefined;
	const verified =
		typeof payload["verified"] === "boolean"
			? payload["verified"]
			: typeof verification?.["verified"] === "boolean"
				? verification["verified"]
				: effect === "confirmed"
					? true
					: undefined;
	const interrupted = reason === "user-stopped" || reason === "interrupted" || undefined;
	const wrong_window = (reason !== undefined && WRONG_WINDOW_REASONS.has(reason)) || undefined;
	return {
		...(effect === undefined ? {} : { effect }),
		...(verified === undefined ? {} : { verified }),
		...(reason === undefined ? {} : { reason }),
		...(interrupted === undefined ? {} : { interrupted }),
		...(wrong_window === undefined ? {} : { wrong_window }),
	};
}

/**
 * Install always-on timing and a progress heartbeat on every tool this server registers. The wrapper
 * measures the handler, records bounded usage, merges `timing_ms` into the model-visible JSON, and
 * emits progress only when the client supplied a token. Invalid-params errors keep their JSON-RPC
 * shape; ordinary handler failures are recorded but not rewritten.
 */
export function installToolTiming(server: McpServer, usage: ToolUsageRegistry): void {
	const original = server.registerTool.bind(server);
	server.registerTool = ((name, config, callback) => {
		const wrapped = (async (...invocation: unknown[]): Promise<CallToolResult> => {
			const hasInputSchema = config.inputSchema !== undefined;
			const input = hasInputSchema ? invocation[0] : undefined;
			const extra = (hasInputSchema ? invocation[1] : invocation[0]) as ToolInvocationExtra;
			const traceId = traceIdFrom(extra);
			const app = appNameFromInput(input);
			const startedIso = new Date().toISOString();
			const token = progressTokenFrom(extra);
			const heartbeat =
				token === undefined || extra === undefined
					? undefined
					: new TimingHeartbeat({
							progressToken: token,
							send: (notification) => extra.sendNotification(notification),
						});
			heartbeat?.start();
			const startedAt = performance.now();
			try {
				const callbackArgs = hasInputSchema ? [resolveSnapshotRefs(input, name), extra] : [extra];
				const result = (await Reflect.apply(callback, undefined, callbackArgs)) as CallToolResult;
				const handlerEnd = performance.now();
				const handlerMs = handlerEnd - startedAt;
				const bytes = resultBytes(result);
				const outcome = extractTraceOutcome(result as ToolResult);
				const formatStart = performance.now();
				const formatted = finishToolResult(
					result as ToolResult,
					{
						handler: roundTenth(handlerMs),
						format: 0,
						total: roundTenth(handlerMs),
						bytes,
					},
					traceId,
				);
				const formatMs = performance.now() - formatStart;
				const totalMs = handlerMs + formatMs;
				const finalResult =
					roundTenth(formatMs) > 0
						? finishToolResult(
								result as ToolResult,
								{
									handler: roundTenth(handlerMs),
									format: roundTenth(formatMs),
									total: roundTenth(totalMs),
									bytes,
								},
								traceId,
							)
						: formatted;
				usage.record(name, totalMs, result.isError === true, bytes);
				usage.recordTrace({
					trace_id: traceId,
					tool: name,
					...(app === undefined ? {} : { app }),
					started_at: startedIso,
					handler_ms: roundTenth(handlerMs),
					format_ms: roundTenth(formatMs),
					total_ms: roundTenth(totalMs),
					bytes,
					ok: result.isError !== true,
					...outcome,
				});
				return finalResult;
			} catch (error: unknown) {
				const handlerMs = performance.now() - startedAt;
				usage.record(name, handlerMs, true, 0);
				usage.recordTrace({
					trace_id: traceId,
					tool: name,
					...(app === undefined ? {} : { app }),
					started_at: startedIso,
					handler_ms: roundTenth(handlerMs),
					format_ms: 0,
					total_ms: roundTenth(handlerMs),
					bytes: 0,
					ok: false,
					reason: error instanceof McpError ? "mcp-error" : "handler-error",
				});
				if (error instanceof McpError) {
					throw error;
				}
				const message = error instanceof Error ? error.message : String(error);
				return mergeTiming(
					{
						isError: true,
						content: [
							{
								type: "text",
								text: JSON.stringify({
									error:
										message.trim().length === 0
											? "tool failed without error details; observe the app before retrying"
											: message,
									trace_id: traceId,
									...failurePayload(error),
								}),
							},
						],
					},
					{
						total: roundTenth(handlerMs),
						handler: roundTenth(handlerMs),
						format: 0,
						bytes: 0,
					},
				);
			} finally {
				heartbeat?.stop();
			}
		}) as typeof callback;
		return original(name, config, wrapped);
	}) as McpServer["registerTool"];
}

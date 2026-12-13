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

export class ToolUsageRegistry {
	private readonly startedAt: number;
	private readonly tools = new Map<string, ToolStats>();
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

	snapshot(): {
		since: number;
		calls: number;
		errors: number;
		total_bytes: number;
		p50_ms: number;
		p95_ms: number;
		max_ms: number;
		slowest_ms: number;
		by_tool: Record<string, ToolSnapshot>;
	} {
		const byTool = Object.fromEntries([...this.tools].map(([name, stats]) => [name, snapshotTool(stats)]));
		const { bytes, ...overall } = snapshotTool(this.overall);
		return {
			since: this.startedAt,
			...overall,
			total_bytes: bytes,
			slowest_ms: overall.max_ms,
			by_tool: byTool,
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
export function finishToolResult(result: ToolResult, timing: Timing): ToolResult {
	const found = timedPayload(result.content);
	if (found === undefined) return withSnapshotRefs(withTimingText(result, timing));
	const content = result.content.map(
		(item, index): ToolContent =>
			index === found.index
				? { ...item, type: "text", text: JSON.stringify(withSnapshotRefFormat(withTiming(found.payload, timing))) }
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
				const durationMs = performance.now() - startedAt;
				const bytes = resultBytes(result);
				usage.record(name, durationMs, result.isError === true, bytes);
				return finishToolResult(result as ToolResult, {
					total: Math.round(durationMs * 10) / 10,
					handler: Math.round(durationMs * 10) / 10,
					bytes,
				});
			} catch (error: unknown) {
				const durationMs = performance.now() - startedAt;
				usage.record(name, durationMs, true, 0);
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
									...failurePayload(error),
								}),
							},
						],
					},
					{ total: Math.round(durationMs * 10) / 10, handler: Math.round(durationMs * 10) / 10, bytes: 0 },
				);
			} finally {
				heartbeat?.stop();
			}
		}) as typeof callback;
		return original(name, config, wrapped);
	}) as McpServer["registerTool"];
}

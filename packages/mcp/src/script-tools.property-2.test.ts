import { describe, expect, it, mock } from "bun:test";
import { EventEmitter } from "node:events";
import * as realWorkerThreads from "node:worker_threads";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { GuardedComputerInterface } from "@opencua/core";
import { forAllAsync, gen } from "@opencua/test-support";
import type { GuardedSession } from "./guarded-session.js";
import type { ToolResult } from "./tool-result.js";

const workers: FakeWorker[] = [];

class FakeWorker extends EventEmitter {
	readonly posted: unknown[] = [];
	terminated = false;
	constructor(..._args: unknown[]) {
		super();
		workers.push(this);
	}
	postMessage(message: unknown): void {
		this.posted.push(message);
	}
	terminate(): Promise<number> {
		this.terminated = true;
		return Promise.resolve(0);
	}
	unref(): void {}
}

const realExports: Record<string, unknown> = { ...realWorkerThreads };

mock.module("node:worker_threads", () => ({ ...realExports, Worker: FakeWorker }));

const { registerScriptTools } = await import("./script-tools.js");

type Handler = (
	input: { readonly code: string; readonly read_only?: boolean },
	extra: { readonly signal: AbortSignal },
) => Promise<ToolResult>;

const computer = { delivery: "foreground" } as unknown as GuardedComputerInterface;

function rec(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function text(body: unknown): ToolResult {
	return { content: [{ type: "text", text: JSON.stringify(body) }] };
}

async function flush(times = 20): Promise<void> {
	for (let index = 0; index < times; index += 1) {
		await new Promise<void>((resolve) => setImmediate(resolve));
	}
}

interface SessionConfig {
	readonly listApps?: () => Promise<ToolResult>;
	readonly windowsOf?: () => Promise<unknown>;
}

function makeSession(config: SessionConfig): {
	readonly session: GuardedSession;
	readonly calls: string[];
	readonly stepsSeen: unknown[];
} {
	const calls: string[] = [];
	const stepsSeen: unknown[] = [];
	const session = {
		listApps: async (): Promise<ToolResult> => {
			calls.push("listApps");
			return config.listApps === undefined ? text({ apps: [] }) : await config.listApps();
		},
		windowsOf: async (): Promise<unknown> => {
			calls.push("windowsOf");
			return config.windowsOf === undefined
				? { pid: 1, windows: [{ id: 5, title: "Doc" }] }
				: await config.windowsOf();
		},
		observe: async (): Promise<ToolResult> => {
			calls.push("observe");
			return text({ observation_token: "tok" });
		},
		findElements: async (): Promise<ToolResult> => {
			calls.push("findElements");
			return text({ matches: [] });
		},
		listWindows: async (): Promise<ToolResult> => {
			calls.push("listWindows");
			return text({ windows: [] });
		},
		verify: async (): Promise<ToolResult> => {
			calls.push("verify");
			return text({ ok: true });
		},
		runSteps: async (_token: unknown, _app: unknown, steps: unknown): Promise<ToolResult> => {
			calls.push("runSteps");
			stepsSeen.push(steps);
			return text({ ok: true });
		},
		runHands: async (): Promise<ToolResult> => {
			calls.push("runHands");
			return text({ ok: true });
		},
	};
	return { session: session as unknown as GuardedSession, calls, stepsSeen };
}

function start(
	session: GuardedSession,
	readOnly: boolean,
): { readonly worker: FakeWorker; readonly result: Promise<ToolResult>; readonly cancel: AbortController } {
	const handlers: Handler[] = [];
	const server = {
		registerTool: (_name: string, _config: unknown, handler: Handler): void => {
			handlers.push(handler);
		},
	};
	registerScriptTools(server as unknown as McpServer, session, computer);
	const handler = handlers[0];
	const worker = workers.at(-1);
	if (handler === undefined || worker === undefined) throw new Error("harness setup failed");
	const cancel = new AbortController();
	const result = handler({ code: "x", read_only: readOnly }, { signal: cancel.signal });
	return { worker, result, cancel };
}

async function call(worker: FakeWorker, message: Record<string, unknown>): Promise<Record<string, unknown>> {
	worker.emit("message", { type: "call", ...message });
	for (let index = 0; index < 200; index += 1) {
		const found = worker.posted.find((entry) => rec(entry)["type"] === "reply" && rec(entry)["id"] === message["id"]);
		if (found !== undefined) return rec(found);
		await flush(1);
	}
	throw new Error(`no reply for call ${String(message["id"])}`);
}

async function finishRun(worker: FakeWorker, result: Promise<ToolResult>): Promise<Record<string, unknown>> {
	worker.emit("message", { type: "done", outcome: { ok: true, value: null }, logDropped: 0 });
	const done = await result;
	const first = done.content[0];
	if (first === undefined || first.type !== "text") throw new Error("no text body");
	return rec(JSON.parse(first.text));
}

describe("script-tools properties", () => {
	it("#given any thrown value and any args shape #when a worker call fails #then exactly one reply carries string error name and message (invariant inv-1500)", async () => {
		const thrown: readonly (() => unknown)[] = [
			() => null,
			() => undefined,
			() => Symbol("s"),
			() => Object.create(null),
			() => ({
				toString(): string {
					throw new Error("no string");
				},
			}),
			() => ({
				get message(): string {
					throw new Error("getter");
				},
			}),
			() => new RangeError("r"),
			() => 0,
			() => "plain",
			() => [1, 2],
		];
		const argsShapes: readonly unknown[] = [[], 5, null, "ab", [1, 2, 3], {}, undefined];
		const run = await forAllAsync(
			gen.tuple(gen.pick(thrown), gen.pick(argsShapes)),
			async ([makeError, args]) => {
				const { session } = makeSession({
					listApps: async () => {
						throw makeError();
					},
				});
				const { worker, result } = start(session, false);
				const reply = await call(worker, { id: 1, method: "apps", args });
				const error = rec(reply["error"]);
				expect(reply["ok"]).toBe(false);
				expect(typeof error["name"]).toBe("string");
				expect(typeof error["message"]).toBe("string");
				expect(error["name"]).not.toBe("");
				expect(error["message"]).not.toBe("");
				expect(worker.posted.filter((entry) => rec(entry)["id"] === 1).length).toBe(1);
				await finishRun(worker, result);
			},
			{ cases: 60 },
		);
		expect(run.cases).toBe(60);
	});

	it("#given a call in flight #when the run settles by done, error, exit or cancel #then the result resolves and no reply or session action follows (invariant inv-1499)", async () => {
		const settles = ["done", "error", "exit", "cancel"] as const;
		const methods = ["observe", "find", "verify"] as const;
		const run = await forAllAsync(
			gen.tuple(gen.pick(settles), gen.pick(methods)),
			async ([settle, method]) => {
				let release: (value: unknown) => void = () => {};
				const pending = new Promise<unknown>((resolve) => {
					release = resolve;
				});
				const { session, calls } = makeSession({ windowsOf: () => pending });
				const { worker, result, cancel } = start(session, false);
				const args = method === "find" ? [{ label: "OK" }, undefined] : [undefined, undefined];
				worker.emit("message", {
					type: "call",
					id: 1,
					method,
					target: { id: 1, app: "TextEdit", window: "Doc" },
					args,
				});
				for (let index = 0; index < 100 && !calls.includes("windowsOf"); index += 1) await flush(1);
				expect(calls).toContain("windowsOf");
				if (settle === "done")
					worker.emit("message", { type: "done", outcome: { ok: true, value: null }, logDropped: 0 });
				else if (settle === "error") worker.emit("error", new Error("boom"));
				else if (settle === "exit") worker.emit("exit", 1);
				else cancel.abort("cancelled");
				const settled = await result;
				expect(Array.isArray(settled.content)).toBe(true);
				const posts = worker.posted.length;
				const sessionCalls = calls.length;
				release({ pid: 1, windows: [{ id: 5, title: "Doc" }] });
				await flush();
				expect(worker.posted.length).toBe(posts);
				expect(calls.length).toBe(sessionCalls);
			},
			{ cases: 40 },
		);
		expect(run.cases).toBe(40);
	});

	it("#given an empty or whitespace-only window selector #when a worker call binds a handle with it #then it is refused as invalid-argument and the session is never asked (invariant inv-1495)", async () => {
		const run = await forAllAsync(
			gen.string({ chars: " \t\n\u00a0\u2003", min: 0, max: 5 }),
			async (selector) => {
				const { session, calls } = makeSession({});
				const { worker, result } = start(session, false);
				const reply = await call(worker, {
					id: 1,
					method: "observe",
					target: { id: 1, app: "TextEdit", window: selector },
					args: [undefined],
				});
				expect(reply["ok"]).toBe(false);
				expect(rec(reply["error"])["refused"]).toBe("invalid-argument");
				expect(calls.includes("windowsOf") || calls.includes("observe")).toBe(false);
				await finishRun(worker, result);
			},
			{ cases: 40 },
		);
		expect(run.cases).toBe(40);
	});

	it("#given a read-only run and random batches of steps #when batch or chain is called #then no mutating step reaches the session and all-wait_for batches are not refused as read-only (invariant inv-1498)", async () => {
		const pool: readonly Record<string, unknown>[] = [
			{ type: "wait_for", target: { label: "OK" } },
			{ type: "type_text", text: "hi" },
			{ type: "press_keys", keys: "cmd+a" },
			{ type: "click", element_index: "3" },
			{ type: "click", target: { label: "OK" } },
		];
		const run = await forAllAsync(
			gen.tuple(gen.array(gen.pick(pool), { min: 1, max: 5 }), gen.pick(["batch", "chain"] as const)),
			async ([steps, method]) => {
				const { session, stepsSeen } = makeSession({});
				const { worker, result } = start(session, true);
				const reply = await call(worker, {
					id: 1,
					method,
					target: { id: 1, app: "TextEdit" },
					args: [steps, undefined],
				});
				for (const batch of stepsSeen) {
					for (const step of Array.isArray(batch) ? batch : []) expect(rec(step)["type"]).toBe("wait_for");
				}
				if (steps.every((step) => step["type"] === "wait_for")) {
					expect(rec(reply["error"])["refused"]).not.toBe("read-only");
				}
				await finishRun(worker, result);
			},
			{ cases: 50 },
		);
		expect(run.cases).toBe(50);
	});
});

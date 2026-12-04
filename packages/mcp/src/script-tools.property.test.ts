import { describe, expect, it, mock } from "bun:test";
import { EventEmitter } from "node:events";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { GuardedComputerInterface } from "@opencua/core";
import { forAllAsync, gen } from "@opencua/test-support";
import type { DockGuardSession } from "./dock-session.js";
import type { GuardedSession } from "./guarded-session.js";
import type { ToolResult } from "./tool-result.js";

interface Reply {
	readonly ok: boolean;
	readonly value: unknown;
	readonly error: unknown;
}

type Scenario = (worker: FakeWorker) => Promise<void>;

let scenario: Scenario = async () => undefined;
let lastRun: FakeWorker | undefined;

function isObj(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

class FakeWorker extends EventEmitter {
	terminated = false;
	private nextId = 1;
	private readonly pending = new Map<number, (reply: Reply) => void>();

	unref(): this {
		return this;
	}

	terminate(): Promise<number> {
		this.terminated = true;
		return Promise.resolve(0);
	}

	postMessage(message: unknown): void {
		if (!isObj(message)) return;
		if (message["type"] === "run") {
			lastRun = this;
			void scenario(this);
			return;
		}
		if (message["type"] === "reply") {
			const id = message["id"];
			if (typeof id !== "number") return;
			const resolve = this.pending.get(id);
			this.pending.delete(id);
			resolve?.({ ok: message["ok"] === true, value: message["value"], error: message["error"] });
		}
	}

	call(
		method: string,
		args: readonly unknown[],
		target?: { readonly id: number; readonly app: string },
	): Promise<Reply> {
		const id = this.nextId++;
		return new Promise<Reply>((resolve) => {
			this.pending.set(id, resolve);
			this.emit("message", { type: "call", id, method, args, ...(target === undefined ? {} : { target }) });
		});
	}

	done(value: unknown): void {
		this.emit("message", { type: "done", logDropped: 0, outcome: { ok: true, value } });
	}
}

const realWorkerThreads = await import("node:worker_threads");
mock.module("node:worker_threads", () => ({ ...realWorkerThreads, Worker: FakeWorker }));

const mod = await import("./script-tools.js");

type Handler = (input: Record<string, unknown>, extra: { readonly signal: AbortSignal }) => Promise<ToolResult>;

function res(body: unknown): ToolResult {
	return { content: [{ type: "text", text: JSON.stringify(body) }] };
}

function setup(session: object, background: boolean, dock?: object): Handler {
	let handler: Handler | undefined;
	const server = {
		registerTool: (_name: string, _config: unknown, registered: Handler): void => {
			handler = registered;
		},
	};
	const computer = { delivery: background ? "background" : "foreground" };
	mod.registerScriptTools(
		server as unknown as McpServer,
		session as unknown as GuardedSession,
		computer as unknown as GuardedComputerInterface,
		dock === undefined ? undefined : (dock as unknown as DockGuardSession),
	);
	if (handler === undefined) throw new Error("run_script was not registered");
	return handler;
}

function body(result: ToolResult): Record<string, unknown> {
	const first: unknown = result.content[0];
	const text = isObj(first) ? first["text"] : undefined;
	if (typeof text !== "string") throw new Error("no text content");
	const parsed: unknown = JSON.parse(text);
	if (!isObj(parsed)) throw new Error("payload is not an object");
	return parsed;
}

function signal(): { readonly signal: AbortSignal } {
	return { signal: new AbortController().signal };
}

const numbers: readonly unknown[] = [
	Number.NaN,
	-1,
	0,
	0.5,
	Number.POSITIVE_INFINITY,
	Number.NEGATIVE_INFINITY,
	1e9,
	"5",
	3,
	25,
	1,
	-0,
	1e-9,
];

describe("script-tools properties", () => {
	it("#given a script that never yields after a prefix of host calls #when the small deadline passes #then run_script settles with timeout, the worker is terminated and the next run answers (fix c917cdf)", async () => {
		const run = await forAllAsync(
			gen.tuple(gen.int(1, 15), gen.int(0, 2)),
			async ([timeout, prefix]) => {
				const handler = setup({ listApps: async () => res({ apps: [] }) }, false);
				scenario = async (worker) => {
					for (let index = 0; index < prefix; index += 1) await worker.call("apps", []);
				};
				const stuck = await handler({ code: "while (true) {}", timeout_ms: timeout }, signal());
				const used = lastRun;
				expect(body(stuck)).toMatchObject({ ok: false, kind: "timeout" });
				expect(used?.terminated).toBe(true);
				scenario = async (worker) => {
					worker.done(2);
				};
				const next = await handler({ code: "return 1 + 1;" }, signal());
				expect(body(next)).toMatchObject({ ok: true, value: 2 });
			},
			{ cases: 8 },
		);
		expect(run.cases).toBe(8);
	});

	it.failing(
		"#given find options with arbitrary numbers #when find runs #then maxResults is an integer in 1..25 and maxElements a positive integer (invariant inv-1496)",
		async () => {
			const run = await forAllAsync(
				gen.tuple(gen.pick(numbers), gen.pick(numbers)),
				async ([maxResults, maxElements]) => {
					const seen: unknown[] = [];
					const handler = setup(
						{
							findElements: async (args: unknown) => {
								seen.push(args);
								return res({});
							},
						},
						false,
					);
					scenario = async (worker) => {
						await worker.call("find", [{ label: "OK" }, { maxResults, maxElements }], { id: 1, app: "Finder" });
						worker.done(null);
					};
					await handler({ code: "x" }, signal());
					for (const args of seen) {
						const mr = isObj(args) ? args["maxResults"] : undefined;
						const me = isObj(args) ? args["maxElements"] : undefined;
						if (mr !== undefined) {
							expect(Number.isInteger(mr) && typeof mr === "number" && mr >= 1 && mr <= 25).toBe(true);
						}
						if (me !== undefined) {
							expect(typeof me === "number" && Number.isSafeInteger(me) && me > 0).toBe(true);
						}
					}
				},
				{ cases: 40 },
			);
			expect(run.cases).toBe(40);
		},
	);

	it.failing(
		"#given verify options with any numeric timeout #when verify runs #then timeoutMs is an integer in 1..10000 (invariant inv-1502)",
		async () => {
			const run = await forAllAsync(
				gen.tuple(gen.pick(numbers), gen.bool()),
				async ([value, snake]) => {
					const seen: unknown[] = [];
					const handler = setup(
						{
							observe: async () => res({ observation_token: "t" }),
							verify: async (_token: string, _app: string, request: unknown) => {
								seen.push(request);
								return res({});
							},
						},
						false,
					);
					const options = snake ? { timeout_ms: value } : { timeoutMs: value };
					scenario = async (worker) => {
						await worker.call("verify", [undefined, options], { id: 1, app: "Finder" });
						worker.done(null);
					};
					await handler({ code: "x" }, signal());
					for (const request of seen) {
						const timeoutMs = isObj(request) ? request["timeoutMs"] : undefined;
						if (timeoutMs !== undefined) {
							expect(
								typeof timeoutMs === "number" &&
									Number.isInteger(timeoutMs) &&
									timeoutMs >= 1 &&
									timeoutMs <= 10_000,
							).toBe(true);
						}
					}
				},
				{ cases: 40 },
			);
			expect(run.cases).toBe(40);
		},
	);

	it.failing(
		"#given observe options with both diff_only and diffOnly #when the keys come in either order #then the observed diffOnly is the same and profile never reaches the session (invariant inv-1503)",
		async () => {
			const run = await forAllAsync(
				gen.tuple(gen.bool(), gen.bool()),
				async ([snake, camel]) => {
					const seen: unknown[] = [];
					const handler = setup(
						{
							observe: async (args: unknown) => {
								seen.push(args);
								return res({ observation_token: "t" });
							},
						},
						false,
					);
					const orders = [
						{ diff_only: snake, diffOnly: camel, profile: "fast" },
						{ profile: "fast", diffOnly: camel, diff_only: snake },
					];
					scenario = async (worker) => {
						for (const options of orders) await worker.call("observe", [options], { id: 1, app: "Finder" });
						worker.done(null);
					};
					await handler({ code: "x" }, signal());
					expect(seen.length).toBe(2);
					for (const args of seen) expect(isObj(args) && "profile" in args).toBe(false);
					const first = seen[0];
					const second = seen[1];
					expect(isObj(first) ? first["diffOnly"] : undefined).toBe(
						isObj(second) ? second["diffOnly"] : undefined,
					);
				},
				{ cases: 12 },
			);
			expect(run.cases).toBe(12);
		},
	);

	it.failing(
		"#given an observed Dock #when an unrelated terminal, osascript or menubar call is refused #then the refusal is not labelled Dock and a Dock click on an observed id still dispatches (invariant inv-1507)",
		async () => {
			const run = await forAllAsync(
				gen.pick(["terminalRun", "terminalRead", "osascript", "menubarObserve"]),
				async (method) => {
					const dock = {
						observe: async () => res({ observation_token: "d1" }),
						observedElements: (token: string) =>
							token === "d1" ? [{ id: 3, role: "AXDockItem", label: "Finder" }] : undefined,
						act: async () => res({ actionDispatched: true }),
					};
					const handler = setup({}, false, dock);
					scenario = async (worker) => {
						await worker.call("dockObserve", []);
						const refused = await worker.call(method, ["echo hi"]);
						const clicked = await worker.call("dockAct", [3, "AXPress"]);
						worker.done({ refusedOk: refused.ok, clickOk: clicked.ok });
					};
					const payload = body(await handler({ code: "x" }, signal()));
					expect(payload["value"]).toEqual({ refusedOk: false, clickOk: true });
					const actions = payload["actions"];
					const list: readonly unknown[] = Array.isArray(actions) ? actions : [];
					for (const action of list) {
						if (
							isObj(action) &&
							typeof action["status"] === "string" &&
							action["status"].startsWith("refused:")
						) {
							expect(action["app"]).not.toBe("Dock");
						}
					}
				},
				{ cases: 12 },
			);
			expect(run.cases).toBe(12);
		},
	);
});

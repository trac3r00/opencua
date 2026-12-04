import { describe, expect, it } from "bun:test";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { exhaustive, forAllAsync, gen } from "@opencua/test-support";
import type { ToolContent, ToolResult } from "./tool-result.js";
import { workerManagementRequestSchema } from "./tool-schemas.js";
import type { WorkerCoordinator } from "./worker-coordinator.js";
import { registerWorkerTools } from "./worker-tools.js";

type Handler = (input: unknown, extra: { readonly signal: AbortSignal }) => Promise<ToolResult>;

interface Call {
	readonly method: string;
	readonly args: readonly unknown[];
}

interface Harness {
	readonly handler: Handler;
	readonly calls: Call[];
	setResult(result: ToolResult): void;
}

function harness(): Harness {
	const handlers = new Map<string, Handler>();
	const server = {
		registerTool: (name: string, _config: unknown, handler: Handler) => {
			handlers.set(name, handler);
		},
	};
	const calls: Call[] = [];
	let current: ToolResult = { content: [{ type: "text", text: "{}" }] };
	const coordinator = {
		assign: async (...args: unknown[]) => {
			calls.push({ method: "assign", args });
			return [];
		},
		status: (...args: unknown[]) => {
			calls.push({ method: "status", args });
			return { workers: [] };
		},
		observe: async (...args: unknown[]) => {
			calls.push({ method: "observe", args });
			return { worker_id: "w1", session_id: "s1", observation_token: "tok", result: current };
		},
		release: (...args: unknown[]) => {
			calls.push({ method: "release", args });
		},
		releaseSession: (...args: unknown[]) => {
			calls.push({ method: "releaseSession", args });
		},
		pause: (...args: unknown[]) => {
			calls.push({ method: "pause", args });
			return "paused";
		},
		stop: (...args: unknown[]) => {
			calls.push({ method: "stop", args });
			return "stopped";
		},
		resume: (...args: unknown[]) => {
			calls.push({ method: "resume", args });
			return "resumed";
		},
		run: async (...args: unknown[]) => {
			calls.push({ method: "run", args });
			return { worker_id: "w1", session_id: "s1", result: current };
		},
	};
	registerWorkerTools(server as unknown as McpServer, coordinator as unknown as WorkerCoordinator);
	const handler = handlers.get("manage_workers");
	if (handler === undefined) throw new Error("manage_workers not registered");
	return {
		handler,
		calls,
		setResult: (result) => {
			current = result;
		},
	};
}

const signal = new AbortController().signal;

function firstJson(result: ToolResult): unknown {
	const first = result.content[0];
	if (first === undefined || first.type !== "text") throw new Error("first block is not text");
	return JSON.parse(first.text);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function image(id: string): ToolContent {
	return { type: "image", data: id, mimeType: "image/png" };
}

describe("worker-tools properties", () => {
	it("#given observations interleaving text and images #when observe answers #then each images index plus the leading text offset points at that image (invariant inv-1706)", async () => {
		const h = harness();
		const run = await forAllAsync(
			gen.array(gen.oneOf<string>(gen.pick(["a", "1", "{}", "[1]"]), gen.constant("IMG")), { max: 6 }),
			async (kinds) => {
				const content: ToolContent[] = [];
				const expected: ToolContent[] = [];
				kinds.forEach((kind, index) => {
					if (kind === "IMG") {
						const block = image(`img${index}`);
						content.push(block);
						expected.push(block);
					} else content.push({ type: "text", text: kind });
				});
				h.setResult({ content });
				const answer = await h.handler({ op: "observe", worker_id: "w1" }, { signal });
				const out = firstJson(answer);
				if (!isPlainObject(out)) throw new Error("not an object");
				const indexes: unknown = out["images"] ?? [];
				if (!Array.isArray(indexes)) throw new Error("images is not an array");
				expect(indexes.length).toBe(expected.length);
				indexes.forEach((index: unknown, position) => {
					if (typeof index !== "number") throw new Error("index is not a number");
					expect(answer.content[index + 1]).toEqual(expected[position]);
				});
			},
			{ cases: 100 },
		);
		expect(run.cases).toBe(100);
	});

	it("#given arbitrary inner results and isError flags #when observe attributes them #then the first block is a JSON object with all attribution keys and isError propagates exactly (invariant inv-1708)", async () => {
		const h = harness();
		const run = await forAllAsync(
			gen.tuple(
				gen.array(
					gen.oneOf<string>(
						gen.string({ max: 8 }),
						gen.pick([
							'{"__proto__":{"a":1}}',
							"1e400",
							'{"worker_id":5}',
							"null",
							'"a"',
							"[1,2]",
							"12345678901234567890",
						]),
					),
					{ max: 3 },
				),
				gen.pick<boolean | undefined>([true, false, undefined]),
			),
			async ([texts, isError]) => {
				const content: ToolContent[] = texts.map((text) => ({ type: "text", text }));
				h.setResult(isError === undefined ? { content } : { content, isError });
				const answer = await h.handler({ op: "observe", worker_id: "w1" }, { signal });
				const out = firstJson(answer);
				if (!isPlainObject(out)) throw new Error("not a plain object");
				expect(out["worker_id"]).toBe("w1");
				expect(out["session_id"]).toBe("s1");
				expect(out["observation_token"]).toBe("tok");
				expect(answer.isError === true).toBe(isError === true);
			},
			{ cases: 150 },
		);
		expect(run.cases).toBe(150);
	});

	it("#given every op with and without session_id #when manage_workers handles a schema-accepted request #then it returns a ToolResult whose session matches the coordinator's (invariant inv-1711)", async () => {
		const candidates: Record<string, unknown>[] = [];
		const enumerated = exhaustive(
			[
				["assign", "status", "observe", "release", "release_session", "pause", "stop", "resume"],
				[undefined, "s2"],
			] as const,
			(op, session) => {
				const base: Record<string, unknown> = { op, worker_id: "w1" };
				if (op === "assign") base["assignments"] = [{ worker_id: "w1", app: "Finder" }];
				if (session !== undefined) base["session_id"] = session;
				candidates.push(base);
			},
		);
		let checked = 0;
		for (const input of candidates) {
			checked += 1;
			if (!workerManagementRequestSchema.safeParse(input).success) continue;
			const h = harness();
			const answer = await h.handler(input, { signal });
			expect(answer).toBeDefined();
			expect(Array.isArray(answer.content)).toBe(true);
			const op = input["op"];
			const call = h.calls[0];
			if (call === undefined) throw new Error(`no coordinator call for ${String(op)}`);
			const used = call.args[call.args.length - 1];
			const expectedSession = used === undefined ? "default" : used;
			const out = firstJson(answer);
			if (!isPlainObject(out)) continue;
			if (op === "release_session") expect(out["released_session"]).toBe(expectedSession);
			if (op === "release" || op === "pause" || op === "stop" || op === "resume")
				expect(out["session_id"]).toBe(expectedSession);
		}
		expect(enumerated.cases).toBe(16);
		expect(checked).toBe(16);
	});

	it("#given all presence combinations of the observation fields #when observe is requested #then the coordinator gets only defined keys with mapped names and unchanged values (invariant inv-1712)", async () => {
		const combos: (readonly [boolean, boolean, boolean, boolean])[] = [];
		const run = exhaustive(
			[
				[false, true],
				[false, true],
				[false, true],
				[false, true],
			] as const,
			(a, b, c, d) => {
				combos.push([a, b, c, d]);
			},
		);
		for (const [screenshot, max, diff, format] of combos) {
			const h = harness();
			const input: Record<string, unknown> = { op: "observe", worker_id: "w1" };
			const expected: Record<string, unknown> = {};
			if (screenshot) {
				input["include_screenshot"] = false;
				expected["includeScreenshot"] = false;
			}
			if (max) {
				input["max_elements"] = 5;
				expected["maxElements"] = 5;
			}
			if (diff) {
				input["diff_only"] = false;
				expected["diffOnly"] = false;
			}
			if (format) {
				input["element_format"] = "table";
				expected["elementFormat"] = "table";
			}
			await h.handler(input, { signal });
			const call = h.calls[0];
			if (call === undefined) throw new Error("observe not called");
			const options = call.args[1];
			if (!isPlainObject(options)) throw new Error("options not an object");
			expect(Object.keys(options).sort()).toEqual(Object.keys(expected).sort());
			for (const value of Object.values(options)) expect(value).not.toBeUndefined();
			expect(options).toEqual(expected);
		}
		expect(run.cases).toBe(16);
	});
});

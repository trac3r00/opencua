import { describe, expect, it, mock } from "bun:test";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { GuardedComputerInterface } from "@opencua/core";
import { forAllAsync, gen } from "@opencua/test-support";
import type { GuardedSession } from "./guarded-session.js";

interface FakeResult {
	readonly content: readonly { readonly type: string; readonly text?: string }[];
	readonly isError?: boolean;
}
type Handler = (input: Record<string, unknown>, extra: { readonly signal: AbortSignal }) => Promise<FakeResult>;
type Behavior = "ok" | "err" | "throw";

let resolve: (app: string) => number | undefined = () => undefined;
let identities: string[] = [];

const core = await import("@opencua/core");
mock.module("@opencua/core", () => ({
	...core,
	// The generators use only app aliases, missing names and numeric PIDs, never system UI targets.
	systemUiTargetOf: () => undefined,
	resolveAppPid: async (...args: readonly unknown[]) => {
		const pid = resolve(String(args[1]));
		if (pid === undefined) throw new Error("not found");
		return pid;
	},
	withCursorIdentity: async (identity: string, run: () => Promise<unknown>) => {
		identities.push(identity);
		return run();
	},
}));
mock.module("./tool-schemas.js", () => ({
	observeAppsSchema: {},
	runParallelSchema: {},
	parseRunSteps: (steps: unknown) => steps,
}));
mock.module("./step-actions.js", () => ({
	createRunStepDriver: () => ({}),
	expectFromInput: () => undefined,
}));

const { registerParallelTools } = await import("./parallel-tools.js");

function answer(behavior: Behavior): FakeResult {
	if (behavior === "throw") throw new Error("busy");
	const content = [{ type: "text", text: JSON.stringify({ observation_token: "t" }) }];
	return behavior === "err" ? { content, isError: true } : { content };
}

function setup(behaviorOf: (app: string) => Behavior): { handlers: Map<string, Handler>; calls: string[] } {
	const handlers = new Map<string, Handler>();
	const calls: string[] = [];
	identities = [];
	const server = {
		registerTool: (...args: readonly unknown[]) => {
			handlers.set(String(args[0]), args[2] as Handler);
		},
	};
	const session = {
		observe: async (options: { readonly app: string }) => {
			calls.push(options.app);
			return answer(behaviorOf(options.app));
		},
		runSteps: async (...args: readonly unknown[]) => {
			const app = String(args[1]);
			calls.push(app);
			return answer(behaviorOf(app));
		},
	};
	const computer = { delivery: "background" };
	registerParallelTools(
		server as unknown as McpServer,
		session as unknown as GuardedSession,
		computer as unknown as GuardedComputerInterface,
	);
	return { handlers, calls };
}

function handler(handlers: Map<string, Handler>, name: string): Handler {
	const found = handlers.get(name);
	if (found === undefined) throw new Error(`missing ${name}`);
	return found;
}

const aliasTable = new Map<string, number>([
	["Finder", 1234],
	["com.apple.finder", 1234],
	["1234", 1234],
	["Safari", 2000],
	["com.apple.Safari", 2000],
	["2000", 2000],
	["Notes", 3000],
	["com.apple.Notes", 3000],
	["3000", 3000],
]);
const names = [...aliasTable.keys(), "Missing", "Ghost"];

describe("parallel tools properties", () => {
	it("#given alias lists for observe_apps or run_parallel #when entries share a pid #then the call is refused before any dispatch, otherwise one outcome per entry (fix c8fc1a2)", async () => {
		const run = await forAllAsync(
			gen.tuple(gen.array(gen.pick(names), { min: 1, max: 6 }), gen.bool()),
			async ([apps, parallel]) => {
				resolve = (app) => aliasTable.get(app);
				const { handlers, calls } = setup((app) => (/^\d+$/.test(app) ? "ok" : "throw"));
				const pids = apps.flatMap((app) => {
					const pid = aliasTable.get(app);
					return pid === undefined ? [] : [pid];
				});
				const collides = new Set(pids).size !== pids.length;
				const key = parallel ? "batches" : "apps";
				const input = parallel
					? { batches: apps.map((app) => ({ app, observation_token: "tok", steps: [] })) }
					: { apps };
				let refused = false;
				let result: FakeResult | undefined;
				try {
					result = await handler(handlers, parallel ? "run_parallel" : "observe_apps")(input, {
						signal: new AbortController().signal,
					});
				} catch {
					refused = true;
				}
				expect(refused).toBe(collides);
				if (collides) {
					expect(calls).toEqual([]);
					return;
				}
				const text = result?.content[0]?.text ?? "";
				const payload = JSON.parse(text) as Record<string, unknown>;
				const entries = payload[key];
				expect(Array.isArray(entries) ? entries.length : -1).toBe(apps.length);
			},
			{ cases: 200 },
		);
		expect(run.cases).toBe(200);
	});

	it("#given sequences of observe_apps calls over pids 1..100 #when cursor identities are recorded #then a pid keeps its identity while at most 64 pids were seen and no identity is shared by two pids (invariant inv-1415)", async () => {
		const run = await forAllAsync(
			gen.array(gen.array(gen.int(1, 100), { min: 1, max: 3 }), { min: 0, max: 200 }),
			async (sequence) => {
				resolve = (app) => (/^\d+$/.test(app) ? Number(app) : undefined);
				const { handlers } = setup(() => "ok");
				const observe = handler(handlers, "observe_apps");
				const seen = new Set<number>();
				const first = new Map<number, string>();
				const owner = new Map<string, number>();
				for (const call of sequence) {
					const pids = [...new Set(call)];
					identities = [];
					await observe({ apps: pids.map(String) }, { signal: new AbortController().signal });
					for (const pid of pids) seen.add(pid);
					for (const [index, pid] of pids.entries()) {
						const identity = identities[index] ?? "";
						const previousOwner = owner.get(identity);
						expect(previousOwner === undefined || previousOwner === pid).toBe(true);
						owner.set(identity, pid);
						const earlier = first.get(pid);
						if (earlier !== undefined && seen.size <= 64) expect(identity).toBe(earlier);
						if (earlier === undefined) first.set(pid, identity);
					}
				}
			},
			{ cases: 100 },
		);
		expect(run.cases).toBe(100);
	});

	it("#given 0 to 5 apps that succeed, report errors or throw #when observe_apps combines them #then isError is set iff every app failed (invariant inv-1417)", async () => {
		const run = await forAllAsync(
			gen.array(gen.pick<Behavior>(["ok", "err", "throw"]), { min: 0, max: 5 }),
			async (behaviors) => {
				resolve = (app) => (/^\d+$/.test(app) ? Number(app) : undefined);
				const { handlers } = setup((app) => behaviors[Number(app) - 100] ?? "throw");
				const result = await handler(handlers, "observe_apps")(
					{ apps: behaviors.map((_, index) => String(100 + index)) },
					{ signal: new AbortController().signal },
				);
				expect(result.isError === true).toBe(behaviors.every((behavior) => behavior !== "ok"));
			},
			{ cases: 200 },
		);
		expect(run.cases).toBe(200);
	});
});

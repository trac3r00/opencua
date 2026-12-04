import { describe, expect, it } from "bun:test";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { exhaustive, forAll, gen } from "@opencua/test-support";
import type { HostInfo } from "./host-detection.js";
import type { ActivityReporter } from "./tool-activity.js";
import { agentLabel, describeToolCall, installToolActivity } from "./tool-activity.js";

type Handler = (...args: unknown[]) => unknown;

function fakeServer(): {
	server: { registerTool: (name: string, config: unknown, callback: Handler) => void };
	registered: Map<string, Handler>;
} {
	const registered = new Map<string, Handler>();
	const server = {
		registerTool: (name: string, _config: unknown, callback: Handler): void => {
			registered.set(name, callback);
		},
	};
	return { server, registered };
}

describe("tool-activity properties", () => {
	it.failing(
		"#given any name made of underscores and blanks #when describeToolCall runs without an app #then the text is never blank (invariant inv-1590)",
		() => {
			const run = forAll(
				gen.tuple<[string, unknown]>(
					gen.string({ chars: "_ \t", min: 0, max: 5 }),
					gen.pick<unknown>([undefined, {}, { app: "  " }]),
				),
				([name, input]) => {
					const text = describeToolCall(name, input);
					expect(text === undefined || text.trim().length > 0).toBe(true);
				},
				{ cases: 100 },
			);
			expect(run.cases).toBe(100);
		},
	);

	it.failing(
		"#given any string name and any unknown input #when describeToolCall runs #then it never throws (invariant inv-1592)",
		() => {
			const throwingGetter: unknown = Object.defineProperty({}, "app", {
				get(): never {
					throw new Error("boom");
				},
			});
			const throwingProxy: unknown = new Proxy(
				{},
				{
					get(): never {
						throw new Error("trap");
					},
				},
			);
			const inputs: readonly unknown[] = [
				null,
				undefined,
				[],
				() => 1,
				{ app: 5 },
				{ app: "Safari" },
				0,
				"x",
				throwingGetter,
				throwingProxy,
			];
			const run = forAll(
				gen.tuple<[string, unknown]>(gen.string({ chars: "abcz_ ", min: 1, max: 12 }), gen.pick(inputs)),
				([name, input]) => {
					describeToolCall(name, input);
				},
				{ cases: 100 },
			);
			expect(run.cases).toBe(100);
		},
	);

	it.failing(
		"#given a reporter that succeeds or throws #when a wrapped tool is called with 0 to 3 args #then the callback runs once with the same args and its result is returned (invariant inv-1593)",
		() => {
			const run = exhaustive<[string, number]>(
				[
					["ok", "throws"],
					[0, 1, 2, 3],
				],
				(mode, count) => {
					const { server, registered } = fakeServer();
					const reporter: ActivityReporter = {
						report: () => {
							if (mode === "throws") throw new Error("report failed");
						},
						clear: () => {},
					};
					installToolActivity(server as unknown as McpServer, reporter);
					const calls: unknown[][] = [];
					const token = { token: true };
					server.registerTool("click", { inputSchema: {} }, (...args: unknown[]) => {
						calls.push(args);
						return token;
					});
					const args = Array.from({ length: count }, (_, index) => ({ index }));
					let result: unknown;
					try {
						result = registered.get("click")?.(...args);
					} catch {
						result = undefined;
					}
					expect(calls.length).toBe(1);
					const seen = calls[0] ?? [];
					expect(seen.length).toBe(count);
					seen.forEach((value, index) => expect(value).toBe(args[index]));
					expect(result).toBe(token);
				},
			);
			expect(run.cases).toBe(8);
		},
	);

	it("#given configs with and without inputSchema #when a wrapped tool is called #then the reported input is the first arg only when a schema exists (invariant inv-1594)", () => {
		const configs: readonly object[] = [
			{},
			{ inputSchema: undefined },
			{ inputSchema: {} },
			{ inputSchema: { type: "object" } },
		];
		const firsts: readonly unknown[] = [{ app: "Safari" }, undefined, "x", {}];
		const run = exhaustive<[object, unknown]>([configs, firsts], (config, first) => {
			const { server, registered } = fakeServer();
			const reported: unknown[] = [];
			installToolActivity(server as unknown as McpServer, {
				report: (_name, input) => {
					reported.push(input);
				},
				clear: () => {},
			});
			server.registerTool("click", config, () => "done");
			registered.get("click")?.(first, { extra: true });
			const expected = Reflect.get(config, "inputSchema") === undefined ? undefined : first;
			expect(reported.length).toBe(1);
			expect(reported[0]).toBe(expected);
		});
		expect(run.cases).toBe(16);
	});

	it("#given every host name and client name variant #when agentLabel runs #then the label is non-empty and trimmed (invariant inv-1595)", () => {
		const names: readonly HostInfo["name"][] = [
			"omo",
			"claude-code",
			"codex",
			"openclaw",
			"hermes",
			"gemini",
			"cursor",
			"unknown",
		];
		const clients: readonly (string | null)[] = [null, "", "  ", " Foo ", "Foo"];
		const run = exhaustive<[HostInfo["name"], string | null]>([names, clients], (name, client) => {
			const host: HostInfo =
				client === null ? { name, source: "client_info" } : { name, source: "client_info", clientName: client };
			const label = agentLabel(host);
			expect(typeof label).toBe("string");
			expect(label.length).toBeGreaterThan(0);
			expect(label).toBe(label.trim());
		});
		expect(run.cases).toBe(40);
	});
});

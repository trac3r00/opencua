import { describe, expect, it } from "bun:test";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { exhaustive, forAllAsync, gen } from "@opencua/test-support";
import type { GuardedSession } from "./guarded-session.js";
import { registerHumanTools } from "./human-tools.js";

type Handler = (input: unknown) => Promise<unknown>;

interface Setup {
	readonly handler: Handler;
	readonly requests: unknown[];
	readonly observeCalls: { n: number };
}

function setup(options: {
	readonly elicitation: boolean;
	readonly elicit: (request: unknown) => Promise<unknown>;
	readonly observe?: () => Promise<unknown>;
}): Setup {
	let captured: Handler | undefined;
	const requests: unknown[] = [];
	const observeCalls = { n: 0 };
	const fakeServer = {
		registerTool: (_name: string, _config: unknown, handler: Handler) => {
			captured = handler;
		},
		server: {
			getClientCapabilities: () => (options.elicitation ? { elicitation: {} } : {}),
			elicitInput: async (request: unknown) => {
				requests.push(request);
				return options.elicit(request);
			},
		},
	};
	const session = {
		observe: async () => {
			observeCalls.n += 1;
			if (options.observe !== undefined) return options.observe();
			return { content: [{ type: "text", text: JSON.stringify({ obs: 1 }) }] };
		},
	};
	registerHumanTools(fakeServer as unknown as McpServer, session as unknown as GuardedSession);
	if (captured === undefined) throw new Error("handler not registered");
	return { handler: captured, requests, observeCalls };
}

function texts(result: unknown): string[] {
	if (typeof result !== "object" || result === null || !("content" in result)) return [];
	const content = result.content;
	if (!Array.isArray(content)) return [];
	const out: string[] = [];
	for (const item of content) {
		if (typeof item === "object" && item !== null && "type" in item && "text" in item) {
			if (item.type === "text" && typeof item.text === "string") out.push(item.text);
		}
	}
	return out;
}

function firstJson(result: unknown): Record<string, unknown> {
	const text = texts(result)[0];
	if (text === undefined) throw new Error("no text content");
	const parsed: Record<string, unknown> = JSON.parse(text);
	return parsed;
}

describe("ask_user properties", () => {
	it.failing(
		"#given an accepted handoff answer #when session.observe returns arbitrary text items #then the handler never rejects (invariant inv-1369)",
		async () => {
			const run = await forAllAsync(
				gen.array(gen.pick(["App not found", "[1,2]", "3", "null", '{"a":1}', "", '"s"']), { min: 1, max: 3 }),
				async (items) => {
					const { handler } = setup({
						elicitation: true,
						elicit: async () => ({ action: "accept", content: { answer: "done" } }),
						observe: async () => ({ content: items.map((text) => ({ type: "text", text })) }),
					});
					try {
						await handler({ question: "q", reason: "handoff", app: "Finder" });
						return true;
					} catch {
						return false;
					}
				},
				{ cases: 100 },
			);
			expect(run.cases).toBe(100);
		},
	);

	it.failing(
		"#given any options and allow_free_text #when ask_user elicits #then the requested schema has unique enum values and at least one property (invariant inv-1366)",
		async () => {
			const run = await forAllAsync(
				gen.tuple(
					gen.oneOf<string[] | undefined>(
						gen.array(gen.string({ chars: "ab", min: 1, max: 1 }), { min: 2, max: 8 }),
						gen.constant(undefined),
					),
					gen.oneOf<boolean | undefined>(gen.bool(), gen.constant(undefined)),
				),
				async ([options, allowFreeText]) => {
					const { handler, requests } = setup({
						elicitation: true,
						elicit: async () => ({ action: "cancel" }),
					});
					await handler({
						question: "q",
						...(options === undefined ? {} : { options }),
						...(allowFreeText === undefined ? {} : { allow_free_text: allowFreeText }),
					});
					const request: { requestedSchema: { properties: Record<string, { enum?: string[] }> } } = JSON.parse(
						JSON.stringify(requests[0]),
					);
					const properties = request.requestedSchema.properties;
					if (Object.keys(properties).length < 1) return false;
					for (const property of Object.values(properties)) {
						const values = property.enum;
						if (values !== undefined && new Set(values).size !== values.length) return false;
					}
					return true;
				},
				{ cases: 100 },
			);
			expect(run.cases).toBe(100);
		},
	);

	it("#given every reason app action content and capability combination #when ask_user runs #then observe is called once exactly when an accepted string answer meets app and handoff or screen_locked (invariant inv-1372)", async () => {
		const reasons = [
			undefined,
			"blocked",
			"ambiguous_target",
			"needs_value",
			"confirm_risky",
			"handoff",
			"screen_locked",
			"permission",
		];
		const apps = [undefined, "Finder"];
		const actions = ["accept", "decline", "cancel"];
		const contents: Record<string, unknown>[] = [{}, { choice: "a" }, { answer: "t" }, { answer: "" }, { choice: 1 }];
		const caps = [true, false];
		const records: { expected: boolean; calls: number; observed: boolean }[] = [];
		for (const reason of reasons)
			for (const app of apps)
				for (const action of actions)
					for (const content of contents)
						for (const cap of caps) {
							const { handler, observeCalls } = setup({
								elicitation: cap,
								elicit: async () => (action === "accept" ? { action, content } : { action }),
							});
							const result = await handler({
								question: "q",
								options: ["a", "b"],
								allow_free_text: true,
								...(reason === undefined ? {} : { reason }),
								...(app === undefined ? {} : { app }),
							});
							const hasString = typeof content["choice"] === "string" || typeof content["answer"] === "string";
							const expected =
								cap &&
								action === "accept" &&
								hasString &&
								app !== undefined &&
								(reason === "handoff" || reason === "screen_locked");
							records.push({ expected, calls: observeCalls.n, observed: "obs" in firstJson(result) });
						}
		const run = exhaustive(
			[records],
			(record) => record.calls === (record.expected ? 1 : 0) && record.observed === record.expected,
		);
		expect(run.cases).toBe(480);
	});
});

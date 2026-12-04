import { describe, expect, it } from "bun:test";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { forAllAsync, gen } from "@opencua/test-support";
import type { GuardedSession } from "./guarded-session.js";
import type { ToolContent, ToolResult } from "./tool-result.js";
import { registerVisualTools } from "./visual-tools.js";

type Handler = (input: { app: string; window_id?: number }, extra: { signal?: AbortSignal }) => Promise<ToolResult>;

interface Fake {
	readonly caps: () => unknown;
	readonly create: () => Promise<unknown>;
	readonly observe: () => Promise<ToolResult>;
}

const UNSUPPORTED = "client sampling unsupported; direct agent visual fallback required";
const IMAGE: ToolContent = { type: "image", data: "aGk=", mimeType: "image/png" };
const VALID_TEXT = JSON.stringify({ screenshotWidth: 100, screenshotHeight: 80, token: "tok" });

function setup(fake: Fake): Handler {
	const holder: { handler?: Handler } = {};
	const server = {
		registerTool: (_name: string, _config: unknown, handler: Handler) => {
			holder.handler = handler;
		},
		server: { getClientCapabilities: fake.caps, createMessage: fake.create },
	};
	registerVisualTools(server as unknown as McpServer, { observe: fake.observe } as unknown as GuardedSession);
	const handler = holder.handler;
	if (handler === undefined) throw new Error("not registered");
	return handler;
}

function texts(result: ToolResult): string[] {
	return result.content.flatMap((item) => (item.type === "text" ? [item.text] : []));
}

function parseRecord(text: string): Record<string, unknown> | undefined {
	try {
		const parsed: unknown = JSON.parse(text);
		return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: undefined;
	} catch {
		return undefined;
	}
}

function field(result: ToolResult, key: string): unknown {
	for (const text of texts(result)) {
		const record = parseRecord(text);
		if (record !== undefined && key in record) return record[key];
	}
	return undefined;
}

function observed(content: ToolContent[]): () => Promise<ToolResult> {
	return async () => ({ content });
}

function firstOccurrences<T>(entries: readonly (readonly [string, T])[]): (readonly [string, T])[] {
	const seen = new Set<string>();
	const unique: (readonly [string, T])[] = [];
	for (const entry of entries) {
		if (seen.has(entry[0])) continue;
		seen.add(entry[0]);
		unique.push(entry);
	}
	return unique;
}

describe("visual-tools properties", () => {
	it("#given an observation with several text items and images #when analyze_screen runs #then every text item becomes the same merged payload and images stay in place (invariant inv-1681)", async () => {
		const run = await forAllAsync(
			gen.record({
				token: gen.string(),
				extraTexts: gen.array(gen.string(), { min: 0, max: 3 }),
				images: gen.int(0, 2),
				order: gen.array(gen.bool(), { min: 0, max: 6 }),
			}),
			async (c) => {
				const content: ToolContent[] = [
					{ type: "text", text: JSON.stringify({ screenshotWidth: 10, screenshotHeight: 10, token: c.token }) },
				];
				const rest: ToolContent[] = [
					...c.extraTexts.map((text): ToolContent => ({ type: "text", text })),
					...Array.from({ length: c.images }, (): ToolContent => IMAGE),
				];
				rest.forEach((item, index) => {
					if (c.order[index] === true) content.splice(1, 0, item);
					else content.push(item);
				});
				const handler = setup({ caps: () => undefined, create: async () => ({}), observe: observed(content) });
				const result = await handler({ app: "Notes" }, {});
				expect(result.content.length).toBe(content.length);
				const out = texts(result);
				const first = out[0];
				if (first === undefined) throw new Error("no text");
				for (const text of out) expect(text).toBe(first);
				const record = parseRecord(first);
				expect(record?.["token"]).toBe(c.token);
				expect(typeof record?.["visualAnalysisUnavailable"]).toBe("string");
				content.forEach((item, index) => {
					if (item.type === "image") expect(result.content[index]).toEqual(item);
				});
			},
			{ cases: 100 },
		);
		expect(run.cases).toBe(100);
	});

	it.failing(
		"#given an observation payload with arbitrary keys #when analyze_screen runs #then every payload key survives with a deep equal value (invariant inv-1683)",
		async () => {
			const keyGen = gen.pick(["token", "a", "é", "😀", "__proto__", "constructor", "x y", "observationToken"]);
			const valueGen = gen.oneOf<unknown>(
				gen.int(-5, 5),
				gen.string(),
				gen.constant({ k: 1 }),
				gen.constant([1, "two", null]),
				gen.constant(null),
			);
			const run = await forAllAsync(
				gen.array(gen.tuple(keyGen, valueGen), { min: 0, max: 6 }),
				async (entries) => {
					const unique = firstOccurrences(entries);
					const text = `{${unique.map(([k, v]) => `${JSON.stringify(k)}:${JSON.stringify(v)}`).join(",")}}`;
					const expected = parseRecord(text);
					if (expected === undefined) throw new Error("bad input");
					const handler = setup({
						caps: () => undefined,
						create: async () => ({}),
						observe: observed([{ type: "text", text }, IMAGE]),
					});
					const result = await handler({ app: "Notes" }, {});
					const out = parseRecord(texts(result)[0] ?? "");
					if (out === undefined) throw new Error("output not an object");
					for (const key of Object.keys(expected)) {
						expect(Object.hasOwn(out, key)).toBe(true);
						expect(out[key]).toEqual(expected[key]);
					}
				},
				{ cases: 150 },
			);
			expect(run.cases).toBe(150);
		},
	);

	it("#given an observation text that fails the schema #when analyze_screen runs #then image unavailable is an error with one appended text and originals untouched (invariant inv-1684)", async () => {
		const badText = gen.oneOf<string | undefined>(
			gen.map(gen.string(), (s) => `#${s}`),
			gen.constant(undefined),
			gen.pick([
				"[]",
				"[1,2]",
				"null",
				"42",
				'"str"',
				"true",
				'{"screenshotWidth":0,"screenshotHeight":10}',
				'{"screenshotWidth":-3,"screenshotHeight":10}',
				'{"screenshotWidth":10,"screenshotHeight":10,"systemPrompts":"x"}',
				'{"screenshotWidth":10,"screenshotHeight":10,"systemPrompts":{"a":1}}',
				'{"screenshotWidth":"10"}',
			]),
		);
		const run = await forAllAsync(
			gen.record({ text: badText, image: gen.bool() }),
			async (c) => {
				const content: ToolContent[] = [
					...(c.text === undefined ? [] : [{ type: "text", text: c.text } as ToolContent]),
					...(c.image ? [IMAGE] : []),
				];
				const snapshot = structuredClone(content);
				const handler = setup({
					caps: () => ({ sampling: {} }),
					create: async () => ({}),
					observe: observed(content),
				});
				const result = await handler({ app: "Notes" }, {});
				expect(result.isError).toBe(true);
				expect(result.content.length).toBe(snapshot.length + 1);
				expect(result.content.slice(0, snapshot.length)).toEqual(snapshot);
				const last = result.content[snapshot.length];
				const record = last?.type === "text" ? parseRecord(last.text) : undefined;
				expect(record?.["visualAnalysisUnavailable"]).toBe("approved window image unavailable");
			},
			{ cases: 150 },
		);
		expect(run.cases).toBe(150);
	});

	it.failing(
		"#given any thrown value from createMessage #when analyze_screen reports the failure #then the detail is at most 500 code units and nothing throws (invariant inv-1686)",
		async () => {
			const throwing = {
				toString: () => {
					throw new Error("no");
				},
			};
			const run = await forAllAsync(
				gen.pick<unknown>([
					new Error("a".repeat(600)),
					new Error("😀".repeat(300)),
					"b".repeat(1000),
					null,
					undefined,
					Symbol("s"),
					42,
					throwing,
					Object.create(null),
				]),
				async (thrown) => {
					const handler = setup({
						caps: () => ({ sampling: {} }),
						create: async () => {
							throw thrown;
						},
						observe: observed([{ type: "text", text: VALID_TEXT }, IMAGE]),
					});
					const result = await handler({ app: "Notes" }, {});
					const detail = field(result, "visualAnalysisFailure");
					if (detail !== undefined) {
						expect(typeof detail).toBe("string");
						expect(String(detail).length).toBeLessThanOrEqual(500);
					}
				},
				{ cases: 100 },
			);
			expect(run.cases).toBe(100);
		},
	);

	it.failing(
		"#given fake observe, capabilities and createMessage that throw or return odd values #when analyze_screen runs #then it resolves and isError is true on every unavailable path except unsupported sampling (invariant inv-1687)",
		async () => {
			const run = await forAllAsync(
				gen.record({
					observe: gen.pick(["valid", "error", "nullproto", "isError"]),
					caps: gen.pick(["none", "sampling", "throws"]),
					create: gen.pick(["throws", "empty", "badText", "image"]),
				}),
				async (c) => {
					const handler = setup({
						caps: () => {
							if (c.caps === "throws") throw new Error("caps broke");
							return c.caps === "sampling" ? { sampling: {} } : undefined;
						},
						create: async () => {
							if (c.create === "throws") throw new Error("boom");
							if (c.create === "empty") return { content: [] };
							if (c.create === "badText") return { content: { type: "text", text: "nope" } };
							return { content: { type: "image", data: "", mimeType: "image/png" } };
						},
						observe: async () => {
							if (c.observe === "error") throw new Error("refused");
							if (c.observe === "nullproto") throw Object.create(null);
							const content: ToolContent[] = [{ type: "text", text: VALID_TEXT }, IMAGE];
							return c.observe === "isError" ? { content, isError: true } : { content };
						},
					});
					const result = await handler({ app: "Notes" }, {});
					const reason = field(result, "visualAnalysisUnavailable");
					if (reason !== undefined) expect(result.isError === true).toBe(reason !== UNSUPPORTED);
				},
				{ cases: 150 },
			);
			expect(run.cases).toBe(150);
		},
	);
});

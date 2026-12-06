import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

function record(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * A published schema without what the SDK writes into every one and no client reads: the name of JSON Schema's own
 * dialect, and the bounds zod gives every integer that has none of its own (JavaScript's safe range). A model carries
 * the tool list on every turn, and these were about a twelfth of it. Two rules a model follows without being told go
 * too, a further twentieth: that a string is not empty, and that an object takes no key but the ones listed. The
 * server checks both on every call and names the offending key in its refusal.
 */
function withoutSchemaBoilerplate(value: unknown): unknown {
	if (Array.isArray(value)) {
		return value.map(withoutSchemaBoilerplate);
	}
	if (!record(value)) {
		return value;
	}
	return Object.fromEntries(
		Object.entries(value)
			.filter(
				([key, entry]) =>
					key !== "$schema" &&
					!(key === "minLength" && entry === 1) &&
					!(key === "additionalProperties" && entry === false) &&
					!(key === "maximum" && entry === Number.MAX_SAFE_INTEGER) &&
					!(key === "minimum" && entry === Number.MIN_SAFE_INTEGER),
			)
			.map(([key, entry]) => [key, withoutSchemaBoilerplate(entry)]),
	);
}

/** One listed tool, trimmed: its schema as above, and no `execution` block that only states the protocol's default. */
function leanTool(tool: unknown): unknown {
	if (!record(tool)) {
		return tool;
	}
	const { execution, inputSchema, ...rest } = tool;
	const tasksForbidden =
		record(execution) && Object.keys(execution).length === 1 && execution["taskSupport"] === "forbidden";
	return {
		...rest,
		inputSchema: withoutSchemaBoilerplate(inputSchema),
		...(execution === undefined || tasksForbidden ? {} : { execution }),
	};
}

type RegisterToolLike = (name: string, ...rest: unknown[]) => unknown;

/**
 * Register only the tools in `names`: the profile's list decides what a server offers, whichever module registers a
 * tool. A tool outside it is never registered, so it is neither listed nor callable.
 */
export function installToolsetFilter(server: McpServer, names: readonly string[]): void {
	const offered = new Set(names);
	const register = server.registerTool.bind(server) as unknown as RegisterToolLike;
	server.registerTool = ((name: string, ...rest: unknown[]) =>
		offered.has(name) ? register(name, ...rest) : undefined) as unknown as McpServer["registerTool"];
}

/** Answer tools/list with each tool trimmed (see leanTool); every other request passes through untouched. */
export function installLeanToolList(server: McpServer): void {
	const original = server.server.setRequestHandler.bind(server.server);
	server.server.setRequestHandler = (schema, handler) =>
		original(schema, async (request, extra) => {
			const result = await handler(request, extra);
			const listed: unknown = result;
			if (request.method !== "tools/list" || !record(listed) || !Array.isArray(listed["tools"])) {
				return result;
			}
			return { ...result, tools: listed["tools"].map(leanTool) };
		});
}

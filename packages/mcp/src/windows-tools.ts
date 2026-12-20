import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { AppState } from "@opencua/core";
import type { z } from "zod/v4";
import type { ToolResult } from "./tool-result.js";

type Reply = Record<string, unknown> & {
	readonly images?: readonly Pick<AppState, "screenshotBase64" | "screenshotMimeType">[];
};
export type WindowsTool = <T extends z.ZodObject>(
	name: string,
	description: string,
	schema: T,
	handle: (input: z.output<T>, signal: AbortSignal) => Promise<Reply>,
) => void;

export function response(reply: Reply): ToolResult {
	const { images, ...data } = reply;
	return {
		content: [
			{ type: "text", text: JSON.stringify(data) },
			...(images ?? [])
				.filter((image) => image.screenshotBase64)
				.map((image) => ({
					type: "image" as const,
					data: image.screenshotBase64,
					mimeType: image.screenshotMimeType ?? ("image/png" as const),
				})),
		],
		...(data["ok"] === false ? { isError: true } : {}),
	};
}

// Script calls and protocol calls share the same validation and dispatch, not a second input path.
export function windowsTools(server: McpServer) {
	const handlers = new Map<string, (args: unknown, signal: AbortSignal) => Promise<Reply>>();
	const tool: WindowsTool = (name, description, schema, handle) => {
		const invoke = (args: unknown, signal: AbortSignal) => handle(schema.parse(args), signal);
		handlers.set(name, invoke);
		const inputSchema: z.ZodObject = schema;
		server.registerTool(name, { description, inputSchema }, async (args, extra) =>
			response(await invoke(args, extra.signal)),
		);
	};
	async function call(name: string, args: Record<string, unknown>, signal: AbortSignal) {
		signal.throwIfAborted();
		const invoke = handlers.get(name);
		if (!invoke) throw new Error(`Unsupported Windows script operation: ${name}`);
		const { images: _images, ...result } = await invoke(args, signal);
		if (result["ok"] === false)
			throw new Error(JSON.stringify(result["failed_checks"] ?? result["error"] ?? "Windows action failed"));
		return result;
	}
	return { tool, call, names: () => [...handlers.keys()] };
}

import type { McpContent, McpTool, McpToolResult, OpenCUAMcpClient } from "./mcp-client.js";

/** A tool definition as the Anthropic Messages API takes it in `tools`. */
export interface AnthropicTool {
	readonly name: string;
	readonly description: string;
	readonly input_schema: Record<string, unknown>;
}

/** A tool definition as the OpenAI Chat Completions and Responses APIs take it in `tools`. */
export interface OpenAITool {
	readonly type: "function";
	readonly function: {
		readonly name: string;
		readonly description: string;
		readonly parameters: Record<string, unknown>;
	};
}

/** A model's request to run a tool: `input` as Anthropic sends it, or `arguments` (an object or JSON text) as OpenAI does. */
export interface ToolCall {
	readonly name: string;
	readonly input?: unknown;
	readonly arguments?: unknown;
}

/** What a tool call gave back, ready for the model: its text, its images, and whether it failed. */
export interface ToolCallOutcome {
	readonly text: string;
	readonly images: readonly { readonly data: string; readonly mimeType: string }[];
	readonly isError: boolean;
}

function schemaOf(tool: McpTool): Record<string, unknown> {
	return { type: "object", ...tool.inputSchema };
}

export function toAnthropicTools(tools: readonly McpTool[]): AnthropicTool[] {
	return tools.map((tool) => ({ name: tool.name, description: tool.description ?? "", input_schema: schemaOf(tool) }));
}

export function toOpenAITools(tools: readonly McpTool[]): OpenAITool[] {
	return tools.map((tool) => ({
		type: "function",
		function: { name: tool.name, description: tool.description ?? "", parameters: schemaOf(tool) },
	}));
}

function failed(text: string): ToolCallOutcome {
	return { text, images: [], isError: true };
}

function argumentsOf(call: ToolCall): Record<string, unknown> | string {
	const raw = call.input ?? call.arguments ?? {};
	let parsed: unknown = raw;
	if (typeof raw === "string") {
		try {
			parsed = raw.trim() === "" ? {} : JSON.parse(raw);
		} catch {
			return `The arguments for ${call.name} are not valid JSON: ${raw.slice(0, 200)}`;
		}
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		return `The arguments for ${call.name} must be a JSON object.`;
	}
	return parsed as Record<string, unknown>;
}

function outcomeOf(result: McpToolResult): ToolCallOutcome {
	const texts: string[] = [];
	const images: { data: string; mimeType: string }[] = [];
	for (const block of result.content as readonly McpContent[]) {
		if (block.type === "text" && typeof block["text"] === "string") texts.push(block["text"]);
		else if (block.type === "image" && typeof block["data"] === "string" && typeof block["mimeType"] === "string") {
			images.push({ data: block["data"], mimeType: block["mimeType"] });
		}
	}
	return { text: texts.join("\n"), images, isError: result.isError };
}

/**
 * Run one tool call a model asked for and give back what it should read next. It never throws: an unknown tool, bad
 * arguments, a refusal, a timeout or a server that exited all come back as an error outcome the model can act on, so
 * an agent loop keeps going.
 */
export async function runToolCall(
	client: OpenCUAMcpClient,
	call: ToolCall,
	options: { readonly timeoutMs?: number } = {},
): Promise<ToolCallOutcome> {
	if (!client.tools.some((tool) => tool.name === call.name)) {
		return failed(`Unknown tool ${call.name}. Available: ${client.tools.map((tool) => tool.name).join(", ")}.`);
	}
	const args = argumentsOf(call);
	if (typeof args === "string") return failed(args);
	try {
		return outcomeOf(await client.callTool(call.name, args, options));
	} catch (error) {
		return failed(error instanceof Error ? error.message : String(error));
	}
}

/** A tool outcome as an Anthropic `tool_result` content block for the next user message. */
export function anthropicToolResult(toolUseId: string, outcome: ToolCallOutcome): Record<string, unknown> {
	return {
		type: "tool_result",
		tool_use_id: toolUseId,
		is_error: outcome.isError,
		content: [
			{ type: "text", text: outcome.text },
			...outcome.images.map((image) => ({
				type: "image",
				source: { type: "base64", media_type: image.mimeType, data: image.data },
			})),
		],
	};
}

/** A tool outcome as an OpenAI `tool` message; OpenAI tool messages carry text only, so images are counted, not sent. */
export function openAIToolMessage(toolCallId: string, outcome: ToolCallOutcome): Record<string, unknown> {
	const note =
		outcome.images.length === 0 ? "" : `\n[${outcome.images.length} image(s) omitted: tool messages take text only]`;
	return {
		role: "tool",
		tool_call_id: toolCallId,
		content: `${outcome.isError ? "ERROR: " : ""}${outcome.text}${note}`,
	};
}

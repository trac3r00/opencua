import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { ForegroundLeft } from "@opencua/core";
import { parseJsonObject } from "./snapshot-refs.js";

/**
 * An app this session drives that came to the front and was not sent back (see ForegroundKeeper): the person brought
 * it forward, or nothing rules out that they did. A reply carries it once, as `left_in_front`, so the agent knows its
 * app is the person's front app now instead of finding it restored behind theirs.
 */
export interface LeftInFront {
	readonly app: string;
	readonly pid: number;
	readonly why: ForegroundLeft["reason"];
	readonly detail: string;
}

const WHY: Readonly<Record<ForegroundLeft["reason"], string>> = {
	mouse_button: "a mouse button was down when it came forward",
	switch_key: "Command, Control or Return was down when it came forward",
	pointer_moved: "the person's pointer was moving when it came forward",
	pointer_on_dock: "the person's pointer was on the Dock when it came forward",
	pointer_on_app: "the person's pointer was on one of its windows when it came forward",
	no_own_input: "nothing had been sent to it just before it came forward",
};

export function leftInFront(left: ForegroundLeft, appName: string | undefined): LeftInFront {
	const app = appName ?? `pid ${left.pid}`;
	return {
		app,
		pid: left.pid,
		why: left.reason,
		detail: `${app} came to the front and was left there, not sent back: ${WHY[left.reason]}, which reads as the person's own switch. It is their front app now.`,
	};
}

/** `result` with `left` in its answer: in the last JSON object it carries, else as a text of its own ahead of the rest. */
export function withLeftInFront(result: CallToolResult, left: LeftInFront): CallToolResult {
	for (let index = result.content.length - 1; index >= 0; index -= 1) {
		const item = result.content[index];
		const payload = item?.type === "text" ? parseJsonObject(item.text) : undefined;
		if (item?.type === "text" && payload !== undefined) {
			const content = [...result.content];
			content[index] = { ...item, text: JSON.stringify({ ...payload, left_in_front: left }) };
			return { ...result, content };
		}
	}
	return { ...result, content: [{ type: "text", text: JSON.stringify({ left_in_front: left }) }, ...result.content] };
}

type ToolHandler = (...args: unknown[]) => unknown;
type RegisterToolLike = (name: string, config: unknown, callback: ToolHandler) => unknown;

/**
 * Say in the next answer of any tool that an app was left in front (`takeLeft` answers it once). A call that throws
 * takes nothing, so the answer after it still says it.
 */
export function installFrontAppReport(server: McpServer, takeLeft: () => LeftInFront | undefined): void {
	const original = server.registerTool.bind(server) as unknown as RegisterToolLike;
	server.registerTool = ((name: string, config: unknown, callback: ToolHandler) => {
		const wrapped: ToolHandler = async (...invocation: unknown[]) => {
			const result = (await Reflect.apply(callback, undefined, invocation)) as CallToolResult;
			const left = takeLeft();
			return left === undefined ? result : withLeftInFront(result, left);
		};
		return original(name, config, wrapped);
	}) as unknown as McpServer["registerTool"];
}

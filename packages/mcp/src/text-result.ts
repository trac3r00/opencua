import type { ToolResult } from "./tool-result.js";

export function textResult(text: string): ToolResult {
	return { content: [{ type: "text", text }] };
}

import { describe, expect, it } from "bun:test";
import { readTypeScriptSources } from "./ts-sources.js";

const FIX =
	'Do not hop through unknown (`as unknown as`). Assert the real type, such as `as McpServer["registerTool"]` or `as typeof callback`, so TypeScript still checks that the two types overlap. tool-activity.ts and tool-timing.ts wrapped registerTool with this hop.';

describe("#given package source #when a value is asserted #then it does not hop through unknown", () => {
	it("rejects as unknown as", () => {
		const problems = readTypeScriptSources(["packages"])
			.filter((source) => !source.path.endsWith(".test.ts"))
			.flatMap((source) => (source.text.includes("as unknown as") ? [source.path] : []));
		expect(problems, FIX).toEqual([]);
	});
});

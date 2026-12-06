import { describe, expect, it } from "bun:test";
import { exhaustive } from "@opencua/test-support";
import { FULL_ONLY_TOOL_NAMES, LEAN_TOOL_NAMES, STANDARD_ONLY_TOOL_NAMES, TOOL_NAMES } from "./tool-names.js";

describe("tool-names properties", () => {
	it("#given every name in TOOL_NAMES #when checked against the MCP snake_case pattern #then each is a non-empty string matching ^[a-z][a-z0-9_]*$ (invariant inv-1612)", () => {
		const names: readonly string[] = [...TOOL_NAMES];
		const run = exhaustive<[string]>([names], (name) => {
			expect(typeof name).toBe("string");
			expect(name.length).toBeGreaterThan(0);
			expect(/^[a-z][a-z0-9_]*$/.test(name)).toBe(true);
		});
		expect(run.cases).toBe(LEAN_TOOL_NAMES.length + STANDARD_ONLY_TOOL_NAMES.length + FULL_ONLY_TOOL_NAMES.length);
	});
});

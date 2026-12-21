import { afterEach, describe, expect, it } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { vi } from "@opencua/test-support";
import { createHarness, jsonPayload } from "./protocol-client-harness.js";
import { installLeanToolList } from "./tool-list.js";
import {
	FULL_ONLY_TOOL_NAMES,
	LEAN_TOOL_NAMES,
	STANDARD_ONLY_TOOL_NAMES,
	TOOL_NAMES,
	toolNamesFor,
} from "./tool-names.js";
import type { McpServerOptions } from "./toolset.js";

let closeHarness: (() => Promise<void>) | undefined;

afterEach(async () => {
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	if (closeHarness !== undefined) {
		await closeHarness();
		closeHarness = undefined;
	}
});

async function connect(serverOptions?: McpServerOptions) {
	const harness = await createHarness(undefined, undefined, undefined, serverOptions ? { serverOptions } : undefined);
	closeHarness = harness.close;
	const listed = await harness.client.listTools();
	return { harness, names: listed.tools.map((tool) => tool.name).sort() };
}

function mentionedTools(instructions: string): string[] {
	return TOOL_NAMES.filter((name) => new RegExp(`\\b${name}\\b`).test(instructions));
}

it("keeps repeated lists current across updates, removal and registration on the same connection", async () => {
	const server = new McpServer({ name: "registry", version: "1" });
	installLeanToolList(server);
	const answer = () => ({ content: [] });
	const first = server.registerTool("first", { description: "initial" }, answer);
	const client = new Client({ name: "reader", version: "1" });
	const [left, right] = InMemoryTransport.createLinkedPair();
	try {
		await Promise.all([server.connect(left), client.connect(right)]);
		const list = async () => (await client.listTools()).tools.map(({ name, description }) => [name, description]);
		expect(await list()).toEqual([["first", "initial"]]);
		expect(await list()).toEqual([["first", "initial"]]);
		first.update({ description: "changed" });
		expect(await list()).toEqual([["first", "changed"]]);
		first.disable();
		expect(await list()).toEqual([]);
		first.enable();
		server.registerTool("second", { description: "added" }, answer);
		expect(await list()).toEqual([
			["first", "changed"],
			["second", "added"],
		]);
		first.remove();
		expect(await list()).toEqual([["second", "added"]]);
	} finally {
		await client.close();
		await server.close();
	}
});

describe("lean toolset #given toolset=lean #when tools are listed #then exactly the lean tools are registered", () => {
	it("registers the lean list, serves skills, and names only registered tools in its instructions", async () => {
		const { harness, names } = await connect({ toolset: "lean" });

		expect(names).toEqual([...LEAN_TOOL_NAMES].sort());
		expect(names).toHaveLength(LEAN_TOOL_NAMES.length);
		const instructions = harness.client.getInstructions() ?? "";
		const mentioned = mentionedTools(instructions);
		const leanNames: readonly string[] = LEAN_TOOL_NAMES;
		for (const name of mentioned) {
			expect(leanNames).toContain(name);
		}
		expect(mentioned).toEqual(
			expect.arrayContaining(["get_app_state", "find_elements", "run_script", "verify_state"]),
		);
		const resources = await harness.client.listResources();
		expect(resources.resources.map((resource) => resource.uri)).toContain("skill://opencua/SKILL.md");
	});

	it("reports the toolset and the registered tool count from get_capabilities", async () => {
		const { harness } = await connect({ toolset: "lean" });

		const report = jsonPayload(await harness.client.callTool({ name: "get_capabilities", arguments: {} }));

		expect(report["server"]).toMatchObject({ toolset: "lean", tools: LEAN_TOOL_NAMES.length });
	});
});

describe("full toolset #given the default #when tools are listed #then desktop tools are registered", () => {
	it("names only registered tools in its instructions and reports the full count", async () => {
		const { harness, names } = await connect({ toolset: "full" });

		expect(names).toEqual([...toolNamesFor("full")].sort());
		expect(names).toContain("manage_workers");
		expect(names).toContain("run_worker");
		for (const name of mentionedTools(harness.client.getInstructions() ?? "")) {
			expect(names).toContain(name);
		}
		const report = jsonPayload(await harness.client.callTool({ name: "get_capabilities", arguments: {} }));
		expect(report["server"]).toMatchObject({ toolset: "full", tools: names.length });
	});
});

describe("standard toolset #given toolset=standard #when tools are listed #then one agent's tools are registered and no more", () => {
	it("registers lean plus the element actions and the batch, and none of the worker, parallel or OS tools", async () => {
		const { harness, names } = await connect({ toolset: "standard" });

		expect(names).toEqual([...LEAN_TOOL_NAMES, ...STANDARD_ONLY_TOOL_NAMES].sort());
		for (const name of FULL_ONLY_TOOL_NAMES) {
			expect(names).not.toContain(name);
		}
		for (const name of mentionedTools(harness.client.getInstructions() ?? "")) {
			expect(names).toContain(name);
		}
		const report = jsonPayload(await harness.client.callTool({ name: "get_capabilities", arguments: {} }));
		expect(report["server"]).toMatchObject({ toolset: "standard", tools: names.length });
	});

	it("refuses a call to a tool only full registers", async () => {
		const { harness } = await connect({ toolset: "standard" });

		const result = await harness.client.callTool({ name: "run_applescript", arguments: { source: "return 1" } });

		expect(result.isError).toBe(true);
	});

	it("is what a server offers when nothing names a profile", async () => {
		vi.stubEnv("OPENCUA_TOOLSET", "");
		const { names } = await connect();

		expect(names).toEqual([...toolNamesFor("standard")].sort());
	});
});

describe("toolset from the environment #given OPENCUA_TOOLSET=lean #when tools are listed #then the lean tools are registered", () => {
	it("honours OPENCUA_TOOLSET=lean from the environment", async () => {
		vi.stubEnv("OPENCUA_TOOLSET", "lean");
		const { names } = await connect();

		expect(names).toEqual([...toolNamesFor("lean")].sort());
	});
});

describe("unknown toolset #given an unrecognised OPENCUA_TOOLSET #when the server starts #then it falls back to the default and says so once", () => {
	it("serves the standard toolset and warns on stderr a single time", async () => {
		vi.stubEnv("OPENCUA_TOOLSET", "tiny-unknown");
		const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

		const first = await connect();
		await closeHarness?.();
		closeHarness = undefined;
		const second = await connect();

		expect(first.names).toEqual([...toolNamesFor("standard")].sort());
		expect(second.names).toEqual(first.names);
		const warnings = write.mock.calls.filter(([chunk]) => String(chunk).includes("tiny-unknown"));
		expect(warnings).toHaveLength(1);
		expect(String(warnings[0]?.[0])).toContain('using "standard"');
	});
});

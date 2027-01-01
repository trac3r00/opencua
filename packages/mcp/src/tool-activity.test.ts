import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ActivityFeed } from "@opencua/core/light";
import type { HostInfo } from "./host-detection.js";
import {
	activityReporter,
	agentLabel,
	cursorHarnessName,
	describeToolCall,
	installToolActivity,
} from "./tool-activity.js";

describe("describeToolCall #given a tool call", () => {
	it("#when it names an app #then the person reads what the agent does there", () => {
		expect(describeToolCall("click", { app: "Safari" })).toBe("clicking in Safari");
		expect(describeToolCall("type_text", { app: "Notes" })).toBe("typing in Notes");
		expect(describeToolCall("get_app_state", { app: "Preview" })).toBe("looking at Preview");
		expect(describeToolCall("run_steps", { app: "Mail" })).toBe("working in Mail");
		expect(describeToolCall("list_windows", { app: "Finder" })).toBe("looking at Finder");
	});

	it("#when no app is given #then the verb stands alone", () => {
		expect(describeToolCall("list_displays", {})).toBe("looking around");
		expect(describeToolCall("scroll", undefined)).toBe("scrolling");
		expect(describeToolCall("click", {})).toBe("clicking");
	});

	it("#when it is bookkeeping #then nothing is shown", () => {
		expect(describeToolCall("get_capabilities", {})).toBeUndefined();
	});
});

describe("agentLabel #given the connected harness", () => {
	it("#when it is known or only has a client name #then the person sees its name", () => {
		expect(agentLabel({ name: "claude-code", source: "client_info" })).toBe("Claude Code");
		expect(agentLabel({ name: "unknown", source: "client_info", clientName: "my-bot" })).toBe("my-bot");
		expect(agentLabel({ name: "unknown", source: "none" })).toBe("An agent");
	});
});

describe("cursorHarnessName #given the connected client and the server's environment #when its cursors are labeled #then they carry the harness's short name", () => {
	const client = (name: HostInfo["name"], clientName?: string): HostInfo => ({
		name,
		source: "client_info",
		...(clientName === undefined ? {} : { clientName }),
	});

	it.each([
		["claude-code", "Claude"],
		["omo", "OmO"],
		["codex", "Codex"],
		["hermes", "Hermes"],
		["gemini", "Gemini"],
		["cursor", "Cursor"],
		["openclaw", "OpenClaw"],
	] as const)("names a %s client %s", (host, label) => {
		expect(cursorHarnessName(client(host), {})).toBe(label);
	});

	it("names any other client by its own name, Bop included, and one that names nothing Agent", () => {
		expect(cursorHarnessName(client("unknown", "bop"), {})).toBe("Bop");
		expect(cursorHarnessName(client("unknown", "my-bot"), {})).toBe("my-bot");
		expect(cursorHarnessName({ name: "unknown", source: "none" }, {})).toBe("Agent");
	});

	it("trusts a client that names a known harness over the environment it inherited, but not a custom name", () => {
		expect(cursorHarnessName({ name: "omo", source: "environment", clientName: "bop" }, {})).toBe("Bop");
		expect(cursorHarnessName({ name: "omo", source: "environment", clientName: "maxfast-probe" }, {})).toBe("OmO");
		expect(cursorHarnessName({ name: "omo", source: "environment" }, {})).toBe("OmO");
	});

	it("lets OPENCUA_HARNESS name a harness built on another, and ignores a blank one", () => {
		expect(cursorHarnessName(client("omo"), { OPENCUA_HARNESS: "Bop" })).toBe("Bop");
		expect(cursorHarnessName(client("omo"), { OPENCUA_HARNESS: " hermes " })).toBe("Hermes");
		expect(cursorHarnessName(client("omo"), { OPENCUA_HARNESS: "  " })).toBe("OmO");
	});
});

describe("installToolActivity #given a server whose tools are wrapped", () => {
	let root = "";
	afterEach(() => {
		if (root !== "") rmSync(root, { recursive: true, force: true });
	});

	it("#when a tool is called #then its line lands in the feed and the result is untouched; clear removes it", async () => {
		root = mkdtempSync(join(tmpdir(), "tool-activity-"));
		const dir = join(root, "hud");
		const registered = new Map<string, (...args: unknown[]) => unknown>();
		const server = {
			registerTool: (name: string, _config: unknown, callback: (...args: unknown[]) => unknown) => {
				registered.set(name, callback);
			},
		};
		const reporter = activityReporter(new ActivityFeed(dir), () => "Claude Code", 4242);
		installToolActivity(server as unknown as McpServer, reporter);
		server.registerTool("click", { inputSchema: {} }, async (input: unknown) => ({ echoed: input }));
		const result = await registered.get("click")?.({ app: "Safari" }, {});
		expect(result).toEqual({ echoed: { app: "Safari" } });
		expect(JSON.parse(readFileSync(join(dir, "mcp-4242.json"), "utf8"))).toMatchObject({
			agent: "Claude Code",
			state: "working",
			text: "clicking in Safari",
			ttl: 20,
			pid: 4242,
		});
		reporter.clear();
		expect(JSON.parse(readFileSync(join(dir, "current.json"), "utf8"))).toEqual({ state: "idle" });
	});

	it("#when a mutation is unverified #then HUD reports awaiting_verification instead of done, and verified reports done", async () => {
		root = mkdtempSync(join(tmpdir(), "tool-activity-"));
		const dir = join(root, "hud");
		const registered = new Map<string, (...args: unknown[]) => unknown>();
		const server = {
			registerTool: (name: string, _config: unknown, callback: (...args: unknown[]) => unknown) => {
				registered.set(name, callback);
			},
		};
		const reporter = activityReporter(new ActivityFeed(dir), () => "Claude Code", 4242);
		installToolActivity(server as unknown as McpServer, reporter);

		server.registerTool("click", { inputSchema: {} }, async () => ({
			content: [{ type: "text", text: JSON.stringify({ actionDispatched: true, effect: "unverifiable" }) }],
		}));
		server.registerTool("verify_state", { inputSchema: {} }, async () => ({
			content: [{ type: "text", text: JSON.stringify({ verified: true }) }],
		}));

		await registered.get("click")?.({ app: "System Settings" }, {});
		expect(JSON.parse(readFileSync(join(dir, "mcp-4242.json"), "utf8"))).toMatchObject({
			state: "awaiting_verification",
			text: "awaiting verification · System Settings",
		});

		await registered.get("verify_state")?.({ app: "System Settings" }, {});
		expect(JSON.parse(readFileSync(join(dir, "mcp-4242.json"), "utf8"))).toMatchObject({
			state: "done",
			text: "verified · System Settings",
		});

		reporter.disconnect?.();
		expect(JSON.parse(readFileSync(join(dir, "current.json"), "utf8"))).toEqual({ state: "idle" });
	});
});

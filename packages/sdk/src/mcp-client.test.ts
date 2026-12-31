import { afterAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { anthropicToolResult, openAIToolMessage, runToolCall, toAnthropicTools, toOpenAITools } from "./agent-tools.js";
import { OpenCUAMcpClient, defaultServerCommand, resolveServerSpawn } from "./mcp-client.js";

// A stand-in MCP server written by this test: newline-delimited JSON-RPC on stdio, as OpenCUA's server speaks it. It
// never touches the desktop. Its tools: whoami (the client name initialize carried), echo, shot (an image), refuse
// (isError), hang (never answers), die (exits), grow (announces a changed tool list), ask (sends the client requests),
// answers (what the client answered them).
const SERVER = `
const readline = require("node:readline");
let client = "";
let tools = ["whoami", "echo", "shot", "refuse", "hang", "die", "grow", "ask", "answers"];
const answers = {};
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
const text = (id, value, isError) => send({ id, result: { content: [{ type: "text", text: value }], ...(isError ? { isError: true } : {}) } });
readline.createInterface({ input: process.stdin }).on("line", (line) => {
	const message = JSON.parse(line);
	if (message.method === undefined && typeof message.id === "string") {
		answers[message.id] = message.result ?? message.error;
		return;
	}
	if (message.method === "initialize") {
		client = message.params.clientInfo.name;
		return send({ id: message.id, result: { protocolVersion: message.params.protocolVersion, capabilities: { tools: { listChanged: true } }, serverInfo: { name: "fake", version: "0" } } });
	}
	if (message.method === "tools/list") {
		return send({ id: message.id, result: { tools: tools.map((name) => ({ name, description: name + " tool", inputSchema: { type: "object", properties: { value: { type: "string" } } } })) } });
	}
	if (message.id === undefined) {
		if (message.method === "notifications/cancelled") process.stderr.write("cancelled " + message.params.requestId + "\\n");
		return;
	}
	if (message.method !== "tools/call") return send({ id: message.id, result: { echoed: message } });
	const { name, arguments: args } = message.params;
	if (name === "whoami") return text(message.id, client);
	if (name === "fragmented") {
		process.stdout.write("bad json\\n\\r\\n" + JSON.stringify({id: message.id, result: {content: [
			{type: "text", text: "가🌲".repeat(100000)}
		]}}) + "\\r\\n");
		return;
	}
	if (name === "echo") return text(message.id, JSON.stringify(args));
	if (name === "shot") return send({ id: message.id, result: { content: [{ type: "text", text: "pixels" }, { type: "image", data: "aW1n", mimeType: "image/jpeg" }] } });
	if (name === "refuse") return text(message.id, "not allowed", true);
	if (name === "die") process.exit(3);
	if (name === "grow") {
		tools = [...tools, "added"];
		send({ method: "notifications/tools/list_changed" });
		return text(message.id, "grown");
	}
	if (name === "answers") return text(message.id, JSON.stringify(answers));
	if (name === "ask") {
		send({ id: "server-1", method: "ping" });
		send({ id: "server-2", method: "sampling/createMessage", params: {} });
		return text(message.id, "asked");
	}
});
`;

const directory = mkdtempSync(join(tmpdir(), "opencua-sdk-mcp-"));
const script = join(directory, "server.cjs");
writeFileSync(script, SERVER);
afterAll(() => rmSync(directory, { recursive: true, force: true }));

async function connect(options: { readonly harness?: string; readonly timeoutMs?: number } = {}) {
	return await OpenCUAMcpClient.connect({ command: process.execPath, args: [script], ...options });
}

/** Resolves when `check` holds, polling the client's own state each turn of the event loop, within `ms`. */
async function until(check: () => boolean, ms: number): Promise<void> {
	const deadline = Date.now() + ms;
	while (!check()) {
		if (Date.now() > deadline) throw new Error("condition not reached");
		await new Promise((resolve) => setImmediate(resolve));
	}
}

describe("OpenCUAMcpClient #given an MCP server on stdio #when an agent connects #then it can list and call tools", () => {
	it("keeps a large Unicode reply intact after malformed and blank lines, then accepts the next reply", async () => {
		const client = await connect();
		try {
			const reply = await client.callTool("fragmented");
			expect(reply.content).toEqual([{ type: "text", text: "가🌲".repeat(100000) }]);
			expect((await client.callTool("echo", { n: 2 })).content).toEqual([{ type: "text", text: '{"n":2}' }]);
		} finally {
			await client.close();
		}
	});

	it("initializes, lists the tools, and names the harness so OpenCUA labels the agent's cursor with it", async () => {
		const client = await connect({ harness: "Bop" });
		try {
			expect(client.tools.map((tool) => tool.name)).toContain("whoami");
			expect(await client.callTool("whoami")).toEqual({ content: [{ type: "text", text: "Bop" }], isError: false });
			expect((await client.callTool("echo", { value: "한글 ok" })).content).toEqual([
				{ type: "text", text: '{"value":"한글 ok"}' },
			]);
		} finally {
			await client.close();
		}
	});

	it("names itself opencua-sdk without a harness, and a blank harness counts as none", async () => {
		for (const harness of [undefined, "  "]) {
			const client = await connect(harness === undefined ? {} : { harness });
			try {
				expect((await client.callTool("whoami")).content).toEqual([{ type: "text", text: "opencua-sdk" }]);
			} finally {
				await client.close();
			}
		}
	});

	it("rejects a call the server does not answer in time, naming the tool, and tells the server to stop it", async () => {
		const client = await connect();
		try {
			await expect(client.callTool("hang", {}, { timeoutMs: 150 })).rejects.toMatchObject({
				code: "MCP_TIMEOUT",
				message: expect.stringContaining("hang"),
			});
			expect((await client.callTool("echo", { value: "after" })).isError).toBe(false);
		} finally {
			await client.close();
		}
	});

	it("rejects a pending call and every later one when the server exits, instead of hanging", async () => {
		const client = await connect();
		const hanging = client.callTool("hang", {}, { timeoutMs: 60_000 }).catch((error: unknown) => error);
		await expect(client.callTool("die")).rejects.toMatchObject({ code: "MCP_SERVER_EXITED" });
		expect(await hanging).toMatchObject({ code: "MCP_SERVER_EXITED" });
		await expect(client.callTool("echo")).rejects.toMatchObject({ code: "MCP_SERVER_EXITED" });
		await client.close();
	});

	it("reloads its tools when the server says the list changed", async () => {
		const client = await connect();
		try {
			await client.callTool("grow");
			await until(() => client.tools.some((tool) => tool.name === "added"), 5_000);
		} finally {
			await client.close();
		}
	});

	it("answers the server's ping and declines its other requests, and keeps working", async () => {
		const client = await connect();
		try {
			expect((await client.callTool("ask")).content).toEqual([{ type: "text", text: "asked" }]);
			expect((await client.callTool("echo", { value: "still" })).isError).toBe(false);
			const answered = JSON.parse((await runToolCall(client, { name: "answers" })).text);
			expect(answered).toEqual({
				"server-1": {},
				"server-2": { code: -32601, message: "sampling/createMessage is not supported" },
			});
		} finally {
			await client.close();
		}
	});

	it("fails to connect, with the reason, when the server cannot start", async () => {
		await expect(
			OpenCUAMcpClient.connect({ command: join(directory, "missing-server"), timeoutMs: 2_000 }),
		).rejects.toMatchObject({ code: "MCP_SERVER_EXITED" });
	});
});

describe("agent tools #given the server's tools #when handed to a model #then each provider gets its own shape and calls run", () => {
	it("converts the tools to Anthropic and OpenAI definitions", async () => {
		const client = await connect();
		try {
			const echo = client.tools.find((tool) => tool.name === "echo");
			if (echo === undefined) throw new Error("no echo tool");
			const schema = { type: "object", properties: { value: { type: "string" } } };
			expect(toAnthropicTools([echo])).toEqual([{ name: "echo", description: "echo tool", input_schema: schema }]);
			expect(toOpenAITools([echo])).toEqual([
				{ type: "function", function: { name: "echo", description: "echo tool", parameters: schema } },
			]);
		} finally {
			await client.close();
		}
	});

	it("runs a call given as Anthropic input or OpenAI JSON arguments, and returns text and images", async () => {
		const client = await connect();
		try {
			expect(await runToolCall(client, { name: "echo", input: { value: "a" } })).toEqual({
				text: '{"value":"a"}',
				images: [],
				isError: false,
			});
			expect((await runToolCall(client, { name: "echo", arguments: '{"value":"b"}' })).text).toBe('{"value":"b"}');
			const shot = await runToolCall(client, { name: "shot" });
			expect(shot).toEqual({ text: "pixels", images: [{ data: "aW1n", mimeType: "image/jpeg" }], isError: false });
			expect(anthropicToolResult("tu_1", shot)).toEqual({
				type: "tool_result",
				tool_use_id: "tu_1",
				is_error: false,
				content: [
					{ type: "text", text: "pixels" },
					{ type: "image", source: { type: "base64", media_type: "image/jpeg", data: "aW1n" } },
				],
			});
			expect(openAIToolMessage("call_1", shot)).toEqual({
				role: "tool",
				tool_call_id: "call_1",
				content: "pixels\n[1 image(s) omitted: tool messages take text only]",
			});
		} finally {
			await client.close();
		}
	});

	it("never throws: unknown tools, bad arguments, refusals and timeouts come back as error outcomes", async () => {
		const client = await connect();
		try {
			const unknown = await runToolCall(client, { name: "rm_rf" });
			expect(unknown.isError).toBe(true);
			expect(unknown.text).toContain("Unknown tool rm_rf");
			expect((await runToolCall(client, { name: "echo", arguments: "{not json" })).text).toContain("not valid JSON");
			expect((await runToolCall(client, { name: "echo", input: [1, 2] })).isError).toBe(true);
			expect(await runToolCall(client, { name: "refuse" })).toEqual({
				text: "not allowed",
				images: [],
				isError: true,
			});
			const late = await runToolCall(client, { name: "hang" }, { timeoutMs: 150 });
			expect(late.isError).toBe(true);
			expect(late.text).toContain("hang");
			expect(openAIToolMessage("c", late)["content"]).toStartWith("ERROR: ");
		} finally {
			await client.close();
		}
	});
});

describe("defaultServerCommand #given the environment #when the server to start is chosen #then an override wins", () => {
	it("uses OPENCUA_MCP_COMMAND, else the installed helper, else opencua-mcp on PATH", () => {
		expect(defaultServerCommand({ OPENCUA_MCP_COMMAND: "/opt/cua/serve", HOME: directory }, "darwin")).toEqual({
			command: "/opt/cua/serve",
			args: [],
		});
		expect(defaultServerCommand({ HOME: directory }, "darwin")).toEqual({ command: "opencua-mcp", args: [] });
	});

	it("resolves Windows USERPROFILE, opencua-mcp.exe, server.js fallback, and PATH fallback", () => {
		const winHome = mkdtempSync(join(tmpdir(), "opencua-sdk-win-home-"));
		try {
			expect(defaultServerCommand({ USERPROFILE: winHome }, "win32")).toEqual({ command: "opencua-mcp", args: [] });

			const distDir = join(winHome, ".opencua", "app", "packages", "mcp", "dist");
			const serverJs = join(distDir, "server.js");
			mkdirSync(distDir, { recursive: true });
			writeFileSync(serverJs, "");
			expect(defaultServerCommand({ USERPROFILE: winHome }, "win32")).toEqual({
				command: process.execPath,
				args: [serverJs],
			});

			const exePath = join(distDir, "opencua-mcp.exe");
			writeFileSync(exePath, "MZ");
			expect(defaultServerCommand({ USERPROFILE: winHome }, "win32")).toEqual({
				command: exePath,
				args: [],
			});

			expect(
				defaultServerCommand({ OPENCUA_MCP_COMMAND: "C:\\cua\\serve.exe", USERPROFILE: winHome }, "win32"),
			).toEqual({
				command: "C:\\cua\\serve.exe",
				args: [],
			});
		} finally {
			rmSync(winHome, { recursive: true, force: true });
		}
	});

	it("resolves Windows spawn shell requirements for .cmd/.bat shims and bare commands without breaking direct executables", () => {
		expect(resolveServerSpawn("opencua-mcp", [], "win32")).toEqual({
			command: "opencua-mcp",
			args: [],
			shell: true,
		});
		expect(resolveServerSpawn("C:\\Users\\alice\\AppData\\Roaming\\npm\\opencua-mcp.cmd", [], "win32")).toEqual({
			command: "C:\\Users\\alice\\AppData\\Roaming\\npm\\opencua-mcp.cmd",
			args: [],
			shell: true,
		});
		expect(resolveServerSpawn("C:\\Program Files\\nodejs\\node.exe", ["server.js"], "win32")).toEqual({
			command: "C:\\Program Files\\nodejs\\node.exe",
			args: ["server.js"],
			shell: false,
		});
		expect(resolveServerSpawn("opencua-mcp", [], "darwin")).toEqual({
			command: "opencua-mcp",
			args: [],
			shell: false,
		});
	});
});

describe("OpenCUAMcpClient CRLF framing #given a Windows-style CRLF stdio server #when calls run #then responses parse cleanly", () => {
	it("handles CRLF line endings identically to LF", async () => {
		const crlfScript = join(directory, "server-crlf.cjs");
		writeFileSync(crlfScript, SERVER.replace(/\+ "\\n"/g, '+ "\\r\\n"'));
		const client = await OpenCUAMcpClient.connect({ command: process.execPath, args: [crlfScript] });
		try {
			expect((await client.callTool("echo", { value: "windows-crlf" })).content).toEqual([
				{ type: "text", text: '{"value":"windows-crlf"}' },
			]);
		} finally {
			await client.close();
		}
	});
});

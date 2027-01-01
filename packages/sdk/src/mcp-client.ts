import { type ChildProcessByStdio, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { SdkError } from "./errors.js";

/** One tool the OpenCUA server offers, as tools/list describes it. */
export interface McpTool {
	readonly name: string;
	readonly description?: string;
	readonly inputSchema: Record<string, unknown>;
	readonly annotations?: Record<string, unknown>;
}

export type McpContent =
	| { readonly type: "text"; readonly text: string }
	| { readonly type: "image"; readonly data: string; readonly mimeType: string }
	| { readonly type: string; readonly [key: string]: unknown };

/** A tool's answer: its content blocks, and whether the server refused or failed the call. */
export interface McpToolResult {
	readonly content: readonly McpContent[];
	readonly isError: boolean;
}

export interface OpenCUAMcpOptions {
	/** The server to start; defaults to the installed OpenCUA helper (see defaultServerCommand). */
	readonly command?: string;
	readonly args?: readonly string[];
	/** Environment variables for the server on top of this process's, e.g. { OPENCUA_DELIVERY: "background" }. */
	readonly env?: Readonly<Record<string, string>>;
	/**
	 * The agent harness driving OpenCUA ("Claude", "OmO", "Bop", "Hermes", your agent's name): sent as the client name
	 * in initialize, so OpenCUA labels this agent's cursor with it.
	 */
	readonly harness?: string;
	/** How long one request may go unanswered before it is rejected; default 120 s. */
	readonly timeoutMs?: number;
}

type ServerProcess = ChildProcessByStdio<Writable, Readable, null>;

const DEFAULT_TIMEOUT_MS = 120_000;
const PROTOCOL_VERSION = "2025-06-18";
const CLOSE_GRACE_MS = 2_000;
const SDK_VERSION = "0.7.1";

/**
 * The installed OpenCUA server: its signed helper app holds the macOS Accessibility and Screen Recording grants, so a
 * process started through it can drive apps without asking for permission itself. OPENCUA_MCP_COMMAND overrides it;
 * without an installed copy, the `opencua-mcp` command on PATH is used.
 */
export function defaultServerCommand(
	environment: Readonly<Record<string, string | undefined>> = process.env,
	platform: NodeJS.Platform = process.platform,
): {
	readonly command: string;
	readonly args: readonly string[];
} {
	const override = environment["OPENCUA_MCP_COMMAND"]?.trim();
	if (override !== undefined && override !== "") return { command: override, args: [] };
	const home =
		platform === "win32"
			? (environment["USERPROFILE"] ?? environment["HOME"] ?? homedir())
			: (environment["HOME"] ?? homedir());
	const app = join(home, ".opencua", "app", "packages", "mcp", "dist");
	if (platform === "win32") {
		const exe = join(app, "opencua-mcp.exe");
		if (existsSync(exe)) return { command: exe, args: [] };
		const serverJs = join(app, "server.js");
		if (existsSync(serverJs)) return { command: process.execPath, args: [serverJs] };
		return { command: "opencua-mcp", args: [] };
	}
	const helper = join(app, "opencua-mcp.app", "Contents", "MacOS", "opencua-mcp");
	return existsSync(helper)
		? { command: helper, args: [join(app, "server.js")] }
		: { command: "opencua-mcp", args: [] };
}

export function resolveServerSpawn(
	command: string,
	args: readonly string[],
	platform: NodeJS.Platform = process.platform,
): { readonly command: string; readonly args: readonly string[]; readonly shell: boolean } {
	const isBatch = platform === "win32" && /\.(?:cmd|bat)$/i.test(command);
	const isBareCommand = platform === "win32" && !/[\\/]/.test(command) && !/\.(?:exe|com)$/i.test(command);
	return { command, args: [...args], shell: isBatch || isBareCommand };
}

interface Pending {
	readonly what: string;
	readonly resolve: (value: unknown) => void;
	readonly reject: (error: Error) => void;
	readonly timer: ReturnType<typeof setTimeout>;
}

interface JsonRpcMessage {
	readonly id?: number | string;
	readonly method?: string;
	readonly params?: unknown;
	readonly result?: unknown;
	readonly error?: { readonly code: number; readonly message: string };
}

/**
 * A client of the OpenCUA MCP server over stdio, for agents that are not MCP hosts themselves: start it, hand its
 * tools to a model (see toAnthropicTools and toOpenAITools), and run the model's tool calls (runToolCall). Every
 * request is bounded by a timeout; a server that exits rejects whatever is pending.
 */
export class OpenCUAMcpClient {
	private nextId = 1;
	private readonly pending = new Map<number, Pending>();
	private buffer = "";
	private cachedTools: readonly McpTool[] = [];
	private exited: string | undefined;
	private readonly exit: Promise<void>;

	private constructor(
		private readonly child: ServerProcess,
		private readonly timeoutMs: number,
	) {
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => this.receive(chunk));
		child.stdin.on("error", () => undefined);
		this.exit = new Promise((resolve) => {
			const ended = (reason: string) => {
				if (this.exited === undefined) this.exited = reason;
				for (const [id, call] of this.pending) {
					clearTimeout(call.timer);
					this.pending.delete(id);
					call.reject(
						new SdkError(`The OpenCUA server ${this.exited} before answering ${call.what}.`, {
							code: "MCP_SERVER_EXITED",
						}),
					);
				}
				resolve();
			};
			child.once("exit", (code, signal) => ended(`exited (${signal ?? `code ${code}`})`));
			child.once("error", (error) => ended(`could not start (${error.message})`));
		});
	}

	/** Start the server, initialize the session and read its tools. */
	static async connect(options: OpenCUAMcpOptions = {}): Promise<OpenCUAMcpClient> {
		const server =
			options.command === undefined
				? defaultServerCommand()
				: { command: options.command, args: options.args ?? [] };
		const launch = resolveServerSpawn(
			server.command,
			options.command === undefined ? server.args : (options.args ?? []),
		);
		const child = spawn(launch.command, [...launch.args], {
			env: { ...process.env, ...options.env },
			stdio: ["pipe", "pipe", "ignore"],
			shell: launch.shell,
			windowsHide: true,
		});
		const client = new OpenCUAMcpClient(child, options.timeoutMs ?? DEFAULT_TIMEOUT_MS);
		try {
			await client.request("initialize", "initialize", {
				protocolVersion: PROTOCOL_VERSION,
				capabilities: {},
				clientInfo: { name: options.harness?.trim() || "opencua-sdk", version: SDK_VERSION },
			});
			client.notify("notifications/initialized");
			await client.listTools();
			return client;
		} catch (error) {
			await client.close();
			throw error;
		}
	}

	/** The tools last listed; refreshed when the server says its list changed (it restarts after a rebuild). */
	get tools(): readonly McpTool[] {
		return this.cachedTools;
	}

	async listTools(): Promise<readonly McpTool[]> {
		const result = (await this.request("tools/list", "tools/list", {})) as { readonly tools?: readonly McpTool[] };
		this.cachedTools = result.tools ?? [];
		return this.cachedTools;
	}

	/** Call one tool; a refusal is a result with isError, a server that does not answer in time is a rejection. */
	async callTool(
		name: string,
		args: Readonly<Record<string, unknown>> = {},
		options: { readonly timeoutMs?: number } = {},
	): Promise<McpToolResult> {
		const result = (await this.request(
			`the ${name} tool`,
			"tools/call",
			{ name, arguments: args },
			options.timeoutMs,
		)) as {
			readonly content?: readonly McpContent[];
			readonly isError?: boolean;
		};
		return { content: result.content ?? [], isError: result.isError === true };
	}

	/** End the session: close the server's input, and stop it if it has not exited within two seconds. */
	async close(): Promise<void> {
		if (this.exited === undefined) {
			this.child.stdin.end();
			const timer = setTimeout(() => this.child.kill("SIGTERM"), CLOSE_GRACE_MS);
			await this.exit;
			clearTimeout(timer);
		}
	}

	async [Symbol.asyncDispose](): Promise<void> {
		await this.close();
	}

	private request(what: string, method: string, params: unknown, timeoutMs = this.timeoutMs): Promise<unknown> {
		if (this.exited !== undefined) {
			return Promise.reject(
				new SdkError(`The OpenCUA server ${this.exited}; ${what} was not sent.`, { code: "MCP_SERVER_EXITED" }),
			);
		}
		const id = this.nextId++;
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				this.notify("notifications/cancelled", { requestId: id, reason: "timeout" });
				reject(new SdkError(`OpenCUA did not answer ${what} within ${timeoutMs} ms.`, { code: "MCP_TIMEOUT" }));
			}, timeoutMs);
			this.pending.set(id, { what, resolve, reject, timer });
			this.send({ jsonrpc: "2.0", id, method, params });
		});
	}

	private notify(method: string, params?: unknown): void {
		this.send({ jsonrpc: "2.0", method, ...(params === undefined ? {} : { params }) });
	}

	private send(message: Record<string, unknown>): void {
		if (this.exited === undefined) this.child.stdin.write(`${JSON.stringify(message)}\n`);
	}

	private receive(chunk: string): void {
		this.buffer += chunk;
		for (let newline = this.buffer.indexOf("\n"); newline >= 0; newline = this.buffer.indexOf("\n")) {
			const line = this.buffer.slice(0, newline).trim();
			this.buffer = this.buffer.slice(newline + 1);
			if (line === "") continue;
			let message: JsonRpcMessage;
			try {
				message = JSON.parse(line) as JsonRpcMessage;
			} catch {
				continue;
			}
			this.dispatch(message);
		}
	}

	private dispatch(message: JsonRpcMessage): void {
		if (message.method !== undefined) {
			if (message.id !== undefined) {
				// A request from the server: answer ping, and say plainly that this client offers nothing else.
				this.send(
					message.method === "ping"
						? { jsonrpc: "2.0", id: message.id, result: {} }
						: {
								jsonrpc: "2.0",
								id: message.id,
								error: { code: -32601, message: `${message.method} is not supported` },
							},
				);
			} else if (message.method === "notifications/tools/list_changed") {
				this.listTools().catch(() => undefined);
			}
			return;
		}
		if (typeof message.id !== "number") return;
		const call = this.pending.get(message.id);
		if (call === undefined) return;
		this.pending.delete(message.id);
		clearTimeout(call.timer);
		if (message.error !== undefined) {
			call.reject(new SdkError(`OpenCUA refused ${call.what}: ${message.error.message}`, { code: "MCP_ERROR" }));
		} else {
			call.resolve(message.result);
		}
	}
}

/** Start the OpenCUA MCP server and connect to it (see OpenCUAMcpClient). */
export async function connectOpenCUA(options?: OpenCUAMcpOptions): Promise<OpenCUAMcpClient> {
	return await OpenCUAMcpClient.connect(options);
}

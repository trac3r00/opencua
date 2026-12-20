import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { type ActivityFeed, detectHarnessName } from "@opencua/core/light";
import type { HostInfo } from "./host-detection.js";

// Puts "Claude Code · clicking in Safari" on the person's status pill while an agent drives their Mac through this
// server, so work happening in the background is never invisible.

const HOST_LABELS: Record<HostInfo["name"], string> = {
	omo: "OmO",
	"claude-code": "Claude Code",
	codex: "Codex",
	openclaw: "OpenClaw",
	hermes: "Hermes",
	gemini: "Gemini",
	cursor: "Cursor",
	unknown: "An agent",
};

/** Seconds an agent's line stays up after its last call. */
export const ACTIVITY_TTL_S = 20;
const VERIFIED_TTL_S = 6;
const AWAITING_VERIFICATION_TTL_S = 15;

/** Bookkeeping calls say nothing about work on screen. */
const QUIET_TOOLS = new Set(["get_capabilities", "get_tool_usage", "tool_usage", "ask_user"]);

const MUTATION_ACTIVITY_TOOLS = new Set([
	"click",
	"click_target",
	"perform_secondary_action",
	"set_value",
	"set_fields",
	"run_steps",
	"select_text",
	"drag",
	"scroll",
	"pinch",
	"type_text",
	"press_keys",
	"invoke_menu",
]);

export function agentLabel(host: HostInfo): string {
	if (host.name === "unknown" && host.clientName !== undefined && host.clientName.trim().length > 0) {
		return host.clientName.trim();
	}
	return HOST_LABELS[host.name];
}

/**
 * The harness every cursor of this connection is labeled with ("Claude", "OmO", "Bop", "Hermes", or a client's own
 * name). OPENCUA_HARNESS in the harness's MCP server config names it outright: harnesses built on OmO, such as Bop and
 * Hermes, otherwise read as OmO. A client whose name is a known harness ("bop") is that harness even when the
 * environment it inherited says another; a client that names nothing is "Agent".
 */
export function cursorHarnessName(host: HostInfo, environment: Readonly<Record<string, string | undefined>>): string {
	const named = environment["OPENCUA_HARNESS"]?.trim();
	if (named !== undefined && named !== "") return detectHarnessName(named).displayName;
	const client = detectHarnessName(host.clientName ?? "");
	if (host.source !== "client_info" && client.id !== "custom") return client.displayName;
	return host.name === "unknown" ? client.displayName : detectHarnessName(HOST_LABELS[host.name]).displayName;
}

function appOf(input: unknown): string | undefined {
	if (typeof input !== "object" || input === null) return undefined;
	try {
		const app = (input as Record<string, unknown>)["app"];
		return typeof app === "string" && app.trim().length > 0 ? app.trim() : undefined;
	} catch {
		return undefined;
	}
}

const VERBS: readonly (readonly [RegExp, string])[] = [
	[/^(get_app_state|find_elements|analyze_screen|verify_state|read_|get_)/, "looking at"],
	[/^list_/, "looking around"],
	[/click|tap|press_button/, "clicking in"],
	[/type|set_value|key|paste/, "typing in"],
	[/scroll/, "scrolling"],
	[/drag/, "dragging in"],
	[/^open_/, "opening"],
	[/^run_|worker|steps|hands|script/, "working in"],
];

export function describeToolCall(name: string, input: unknown): string | undefined {
	if (QUIET_TOOLS.has(name)) return undefined;
	const app = appOf(input);
	const verb = VERBS.find(([pattern]) => pattern.test(name))?.[1];
	if (verb === "looking around") return app === undefined ? verb : `looking at ${app}`;
	if (verb !== undefined) return app === undefined ? verb.replace(/ (in|at)$/, "") : `${verb} ${app}`;
	const words = name.replace(/_/g, " ").trim();
	if (!words) return app;
	return app === undefined ? words : `${words} · ${app}`;
}

function payloadFromToolResult(
	result: unknown,
): { readonly isError: boolean; readonly payload: Record<string, unknown> } | undefined {
	if (typeof result !== "object" || result === null || !("content" in result)) return undefined;
	const rec = result as { readonly isError?: unknown; readonly content?: unknown };
	if (!Array.isArray(rec.content)) return undefined;
	for (let i = rec.content.length - 1; i >= 0; i -= 1) {
		const item = rec.content[i];
		if (
			typeof item === "object" &&
			item !== null &&
			"type" in item &&
			item.type === "text" &&
			"text" in item &&
			typeof item.text === "string"
		) {
			try {
				const parsed: unknown = JSON.parse(item.text);
				if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
					return { isError: rec.isError === true, payload: parsed as Record<string, unknown> };
				}
			} catch {
				return undefined;
			}
		}
	}
	return undefined;
}

function isVerifiedPayload(payload: Record<string, unknown>): boolean {
	if (payload["effect"] === "confirmed" || payload["verified"] === true) return true;
	const verification = payload["verification"];
	if (
		typeof verification === "object" &&
		verification !== null &&
		(verification as Record<string, unknown>)["verified"] === true
	) {
		return true;
	}
	const runSteps = payload["runSteps"];
	if (typeof runSteps === "object" && runSteps !== null) {
		const expectBlock = (runSteps as Record<string, unknown>)["expect"];
		if (
			typeof expectBlock === "object" &&
			expectBlock !== null &&
			(expectBlock as Record<string, unknown>)["verified"] === true
		) {
			return true;
		}
	}
	return false;
}

export interface ActivityReporter {
	readonly report: (name: string, input: unknown) => void;
	readonly reportOutcome?: (name: string, input: unknown, result: unknown) => void;
	readonly disconnect?: () => void;
	readonly complete?: () => void;
	readonly clear: () => void;
}

function tryHud(run: () => void): void {
	try {
		run();
	} catch (error: unknown) {
		if (process.env["OPENCUA_DEBUG_HUD"] === "1") {
			const detail = error instanceof Error ? error.message : String(error);
			process.stderr.write(`[opencua-hud] ${detail}\n`);
		}
	}
}

export function activityReporter(feed: ActivityFeed, agent: () => string, pid: number = process.pid): ActivityReporter {
	const source = `mcp-${pid}`;
	const clear = () => {
		tryHud(() => feed.clear(source));
	};
	return {
		report: (name, input) => {
			const text = describeToolCall(name, input);
			if (text === undefined) return;
			tryHud(() => feed.write({ source, agent: agent(), state: "working", text, ttl: ACTIVITY_TTL_S, pid }));
		},
		reportOutcome: (name, input, result) => {
			if (QUIET_TOOLS.has(name)) return;
			const parsed = payloadFromToolResult(result);
			if (parsed === undefined) return;
			const app = appOf(input);
			const suffix = app === undefined ? "" : ` · ${app}`;
			const { isError, payload } = parsed;
			const effect = typeof payload["effect"] === "string" ? payload["effect"] : undefined;
			const reason = typeof payload["reason"] === "string" ? payload["reason"] : undefined;

			if (isError || effect === "refused") {
				if (reason === "user-stopped") {
					clear();
					return;
				}
				tryHud(() =>
					feed.write({
						source,
						agent: agent(),
						state: "error",
						text: `stopped${suffix}`,
						ttl: VERIFIED_TTL_S,
						pid,
					}),
				);
				return;
			}

			if (name === "verify_state") {
				const verified = payload["verified"] === true;
				tryHud(() =>
					feed.write({
						source,
						agent: agent(),
						state: verified ? "done" : "awaiting_verification",
						text: verified ? `verified${suffix}` : `awaiting verification${suffix}`,
						ttl: verified ? VERIFIED_TTL_S : AWAITING_VERIFICATION_TTL_S,
						pid,
					}),
				);
				return;
			}

			if (!MUTATION_ACTIVITY_TOOLS.has(name)) return;
			const verified = isVerifiedPayload(payload);
			tryHud(() =>
				feed.write({
					source,
					agent: agent(),
					state: verified ? "done" : "awaiting_verification",
					text: verified ? `verified${suffix}` : `awaiting verification${suffix}`,
					ttl: verified ? VERIFIED_TTL_S : AWAITING_VERIFICATION_TTL_S,
					pid,
				}),
			);
		},
		disconnect: clear,
		complete: clear,
		clear,
	};
}

export function installToolActivity(server: McpServer, reporter: ActivityReporter): void {
	const original = server.registerTool.bind(server);
	server.registerTool = ((name, config, callback) => {
		const wrapped = ((...invocation: unknown[]) => {
			const input = config.inputSchema === undefined ? undefined : invocation[0];
			tryHud(() => reporter.report(name, input));
			const outcome = Reflect.apply(callback, undefined, invocation) as unknown;
			if (
				typeof outcome === "object" &&
				outcome !== null &&
				"then" in outcome &&
				typeof (outcome as PromiseLike<unknown>).then === "function"
			) {
				return (outcome as Promise<unknown>).then((resolved) => {
					tryHud(() => reporter.reportOutcome?.(name, input, resolved));
					return resolved;
				});
			}
			tryHud(() => reporter.reportOutcome?.(name, input, outcome));
			return outcome;
		}) as typeof callback;
		return original(name, config, wrapped);
	}) as McpServer["registerTool"];
}

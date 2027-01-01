import { constants, accessSync, statSync } from "node:fs";
import { delimiter, join } from "node:path";
import { type HarnessId, detectHarnessName } from "../platform/hud-settings.js";
import type { BuddyEffort } from "./harness.js";

export type BuddyAgentKind = "agent" | "bot";

export interface BuddyAgentSpec {
	readonly id: Exclude<HarnessId, "custom">;
	readonly displayName: string;
	readonly badge: string;
	readonly kind: BuddyAgentKind;
	readonly aliases: readonly string[];
	readonly binaries: readonly string[];
	readonly description: string;
	readonly mcpHint: string;
}

export interface BuddyAgentStatus extends BuddyAgentSpec {
	readonly installed: boolean;
	readonly binaryPath: string | null;
	readonly backgroundCapable: boolean;
}

export interface BuddyDispatchPlan {
	readonly agent: BuddyAgentSpec;
	readonly command: string;
	readonly args: readonly string[];
	readonly prompt: string;
	readonly contextPath?: string;
}

const BACKGROUND_AGENTS = new Set(["claude", "codex", "omo"]);

export const BUDDY_AGENTS: readonly BuddyAgentSpec[] = [
	{
		id: "claude",
		displayName: "Claude",
		badge: "CL",
		kind: "agent",
		aliases: ["claude", "claude-code", "anthropic"],
		binaries: ["claude"],
		description: "Anthropic Claude Code CLI coding agent",
		mcpHint: "opencua setup",
	},
	{
		id: "codex",
		displayName: "Codex",
		badge: "CX",
		kind: "agent",
		aliases: ["codex", "openai-codex", "codex-cli"],
		binaries: ["codex"],
		description: "OpenAI Codex CLI coding agent",
		mcpHint: "opencua setup",
	},
	{
		id: "omo",
		displayName: "OmO",
		badge: "OmO",
		kind: "agent",
		aliases: ["omo", "oh-my-opencode", "opencode"],
		binaries: ["omo", "opencode"],
		description: "OmO / Oh-My-OpenCode coding agent",
		mcpHint: "opencua setup",
	},
	{
		id: "hermes",
		displayName: "Hermes",
		badge: "HM",
		kind: "bot",
		aliases: ["hermes", "hermes-agent"],
		binaries: ["hermes"],
		description: "Hermes autonomous agent & bot runtime",
		mcpHint: "opencua setup",
	},
	{
		id: "openclaw",
		displayName: "OpenClaw",
		badge: "OC",
		kind: "bot",
		aliases: ["openclaw", "open-claw", "claw"],
		binaries: ["openclaw"],
		description: "OpenClaw personal agent & bot runtime",
		mcpHint: "opencua setup",
	},
	{
		id: "grok",
		displayName: "Grok Bot",
		badge: "GRK",
		kind: "bot",
		aliases: ["grok", "grok-bot", "grokbot", "xai"],
		binaries: ["grok", "grok-bot"],
		description: "Grok Bot / xAI assistant runtime",
		mcpHint: "Configure OpenCUA MCP server in Grok Bot MCP settings",
	},
	{
		id: "bop",
		displayName: "Bop",
		badge: "BOP",
		kind: "bot",
		aliases: ["bop", "bop-bot"],
		binaries: ["bop"],
		description: "Bop background personal bot",
		mcpHint: "Configure OpenCUA MCP server in Bop profile",
	},
];

export function resolveBuddyAgent(raw: string): BuddyAgentSpec | undefined {
	const normalized = raw.trim().toLowerCase();
	if (normalized.length === 0) return undefined;
	const direct = BUDDY_AGENTS.find(
		(spec) => spec.id === normalized || spec.aliases.some((alias) => alias === normalized),
	);
	if (direct !== undefined) return direct;
	const detected = detectHarnessName(raw);
	if (detected.id === "custom") return undefined;
	return BUDDY_AGENTS.find((spec) => spec.id === detected.id);
}

export type BinaryFinder = (binary: string) => string | null;

export function findBinaryInPath(binary: string, envPath: string | undefined = process.env["PATH"]): string | null {
	if (envPath === undefined || envPath.length === 0) return null;
	for (const dir of envPath.split(delimiter)) {
		if (dir.length === 0) continue;
		const candidate = join(dir, binary);
		try {
			accessSync(candidate, constants.X_OK);
			if (statSync(candidate).isFile()) {
				return candidate;
			}
		} catch {}
	}
	return null;
}

export function inspectBuddyAgents(findBinary: BinaryFinder = findBinaryInPath): readonly BuddyAgentStatus[] {
	return BUDDY_AGENTS.map((spec) => {
		const backgroundCapable = BACKGROUND_AGENTS.has(spec.id);
		for (const bin of spec.binaries) {
			const resolved = findBinary(bin);
			if (resolved !== null) {
				return {
					...spec,
					installed: true,
					binaryPath: resolved,
					backgroundCapable: backgroundCapable && (spec.id !== "omo" || bin === "omo"),
				};
			}
		}
		return { ...spec, installed: false, binaryPath: null, backgroundCapable };
	});
}

export function buildBuddyDispatch(
	agentName: string,
	prompt: string,
	options: {
		readonly contextPath?: string;
		readonly binaryOverride?: string;
		readonly findBinary?: BinaryFinder;
		readonly background?: boolean;
		readonly autoIndex?: number;
		readonly disabledBuddyAgents?: readonly string[];
		readonly omo?: { readonly model: string; readonly effort: BuddyEffort };
	} = {},
): BuddyDispatchPlan {
	const auto = agentName.trim().toLowerCase() === "auto";
	const background = auto || options.background === true;
	const finder = options.findBinary ?? findBinaryInPath;
	const disabled = new Set(options.disabledBuddyAgents?.map((id) => id.trim().toLowerCase()));
	const candidates = auto
		? inspectBuddyAgents(finder)
				.filter((agent) => agent.backgroundCapable && agent.installed && !disabled.has(agent.id))
				.sort((a, b) => Number(b.id === "omo") - Number(a.id === "omo"))
		: [];
	const selected = candidates[(options.autoIndex ?? 0) % candidates.length];
	if (auto && selected === undefined) {
		throw new Error(
			"no installed background Buddy agent is enabled; enable Claude Code, Codex, or OmO and put it on PATH",
		);
	}
	const spec = selected ?? resolveBuddyAgent(agentName);
	if (spec === undefined) {
		const supported = BUDDY_AGENTS.map((entry) => entry.id).join(", ");
		throw new Error(`unknown buddy agent "${agentName}"; supported agents/bots: ${supported}`);
	}
	const trimmedPrompt = prompt.trim();
	if (trimmedPrompt.length === 0) {
		throw new Error("prompt must not be empty");
	}
	const fullPrompt =
		options.contextPath !== undefined && options.contextPath.length > 0
			? `${trimmedPrompt}\n\n[OpenCUA Buddy context: ${options.contextPath}]`
			: trimmedPrompt;
	if (background && !BACKGROUND_AGENTS.has(spec.id)) {
		throw new Error(`${spec.displayName} does not support managed background Buddy jobs`);
	}
	// Plain OpenCode does not implement OmO's isolation flags.
	const resolvedBinary =
		selected?.binaryPath ??
		(background && spec.id === "omo"
			? finder("omo")
			: spec.binaries.map((bin) => finder(bin)).find((found) => found !== null));
	if (background && options.binaryOverride === undefined && resolvedBinary == null) {
		throw new Error(`${spec.displayName} was not found on PATH`);
	}
	const command = options.binaryOverride ?? resolvedBinary ?? spec.binaries[0] ?? spec.id;
	let args: readonly string[];
	switch (spec.id) {
		case "claude":
			args = background
				? [
						"-p",
						"--permission-mode",
						"dontAsk",
						"--tools",
						"",
						"--setting-sources",
						"",
						"--strict-mcp-config",
						"--mcp-config",
						'{"mcpServers":{}}',
						"--disable-slash-commands",
						"--",
						fullPrompt,
					]
				: ["-p", fullPrompt];
			break;
		case "codex":
			args = background
				? [
						"--ask-for-approval",
						"never",
						"--disable",
						"shell_tool",
						"-c",
						"mcp_servers={}",
						"-c",
						"features.apps=false",
						"-c",
						'web_search="disabled"',
						"exec",
						"--sandbox",
						"read-only",
						"--skip-git-repo-check",
						"--",
						fullPrompt,
					]
				: ["exec", fullPrompt];
			break;
		case "omo":
			args = background
				? [
						"--no-tools",
						"--no-skills",
						"--no-extensions",
						"--no-context-files",
						"--no-prompt-templates",
						"--no-themes",
						"--no-session",
						...(options.omo === undefined
							? []
							: ["--model", options.omo.model, "--thinking", options.omo.effort]),
						"-p",
						"--",
						fullPrompt,
					]
				: ["-p", "--", fullPrompt];
			break;
		case "hermes":
			args = ["-z", fullPrompt];
			break;
		case "openclaw":
			args = ["agent", "--message", fullPrompt];
			break;
		case "grok":
			args = ["-p", fullPrompt];
			break;
		case "bop":
			args = ["enqueue", fullPrompt];
			break;
	}
	return {
		agent: spec,
		command,
		args,
		prompt: fullPrompt,
		...(options.contextPath !== undefined ? { contextPath: options.contextPath } : {}),
	};
}

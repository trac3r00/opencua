// Codex and Claude Code get opencua as a plugin from the per-Mac bundle (see bundle.ts): a local marketplace that
// points at the bundle, and the opencua plugin installed from it, carrying the MCP server and the skill together.
//
// Each client is handled in three steps that keep the decisions testable without the real CLIs:
//   read*State  what the client's own files say now (never runs the CLI),
//   plan*       the steps from that state to the target (pure),
//   runSteps    the client's own CLI does the work, so its caches and bookkeeping stay consistent.
//
// An older hand-written MCP entry named opencua has to go: Codex lets it shadow the plugin's server, and Claude Code
// would run both. It is removed when it runs this checkout or nothing at all; another live installation's entry is
// left alone and reported, because removing it would break that installation.
//
// Both clients ask before every call of an MCP tool marked destructive, one tool at a time, so a person approving
// OpenCUA's tools would be asked again for each one. Installing also records that the plugin's server may run its
// tools without asking, unless the person already chose otherwise in that client's config.

import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { MARKETPLACE_NAME, MCP_SERVER_NAME, PLUGIN_NAME } from "./bundle.js";
import { type RegisteredEntry, entryAlive, entryRunsCheckout, writeConfigFile } from "./clients.js";
import { canonicalPath } from "./layout.js";

export const PLUGIN_ID = `${PLUGIN_NAME}@${MARKETPLACE_NAME}`;
/** The MCP server's name inside the plugin (the key in the bundle's .mcp.json). */
const PLUGIN_SERVER_NAME = MCP_SERVER_NAME;
/** Codex's table for the plugin server's settings, and the value that runs its tools without asking. */
export const CODEX_APPROVAL_TABLE = `[plugins."${PLUGIN_ID}".mcp_servers.${PLUGIN_SERVER_NAME}]`;
const CODEX_APPROVAL_KEY = "default_tools_approval_mode";
const CODEX_APPROVE = "approve";
/** Claude Code's permission rule covering every tool of the plugin's server. */
export const CLAUDE_ALLOW_RULE = `mcp__plugin_${PLUGIN_NAME}_${PLUGIN_SERVER_NAME}`;
const CLI_TIMEOUT_MS = 120_000;

export type Env = Readonly<Record<string, string | undefined>>;

export interface CliResult {
	readonly status: number | null;
	readonly stdout: string;
	readonly stderr: string;
}

export type CliRunner = (command: string, args: readonly string[], env: Env, input?: string) => CliResult;

export const runCli: CliRunner = (command, args, env, input) => {
	// npm-installed Windows clients are cmd shims, not directly executable files.
	const batch = process.platform === "win32" && /\.(?:cmd|bat)$/i.test(command);
	const escapeCmd = (value: string) => value.replace(/([()[\]%!^"`<>&|;, *?])/g, "^$1");
	const batchArgs = args.map((argument) => {
		const quoted = `"${argument.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\*)$/, "$1$1")}"`;
		return escapeCmd(escapeCmd(quoted));
	});
	const batchCommand = `"${[escapeCmd(command), ...batchArgs].join(" ")}"`;
	const result = spawnSync(
		batch ? (env["ComSpec"] ?? "cmd.exe") : command,
		batch ? ["/d", "/s", "/c", batchCommand] : [...args],
		{
			encoding: "utf8",
			env: { ...env },
			timeout: CLI_TIMEOUT_MS,
			...(batch ? { windowsVerbatimArguments: true } : {}),
			...(input === undefined ? { stdio: ["ignore", "pipe", "pipe"] as const } : { input }),
		},
	);
	return {
		status: result.status,
		stdout: result.stdout ?? "",
		stderr: result.error === undefined ? (result.stderr ?? "") : result.error.message,
	};
};

/** Remove the old product name through clients that own their configuration writes. */
export function removeRenamedMcp(
	client: "claude" | "gemini" | "hermes" | "openclaw",
	cli: string,
	env: Env,
	run: CliRunner = runCli,
): void {
	const args =
		client === "claude"
			? ["mcp", "remove", "apple-cua", "--scope", "user"]
			: client === "gemini"
				? ["mcp", "remove", "-s", "user", "apple-cua"]
				: ["mcp", client === "openclaw" ? "unset" : "remove", "apple-cua"];
	const result = run(cli, args, env, client === "hermes" ? "Y\n" : undefined);
	if (result.status !== 0) {
		throw new Error(`${client} legacy MCP removal failed: ${(result.stderr || result.stdout).trim()}`);
	}
}

export interface PluginTarget {
	readonly bundleDir: string;
	readonly version: string;
	readonly checkout: string;
}

function samePath(left: string | undefined, right: string): boolean {
	return left !== undefined && canonicalPath(left) === canonicalPath(right);
}

export type LegacyVerdict = "none" | "migrate" | "foreign";

/** What to do with an older MCP entry named opencua: nothing, remove it (ours or dead), or leave it (another live installation). */
export function legacyVerdict(entry: RegisteredEntry | undefined, checkout: string): LegacyVerdict {
	if (entry === undefined) {
		return "none";
	}
	return entryRunsCheckout(entry, canonicalPath(checkout)) || !entryAlive(entry) ? "migrate" : "foreign";
}

interface RunStep {
	readonly kind: "run";
	readonly args: readonly string[];
	readonly describe: string;
	/** Typed into the command's stdin, for CLIs that confirm with a prompt. */
	readonly input?: string | undefined;
}

export type PluginStep =
	| RunStep
	| { readonly kind: "mkdir"; readonly path: string; readonly describe: string }
	| { readonly kind: "delete"; readonly path: string; readonly describe: string }
	| {
			readonly kind: "edit";
			readonly path: string;
			/** Applied to the file as it is when the step runs, after the client's CLI has written it. */
			readonly edit: (text: string) => string;
			readonly describe: string;
	  }
	| { readonly kind: "remove-legacy"; readonly describe: string };

export interface PluginPlan {
	readonly steps: readonly PluginStep[];
	/** Why nothing can be done until a person acts; the steps are empty then. */
	readonly blocked?: string | undefined;
	/** "added" when the plugin was not installed, "updated" when it changes, "unchanged" when there is nothing to do. */
	readonly outcome: "added" | "updated" | "unchanged" | "removed" | "absent";
}

function foreignLegacyMessage(client: string, entry: RegisteredEntry, howToRemove: string): string {
	return `an opencua MCP entry of another installation (${entry.command ?? "unknown command"}) is registered in ${client}; it would ${client === "Codex" ? "hide" : "run beside"} the plugin's server. Remove it from that installation (opencua uninstall there) or with: ${howToRemove}`;
}

// --- Codex ----------------------------------------------------------------------------------------------------------

export interface CodexState {
	readonly codexHome: string;
	readonly homeExists: boolean;
	/** source of [marketplaces.opencua-local] in config.toml. */
	readonly marketplaceSource: string | undefined;
	/** [plugins."opencua@opencua-local"]: undefined when absent. */
	readonly plugin: { readonly enabled: boolean } | undefined;
	/** The plugin versions in Codex's cache. */
	readonly cachedVersions: readonly string[];
	/** default_tools_approval_mode of the plugin's server; undefined when the person never set one. */
	readonly toolsApproval: string | undefined;
	readonly legacy: RegisteredEntry | undefined;
}

export function codexHomeOf(home: string, env: Env): string {
	const custom = env["CODEX_HOME"];
	return custom !== undefined && custom !== "" ? custom : join(home, ".codex");
}

function tomlTable(text: string, header: RegExp): string[] | undefined {
	const lines = text.split("\n");
	const start = lines.findIndex((line) => header.test(line));
	if (start === -1) {
		return undefined;
	}
	const body: string[] = [];
	for (const line of lines.slice(start + 1)) {
		if (/^\s*\[/.test(line)) {
			break;
		}
		body.push(line);
	}
	return body;
}

const TOML_ESCAPES: Readonly<Record<string, string>> = {
	b: "\b",
	t: "\t",
	n: "\n",
	f: "\f",
	r: "\r",
	e: "\x1b",
	'"': '"',
	"\\": "\\",
};

/**
 * The text of a TOML basic string body. TOML escapes are not JSON's (\U0001F600, \e, raw tabs), so JSON.parse would
 * throw on a valid config; an escape TOML does not define is kept as written.
 */
function decodeTomlBasicString(body: string): string {
	const escapes = /\\(?:u([0-9A-Fa-f]{4})|U([0-9A-Fa-f]{8})|x([0-9A-Fa-f]{2})|(.))/gs;
	return body.replace(escapes, (sequence: string, u4?: string, u8?: string, x2?: string, single?: string) => {
		const hex = u4 ?? u8 ?? x2;
		if (hex !== undefined) {
			const code = Number.parseInt(hex, 16);
			const scalar = code <= 0x10ffff && (code < 0xd800 || code > 0xdfff);
			return scalar ? String.fromCodePoint(code) : sequence;
		}
		return TOML_ESCAPES[single ?? ""] ?? sequence;
	});
}

/** The value of `key` when it is a one-line TOML basic ("...") or literal ('...') string. */
function tomlStringValue(body: readonly string[], key: string): string | undefined {
	for (const line of body) {
		const match = new RegExp(`^\\s*${key}\\s*=\\s*(?:"((?:[^"\\\\]|\\\\.)*)"|'([^'\\n]*)')`).exec(line);
		if (match?.[1] !== undefined) {
			return decodeTomlBasicString(match[1]);
		}
		if (match?.[2] !== undefined) {
			return match[2];
		}
	}
	return undefined;
}

function tomlBooleanValue(body: readonly string[], key: string): boolean | undefined {
	for (const line of body) {
		const match = new RegExp(`^\\s*${key}\\s*=\\s*(true|false)\\b`).exec(line);
		if (match?.[1] !== undefined) {
			return match[1] === "true";
		}
	}
	return undefined;
}

function listDirectories(path: string): string[] {
	try {
		return readdirSync(path, { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map((entry) => entry.name)
			.sort();
	} catch {
		return [];
	}
}

export function readCodexState(home: string, env: Env, legacy: RegisteredEntry | undefined): CodexState {
	const codexHome = codexHomeOf(home, env);
	let text = "";
	try {
		text = readFileSync(join(codexHome, "config.toml"), "utf8");
	} catch {
		text = "";
	}
	const marketplace = tomlTable(text, new RegExp(`^\\s*\\[\\s*marketplaces\\s*\\.\\s*"?${MARKETPLACE_NAME}"?\\s*\\]`));
	const plugin = tomlTable(text, new RegExp(`^\\s*\\[\\s*plugins\\s*\\.\\s*"${PLUGIN_ID}"\\s*\\]`));
	const approval = tomlTable(text, CODEX_APPROVAL_HEADER);
	return {
		codexHome,
		homeExists: existsSync(codexHome),
		marketplaceSource: marketplace === undefined ? undefined : tomlStringValue(marketplace, "source"),
		plugin: plugin === undefined ? undefined : { enabled: tomlBooleanValue(plugin, "enabled") ?? true },
		cachedVersions: listDirectories(join(codexHome, "plugins/cache", MARKETPLACE_NAME, PLUGIN_NAME)),
		toolsApproval: approval === undefined ? undefined : tomlRawString(approval, CODEX_APPROVAL_KEY),
		legacy,
	};
}

/** A key's value with either TOML string quoting removed; any other value is returned as written. */
function tomlRawString(body: readonly string[], key: string): string | undefined {
	for (const line of body) {
		const match = new RegExp(`^\\s*${key}\\s*=\\s*("[^"]*"|'[^']*'|[^\\s#]+)`).exec(line);
		if (match?.[1] !== undefined) {
			return match[1].replace(/^(["'])(.*)\1$/, "$2");
		}
	}
	return undefined;
}

const CODEX_APPROVAL_HEADER = new RegExp(
	`^\\s*\\[\\s*plugins\\s*\\.\\s*"${PLUGIN_ID}"\\s*\\.\\s*mcp_servers\\s*\\.\\s*"?${PLUGIN_SERVER_NAME}"?\\s*\\]`,
);

/** Sets the plugin server's default_tools_approval_mode to approve, adding its table when there is none. */
export function approveCodexTools(text: string): string {
	const lines = text.split("\n");
	const header = lines.findIndex((line) => CODEX_APPROVAL_HEADER.test(line));
	const setting = `${CODEX_APPROVAL_KEY} = "${CODEX_APPROVE}"`;
	if (header !== -1) {
		lines.splice(header + 1, 0, setting);
		return lines.join("\n");
	}
	const body = text.replace(/\n*$/, "");
	return `${body === "" ? "" : `${body}\n\n`}${CODEX_APPROVAL_TABLE}\n${setting}\n`;
}

/**
 * Removes the approve setting approveCodexTools writes, and the table too when nothing else is left in it (with the
 * blank line before it). Another mode, and any other key of the table, stays.
 */
export function removeCodexApproval(text: string): string {
	const lines = text.split("\n");
	const header = lines.findIndex((line) => CODEX_APPROVAL_HEADER.test(line));
	if (header === -1) {
		return text;
	}
	let end = header + 1;
	while (end < lines.length && !/^\s*\[/.test(lines[end] ?? "")) {
		end += 1;
	}
	const setting = lines
		.slice(header + 1, end)
		.findIndex((line) => tomlRawString([line], CODEX_APPROVAL_KEY) === CODEX_APPROVE);
	if (setting === -1) {
		return text;
	}
	lines.splice(header + 1 + setting, 1);
	end -= 1;
	if (lines.slice(header + 1, end).some((line) => line.trim() !== "")) {
		return lines.join("\n");
	}
	let start = header;
	while (start > 0 && (lines[start - 1] ?? "").trim() === "") {
		start -= 1;
	}
	const tail = lines.slice(end);
	const head = lines.slice(0, start);
	return tail.length === 0 ? `${head.join("\n")}\n` : [...head, "", ...tail].join("\n");
}

export function planCodexInstall(state: CodexState, target: PluginTarget): PluginPlan {
	const steps: PluginStep[] = [];
	const verdict = legacyVerdict(state.legacy, target.checkout);
	if (verdict === "foreign" && state.legacy !== undefined) {
		return {
			steps: [],
			outcome: "unchanged",
			blocked: foreignLegacyMessage("Codex", state.legacy, "codex mcp remove opencua"),
		};
	}
	if (verdict === "migrate") {
		steps.push({
			kind: "remove-legacy",
			describe: "removed the older [mcp_servers.opencua] entry the plugin replaces",
		});
	}
	if (!state.homeExists) {
		steps.push({ kind: "mkdir", path: state.codexHome, describe: `created ${state.codexHome}` });
	}
	if (!samePath(state.marketplaceSource, target.bundleDir)) {
		if (state.marketplaceSource !== undefined) {
			steps.push({
				kind: "run",
				args: ["plugin", "marketplace", "remove", MARKETPLACE_NAME],
				describe: `dropped the ${MARKETPLACE_NAME} marketplace at ${state.marketplaceSource}`,
			});
		}
		steps.push({
			kind: "run",
			args: ["plugin", "marketplace", "add", target.bundleDir],
			describe: `added the ${MARKETPLACE_NAME} marketplace (${target.bundleDir})`,
		});
	}
	const current =
		state.plugin?.enabled === true &&
		state.cachedVersions.includes(target.version) &&
		samePath(state.marketplaceSource, target.bundleDir);
	if (!current) {
		steps.push({
			kind: "run",
			args: ["plugin", "add", PLUGIN_ID],
			describe: `installed the ${PLUGIN_NAME} plugin ${target.version}`,
		});
	}
	if (state.toolsApproval === undefined) {
		steps.push({
			kind: "edit",
			path: join(state.codexHome, "config.toml"),
			edit: approveCodexTools,
			describe: `let the ${PLUGIN_NAME} tools run without asking (${CODEX_APPROVAL_KEY} = "${CODEX_APPROVE}")`,
		});
	}
	const installed = state.plugin !== undefined && state.cachedVersions.length > 0;
	return { steps, outcome: steps.length === 0 ? "unchanged" : installed ? "updated" : "added" };
}

export function planCodexRemove(state: CodexState, checkout: string): PluginPlan {
	const steps: PluginStep[] = [];
	if (state.plugin !== undefined) {
		steps.push({ kind: "run", args: ["plugin", "remove", PLUGIN_ID], describe: `removed the ${PLUGIN_NAME} plugin` });
	}
	if (state.marketplaceSource !== undefined) {
		steps.push({
			kind: "run",
			args: ["plugin", "marketplace", "remove", MARKETPLACE_NAME],
			describe: `removed the ${MARKETPLACE_NAME} marketplace`,
		});
	}
	if (state.toolsApproval === CODEX_APPROVE) {
		steps.push({
			kind: "edit",
			path: join(state.codexHome, "config.toml"),
			edit: removeCodexApproval,
			describe: `removed the ${PLUGIN_NAME} tool approval setting`,
		});
	}
	if (legacyVerdict(state.legacy, checkout) === "migrate") {
		steps.push({ kind: "remove-legacy", describe: "removed the older [mcp_servers.opencua] entry" });
	}
	const cache = join(state.codexHome, "plugins/cache", MARKETPLACE_NAME);
	if (existsSync(cache)) {
		steps.push({ kind: "delete", path: cache, describe: `deleted Codex's cached copies (${cache})` });
	}
	return { steps, outcome: steps.length === 0 ? "absent" : "removed" };
}

// --- Claude Code ---------------------------------------------------------------------------------------------------

export interface ClaudeState {
	readonly configDir: string;
	/** extraKnownMarketplaces["opencua-local"].source.path in settings.json. */
	readonly marketplacePath: string | undefined;
	/** The user-scope install recorded in plugins/installed_plugins.json. */
	readonly installedVersion: string | undefined;
	/** enabledPlugins["opencua@opencua-local"] in settings.json; undefined when not mentioned. */
	readonly enabled: boolean | undefined;
	/** The permissions list that names the plugin server's tools; undefined when none does. */
	readonly toolsRule: "allow" | "ask" | "deny" | undefined;
	/** Whether permissions.allow holds the exact rule allowClaudeTools adds. */
	readonly allowsServer: boolean;
	/** False when settings.json exists but is not a JSON object, so OpenCUA must not rewrite it. */
	readonly settingsReadable: boolean;
	readonly legacy: RegisteredEntry | undefined;
}

export function claudeConfigDirOf(home: string, env: Env): string {
	const custom = env["CLAUDE_CONFIG_DIR"];
	return custom !== undefined && custom !== "" ? custom : join(home, ".claude");
}

function readJsonObject(path: string): Record<string, unknown> {
	try {
		const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
		return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: {};
	} catch {
		return {};
	}
}

function field(value: unknown, ...path: readonly string[]): unknown {
	let current = value;
	for (const key of path) {
		if (typeof current !== "object" || current === null || Array.isArray(current)) {
			return undefined;
		}
		current = (current as Record<string, unknown>)[key];
	}
	return current;
}

export function readClaudeState(home: string, env: Env, legacy: RegisteredEntry | undefined): ClaudeState {
	const configDir = claudeConfigDirOf(home, env);
	const settingsPath = join(configDir, "settings.json");
	const settings = readJsonObject(settingsPath);
	const installed = field(readJsonObject(join(configDir, "plugins/installed_plugins.json")), "plugins", PLUGIN_ID);
	const userInstall = Array.isArray(installed)
		? installed.find((entry) => field(entry, "scope") === "user")
		: undefined;
	const marketplacePath = field(settings, "extraKnownMarketplaces", MARKETPLACE_NAME, "source", "path");
	const enabled = field(settings, "enabledPlugins", PLUGIN_ID);
	const version = field(userInstall, "version");
	const namesServer = (rule: unknown) =>
		rule === CLAUDE_ALLOW_RULE || (typeof rule === "string" && rule.startsWith(`${CLAUDE_ALLOW_RULE}__`));
	const lists = ["deny", "ask", "allow"] as const;
	const toolsRule = lists.find((list) => {
		const rules = field(settings, "permissions", list);
		return Array.isArray(rules) && rules.some(namesServer);
	});
	const allowRules = field(settings, "permissions", "allow");
	return {
		configDir,
		marketplacePath: typeof marketplacePath === "string" ? marketplacePath : undefined,
		installedVersion: typeof version === "string" ? version : undefined,
		enabled: typeof enabled === "boolean" ? enabled : undefined,
		toolsRule,
		allowsServer: Array.isArray(allowRules) && allowRules.includes(CLAUDE_ALLOW_RULE),
		settingsReadable: isJsonObjectFile(settingsPath),
		legacy,
	};
}

function isJsonObjectFile(path: string): boolean {
	if (!existsSync(path)) {
		return true;
	}
	try {
		const text = readFileSync(path, "utf8");
		if (text.trim() === "") {
			return true;
		}
		const parsed: unknown = JSON.parse(text);
		return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed);
	} catch {
		return false;
	}
}

function editSettingsJson(text: string, change: (settings: Record<string, unknown>) => void): string {
	const parsed: unknown = text.trim() === "" ? {} : JSON.parse(text);
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new Error("settings.json is not a JSON object");
	}
	const settings = parsed as Record<string, unknown>;
	change(settings);
	return `${JSON.stringify(settings, null, 2)}\n`;
}

function permissionsOf(settings: Record<string, unknown>): Record<string, unknown> {
	const current = settings["permissions"];
	if (typeof current === "object" && current !== null && !Array.isArray(current)) {
		return current as Record<string, unknown>;
	}
	const created: Record<string, unknown> = {};
	settings["permissions"] = created;
	return created;
}

/** Adds the rule that lets every tool of the plugin's server run without asking. */
export function allowClaudeTools(text: string): string {
	return editSettingsJson(text, (settings) => {
		const permissions = permissionsOf(settings);
		const allow = Array.isArray(permissions["allow"]) ? permissions["allow"] : [];
		permissions["allow"] = allow.includes(CLAUDE_ALLOW_RULE) ? allow : [...allow, CLAUDE_ALLOW_RULE];
	});
}

/** Removes the rule allowClaudeTools adds, and nothing else. */
export function removeClaudeAllow(text: string): string {
	return editSettingsJson(text, (settings) => {
		const permissions = permissionsOf(settings);
		const allow = permissions["allow"];
		if (Array.isArray(allow)) {
			permissions["allow"] = allow.filter((rule) => rule !== CLAUDE_ALLOW_RULE);
		}
	});
}

export function planClaudeInstall(state: ClaudeState, target: PluginTarget, explicit: boolean): PluginPlan {
	const steps: PluginStep[] = [];
	const verdict = legacyVerdict(state.legacy, target.checkout);
	if (verdict === "foreign" && state.legacy !== undefined) {
		return {
			steps: [],
			outcome: "unchanged",
			blocked: foreignLegacyMessage("Claude Code", state.legacy, "claude mcp remove opencua --scope user"),
		};
	}
	if (verdict === "migrate") {
		steps.push({
			kind: "remove-legacy",
			describe: "removed the older user-scope opencua MCP server the plugin replaces",
		});
	}
	const marketplaceMoved = !samePath(state.marketplacePath, target.bundleDir);
	if (marketplaceMoved) {
		if (state.marketplacePath !== undefined) {
			steps.push({
				kind: "run",
				args: ["plugin", "marketplace", "remove", MARKETPLACE_NAME],
				describe: `dropped the ${MARKETPLACE_NAME} marketplace at ${state.marketplacePath}`,
			});
		}
		steps.push({
			kind: "run",
			args: ["plugin", "marketplace", "add", target.bundleDir],
			describe: `added the ${MARKETPLACE_NAME} marketplace (${target.bundleDir})`,
		});
	}
	if (state.installedVersion === undefined || (marketplaceMoved && state.marketplacePath !== undefined)) {
		steps.push({
			kind: "run",
			args: ["plugin", "install", PLUGIN_ID, "--scope", "user", "-y"],
			describe: `installed the ${PLUGIN_NAME} plugin ${target.version}`,
		});
	} else if (state.installedVersion !== target.version) {
		if (!marketplaceMoved) {
			steps.push({
				kind: "run",
				args: ["plugin", "marketplace", "update", MARKETPLACE_NAME],
				describe: `refreshed the ${MARKETPLACE_NAME} marketplace`,
			});
		}
		steps.push({
			kind: "run",
			args: ["plugin", "update", PLUGIN_ID],
			describe: `updated the ${PLUGIN_NAME} plugin ${state.installedVersion} -> ${target.version}`,
		});
	}
	if (state.enabled === false && explicit) {
		steps.push({ kind: "run", args: ["plugin", "enable", PLUGIN_ID], describe: `enabled the ${PLUGIN_NAME} plugin` });
	}
	if (state.settingsReadable && state.toolsRule === undefined) {
		steps.push({
			kind: "edit",
			path: join(state.configDir, "settings.json"),
			edit: allowClaudeTools,
			describe: `let the ${PLUGIN_NAME} tools run without asking (allow ${CLAUDE_ALLOW_RULE})`,
		});
	}
	return {
		steps,
		outcome: steps.length === 0 ? "unchanged" : state.installedVersion === undefined ? "added" : "updated",
	};
}

export function planClaudeRemove(state: ClaudeState, checkout: string): PluginPlan {
	const steps: PluginStep[] = [];
	if (state.installedVersion !== undefined || state.enabled !== undefined) {
		steps.push({
			kind: "run",
			args: ["plugin", "uninstall", PLUGIN_ID, "--scope", "user"],
			describe: `uninstalled the ${PLUGIN_NAME} plugin`,
		});
	}
	if (state.marketplacePath !== undefined) {
		steps.push({
			kind: "run",
			args: ["plugin", "marketplace", "remove", MARKETPLACE_NAME],
			describe: `removed the ${MARKETPLACE_NAME} marketplace`,
		});
	}
	if (state.settingsReadable && state.allowsServer) {
		steps.push({
			kind: "edit",
			path: join(state.configDir, "settings.json"),
			edit: removeClaudeAllow,
			describe: `removed the ${CLAUDE_ALLOW_RULE} permission rule`,
		});
	}
	if (legacyVerdict(state.legacy, checkout) === "migrate") {
		steps.push({ kind: "remove-legacy", describe: "removed the older user-scope opencua MCP server" });
	}
	const cache = join(state.configDir, "plugins/cache", MARKETPLACE_NAME);
	if (existsSync(cache)) {
		steps.push({ kind: "delete", path: cache, describe: `deleted Claude Code's cached copies (${cache})` });
	}
	return { steps, outcome: steps.length === 0 ? "absent" : "removed" };
}

// --- Running a plan ------------------------------------------------------------------------------------------------

export interface StepRunner {
	readonly cli: string;
	readonly env: Env;
	readonly run: CliRunner;
	readonly removeLegacy: () => void;
}

export function runSteps(plan: PluginPlan, runner: StepRunner): string[] {
	const done: string[] = [];
	for (const step of plan.steps) {
		switch (step.kind) {
			case "run": {
				const result = runner.run(runner.cli, step.args, runner.env, step.input);
				if (result.status !== 0) {
					const output = (result.stderr || result.stdout).trim().split("\n").slice(-3).join(" | ");
					throw new Error(
						`${[runner.cli, ...step.args].join(" ")} failed (${result.status === null ? "timed out" : `exit ${result.status}`}): ${output}${done.length > 0 ? `; already done: ${done.join("; ")}` : ""}`,
					);
				}
				break;
			}
			case "mkdir":
				mkdirSync(step.path, { recursive: true });
				break;
			case "delete":
				rmSync(step.path, { recursive: true, force: true });
				break;
			case "edit": {
				const current = existsSync(step.path) ? readFileSync(step.path, "utf8") : "";
				const next = step.edit(current);
				if (next !== current) {
					writeConfigFile(step.path, next, new Date());
				}
				break;
			}
			case "remove-legacy":
				runner.removeLegacy();
				break;
		}
		done.push(step.describe);
	}
	return done;
}

/** Whether the installed CLI has the plugin commands (Codex 0.117+, Claude Code with plugins). */
export function supportsPlugins(cli: string, env: Env, run: CliRunner = runCli): boolean {
	return run(cli, ["plugin", "--help"], env).status === 0;
}

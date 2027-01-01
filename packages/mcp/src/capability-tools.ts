import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { HostCapabilities, InputDelivery, StopStatus, StopStatusSource, UserPresence } from "@opencua/core";
import { SYSTEM_UI_TARGETS } from "@opencua/core";
import { z } from "zod/v4";
import { type HostInfo, detectHost, spawnGuidance } from "./host-detection.js";
import { SERVER_INFO } from "./server-info.js";
import { toolNamesFor } from "./tool-names.js";
import { textResult } from "./tool-result.js";
import { compactStepSchema } from "./tool-schemas.js";
import type { ToolUsageSnapshot } from "./tool-timing.js";
import type { ToolsetProfile } from "./toolset.js";

const STOP_CHORD = "Control+Option+Command (hold together)";
const PACKAGE_SKILL_DIR = fileURLToPath(new URL("../skills/opencua/", import.meta.url));
const CHECKOUT_SKILL_DIR = fileURLToPath(new URL("../../../skills/opencua/", import.meta.url));

/** Prefer the skill copied into the package at pack time; fall back to the repository checkout. */
export function resolveSkillDir(
	packageDir: string = PACKAGE_SKILL_DIR,
	checkoutDir: string = CHECKOUT_SKILL_DIR,
	exists: (path: string) => boolean = existsSync,
): string {
	return exists(join(packageDir, "SKILL.md")) ? packageDir : checkoutDir;
}

export const DEFAULT_SKILL_DIR = resolveSkillDir();

export interface CapabilitySources {
	readonly delivery: InputDelivery | undefined;
	readonly probeHost: () => HostCapabilities;
	readonly allowedBundleIds: readonly string[] | undefined;
	readonly stop?: StopStatusSource | undefined;
	/** The registered toolset profile; defaults to the full desktop set. */
	readonly toolset?: ToolsetProfile | undefined;
	/** Names of the tools this server registered; defaults to the full desktop set. */
	readonly toolNames?: readonly string[] | undefined;
	/** Which agent harness is connected, from the client's initialize clientInfo or its environment. */
	readonly host?: (() => HostInfo) | undefined;
	/** This server session's tool-call counts, bytes, latency quantiles, and optional metadata-only traces. */
	readonly toolUsage?: ((options?: { readonly includeTraces?: boolean }) => ToolUsageSnapshot) | undefined;
	/** Whether the person is at the Mac now (see readUserPresence). */
	readonly presence?: (() => UserPresence) | undefined;
	/** What the screen and the processes tell when asked: the Spaces of each display, the virtual machines running. */
	readonly desktop?: (() => Promise<Record<string, unknown>>) | undefined;
}

type SessionMode = "console" | "remote" | "locked" | "unknown";

function sessionMode(host: HostCapabilities): SessionMode {
	if (host.session.screenLocked) {
		return "locked";
	}
	if (host.session.onConsole === undefined) {
		return "unknown";
	}
	return host.session.onConsole ? "console" : "remote";
}

function adviceFor(
	host: HostCapabilities,
	mode: SessionMode,
	allowed: readonly string[] | undefined,
	stop: StopStatus | undefined,
): string[] {
	const advice: string[] = [];
	if (stop?.stopped === true) {
		advice.push(
			"The user stopped computer use. Do not act or retry; tell the user. Only they resume (opencua resume).",
		);
	}
	if (!host.permissions.accessibility) {
		advice.push(
			'Accessibility is not granted to the process that launched this server ("opencua-mcp" when it runs through the helper): no observation or input will work. Ask the user to run opencua permissions grant (or switch it on in System Settings > Privacy & Security > Accessibility, which macOS 27 calls Device Control and Data Access and 27.3 System & App Protection Override), then restart the MCP client.',
		);
	}
	if (!host.permissions.screenRecording) {
		advice.push(
			"Screen Recording is not granted: screenshots are unavailable, but accessibility observation and element actions still work. If pixels are needed, ask the user to run opencua permissions grant, then restart the MCP client: a running server does not see a Screen Recording grant made after it started.",
		);
	}
	if (allowed?.length === 0) {
		advice.push("No app is approved for observation or input. The user sets OPENCUA_ALLOWED_BUNDLE_IDS.");
	}
	if (mode === "locked") {
		advice.push("The screen is locked: windows report no content. Use ask_user with reason screen_locked.");
	}
	if (mode === "remote") {
		advice.push(
			"This session is reached remotely while another user owns the console: Save/Open panels and some web content may not render. Prefer accessibility actions and report needs-user for steps that cannot be reached.",
		);
	}
	return advice;
}

/**
 * The person's presence, compactly: at the Mac or not and why (their input, what shows them watching without any, or
 * away still settling), idle seconds, after how many they count as away, and while away settles the seconds it has left.
 */
function presenceReport(presence: UserPresence): Record<string, unknown> {
	return {
		present: presence.present,
		...(presence.reason === undefined ? {} : { reason: presence.reason }),
		...(presence.watching === undefined ? {} : { watching: presence.watching }),
		...(presence.idleSeconds === undefined ? {} : { idle_s: Math.round(presence.idleSeconds) }),
		away_after_s: presence.thresholdSeconds,
		...(presence.settlesInSeconds === undefined ? {} : { settles_in_s: Math.ceil(presence.settlesInSeconds) }),
		...(presence.away === undefined ? {} : { away: presence.away }),
	};
}

/** While the person is at the Mac, background delivery refuses what would come up over their front app. */
function presenceAdvice(presence: UserPresence | undefined, delivery: InputDelivery): string[] {
	if (presence?.present !== true || delivery !== "background") {
		return [];
	}
	const there =
		presence.watching !== undefined
			? `The person is at this Mac without giving input (${presence.watching})`
			: presence.settlesInSeconds !== undefined
				? "The person may still be at this Mac (what showed them there ended only a moment ago)"
				: "The person is using this Mac";
	const until =
		presence.watching !== undefined
			? `until that has ended and they have been idle ${presence.thresholdSeconds} s`
			: presence.settlesInSeconds !== undefined
				? `for about ${Math.ceil(presence.settlesInSeconds)} s more, if they stay away`
				: `until they have been idle ${presence.thresholdSeconds} s`;
	return [
		`${there}: an action that would bring a window over their front app (Finder's rename or new-folder name editor, Get Info, a popup or context menu) is refused with USER_PRESENT_WOULD_RAISE ${until}; everything else runs in the background as usual. Call ask_user if one is needed now.`,
	];
}

export function capabilityReport(sources: CapabilitySources): Record<string, unknown> {
	const host = sources.probeHost();
	const mode = sessionMode(host);
	const stop = sources.stop?.status();
	const presence = sources.presence?.();
	const delivery = sources.delivery ?? "background";
	const toolNames = sources.toolNames ?? toolNamesFor("full");
	const agentHost = sources.host?.() ?? detectHost(undefined, process.env);
	return {
		server: {
			name: SERVER_INFO.name,
			version: SERVER_INFO.version,
			toolset: sources.toolset ?? "full",
			tools: toolNames.length,
		},
		host: { ...agentHost, workers: spawnGuidance(agentHost.name, delivery) },
		platform: process.platform,
		backend: "macos-native",
		input: {
			supported: true,
			scope: "allowed-apps",
			route: delivery === "attended" ? "global-hid-attended" : "per-process-background",
		},
		capture: { supported: true, scope: "allowed-apps" },
		permissions: host.permissions,
		session: { ...host.session, mode, ...(presence === undefined ? {} : { presence: presenceReport(presence) }) },
		mainDisplay: host.mainDisplay,
		delivery: {
			mode: delivery,
			requestedMode: delivery,
			modes: ["background", "attended"],
			focusGuard:
				delivery === "attended"
					? "attended (opt-in, OPENCUA_DELIVERY=attended): the target app is activated and its window raised, and input goes through the global HID tap under the real, moving pointer; the person should not use the Mac meanwhile"
					: "input goes to the target app's process in the background; the front app, window stacking and the physical pointer are never changed (global HID input, pointer warps and focus or raise primitives are refused)",
		},
		approval: { allowedBundleIds: sources.allowedBundleIds ?? null },
		stop: {
			...(stop ?? { stopped: false }),
			armed: sources.stop !== undefined,
			chord: STOP_CHORD,
			resume: "opencua resume",
		},
		system_ui: {
			targets: SYSTEM_UI_TARGETS,
			tools: ["get_app_state", "find_elements", "click", "perform_secondary_action"],
			shown_actions:
				delivery === "attended" ? "allowed" : "only while the person is away (session.presence), else refused",
			always: ["a press of a menu item (its command runs with the menu closed)", "AXCancel"],
			pointer: "x,y or an element with no accessibility press: the real pointer, under the same condition",
		},
		advice: [...adviceFor(host, mode, sources.allowedBundleIds, stop), ...presenceAdvice(presence, delivery)],
	};
}

const EMPTY_USAGE: ToolUsageSnapshot = {
	since: 0,
	calls: 0,
	errors: 0,
	total_bytes: 0,
	p50_ms: 0,
	p95_ms: 0,
	max_ms: 0,
	slowest_ms: 0,
	by_tool: {},
};

export function registerCapabilityTools(server: McpServer, sources: CapabilitySources): void {
	server.registerTool(
		"get_tool_usage",
		{
			description:
				"Session tool counts, errors, bytes, and p50/p95/max latency; include_traces=true adds per-app stats and metadata-only traces. No token needed.",
			inputSchema: z.object({
				include_traces: z.boolean().optional(),
			}),
			annotations: { readOnlyHint: true, destructiveHint: false },
		},
		async (input = {}) => {
			const includeTraces = input?.include_traces === true;
			const snapshot = sources.toolUsage?.({ includeTraces });
			if (snapshot !== undefined) return textResult(JSON.stringify(snapshot));
			return textResult(
				JSON.stringify(includeTraces ? { ...EMPTY_USAGE, by_app: {}, recent_traces: [] } : EMPTY_USAGE),
			);
		},
	);

	server.registerTool(
		"get_capabilities",
		{
			description:
				"What this server can do on this Mac now, read without raising a permission prompt: Accessibility and Screen Recording permission, screen lock, console or remote session, delivery mode, approved apps, the stop switch, and whether the person is at the Mac and why (session.presence). advice lists what blocks work and what to tell the user. Not needed before a task: call it when a call fails for an unclear reason, before retrying.",
			inputSchema: z.object({
				detail: z.boolean().optional().describe("Add tools, step types, system UI, Spaces, VMs, workers."),
			}),
			annotations: { readOnlyHint: true, destructiveHint: false },
		},
		async ({ detail } = {}) => {
			const actions = detail
				? {
						tools: sources.toolNames ?? toolNamesFor(sources.toolset ?? "full"),
						step_types: compactStepSchema.shape.type.options,
					}
				: undefined;
			return textResult(JSON.stringify({ ...capabilityReport(sources), actions, ...(await sources.desktop?.()) }));
		},
	);
}

export function registerSkillResources(server: McpServer, skillDir: string = DEFAULT_SKILL_DIR): readonly string[] {
	const skillPath = join(skillDir, "SKILL.md");
	if (!existsSync(skillPath)) {
		return [];
	}
	const files: { readonly uri: string; readonly path: string; readonly name: string }[] = [
		{ uri: "skill://opencua/SKILL.md", path: skillPath, name: "opencua-skill" },
	];
	const referencesDir = join(skillDir, "references");
	const references = existsSync(referencesDir) ? readdirSync(referencesDir).sort() : [];
	for (const entry of references.filter((name) => name.endsWith(".md"))) {
		files.push({
			uri: `skill://opencua/references/${entry}`,
			path: join(referencesDir, entry),
			name: `opencua-reference-${entry.slice(0, -3)}`,
		});
	}
	for (const file of files) {
		server.registerResource(
			file.name,
			file.uri,
			{ mimeType: "text/markdown", description: `opencua operating guide: ${file.uri.slice("skill://".length)}` },
			async (uri) => ({
				contents: [{ uri: uri.href, mimeType: "text/markdown", text: readFileSync(file.path, "utf8") }],
			}),
		);
	}
	return files.map((file) => file.uri);
}

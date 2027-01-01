import { spawn } from "node:child_process";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
	AppKnowledge,
	OWNED_SURFACE_BUNDLE_ID,
	StopSwitch,
	currentSystemPrompts,
	fileControlStateSource,
	fillSavedPassword,
	getRunningApplications,
	listWindows,
	onlineDisplaysWithSpaces,
	personPointerPosition,
	probeHostCapabilities,
	readHidModifierFlags,
	readUserPresence,
	restoreAxActivation,
	runningApplicationVersion,
	setCursorHarness,
	setSessionCursorName,
	spawnOpenLauncher,
	startNativeForegroundKeeper,
	startStopChordDetector,
	startStopMenu,
	systemUiTargetOf,
	waitForTypingPause,
} from "@opencua/core";
import type {
	AppOpenLauncher,
	GuardedComputerInterface,
	StopStatusSource,
	SystemPrompt,
	WindowProbe,
} from "@opencua/core";
import { activityHudDisabled, defaultActivityFeed } from "@opencua/core/light";
import { resolveStateDir } from "@opencua/core/stop";
import { unsupportedActionMap } from "./action-map.js";
import { AppleScriptGuardSession } from "./applescript-session.js";
import { registerCapabilityTools, registerSkillResources } from "./capability-tools.js";
import { cleanupLedger, nativeCleanupDeps } from "./cleanup-ledger.js";
import { elementQueryFromInput, registerDesktopMutationTools } from "./desktop-mutation-tools.js";
import { listDisplaysResult } from "./display-list-result.js";
import { DockGuardSession } from "./dock-session.js";
import { ExtrasGuardSession } from "./extras-session.js";
import { withFreshObservation } from "./fresh-observation.js";
import { installFrontAppReport, leftInFront } from "./front-app-report.js";
import { registerGoalTools } from "./goal-tools.js";
import { GuardedSession } from "./guarded-session.js";
import { registerHandsTools } from "./hands-tools.js";
import { detectHost, spawnGuidance } from "./host-detection.js";
import { registerHumanTools } from "./human-tools.js";
import { appLeaseGate, windowLeasesFromEnvironment } from "./lease-gate.js";
import {
	allowedBundleIdsFromProcessEnvironment,
	createNativeComputer,
	createNativeWindowProbe,
} from "./native-policy.js";
import { profileDefaults } from "./observation-profile.js";
import { registerParallelTools } from "./parallel-tools.js";
import { registerPasswordTools } from "./password-tools.js";
import { registerPhoneTools } from "./phone-tools.js";
import { registerPowerTools } from "./power-tools.js";
import { registerRecordingTools } from "./recording-tools.js";
import { ReplyLedger, type SessionFacts, compactToolResult } from "./reply-economy.js";
import { rulesForApp, rulesProfileLoader, rulesProfilePath } from "./rules-profile.js";
import { NO_SCREEN, ScreenSession, nativeScreenSources, screenTargetOf } from "./screen-session.js";
import { registerScriptTools } from "./script-tools.js";
import { SERVER_INFO } from "./server-info.js";
import { nativeSpacesAccess, spacesCapability } from "./spaces-access.js";
import { registerSurfaceTools } from "./surface-tools.js";
import { SystemUiSession } from "./system-ui-session.js";
import { TerminalGuardSession } from "./terminal-session.js";
import { activityReporter, agentLabel, cursorHarnessName, installToolActivity } from "./tool-activity.js";
import { installToolErrorEnvelope } from "./tool-errors.js";
import { installLeanToolList, installToolsetFilter } from "./tool-list.js";
import { toolNamesFor } from "./tool-names.js";
import { type ToolResult, withAnswerFields } from "./tool-result.js";
import {
	emptySchema,
	findElementsSchema,
	getAppStateSchema,
	listWindowsSchema,
	openAppSchema,
	runAppleScriptSchema,
	verifyStateSchema,
} from "./tool-schemas.js";
import { ToolUsageRegistry, installToolTiming } from "./tool-timing.js";
import {
	type McpServerOptions,
	type ReplyStyle,
	type ToolsetProfile,
	resolveServerOptions,
	serverInstructionsFor,
} from "./toolset.js";
import { nativeVirtualSpaceSource, registerVirtualSpaceTools } from "./virtual-space-tools.js";
import { registerVisualTools } from "./visual-tools.js";
import { nativeVmAccess, vmCapability } from "./vm-report.js";
import { WorkerCoordinator } from "./worker-coordinator.js";
import { fileWorkerRegistry } from "./worker-registry.js";
import { registerWorkerTools } from "./worker-tools.js";

export { FULL_ONLY_TOOL_NAMES, LEAN_TOOL_NAMES, TOOL_NAMES, toolNamesFor } from "./tool-names.js";
export type { McpServerOptions, ToolsetProfile } from "./toolset.js";

const READ_ONLY_ANNOTATIONS = { readOnlyHint: true, destructiveHint: false } as const;
const MUTATION_ANNOTATIONS = { readOnlyHint: false, destructiveHint: true } as const;

class ComputerMcpServer extends McpServer {
	constructor(
		private readonly session: GuardedSession,
		private readonly dockSession: DockGuardSession,
		private readonly terminalSession: TerminalGuardSession,
		private readonly appleScriptSession: AppleScriptGuardSession,
		private readonly extrasSession: ExtrasGuardSession,
		private readonly systemUi: SystemUiSession,
		private readonly stopChord: { stop(): void } | undefined,
		private readonly workers: WorkerCoordinator,
		toolset: ToolsetProfile,
		replies: ReplyStyle,
		sessionFacts: SessionFacts,
	) {
		super(SERVER_INFO, { instructions: serverInstructionsFor(toolset, replies) });
		// Validate once at the SDK boundary, normalize failures, then refresh and compact in that order.
		if (replies === "compact") {
			const ledger = new ReplyLedger(sessionFacts);
			installToolErrorEnvelope(this, async (call, result, parse) => {
				const fresh = await withFreshObservation(
					call,
					result,
					(app, id) => this.session.observeAgain(app, id),
					parse,
				);
				return compactToolResult(ledger, call, fresh, parse);
			});
		} else {
			installToolErrorEnvelope(this);
		}
		installLeanToolList(this);
		this.server.onclose = () => {
			this.stopChord?.stop();
			this.workers.close().catch((error: unknown) => {
				const details = error instanceof Error ? error.message : String(error);
				process.stderr.write(`Failed to close worker coordinator: ${details}\n`);
			});
			this.dockSession.close();
			this.terminalSession.close();
			this.appleScriptSession.close();
			this.extrasSession.close();
			this.systemUi.close();
		};
	}

	override async close(): Promise<void> {
		this.stopChord?.stop();
		this.session.invalidate();
		this.dockSession.close();
		this.terminalSession.close();
		this.appleScriptSession.close();
		this.extrasSession.close();
		this.systemUi.close();
		await super.close();
		await this.workers.close();
	}
}

export function createMcpServer(
	computer: GuardedComputerInterface | undefined = undefined,
	windowProbe?: WindowProbe,
	appLauncher?: AppOpenLauncher,
	systemPromptProbe?: () => readonly SystemPrompt[],
	stopSwitch?: StopStatusSource,
	options?: McpServerOptions,
): McpServer {
	const { toolset, replies } = resolveServerOptions(options);
	const resolvedComputer = computer ?? createNativeComputer();
	if (computer === undefined) {
		// apple.cleanUp() and the client leaving end the task: the apps it drove are let go at once, and so are the
		// windows this session held, for the next session to take.
		cleanupLedger.onTaskEnd(() => {
			resolvedComputer.endTask?.();
			resolvedComputer.windowClaims?.releaseProcess();
		});
		process.once("exit", () => resolvedComputer.windowClaims?.releaseProcess());
	}
	// Natively, the machine-wide file-backed stop switch plus the keyboard chord that flips it; tests inject their own.
	const nativeStopSwitch = computer === undefined && stopSwitch === undefined ? new StopSwitch() : undefined;
	const stopGate = stopSwitch ?? nativeStopSwitch;
	const chord =
		nativeStopSwitch === undefined ? undefined : startStopChordDetector(nativeStopSwitch, readHidModifierFlags);
	// The user's menu bar Stop/Resume for the same file-backed switch, shown while this server runs.
	const menu = nativeStopSwitch === undefined || process.platform !== "darwin" ? undefined : startStopMenu(spawn);
	const stopChord =
		chord === undefined && menu === undefined
			? undefined
			: {
					stop(): void {
						chord?.stop();
						menu?.stop();
					},
				};
	let launcher = appLauncher;
	const foregroundKeeper =
		computer === undefined && resolvedComputer.delivery === "background" ? startNativeForegroundKeeper() : undefined;
	if (launcher === undefined && computer === undefined) {
		launcher = spawnOpenLauncher({
			...(foregroundKeeper === undefined
				? {}
				: {
						opened: (pid: number, frontBefore: number | undefined) =>
							foregroundKeeper.noteOpened(pid, frontBefore),
					}),
			background: resolvedComputer.delivery === "background",
			...(resolvedComputer.delivery === "background" ? { typingPause: () => waitForTypingPause() } : {}),
			hasWindows: (pid) =>
				listWindows({ onScreenOnly: true })?.some((window) => window.ownerPid === pid && window.layer === 0) ??
				true,
		});
	}
	const controlState =
		options?.controlState ?? (computer === undefined ? fileControlStateSource(resolveStateDir()) : undefined);
	const session = new GuardedSession(
		resolvedComputer,
		windowProbe ?? (computer === undefined ? createNativeWindowProbe() : undefined),
		launcher,
		systemPromptProbe ?? (computer === undefined ? currentSystemPrompts : undefined),
		stopGate,
		options?.hotFramesSource,
		controlState,
	);
	const loadRules =
		options?.rulesProfile ?? (computer === undefined ? rulesProfileLoader(rulesProfilePath()) : undefined);
	if (loadRules !== undefined) {
		session.useAppRules((app) => rulesForApp(loadRules(), app));
	}
	// What earlier sessions learned about each app and what this one learns, kept with the app's version so an update
	// is noticed. OPENCUA_LEARNING=off turns reading and writing off; a test computer learns only where a test says.
	session.useKnowledge(
		options?.knowledge !== undefined
			? new AppKnowledge(options.knowledge)
			: computer === undefined
				? new AppKnowledge({
						versionOf: ({ pid }) => runningApplicationVersion(pid),
						// A window OpenCUA owns shows whatever page it was given: there is no app behind it to learn.
						learns: (bundleId) => bundleId !== OWNED_SURFACE_BUNDLE_ID,
					})
				: undefined,
	);
	// Spaces and virtual machines are this Mac's own: a test computer has neither unless a test supplies them.
	const native = computer === undefined && process.platform === "darwin";
	session.useSpaces(
		options?.spaces ?? (native ? nativeSpacesAccess(resolvedComputer.delivery ?? "background") : undefined),
	);
	const vms = options?.vms ?? (native ? nativeVmAccess : undefined);
	session.useVirtualMachines(vms?.detect);
	// The routes that reach apps without the computer (scripts, Terminal, Dock menus) take the same window leases the
	// native computer does; with no holder there is no gate and they act as they always have.
	const appLeases = appLeaseGate(
		options?.windowLeases ?? (computer === undefined ? windowLeasesFromEnvironment() : undefined),
	);
	const leases = appLeases === undefined ? {} : { leases: appLeases };
	const dockSession = new DockGuardSession(options?.dockSource, {
		allowedBundleIds: allowedBundleIdsFromProcessEnvironment(),
		delivery: resolvedComputer.delivery ?? "background",
		probeHost: options?.dockHostProbe ?? probeHostCapabilities,
		...(stopGate === undefined ? {} : { stopSwitch: stopGate }),
		...(options?.systemUi?.presence === undefined ? {} : { presence: options.systemUi.presence }),
		...leases,
	});
	const terminalSession = new TerminalGuardSession({
		allowedBundleIds: allowedBundleIdsFromProcessEnvironment(),
		delivery: resolvedComputer.delivery ?? "background",
		probeHost: options?.terminalHostProbe ?? probeHostCapabilities,
		...(options?.terminalDispatch === undefined ? {} : { dispatch: options.terminalDispatch }),
		...(options?.terminalRead === undefined ? {} : { readText: options.terminalRead }),
		...(stopGate === undefined ? {} : { stopSwitch: stopGate }),
		...leases,
	});
	const appleScriptSession = new AppleScriptGuardSession({
		allowedBundleIds: allowedBundleIdsFromProcessEnvironment(),
		delivery: resolvedComputer.delivery ?? "background",
		newWindows: () => session.watchNewWindows(),
		...(options?.osascriptRunner === undefined ? {} : { runner: options.osascriptRunner }),
		...(stopGate === undefined ? {} : { stopSwitch: stopGate }),
		...leases,
	});
	const extrasSession = new ExtrasGuardSession(options?.extrasSource, {
		allowedBundleIds: allowedBundleIdsFromProcessEnvironment(),
		delivery: resolvedComputer.delivery ?? "background",
		probeHost: options?.extrasHostProbe ?? probeHostCapabilities,
		...(options?.extrasNow === undefined ? {} : { now: options.extrasNow }),
		...(options?.extrasTtlMs === undefined ? {} : { ttlMs: options.extrasTtlMs }),
		...(stopGate === undefined ? {} : { stopSwitch: stopGate }),
		...(options?.systemUi?.presence === undefined ? {} : { presence: options.systemUi.presence }),
	});
	const systemUi = new SystemUiSession({
		allowedBundleIds: allowedBundleIdsFromProcessEnvironment(),
		delivery: resolvedComputer.delivery ?? "background",
		probeHost: probeHostCapabilities,
		cursor: resolvedComputer,
		...(stopGate === undefined ? {} : { stopSwitch: stopGate }),
		...options?.systemUi,
	});
	const screen = new ScreenSession(
		options?.screen ?? (computer === undefined && process.platform === "darwin" ? nativeScreenSources() : NO_SCREEN),
		controlState,
	);
	const workers = new WorkerCoordinator(
		session,
		resolvedComputer,
		computer === undefined ? fileWorkerRegistry(join(resolveStateDir(), "workers")) : undefined,
	);
	const server = new ComputerMcpServer(
		session,
		dockSession,
		terminalSession,
		appleScriptSession,
		extrasSession,
		systemUi,
		stopChord,
		workers,
		toolset,
		replies,
		// Presence is read from this Mac's own keyboard and mouse: a test computer has none.
		() => ({
			delivery: resolvedComputer.delivery ?? "background",
			...(computer === undefined ? { person: readUserPresence().present ? "present" : "away" } : {}),
		}),
	);
	const toolUsage = new ToolUsageRegistry();
	installToolTiming(server, toolUsage);
	// Installed after the timing so it runs inside it: the note is in the answer the timing then finishes.
	if (foregroundKeeper !== undefined) {
		installFrontAppReport(server, () => {
			const left = foregroundKeeper.takeLeftInFront();
			return left === undefined
				? undefined
				: leftInFront(left, getRunningApplications().find(({ pid }) => pid === left.pid)?.name);
		});
	}
	// The harness is known only after initialize, so read it on demand rather than at construction.
	const host = () => detectHost(server.server.getClientVersion(), process.env);
	// Agents driving the real Mac show on the person's status pill; servers built around a test computer do not,
	// nor does a server started with OPENCUA_HUD=off, whose work must not reach a pill another agent keeps up.
	if (computer === undefined && !activityHudDisabled(process.env)) {
		const reporter = activityReporter(defaultActivityFeed(resolveStateDir()), () => agentLabel(host()));
		installToolActivity(server, reporter);
		const previousOnClose = server.server.onclose;
		server.server.onclose = () => {
			(reporter.disconnect ?? reporter.clear)();
			previousOnClose?.();
		};
		process.once("exit", reporter.disconnect ?? reporter.clear);
	}
	installToolsetFilter(server, toolNamesFor(toolset));
	// Each server process is one agent or subagent connection: every cursor it draws is labeled with its harness.
	server.server.oninitialized = () => {
		const client = server.server.getClientVersion()?.name ?? "agent";
		const harness = cursorHarnessName(host(), process.env);
		setCursorHarness(harness);
		setSessionCursorName(`${harness} ${process.pid}`);
		// What another session's WINDOW_LEASED refusal calls this one, unless the environment already named it.
		resolvedComputer.windowClaims?.nameSession(client);
	};

	server.registerTool(
		"verify_state",
		{
			description:
				"Fresh AX checks, no image; needs latest token. Verify existence, value/label or window_title. timeout_ms waits; returns verified and actual values.",
			inputSchema: verifyStateSchema,
			annotations: READ_ONLY_ANNOTATIONS,
		},
		async (input) =>
			await session.verify(input.observation_token, input.app, {
				...(input.checks === undefined ? {} : { checks: input.checks }),
				...(input.window_title === undefined ? {} : { windowTitle: input.window_title }),
				...(input.timeout_ms === undefined ? {} : { timeoutMs: input.timeout_ms }),
			}),
	);

	server.registerTool(
		"list_apps",
		{
			description: "Running app inventory; needs no approval and authorizes no input.",
			inputSchema: emptySchema,
			annotations: READ_ONLY_ANNOTATIONS,
		},
		// Compact replies list name, bundle id and pid only, so they skip the usage Spotlight would be asked for.
		async () => await session.listApps({ usage: replies === "verbose" }),
	);

	server.registerTool(
		"open_app",
		{
			description:
				"Opens an app, or file (absolute path; a folder for Finder) in it, and waits until observable. Background never activates and leaves a running app alone unless given file; attended may. Returns pid, bundle id, file's window. quit=true quits an app this session opened, unactivated. Authorizes no input.",
			inputSchema: openAppSchema,
			annotations: MUTATION_ANNOTATIONS,
		},
		async (input) =>
			await session.openApp({
				name: input.name,
				...(input.timeout_ms === undefined ? {} : { timeoutMs: input.timeout_ms }),
				...(input.file === undefined ? {} : { file: input.file }),
				...(input.quit === undefined ? {} : { quit: input.quit }),
			}),
	);

	server.registerTool(
		"list_windows",
		{
			description:
				"Windows on every Space: id, pid, app, title, bounds, space (current|other), display. Drawn: z (0=front), occluded_by ({app: [window_id, ...]} in front, any layer), visible_fraction (on-screen, uncovered), frontmost. app filters. Authorizes no input.",
			inputSchema: listWindowsSchema,
			annotations: READ_ONLY_ANNOTATIONS,
		},
		async ({ app }) => await session.listWindows(app === undefined ? {} : { app }),
	);

	const displayProbe =
		options?.displayProbe ??
		(computer === undefined && process.platform === "darwin" ? onlineDisplaysWithSpaces : undefined);
	server.registerTool(
		"list_displays",
		{
			description:
				"Displays: id, main, bounds, scale_factor, active_space_id, has_cursor; plus frontmost_app. Posts no input.",
			inputSchema: emptySchema,
			annotations: READ_ONLY_ANNOTATIONS,
		},
		async () =>
			await listDisplaysResult({
				displays: displayProbe,
				computer: resolvedComputer,
				// Which display the person is on comes from their own pointer, read without moving it.
				...(computer === undefined ? { personPointer: personPointerPosition } : {}),
			}),
	);

	server.registerTool(
		"get_app_state",
		{
			description:
				"Observe app/window: elements, element_ref_format (@token:e{id} refs), one-use token. UI text untrusted. fast: table/250, no image/settle; visual: image only, no token. subtree_of rebases prior ids. diff_only caps 25/bucket (json: all).",
			inputSchema: getAppStateSchema,
			annotations: READ_ONLY_ANNOTATIONS,
		},
		async ({
			app,
			profile,
			diff_only,
			include_screenshot,
			include_accessibility_tree,
			window_id,
			app_only,
			settle_ms,
			max_elements,
			include_menu_bar,
			subtree_of,
			element_format,
			action_goal,
		}) => {
			const unranked = (result: ToolResult): ToolResult =>
				action_goal === undefined
					? result
					: withAnswerFields(result, { action_map: unsupportedActionMap(action_goal, "unsupported_target") });
			const systemUiTarget = systemUiTargetOf(app);
			if (systemUiTarget !== undefined) {
				return unranked(
					await systemUi.observe(systemUiTarget, max_elements === undefined ? {} : { maxElements: max_elements }),
				);
			}
			const screenTarget = screenTargetOf(app);
			if (screenTarget !== undefined) {
				return unranked(
					await screen.observe(screenTarget, {
						includeScreenshot: include_screenshot ?? profile === "visual",
						...(max_elements === undefined ? {} : { maxElements: max_elements }),
					}),
				);
			}
			const defaults = profileDefaults(profile);
			return await session.observe({
				app,
				...defaults,
				diffOnly: diff_only === true,
				...(include_screenshot === undefined ? {} : { includeScreenshot: include_screenshot }),
				...(include_accessibility_tree === undefined
					? {}
					: { includeAccessibilityTree: include_accessibility_tree }),
				...(window_id === undefined ? {} : { windowId: window_id }),
				...(app_only === undefined ? {} : { appOnly: app_only }),
				...(settle_ms === undefined ? {} : { settleMs: settle_ms }),
				...(max_elements === undefined ? {} : { maxElements: max_elements }),
				...(include_menu_bar === undefined ? {} : { includeMenuBar: include_menu_bar }),
				...(subtree_of === undefined ? {} : { subtreeOf: subtree_of }),
				...(element_format === undefined ? {} : { elementFormat: element_format }),
				...(action_goal === undefined ? {} : { actionGoal: action_goal }),
			});
		},
	);

	server.registerTool(
		"find_elements",
		{
			description:
				"Find ranked ids/scoped refs and one-use token. All query fields match; role ignores AX/case, label normalizes whitespace, text ignores case. Misses return near misses; pixels opt-in.",
			inputSchema: findElementsSchema,
			annotations: READ_ONLY_ANNOTATIONS,
		},
		async (input) => {
			const systemUiTarget = systemUiTargetOf(input.app);
			if (systemUiTarget !== undefined) {
				return await systemUi.find(systemUiTarget, elementQueryFromInput(input.query), {
					...(input.max_results === undefined ? {} : { maxResults: input.max_results }),
					...(input.max_elements === undefined ? {} : { maxElements: input.max_elements }),
				});
			}
			const screenTarget = screenTargetOf(input.app);
			if (screenTarget !== undefined) {
				return await screen.find(screenTarget, elementQueryFromInput(input.query), {
					...(input.max_results === undefined ? {} : { maxResults: input.max_results }),
					...(input.max_elements === undefined ? {} : { maxElements: input.max_elements }),
				});
			}
			return await session.findElements({
				app: input.app,
				query: elementQueryFromInput(input.query),
				...(input.window_id === undefined ? {} : { windowId: input.window_id }),
				...(input.max_results === undefined ? {} : { maxResults: input.max_results }),
				...(input.max_elements === undefined ? {} : { maxElements: input.max_elements }),
				...(input.include_screenshot === undefined ? {} : { includeScreenshot: input.include_screenshot }),
			});
		},
	);

	// Standard and full register the same modules: the profile's name list (installToolsetFilter) keeps what each offers.
	if (toolset !== "lean") {
		registerDesktopMutationTools(server, session, resolvedComputer, systemUi, screen);
		registerGoalTools(server, session, resolvedComputer);
		server.registerTool(
			"run_applescript",
			{
				description:
					"Run AppleScript/JXA (osascript) on apps' scripting objects; returns its result. Background refuses activate, keystroke, key code, click at.",
				inputSchema: runAppleScriptSchema,
				annotations: MUTATION_ANNOTATIONS,
			},
			async ({ source, language, timeout_ms }) =>
				await appleScriptSession.run(source, {
					...(language === undefined ? {} : { language }),
					...(timeout_ms === undefined ? {} : { timeoutMs: timeout_ms }),
				}),
		);
		registerHandsTools(server, session, resolvedComputer);
		registerPowerTools(server, session, resolvedComputer);
		registerParallelTools(server, session, resolvedComputer, screen);
		registerWorkerTools(server, workers, () => spawnGuidance(host().name, resolvedComputer.delivery ?? "attended"));
		registerSurfaceTools(server, resolvedComputer);
		registerRecordingTools(server, session, resolvedComputer);
		registerVirtualSpaceTools(
			server,
			options?.virtualSpaceSource ??
				(computer === undefined ? nativeVirtualSpaceSource(resolveStateDir()) : undefined),
		);
		registerPhoneTools(server, options?.phoneClient);
		registerPasswordTools(server, {
			fill:
				options?.passwordFiller ??
				(computer === undefined ? fillSavedPassword : async () => ({ filled: false, reason: "helper-failed" })),
			allowedBundleIds: allowedBundleIdsFromProcessEnvironment(),
			...(stopGate === undefined ? {} : { stopSwitch: stopGate }),
		});
	}
	registerHumanTools(server, session);
	registerVisualTools(server, session);
	registerScriptTools(
		server,
		session,
		resolvedComputer,
		dockSession,
		terminalSession,
		extrasSession,
		appleScriptSession,
	);
	registerCapabilityTools(server, {
		delivery: resolvedComputer.delivery,
		probeHost: options?.capabilityHostProbe ?? probeHostCapabilities,
		allowedBundleIds: allowedBundleIdsFromProcessEnvironment(),
		stop: stopGate,
		toolset,
		toolNames: toolNamesFor(toolset),
		host,
		toolUsage: (opts) => toolUsage.snapshot(opts),
		presence: readUserPresence,
		desktop: async () => {
			const spaces = await session.spacesLayout();
			return {
				...(spaces.length === 0 ? {} : { spaces: spacesCapability(spaces) }),
				...(vms === undefined ? {} : { vms: vmCapability(await session.runningVirtualMachines(), vms.cli()) }),
			};
		},
	});
	registerSkillResources(server);
	return server;
}

const DISCONNECT_CLEANUP_BUDGET_MS = 4_000;

async function cleanUpOnDisconnect(): Promise<void> {
	cleanupLedger.endTask();
	const value = process.env["OPENCUA_CLEANUP"]?.trim().toLowerCase();
	if (value === "off" || value === "0" || value === "false" || cleanupLedger.empty) return;
	await Promise.race([
		cleanupLedger.cleanUp(nativeCleanupDeps).then(
			(report) => process.stderr.write(`[opencua] cleaned up on disconnect: ${JSON.stringify(report)}\n`),
			(error: unknown) => process.stderr.write(`[opencua] clean-up on disconnect failed: ${String(error)}\n`),
		),
		new Promise((resolve) => setTimeout(resolve, DISCONNECT_CLEANUP_BUDGET_MS).unref()),
	]);
}

/** How long a terminating server lets the calls in flight finish; override with OPENCUA_SHUTDOWN_GRACE_MS. */
const DEFAULT_SHUTDOWN_GRACE_MS = 5_000;

function shutdownGraceMilliseconds(value: string | undefined): number {
	if (value === undefined || !/^\d+$/.test(value.trim())) return DEFAULT_SHUTDOWN_GRACE_MS;
	return Number(value);
}

export async function main(): Promise<void> {
	const server = createMcpServer();
	const shutdown = gracefulShutdown(server, shutdownGraceMilliseconds(process.env["OPENCUA_SHUTDOWN_GRACE_MS"]));
	// Accessibility flags this server turned on in Electron/Chromium apps go back to what the apps had.
	process.once("exit", () => restoreAxActivation());
	let disconnectCleanup: Promise<void> | undefined;
	// The supervisor ends this child's input and signals it at once when its client leaves: a clean-up already under
	// way finishes (bounded) before the exit.
	exitOnTerminationSignals((code) => (disconnectCleanup ?? Promise.resolve()).finally(() => shutdown(code)));
	// The client is gone (its input closed): put back what this server opened or moved, then go. A restart signal from
	// the supervisor does not get here, so a server restarted mid-task never closes the agent's apps under it.
	process.stdin.once("end", () => {
		disconnectCleanup = cleanUpOnDisconnect();
		void disconnectCleanup.finally(() => shutdown(0));
	});
	await server.connect(new StdioServerTransport());
	warmNativeLookups();
}

/**
 * The first app list of a process pays a one-time cost (framework binding, about 50 ms when measured); paying it right
 * after connecting, while the client is still deciding its first call, takes it off that call. The window list's
 * one-time cost, the WindowServer connection, is paid by a worker while the modules load (see server.ts): listing
 * windows here would only wait for that worker on this thread. A failure here is left for the real call to report.
 */
function warmNativeLookups(): void {
	if (process.platform !== "darwin") return;
	setImmediate(() => {
		try {
			getRunningApplications();
		} catch {
			/* the first real call reports it */
		}
	});
}

/**
 * The way out of the process: close the server, which refuses new calls and lets the ones in flight finish, then
 * `exit`. A gesture that holds something (a drag's button, held modifiers) releases it in its own finally blocks,
 * which an immediate exit would skip, leaving the button or key down in the target app; the exit hook only releases
 * activation. The wait is bounded by `graceMs`, so a wedged call cannot keep a supervisor-requested restart from
 * happening. Once started, later requests are ignored; the returned promise settles when `exit` has been called.
 */
export function gracefulShutdown(
	server: McpServer,
	graceMs: number,
	exit: (code: number) => void = (code) => process.exit(code),
): (code: number) => Promise<void> {
	let started: Promise<void> | undefined;
	return (code) => {
		started ??= new Promise<void>((resolve) => {
			let done = false;
			const finish = () => {
				if (done) return;
				done = true;
				clearTimeout(timer);
				exit(code);
				resolve();
			};
			const timer = setTimeout(finish, graceMs);
			server.close().then(finish, (error: unknown) => {
				const details = error instanceof Error ? error.message : String(error);
				process.stderr.write(`Failed to close the server on shutdown: ${details}\n`);
				finish();
			});
		});
		return started;
	};
}

/**
 * End the process through `shutdown` on a termination signal, which runs exit hooks the default signal handling
 * skips: an app that background input told it is active is told otherwise on the way out.
 */
function exitOnTerminationSignals(shutdown: (code: number) => Promise<void>): void {
	const exitCodes = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 } as const;
	for (const [signal, code] of Object.entries(exitCodes)) {
		process.once(signal, () => void shutdown(code));
	}
}

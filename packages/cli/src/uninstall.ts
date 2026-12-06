import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, rmSync, rmdirSync } from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { StopSwitch } from "@opencua/core/light";
import { syncSkillLinks } from "./client-skills.js";
import {
	type ClientContext,
	type ClientName,
	type RegisteredEntry,
	describeChange,
	entryAlive,
	entryRunsCheckout,
	readClientEntry,
	unregisterClient,
	writeConfigFile,
} from "./clients.js";
import {
	type Environment,
	type InstallMarker,
	type Layout,
	canonicalPath,
	displayPath,
	readInstallMarker,
} from "./layout.js";
import { RETIRED_HISTORY_LABELS, type RetiredHistoryOptions, retiredHistoryAgentPath } from "./retired-history.js";
import { loadSettings } from "./settings.js";

/** Second line of every launcher scripts/setup.sh writes, followed by the checkout it runs. */
export const LAUNCHER_MARKER = "# opencua-launcher checkout=";
/** Ends the one line `setup.sh --add-to-path` appends to a shell startup file. */
export const PATH_LINE_MARKER = "# added by opencua";
const ADAPTER_CLIENTS: readonly ClientName[] = ["claude", "codex", "gemini", "hermes", "openclaw"];
const TCC_SERVICES = ["Accessibility", "ScreenCapture", "AppleEvents"] as const;
const HELPER_EXECUTABLE = "/Contents/MacOS/opencua-mcp";
const LSREGISTER =
	"/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";

export interface ProcessRow {
	readonly pid: number;
	readonly command: string;
}

export interface ClientEntryFacts {
	readonly client: ClientName;
	readonly entry: RegisteredEntry | undefined;
	/** The entry runs this checkout's helper or server.js. */
	readonly runsThisCheckout: boolean;
	/** What the entry runs still exists. */
	readonly alive: boolean;
	/** For an entry that runs another checkout's helper: that helper's bundle id. */
	readonly otherHelperBundleId?: string | undefined;
}

interface HistoryRegistration {
	readonly launchAgent: string;
	readonly binary: string | undefined;
	readonly stateDirectory: string | undefined;
}

/** Everything uninstall decides from, read without changing anything. */
export interface UninstallFacts {
	readonly layout: Layout;
	readonly marker: InstallMarker | undefined;
	/** A checkout install.sh created elsewhere that still exists, and so still uses OPENCUA_HOME. */
	readonly otherInstallerCheckout: string | undefined;
	readonly trackedClients: readonly ClientName[];
	readonly clientEntries: readonly ClientEntryFacts[];
	readonly processes: readonly ProcessRow[];
	readonly ownPids: readonly number[];
	readonly helperPresent: boolean;
	/** CFBundleIdentifier of this checkout's helper app (or OPENCUA_BUNDLE_ID when the helper is gone). */
	readonly helperBundleId: string | undefined;
	readonly launchers: readonly { readonly path: string; readonly checkout: string | undefined }[];
	readonly rcFiles: readonly { readonly path: string; readonly text: string }[];
	/** Existing per-user state: config.json, install.json, the stop file, the downloaded Node.js. */
	readonly stateEntries: readonly string[];
	/** opencua's own directories, removed at the end when nothing else is left in them. */
	readonly stateDirectories: readonly string[];
	/** The stop switch file, which every installation on this Mac shares (~/.opencua/stop.json). */
	readonly stopPath: string;
	readonly historyService: HistoryRegistration | undefined;
	readonly historyDirectories: readonly string[];
}

export interface UninstallPlan {
	readonly layout: Layout;
	readonly unregister: readonly ClientName[];
	readonly leaveRegistrations: readonly { readonly client: ClientName; readonly reason: string }[];
	readonly pastedJson: boolean;
	readonly stopProcesses: readonly ProcessRow[];
	/** The bundle id whose Accessibility, Screen Recording and Automation entries are reset. */
	readonly resetPermissions: string | undefined;
	readonly keepPermissions: string | undefined;
	readonly removeHelper: string | undefined;
	readonly removeLaunchers: readonly string[];
	readonly leaveLaunchers: readonly { readonly path: string; readonly reason: string }[];
	readonly removePathLines: readonly { readonly path: string; readonly lines: readonly string[] }[];
	readonly removeState: readonly string[];
	readonly removeIfEmpty: readonly string[];
	readonly keepState: string | undefined;
	readonly removeCheckout: boolean;
	readonly checkoutReason: string;
	readonly removeHistoryService:
		| { readonly launchAgent: string; readonly binary: string; readonly stateDirectory: string }
		| undefined;
	readonly keepHistoryService: string | undefined;
	readonly keepHistory: readonly string[];
}

/** Processes started from this checkout: its helper (launcher and bundled node), its server.js, its cursor overlay. */
export function processesOfCheckout(
	rows: readonly ProcessRow[],
	layout: Pick<Layout, "helperApp" | "server" | "nativeDir">,
	ownPids: readonly number[],
): ProcessRow[] {
	const overlay = join(layout.nativeDir, "cursor-overlay");
	return rows.filter(
		(row) =>
			!ownPids.includes(row.pid) &&
			(row.command.startsWith(`${layout.helperApp}/Contents/`) ||
				row.command.includes(layout.server) ||
				row.command === overlay ||
				row.command.startsWith(`${overlay} `)),
	);
}

/** What uninstall would do. Pure: a developer checkout is never deleted without --purge. */
export function planUninstall(facts: UninstallFacts, options: { readonly purge: boolean }): UninstallPlan {
	const { layout } = facts;
	const installerCheckout = facts.marker?.checkout === layout.checkout;

	const unregister: ClientName[] = [];
	const leaveRegistrations: { client: ClientName; reason: string }[] = [];
	let sharedWith: string | undefined;
	let anotherInstallationStays = facts.otherInstallerCheckout !== undefined;
	const history = facts.historyService;
	const ownsHistory =
		history?.binary !== undefined &&
		history.stateDirectory !== undefined &&
		[join(layout.helperApp, "Contents/MacOS/history-recorder"), join(layout.nativeDir, "history-recorder")]
			.map(canonicalPath)
			.includes(canonicalPath(history.binary));
	const removeHistoryService =
		ownsHistory && history?.binary !== undefined && history.stateDirectory !== undefined
			? { launchAgent: history.launchAgent, binary: history.binary, stateDirectory: history.stateDirectory }
			: undefined;
	if (history !== undefined && !ownsHistory) {
		anotherInstallationStays = true;
	}
	for (const item of facts.clientEntries) {
		if (item.entry === undefined) {
			continue;
		}
		const command = item.entry.command ?? "another command";
		if (item.runsThisCheckout || (!item.alive && facts.trackedClients.includes(item.client))) {
			unregister.push(item.client);
		} else if (!item.alive) {
			leaveRegistrations.push({
				client: item.client,
				reason: `it runs ${command}, which is gone, and this installation did not register it`,
			});
		} else {
			leaveRegistrations.push({ client: item.client, reason: `it runs ${command}, another installation` });
			anotherInstallationStays = true;
			if (facts.helperBundleId !== undefined && item.otherHelperBundleId === facts.helperBundleId) {
				sharedWith ??= command;
			}
		}
	}

	// A plugin, extension or agent integration is removed through the client's own CLI, and its adapter leaves another
	// installation's entry alone by itself, so every tracked one is unregistered.
	for (const client of facts.trackedClients) {
		if (ADAPTER_CLIENTS.includes(client) && !unregister.includes(client)) {
			unregister.push(client);
		}
	}

	const installed = facts.helperPresent || facts.trackedClients.length > 0 || facts.stateEntries.length > 0;
	let keepPermissions: string | undefined;
	if (facts.helperBundleId === undefined) {
		keepPermissions = installed
			? 'no helper app is left to name, so no permission is reset; if "opencua-mcp" is still listed in System Settings > Privacy & Security, remove it there'
			: undefined;
	} else if (history !== undefined && !ownsHistory) {
		keepPermissions = `the permissions of ${facts.helperBundleId}: another or unrecognized history service may still use them`;
	} else if (sharedWith !== undefined) {
		keepPermissions = `the permissions of ${facts.helperBundleId}: ${sharedWith} uses the same bundle id`;
	}

	const removeLaunchers = facts.launchers
		.filter((launcher) => launcher.checkout === layout.checkout)
		.map((launcher) => launcher.path);
	const leaveLaunchers = facts.launchers
		.filter((launcher) => launcher.checkout !== layout.checkout)
		.map((launcher) => ({
			path: launcher.path,
			reason:
				launcher.checkout === undefined
					? "not written by opencua setup"
					: `it runs ${launcher.checkout}, another installation`,
		}));
	const anotherLauncherStays = facts.launchers.some(
		(launcher) =>
			launcher.checkout !== undefined &&
			launcher.checkout !== layout.checkout &&
			dirname(launcher.path) === layout.binDir,
	);
	const pathLines = facts.rcFiles.flatMap((rc) => {
		const lines = rc.text.split("\n").filter((line) => line.trimEnd().endsWith(PATH_LINE_MARKER));
		return lines.length === 0 ? [] : [{ path: rc.path, lines }];
	});
	const removePathLines = anotherLauncherStays ? [] : pathLines;

	if (facts.launchers.some((launcher) => launcher.checkout !== undefined && launcher.checkout !== layout.checkout)) {
		anotherInstallationStays = true;
	}
	// The stop switch belongs to every installation on this Mac: it stays while another one does.
	const shared = anotherInstallationStays ? [facts.stopPath, dirname(facts.stopPath)] : [];
	const keepState =
		facts.otherInstallerCheckout === undefined
			? undefined
			: `${displayPath(layout.openCuaHome, layout.home)}: the installation in ${displayPath(facts.otherInstallerCheckout, layout.home)} still uses it (its opencua uninstall removes it)`;
	return {
		layout,
		unregister,
		leaveRegistrations,
		pastedJson: facts.trackedClients.includes("json"),
		stopProcesses: processesOfCheckout(facts.processes, layout, facts.ownPids),
		resetPermissions: keepPermissions === undefined ? facts.helperBundleId : undefined,
		keepPermissions,
		removeHelper: facts.helperPresent ? layout.helperApp : undefined,
		removeLaunchers,
		leaveLaunchers,
		removePathLines,
		removeState: keepState === undefined ? facts.stateEntries.filter((path) => !shared.includes(path)) : [],
		removeIfEmpty: keepState === undefined ? facts.stateDirectories.filter((path) => !shared.includes(path)) : [],
		keepState,
		removeCheckout: installerCheckout || options.purge,
		checkoutReason: installerCheckout
			? "install.sh created it"
			: options.purge
				? "--purge was given"
				: "a developer checkout; --purge deletes it too",
		removeHistoryService,
		keepHistoryService: history !== undefined && !ownsHistory ? history.launchAgent : undefined,
		keepHistory: facts.historyDirectories,
	};
}

export function formatPlan(plan: UninstallPlan): string {
	const show = (path: string) => displayPath(path, plan.layout.home);
	const lines = ["opencua uninstall will:"];
	const row = (verb: string, text: string) => {
		lines.push(`  ${verb.padEnd(11)}${text}`);
	};
	if (plan.removeHistoryService !== undefined) {
		row("stop/remove", `history login service ${show(plan.removeHistoryService.launchAgent)}`);
	}
	for (const client of plan.unregister) {
		row(
			"unregister",
			`${client} ${ADAPTER_CLIENTS.includes(client) ? "(through its own command line)" : "(its config file is backed up first)"}`,
		);
	}
	for (const item of plan.stopProcesses) {
		row("stop", `pid ${item.pid}: ${item.command}`);
	}
	if (plan.resetPermissions !== undefined) {
		row("reset", `the Accessibility, Screen Recording and Automation permissions of ${plan.resetPermissions}`);
	}
	if (plan.removeHelper !== undefined) {
		row("remove", `helper app ${show(plan.removeHelper)}`);
	}
	for (const launcher of plan.removeLaunchers) {
		row("remove", `launcher ${show(launcher)}`);
	}
	for (const rc of plan.removePathLines) {
		row("remove", `the PATH line in ${show(rc.path)} (backed up first)`);
	}
	for (const entry of plan.removeState) {
		row("remove", show(entry));
	}
	if (plan.removeCheckout) {
		row("remove", `checkout ${show(plan.layout.checkout)} (${plan.checkoutReason})`);
	}
	if (lines.length === 1) {
		lines.push("  nothing: no part of this installation is left");
	}
	const kept = [
		...(plan.removeCheckout ? [] : [`checkout ${show(plan.layout.checkout)}: ${plan.checkoutReason}`]),
		...plan.leaveRegistrations.map((item) => `${item.client} registration: ${item.reason}`),
		...plan.leaveLaunchers.map((launcher) => `${show(launcher.path)}: ${launcher.reason}`),
		...(plan.keepPermissions === undefined ? [] : [plan.keepPermissions]),
		...(plan.keepState === undefined ? [] : [plan.keepState]),
		...(plan.keepHistoryService === undefined
			? []
			: [`history login service ${show(plan.keepHistoryService)}: another or unrecognized installation`]),
		...plan.keepHistory.map((path) => `recorded history ${show(path)}: retained, not deleted by uninstall`),
		...(plan.pastedJson ? ['any "opencua" block you pasted into another MCP client: remove it by hand'] : []),
	];
	if (kept.length > 0) {
		lines.push("and leave:");
		for (const item of kept) {
			lines.push(`  ${item}`);
		}
	}
	return lines.join("\n");
}

export interface PermissionReset {
	/** `unknown-app`: tccutil found no app with the bundle id (LaunchServices does not look in temporary folders). */
	readonly status: "reset" | "unknown-app" | "failed";
	readonly output: string;
}

export interface UninstallDependencies {
	readonly context: ClientContext;
	readonly signal: (pid: number, signal: "SIGTERM" | "SIGKILL") => void;
	readonly isAlive: (pid: number) => boolean;
	readonly wait: (milliseconds: number) => Promise<void>;
	/** Makes an app known to LaunchServices, or forgets it: tccutil finds a bundle id only through LaunchServices. */
	readonly launchServices: (action: "register" | "unregister", app: string) => void;
	/** `tccutil reset <service> <bundle id>`. */
	readonly resetPermission: (service: string, bundleId: string) => PermissionReset;
	readonly print: (text: string) => void;
	readonly stopHistory: (options: RetiredHistoryOptions) => Promise<void>;
}

export interface UninstallOutcome {
	readonly backups: readonly string[];
	readonly failures: readonly string[];
}

/** History shutdown must succeed before teardown. Later independent failures are collected and reported. */
export async function executeUninstall(plan: UninstallPlan, deps: UninstallDependencies): Promise<UninstallOutcome> {
	const { layout } = plan;
	const show = (path: string) => displayPath(path, layout.home);
	const backups: string[] = [];
	const failures: string[] = [];
	const done = (verb: string, text: string) => {
		deps.print(`  ${verb.padEnd(13)}${text.replaceAll("\n", `\n${" ".repeat(15)}`)}`);
	};
	const attempt = (what: string, action: () => void) => {
		try {
			action();
		} catch (error) {
			const message = `${what}: ${error instanceof Error ? error.message : String(error)}`;
			failures.push(message);
			done("FAILED", message);
		}
	};
	const signalProcess = (pid: number, signal: "SIGTERM" | "SIGKILL") => {
		if (!deps.isAlive(pid)) return;
		try {
			deps.signal(pid, signal);
		} catch (error) {
			if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) throw error;
		}
	};

	if (plan.removeHistoryService !== undefined) {
		const expected = plan.removeHistoryService;
		try {
			const current = readHistoryRegistration(layout.home);
			if (current?.binary !== expected.binary || current.stateDirectory !== expected.stateDirectory) {
				throw new Error("The history registration changed after planning; run uninstall again.");
			}
			await deps.stopHistory({ homeDirectory: layout.home });
			done("removed", `history login service ${show(expected.launchAgent)}`);
		} catch (error) {
			const message = `stop history: ${error instanceof Error ? error.message : String(error)}`;
			failures.push(message);
			done("FAILED", message);
			return { backups, failures };
		}
	}

	for (const client of plan.unregister) {
		attempt(`unregister ${client}`, () => {
			const change = unregisterClient(client, deps.context, plan.layout.checkout);
			if (change.backup !== undefined) {
				backups.push(change.backup);
			}
			done("unregistered", describeChange(change, show));
		});
	}
	attempt("remove the skill links", () => {
		for (const link of syncSkillLinks([], layout.bundleDir, deps.context)) {
			done("removed", `the opencua skill link in ${show(link.directory)}`);
		}
	});

	if (plan.stopProcesses.length > 0) {
		for (const item of plan.stopProcesses) {
			attempt(`stop pid ${item.pid}`, () => signalProcess(item.pid, "SIGTERM"));
		}
		for (let waited = 0; waited < 3_000 && plan.stopProcesses.some((item) => deps.isAlive(item.pid)); waited += 100) {
			await deps.wait(100);
		}
		for (const item of plan.stopProcesses) {
			if (deps.isAlive(item.pid)) {
				attempt(`kill pid ${item.pid}`, () => signalProcess(item.pid, "SIGKILL"));
			}
			done("stopped", `pid ${item.pid}: ${item.command}`);
		}
	}

	if (plan.resetPermissions !== undefined) {
		const bundleId = plan.resetPermissions;
		if (plan.removeHelper !== undefined) {
			deps.launchServices("register", plan.removeHelper);
		}
		for (const service of TCC_SERVICES) {
			const result = deps.resetPermission(service, bundleId);
			if (result.status === "reset") {
				done("reset", `${service} permission of ${bundleId}`);
			} else if (result.status === "unknown-app") {
				done(
					"skipped",
					`${service}: tccutil cannot find ${bundleId} (LaunchServices skips apps in temporary folders); if "opencua-mcp" is still listed in System Settings > Privacy & Security, remove it there`,
				);
			} else {
				const message = `tccutil reset ${service} ${bundleId}: ${result.output}`;
				failures.push(message);
				done("FAILED", `${message} (remove "opencua-mcp" in System Settings > Privacy & Security by hand)`);
			}
		}
		if (plan.removeHelper !== undefined) {
			deps.launchServices("unregister", plan.removeHelper);
		}
	}

	if (plan.removeHelper !== undefined) {
		const helper = plan.removeHelper;
		attempt("remove the helper app", () => {
			rmSync(helper, { recursive: true, force: true });
			done("removed", `helper app ${show(helper)}`);
		});
	}
	for (const launcher of plan.removeLaunchers) {
		attempt(`remove ${launcher}`, () => {
			rmSync(launcher, { force: true });
			done("removed", `launcher ${show(launcher)}`);
		});
	}
	for (const rc of plan.removePathLines) {
		attempt(`edit ${rc.path}`, () => {
			const text = readFileSync(rc.path, "utf8");
			const kept = text.split("\n").filter((line) => !line.trimEnd().endsWith(PATH_LINE_MARKER));
			const written = writeConfigFile(rc.path, kept.join("\n"), deps.context.now);
			if (written.backup !== undefined) {
				backups.push(written.backup);
			}
			done("removed", `the PATH line from ${show(rc.path)}`);
		});
	}
	for (const entry of plan.removeState) {
		attempt(`remove ${entry}`, () => {
			rmSync(entry, { recursive: true, force: true });
			done("removed", show(entry));
		});
	}
	if (plan.removeCheckout) {
		attempt(`remove ${layout.checkout}`, () => {
			rmSync(layout.checkout, { recursive: true, force: true });
			done("removed", `checkout ${show(layout.checkout)} (${plan.checkoutReason})`);
		});
	}
	for (const directory of plan.removeIfEmpty) {
		if (!existsSync(directory)) {
			continue;
		}
		const left = readdirSync(directory);
		if (left.length > 0) {
			done("kept", `${show(directory)}: it still holds ${left.join(", ")}, which opencua did not create`);
			continue;
		}
		attempt(`remove ${directory}`, () => {
			rmdirSync(directory);
			done("removed", show(directory));
		});
	}
	return { backups, failures };
}

// --- Reading the Mac -----------------------------------------------------------------------------------------------

function readHistoryRegistration(home: string): HistoryRegistration | undefined {
	const launchAgent = retiredHistoryAgentPath(home);
	if (!existsSync(launchAgent)) return undefined;
	const result = spawnSync("/usr/bin/plutil", ["-convert", "json", "-o", "-", launchAgent], { encoding: "utf8" });
	const unknown = { launchAgent, binary: undefined, stateDirectory: undefined };
	if (result.status !== 0) return unknown;
	try {
		const parsed: unknown = JSON.parse(result.stdout);
		if (typeof parsed !== "object" || parsed === null) return unknown;
		const fields = new Map<string, unknown>(Object.entries(parsed));
		const program = fields.get("ProgramArguments");
		const binary: unknown = Array.isArray(program) ? program[0] : undefined;
		if (fields.get("Label") !== RETIRED_HISTORY_LABELS[0] || typeof binary !== "string") return unknown;
		const environment = fields.get("EnvironmentVariables");
		const stateDirectory: unknown =
			typeof environment === "object" && environment !== null
				? new Map<string, unknown>(Object.entries(environment)).get("OPENCUA_STATE_DIR")
				: undefined;
		return { launchAgent, binary, stateDirectory: typeof stateDirectory === "string" ? stateDirectory : undefined };
	} catch {
		return unknown;
	}
}

function bundleIdOf(app: string): string | undefined {
	const result = spawnSync(
		"/usr/bin/plutil",
		["-extract", "CFBundleIdentifier", "raw", "-o", "-", join(app, "Contents/Info.plist")],
		{ encoding: "utf8" },
	);
	const id = result.status === 0 ? result.stdout.trim() : "";
	return id === "" ? undefined : id;
}

/** The checkout a launcher written by setup runs; undefined for any other file. */
function launcherCheckout(text: string): string | undefined {
	const match = /^# (?:opencua|apple-cua)-launcher checkout=(.+)$/m.exec(text);
	return match?.[1] === undefined ? undefined : canonicalPath(match[1].trim());
}

function readLaunchers(layout: Layout, env: Environment): UninstallFacts["launchers"] {
	const candidates = [
		layout.launcherPath,
		join(layout.binDir, "apple-cua"),
		...(env["PATH"] ?? "")
			.split(delimiter)
			.filter((directory) => directory !== "")
			.flatMap((directory) => ["opencua", "apple-cua"].map((name) => join(directory, name))),
	];
	const launchers: { path: string; checkout: string | undefined }[] = [];
	for (const candidate of new Set(candidates)) {
		if (!existsSync(candidate)) {
			continue;
		}
		let text = "";
		try {
			text = readFileSync(candidate, "utf8").slice(0, 4096);
		} catch {
			text = "";
		}
		launchers.push({ path: candidate, checkout: launcherCheckout(text) });
	}
	return launchers;
}

function shellStartupFiles(home: string, env: Environment): string[] {
	const zdotdir = env["ZDOTDIR"] !== undefined && env["ZDOTDIR"] !== "" ? env["ZDOTDIR"] : home;
	return [
		...new Set([
			join(zdotdir, ".zshrc"),
			join(zdotdir, ".zprofile"),
			join(home, ".zshrc"),
			join(home, ".bashrc"),
			join(home, ".bash_profile"),
			join(home, ".profile"),
			join(home, ".config/fish/config.fish"),
		]),
	];
}

function listProcesses(): ProcessRow[] {
	const result = spawnSync("/bin/ps", ["-axww", "-o", "pid=,command="], { encoding: "utf8" });
	return (result.stdout ?? "").split("\n").flatMap((line) => {
		const match = /^\s*(\d+)\s+(.*)$/.exec(line);
		return match?.[1] === undefined || match[2] === undefined ? [] : [{ pid: Number(match[1]), command: match[2] }];
	});
}

/**
 * What opencua writes into its state directory. Uninstall removes those that exist; anything else there keeps the
 * directory, as something opencua did not create.
 */
export function ownedStateEntries(layout: Layout, stopFile: string): string[] {
	return [
		layout.configPath,
		layout.installMarkerPath,
		layout.permissionEntriesPath,
		stopFile,
		join(layout.openCuaHome, "node"),
		layout.bundleDir,
	];
}

export function gatherUninstallFacts(layout: Layout, env: Environment): UninstallFacts {
	const marker = readInstallMarker(layout.installMarkerPath);
	let trackedClients: readonly ClientName[];
	try {
		trackedClients = loadSettings(layout.configPath).settings.clients;
	} catch {
		trackedClients = [];
	}
	const context = { home: layout.home, env, now: new Date() };
	const clientEntries = (["omo", "codex", "claude", "cursor", "gemini", "hermes", "openclaw"] as const).map(
		(client): ClientEntryFacts => {
			const { entry } = readClientEntry(client, context);
			const runsThisCheckout = entry !== undefined && entryRunsCheckout(entry, layout.checkout);
			const command = entry?.command;
			return {
				client,
				entry,
				runsThisCheckout,
				alive: entry !== undefined && entryAlive(entry),
				otherHelperBundleId:
					!runsThisCheckout && command?.endsWith(HELPER_EXECUTABLE) === true
						? bundleIdOf(command.slice(0, -HELPER_EXECUTABLE.length))
						: undefined,
			};
		},
	);
	const stopFile = new StopSwitch().path;
	const helperPresent = existsSync(layout.helperApp);
	const historyService = readHistoryRegistration(layout.home);
	return {
		layout,
		marker,
		otherInstallerCheckout:
			marker !== undefined && marker.checkout !== layout.checkout && existsSync(marker.checkout)
				? marker.checkout
				: undefined,
		trackedClients,
		clientEntries,
		processes: listProcesses(),
		ownPids: [process.pid, process.ppid],
		helperPresent,
		helperBundleId: (helperPresent ? bundleIdOf(layout.helperApp) : undefined) ?? env["OPENCUA_BUNDLE_ID"],
		launchers: readLaunchers(layout, env),
		rcFiles: shellStartupFiles(layout.home, env).flatMap((path) => {
			try {
				const text = readFileSync(path, "utf8");
				return text.includes(PATH_LINE_MARKER) ? [{ path, text }] : [];
			} catch {
				return [];
			}
		}),
		stateEntries: ownedStateEntries(layout, stopFile).filter((path) => existsSync(path)),
		stateDirectories: [...new Set([layout.openCuaHome, dirname(stopFile)])],
		stopPath: stopFile,
		historyService,
		historyDirectories: [
			...new Set([
				join(layout.openCuaHome, "cua-history"),
				join(dirname(stopFile), "cua-history"),
				...(historyService?.stateDirectory === undefined
					? []
					: [join(historyService.stateDirectory, "cua-history")]),
			]),
		].filter((path) => existsSync(path)),
	};
}

export function launchServicesWithLsregister(action: "register" | "unregister", app: string): void {
	spawnSync(LSREGISTER, [action === "register" ? "-f" : "-u", app], { stdio: "ignore" });
}

export function resetPermissionWithTccutil(service: string, bundleId: string): PermissionReset {
	const result = spawnSync("/usr/bin/tccutil", ["reset", service, bundleId], { encoding: "utf8" });
	const output = `${result.stdout ?? ""}${result.stderr ?? ""}`.trim() || (result.error?.message ?? "");
	if (result.status === 0) {
		return { status: "reset", output };
	}
	return { status: /No such bundle identifier/i.test(output) ? "unknown-app" : "failed", output };
}

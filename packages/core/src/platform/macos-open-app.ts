import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import type { AppInfo } from "../accessibility/types.js";
import { findMatchingApp } from "../computer/actions.js";

/** Launches or activates an application by name or bundle id, optionally opening a document in it. */
export interface AppOpenLauncher {
	launch(target: string, file?: string): Promise<void>;
	/** True when launching leaves the app in the background instead of bringing it forward. */
	readonly background?: boolean;
	/**
	 * Bring the app the person had in front back, after a background launch took the foreground anyway (some apps
	 * activate themselves on launch despite open -g). Answers whether the app is in front again.
	 */
	restoreFrontmost?(pid: number): boolean;
	/** Whether the app has a window on screen. A background open of a running app with none reopens it. */
	hasWindows?(pid: number): boolean;
	/**
	 * Ask a running app for a window the way a Dock click does (a reopen event), without activating it. Background
	 * opens use this only for an app with no window: a windowless app has nothing to observe or act on.
	 */
	reopen?(target: string): Promise<void>;
	/** Told the pid of an app this background open launched or reopened, and of the app in front before it. */
	opened?(pid: number, frontBefore: number | undefined): void;
}

export interface AppLister {
	listApps(): Promise<AppInfo[]>;
	listAppIdentities?(): Promise<AppInfo[]>;
}

export interface OpenApplicationOptions {
	/** How long to wait for a launched app to become observable. */
	readonly timeoutMs?: number;
	readonly pollIntervalMs?: number;
	readonly launcher?: AppOpenLauncher;
	/** An absolute path of an existing file to open in the app, through the same launch path. */
	readonly file?: string;
}

export interface OpenApplicationResult {
	/** True when a running app with no window was reopened in the background to give it one. */
	readonly reopened?: boolean;
	/**
	 * Whether the launched app showed a window before the call returned. False means it is still starting (or opens
	 * no window by itself, as a browser restoring no session may not): observing it now finds nothing to act on.
	 */
	readonly windowReady?: boolean;
	readonly name: string;
	readonly bundleId: string;
	readonly pid: number;
	/** True when the app had to be launched; false when it was already running. */
	readonly launched: boolean;
	/** True when an already running app was brought forward instead of launched. */
	readonly activated: boolean;
	/** True when the opened app took the foreground during a background open and the person's app was put back. */
	readonly frontmostRestored?: boolean;
}

const DEFAULT_TIMEOUT_MILLISECONDS = 10_000;
const DEFAULT_POLL_INTERVAL_MILLISECONDS = 200;
// A single dot is common in app names (Paint.NET, Safari.app). Require a reverse-DNS prefix and an app component.
const BUNDLE_ID_SHAPE = /^[A-Za-z][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+){2,}$/;

const CHROMIUM_BROWSERS = new Set([
	"google chrome",
	"com.google.chrome",
	"brave browser",
	"com.brave.browser",
	"microsoft edge",
	"com.microsoft.edgemac",
	"chromium",
	"org.chromium.chromium",
	"vivaldi",
	"com.vivaldi.vivaldi",
]);

/**
 * A Chromium browser stops rendering a window another app covers, so a page behind the person's apps would be
 * blank and unreadable. These switches keep covered windows rendered; they apply only to a fresh launch.
 */
const CHROMIUM_BACKGROUND_SWITCHES = [
	"--disable-backgrounding-occluded-windows",
	"--disable-renderer-backgrounding",
	"--disable-features=CalculateNativeWinOcclusion",
];

/**
 * A bundle id goes to open -b, an app name to open -a. In the background, -g launches the app without bringing it
 * forward: its windows open behind the person's app. It is never launched hidden (-j): a hidden app loads and draws
 * nothing (a hidden Safari loads no page), its menu commands open no visible window and keys are refused for it, and
 * unhiding it after the launch races the launch's own hide.
 */
export function openArguments(target: string, background = true, file?: string): readonly string[] {
	const switches =
		background && CHROMIUM_BROWSERS.has(target.toLowerCase()) ? ["--args", ...CHROMIUM_BACKGROUND_SWITCHES] : [];
	return [
		...(background ? ["-g"] : []),
		...(BUNDLE_ID_SHAPE.test(target) ? ["-b", target] : ["-a", target]),
		...(file === undefined ? [] : [file]),
		...switches,
	];
}

const FINDER_NAMES: ReadonlySet<string> = new Set(["finder", "com.apple.finder"]);

/**
 * Refuse a document path open cannot be trusted with: relative (to what?), missing, or not a regular file. Finder opens
 * a folder in a new window of its own, so a directory is a document for Finder only.
 */
async function assertOpenableFile(app: string, file: string): Promise<void> {
	if (!isAbsolute(file)) {
		throw new Error(`file must be an absolute path: ${file}`);
	}
	const found = await stat(file).catch(() => undefined);
	if (found === undefined) {
		throw new Error(`no file at ${file}`);
	}
	if (!found.isFile() && !(found.isDirectory() && FINDER_NAMES.has(app.toLowerCase()))) {
		throw new Error(`${file} is not a file (only Finder opens a folder)`);
	}
}

/**
 * Host activation is refused (host-focus), so no default restoreFrontmost exists: an app that takes the front
 * despite open -g keeps it, and the result carries no frontmostRestored.
 */
export function spawnOpenLauncher(
	options: {
		readonly background?: boolean;
		readonly restoreFrontmost?: (pid: number) => boolean;
		readonly hasWindows?: (pid: number) => boolean;
		readonly opened?: (pid: number, frontBefore: number | undefined) => void;
		/** Waits for a pause in the person's typing before anything that can take the front is started. */
		readonly typingPause?: () => Promise<unknown>;
	} = {},
): AppOpenLauncher {
	const background = options.background !== false;
	const restoreFrontmost = options.restoreFrontmost;
	const hasWindows = options.hasWindows;
	const opened = options.opened;
	const run = async (args: readonly string[]): Promise<void> => {
		await options.typingPause?.();
		await runOpen(args);
	};
	const runOpen = (args: readonly string[]): Promise<void> =>
		new Promise<void>((resolve, reject) => {
			const child = spawn("open", [...args], { stdio: ["ignore", "ignore", "pipe"] });
			let stderr = "";
			child.stderr.on("data", (chunk: Buffer) => {
				stderr += chunk.toString("utf8");
			});
			child.once("error", reject);
			child.once("close", (code) => {
				if (code === 0) {
					resolve();
					return;
				}
				reject(new Error(stderr.trim().length > 0 ? stderr.trim() : `open exited with code ${String(code)}`));
			});
		});
	return {
		background,
		...(background && restoreFrontmost !== undefined ? { restoreFrontmost } : {}),
		...(background && opened !== undefined ? { opened } : {}),
		...(background && hasWindows !== undefined
			? {
					hasWindows,
					// The reopen event makes the app show a window, and -g keeps it from coming forward.
					reopen: (target: string) => run(["-g", ...openArguments(target, false)]),
				}
			: {}),
		async launch(target: string, file?: string): Promise<void> {
			await run(openArguments(target, background, file));
		},
	};
}

function delayMilliseconds(milliseconds: number): Promise<void> {
	return new Promise((resolve) => {
		setTimeout(resolve, milliseconds);
	});
}

/**
 * Open an app without taking focus: if it is running, keep it in the background; if it is not,
 * launch it and wait until it is actually observable, so the caller's next observation sees a
 * real window instead of racing the launch. The answer always names what open did and which
 * process the caller can now observe.
 */
export async function openApplication(
	lister: AppLister,
	name: string,
	options: OpenApplicationOptions = {},
): Promise<OpenApplicationResult> {
	const file = options.file;
	if (file !== undefined) {
		await assertOpenableFile(name, file);
	}
	const launcher = options.launcher ?? spawnOpenLauncher();
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MILLISECONDS;
	const pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MILLISECONDS;
	const listApps = lister.listAppIdentities?.bind(lister) ?? lister.listApps.bind(lister);
	const before = await listApps();
	const running = findMatchingApp(before, name);
	const frontBefore = before.find((app) => app.isFrontmost === true)?.pid;
	// Background opens never leave the opened app in front of the person: if it took the foreground anyway, the app
	// that was in front before is brought back, once, as soon as the theft is seen.
	const restoreIfStolen = async (openedPid: number): Promise<boolean | undefined> => {
		if (launcher.background !== true || launcher.restoreFrontmost === undefined || frontBefore === undefined) {
			return undefined;
		}
		if (frontBefore === openedPid) {
			return undefined;
		}
		const frontNow = (await listApps()).find((app) => app.isFrontmost === true)?.pid;
		return frontNow === openedPid ? launcher.restoreFrontmost(frontBefore) : undefined;
	};
	if (running !== undefined) {
		// Reopening a running app can create or unminimize windows even with open -g.
		// Only an explicitly foreground launcher, or a document the caller asked for, may request that side effect.
		if (launcher.background !== true) {
			await launcher.launch(running.bundleId, file);
		} else if (file !== undefined) {
			launcher.opened?.(running.pid, frontBefore);
			await launcher.launch(running.bundleId, file);
		}
		// Except a windowless one: with no window there is nothing to observe, so it is reopened for one.
		const reopen =
			launcher.background === true &&
			file === undefined &&
			launcher.reopen !== undefined &&
			launcher.hasWindows?.(running.pid) === false
				? launcher.reopen
				: undefined;
		if (reopen !== undefined) {
			launcher.opened?.(running.pid, frontBefore);
			await reopen(running.bundleId);
		}
		const restored =
			reopen === undefined && (file === undefined || launcher.background !== true)
				? undefined
				: await restoreIfStolen(running.pid);
		// Otherwise nothing was opened in the background, so a front app seen now is the person's own choice.
		return {
			name: running.name,
			bundleId: running.bundleId,
			pid: running.pid,
			launched: false,
			activated: launcher.background !== true,
			...(reopen === undefined ? {} : { reopened: true }),
			...(restored === undefined ? {} : { frontmostRestored: restored }),
		};
	}
	await launcher.launch(name, file);
	const deadline = Date.now() + timeoutMs;
	while (true) {
		const appeared = findMatchingApp(await listApps(), name);
		if (appeared !== undefined) {
			if (launcher.background === true) {
				launcher.opened?.(appeared.pid, frontBefore);
			}
			const restored = await restoreIfStolen(appeared.pid);
			// A process appears well before its first window (Chrome took seconds on a busy Mac), and an observation in
			// between fails, so the launch waits for a window within the same deadline.
			let windowReady = launcher.hasWindows?.(appeared.pid);
			while (windowReady === false && Date.now() < deadline) {
				await delayMilliseconds(pollIntervalMs);
				windowReady = launcher.hasWindows?.(appeared.pid);
			}
			return {
				name: appeared.name,
				bundleId: appeared.bundleId,
				pid: appeared.pid,
				launched: true,
				activated: false,
				...(restored === undefined ? {} : { frontmostRestored: restored }),
				...(windowReady === undefined ? {} : { windowReady }),
			};
		}
		if (Date.now() >= deadline) {
			throw new Error(`"${name}" did not appear as a running app within ${timeoutMs} ms of being opened`);
		}
		await delayMilliseconds(pollIntervalMs);
	}
}

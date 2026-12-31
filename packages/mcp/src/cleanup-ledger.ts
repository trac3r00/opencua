import {
	InputInterrupted,
	type Rect,
	type StaleFilePanel,
	ToolFailure,
	cancelFilePanel,
	currentInputScope,
	frontProcessPid,
	getRunningApplications,
	readUserPresence,
	setWindowFrame,
	staleFilePanels,
	terminateApplication,
	userPresentWouldRaise,
} from "@opencua/core";

/**
 * What this server changed on the person's desktop and can put back: apps it launched, and windows whose frame it
 * set (with the frame each had before its first change). A person who opens an app for a task closes it after,
 * and puts windows they moved back where they were; the agent does the same through cleanUp.
 */
export interface CleanupDeps {
	nameOf(pid: number): string;
	frontmostPid(): number | undefined;
	isRunning(pid: number): boolean;
	quit(pid: number): boolean;
	setFrame(pid: number, windowId: number, frame: Rect): Promise<boolean>;
	/** Press an Open or Save panel's Cancel; `closed` when the panel is no longer open. Cancel writes no file. */
	cancelPanel(pid: number, windowId: number): "cancelled" | "closed" | "failed";
	/** The Open and Save panels app `pid` keeps that no display draws (see staleFilePanels). */
	stalePanels(pid: number): readonly StaleFilePanel[];
}

export interface CleanupReport {
	readonly restoredFrames: readonly { readonly app: string; readonly windowId: number; readonly ok: boolean }[];
	readonly quit: readonly { readonly app: string; readonly ok: boolean }[];
	readonly kept: readonly { readonly app: string; readonly reason: string }[];
	/** Panels this server's actions opened and left open, each cancelled (ok) or not; absent when there were none. */
	readonly cancelledPanels?: readonly { readonly app: string; readonly windowId: number; readonly ok: boolean }[];
	/**
	 * Open and Save panels the apps those were in still keep unseen afterwards: ones that could not be cancelled and ones
	 * earlier runs left, for the person to close (an app laying out a dozen of them stops answering). Absent when none.
	 */
	readonly leftPanels?: readonly { readonly app: string; readonly windowIds: readonly number[] }[];
}

interface Launched {
	readonly pid: number;
	readonly name: string;
	readonly bundleId: string;
}

interface MovedWindow {
	readonly pid: number;
	readonly windowId: number;
	readonly original: Rect;
}

export class CleanupLedger {
	private readonly launched = new Map<number, Launched>();
	private readonly moved = new Map<string, MovedWindow>();
	/** Open and Save panels an action of this server opened, by `pid:windowId`. */
	private readonly panels = new Map<string, { readonly pid: number; readonly windowId: number }>();
	private readonly taskEndHooks = new Set<() => void>();

	/** Run `hook` whenever a clean-up ends the task, before anything is restored or quit; returns its removal. */
	onTaskEnd(hook: () => void): () => void {
		this.taskEndHooks.add(hook);
		return () => this.taskEndHooks.delete(hook);
	}

	/** The task is over: what it held on the apps it drove (activation, window marks, the idle-sleep hold) is let go. */
	endTask(): void {
		for (const hook of this.taskEndHooks) {
			try {
				hook();
			} catch (error: unknown) {
				process.stderr.write(`[opencua] ending the task failed: ${String(error)}\n`);
			}
		}
	}

	noteLaunched(app: Launched): void {
		this.launched.set(app.pid, app);
	}

	/** Whether this server launched app `pid`: every window it has, it opened for this server's work. */
	hasLaunched(pid: number): boolean {
		return this.launched.has(pid);
	}

	/** Remember a window's frame before this server first changes it; later changes keep the first original. */
	noteFrameChange(window: MovedWindow): void {
		const key = `${window.pid}:${window.windowId}`;
		if (!this.moved.has(key)) {
			this.moved.set(key, window);
		}
	}

	/** Remember an Open or Save panel an action opened, so a clean-up cancels it if it is still open then. */
	notePanel(panel: { readonly pid: number; readonly windowId: number }): void {
		this.panels.set(`${panel.pid}:${panel.windowId}`, panel);
	}

	forgetPanel(pid: number, windowId: number): void {
		this.panels.delete(`${pid}:${windowId}`);
	}

	get empty(): boolean {
		return this.launched.size === 0 && this.moved.size === 0 && this.panels.size === 0;
	}

	/**
	 * Quit one app this server launched, gracefully and without activating it; an app it did not launch is the person's
	 * and is refused (`refused` says why). An app already gone counts as quit.
	 */
	quitLaunched(
		deps: CleanupDeps,
		pid: number,
	): { readonly app: string; readonly ok: boolean; readonly refused?: string } {
		const app = this.launched.get(pid);
		if (app === undefined) {
			const name = deps.nameOf(pid);
			return {
				app: name,
				ok: false,
				refused: `this session did not launch ${name}; only apps it opened can be quit`,
			};
		}
		this.launched.delete(pid);
		return { app: app.name, ok: !deps.isRunning(pid) || deps.quit(pid) };
	}

	/**
	 * Put moved windows back, then quit the launched apps, except those named in `keep` (by name, bundle id or pid)
	 * and the app the person has in front (they are using it). Everything handled is forgotten, and so is everything
	 * named in `keep`: the person asked for it to stay, so no later clean-up (the one on disconnect included) undoes
	 * that. Only the app kept because it was in front stays recorded, so a later clean-up can still close it.
	 */
	async cleanUp(deps: CleanupDeps, keep: readonly string[] = []): Promise<CleanupReport> {
		this.endTask();
		const kept: { app: string; reason: string }[] = [];
		const keeps = (app: { readonly pid: number }, name: string, bundleId?: string): boolean =>
			keep.some((entry) => {
				const wanted = entry.toLowerCase();
				return wanted === name.toLowerCase() || wanted === bundleId?.toLowerCase() || wanted === String(app.pid);
			});
		// Panels first: an app quit with a panel open could ask about it, and Cancel never writes anything.
		const cancelledPanels: { app: string; windowId: number; ok: boolean }[] = [];
		const panelApps = new Set<number>();
		for (const panel of this.panels.values()) {
			panelApps.add(panel.pid);
			const outcome = deps.isRunning(panel.pid) ? deps.cancelPanel(panel.pid, panel.windowId) : "closed";
			if (outcome !== "closed") {
				cancelledPanels.push({
					app: deps.nameOf(panel.pid),
					windowId: panel.windowId,
					ok: outcome === "cancelled",
				});
			}
		}
		this.panels.clear();
		const restoredFrames: { app: string; windowId: number; ok: boolean }[] = [];
		const restore = async (window: MovedWindow, app: string): Promise<void> => {
			restoredFrames.push({
				app,
				windowId: window.windowId,
				ok: await deps.setFrame(window.pid, window.windowId, window.original).catch(() => false),
			});
		};
		// Wait for the quit decision: the person can switch apps while other frames are being restored.
		const launchedWindows: MovedWindow[] = [];
		for (const [key, window] of [...this.moved.entries()]) {
			const launched = this.launched.get(window.pid);
			const app = launched?.name ?? deps.nameOf(window.pid);
			this.moved.delete(key);
			if (keeps(window, app, launched?.bundleId)) {
				continue;
			}
			if (launched !== undefined) {
				launchedWindows.push(window);
			} else if (deps.isRunning(window.pid)) {
				await restore(window, app);
			}
		}
		const quit: { app: string; ok: boolean }[] = [];
		for (const app of [...this.launched.values()]) {
			if (!deps.isRunning(app.pid)) {
				this.launched.delete(app.pid);
				continue;
			}
			if (keeps(app, app.name, app.bundleId)) {
				this.launched.delete(app.pid);
				kept.push({ app: app.name, reason: "kept" });
				continue;
			}
			if (app.pid === deps.frontmostPid()) {
				kept.push({ app: app.name, reason: "in use: the person has it in front" });
				for (const window of launchedWindows) {
					if (window.pid === app.pid) await restore(window, app.name);
				}
				continue;
			}
			this.launched.delete(app.pid);
			quit.push({ app: app.name, ok: deps.quit(app.pid) });
		}
		const leftPanels = [...panelApps]
			.filter((pid) => deps.isRunning(pid))
			.map((pid) => ({ app: deps.nameOf(pid), windowIds: deps.stalePanels(pid).map((panel) => panel.windowId) }))
			.filter((left) => left.windowIds.length > 0);
		return {
			restoredFrames,
			quit,
			kept,
			...(cancelledPanels.length === 0 ? {} : { cancelledPanels }),
			...(leftPanels.length === 0 ? {} : { leftPanels }),
		};
	}
}

/** One ledger per server process: launches and frame changes from every tool and script land here. */
export const cleanupLedger = new CleanupLedger();

let cleanupDepsSource: () => CleanupDeps = () => nativeCleanupDeps;

/** What clean-ups and quits go through: the macOS host, or a test's fake. */
export function cleanupDeps(): CleanupDeps {
	return cleanupDepsSource();
}

/** Test seam for what cleanUp quits and restores through; production uses the macOS host. */
export function setCleanupDepsForTesting(deps: CleanupDeps | undefined): void {
	cleanupDepsSource = () => deps ?? nativeCleanupDeps;
}

function isRunning(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** Guard each position, size and correction separately. Never label a partial move as safe to repeat. */
export function frameWriteGuard(onFirstWrite?: () => void): () => void {
	let started = false;
	const check = () => {
		const stopped = currentInputScope()?.interruption?.();
		const presence = readUserPresence();
		if (stopped !== undefined || presence.present || !presence.away) {
			if (started) {
				throw new ToolFailure("Window resize interrupted after a frame write", {
					code: "FRAME_INTERRUPTED",
					delivery: "sent",
					retry: "unsafe",
					hint: "Reobserve the window before attempting another move.",
				});
			}
			if (stopped !== undefined) throw new InputInterrupted(stopped);
			throw userPresentWouldRaise("Moving the window", presence, "window");
		}
	};
	check();
	return () => {
		check();
		if (!started) onFirstWrite?.();
		started = true;
	};
}

/** The macOS host: graceful quit, the WindowServer's front process, and verified frame restores. */
export const nativeCleanupDeps: CleanupDeps = {
	nameOf: (pid) => getRunningApplications().find((app) => app.pid === pid)?.name ?? `pid ${pid}`,
	frontmostPid: frontProcessPid,
	isRunning,
	quit: terminateApplication,
	setFrame: async (pid, windowId, frame) =>
		(await setWindowFrame(pid, windowId, frame, undefined, frameWriteGuard())).verified,
	cancelPanel: cancelFilePanel,
	stalePanels: staleFilePanels,
};

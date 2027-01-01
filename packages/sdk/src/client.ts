import type {
	AppInfo,
	ClipboardReadResult,
	ClipboardWriteInput,
	ClipboardWriteResult,
	ComputerInterface,
	HandName,
	HandResource,
	HandTask,
	InvokeMenuOptions,
	InvokeMenuResult,
	OpenApplicationOptions,
	OpenApplicationResult,
	StopStatus,
	StopStatusSource,
	WindowInfo,
} from "@opencua/core";
import { HandsCoordinator, StopSwitch, describeUserStop, resolveAppPid, withCursorIdentity } from "@opencua/core/light";
import { SdkError } from "./errors.js";
import { AppSession } from "./session.js";
import type {
	AppSessionOptions,
	AppTarget,
	ListAppsOptions,
	OpenCUAOptions,
	ParallelLane,
	ParallelLaneOutcome,
	ParallelOptions,
	ParallelResult,
	PermissionsReport,
} from "./types.js";

const DEFAULT_HANDS: readonly HandName[] = ["left", "right"];
const DEFAULT_LANE_RESOURCES: readonly HandResource[] = [];

export class OpenCUA {
	private computer: ComputerInterface | undefined;
	private computerPromise: Promise<ComputerInterface> | undefined;
	private ownsComputer = false;
	private readonly options: OpenCUAOptions;
	private readonly platform: NodeJS.Platform;
	private readonly windowsStop: StopStatusSource | undefined;

	constructor(options: OpenCUAOptions = {}) {
		this.options = options;
		this.platform = options.platform ?? process.platform;
		this.computer = options.computer;
		this.windowsStop = this.platform === "win32" ? new StopSwitch() : undefined;
	}

	isStopped(): boolean {
		return this.stopStatus().stopped;
	}

	stopStatus(): StopStatus {
		const host = this.windowsStop?.status();
		if (host?.stopped) return host;
		return this.options.stopSwitch?.status() ?? { stopped: false };
	}

	async apps(options?: ListAppsOptions): Promise<readonly AppInfo[]> {
		const computer = await this.ensureComputer();
		if (options?.includeUsage || computer.listAppIdentities === undefined) {
			return await computer.listApps();
		}
		return await computer.listAppIdentities();
	}

	async openApp(app: string, options?: OpenApplicationOptions): Promise<OpenApplicationResult> {
		this.assertNotStopped();
		if (app.trim().length === 0) {
			throw new SdkError("app must be a non-empty app name or bundle ID", { code: "INVALID_TARGET" });
		}
		if (this.options.host?.openApplication !== undefined) {
			return await this.options.host.openApplication(app, options);
		}
		const computer = await this.ensureComputer();
		if (this.platform === "win32") {
			const win = await import("@opencua/core/windows");
			return await win.openWindowsApplication(computer, app, {
				...options,
				...(this.options.windowsHostOptions?.driver === undefined
					? {}
					: { driver: this.options.windowsHostOptions.driver }),
				...(this.options.windowsHostOptions?.workerOptions === undefined
					? {}
					: { workerOptions: this.options.windowsHostOptions.workerOptions }),
			});
		}
		if (this.platform !== "darwin") {
			throw this.unsupportedPlatform("openApp");
		}
		const core = await import("@opencua/core");
		return await core.openApplication(computer, app, options);
	}

	async app(target: AppTarget, options?: AppSessionOptions): Promise<AppSession> {
		return this.bindApp(target, options);
	}

	private async bindApp(target: AppTarget, options?: AppSessionOptions, inventory?: () => Promise<AppInfo[]>) {
		const normalized = typeof target === "number" ? String(target) : target.trim();
		if (normalized.length === 0 || (typeof target === "number" && (!Number.isSafeInteger(target) || target <= 0))) {
			throw new SdkError(`Invalid app target: ${JSON.stringify(target)}`, { code: "INVALID_TARGET" });
		}
		const computer = await this.ensureComputer();
		const pid = await resolveAppPid(inventory === undefined ? computer : { listApps: inventory }, normalized);
		return new AppSession({
			computer,
			pid,
			appName: normalized,
			assertNotStopped: () => this.assertNotStopped(),
			invokeMenu: (targetPid, path, menuOpts) => this.invokeMenu(targetPid, path, menuOpts),
			...(this.options.defaultObserveOptions === undefined
				? {}
				: { defaultObserveOptions: this.options.defaultObserveOptions }),
			...(options === undefined ? {} : { options }),
		});
	}

	async parallel<TValue>(
		lanes: readonly ParallelLane<TValue>[],
		options?: ParallelOptions,
	): Promise<ParallelResult<TValue>> {
		if (lanes.length === 0) {
			return { ok: true, aborted: false, overlapMs: 0, lanes: [] };
		}

		// A single batch must not bind its lanes against different generations of the running app list.
		let listing: Promise<AppInfo[]> | undefined;
		const inventory = () => {
			listing ??= this.apps().then((apps) => [...apps]);
			return listing;
		};
		const bound = await Promise.all(
			lanes.map(async (lane, index) => {
				const session = await this.bindApp(
					lane.app,
					{
						...(lane.windowId === undefined ? {} : { windowId: lane.windowId }),
						cursorLabel: lane.cursorLabel ?? lane.id,
					},
					inventory,
				);
				const hand: HandName = lane.hand ?? DEFAULT_HANDS[index % DEFAULT_HANDS.length] ?? "left";
				const resources = lane.resources ?? DEFAULT_LANE_RESOURCES;
				return { lane, session, hand, resources };
			}),
		);

		const coordinator = new HandsCoordinator();
		const tasks: HandTask<TValue>[] = bound.map(({ lane, session, hand, resources }) => ({
			hand,
			resources,
			run: () => withCursorIdentity(lane.cursorLabel ?? lane.id, () => lane.run(session)),
		}));

		const runResult = await coordinator.run(tasks, {
			policy: options?.policy ?? "always",
			...(options?.signal === undefined ? {} : { signal: options.signal }),
		});

		const outcomesByIndex = new Map<number, ParallelLaneOutcome<TValue>>();
		for (const entry of runResult.lanes) {
			const meta = bound[entry.index];
			const err =
				entry.ok || entry.error === undefined
					? undefined
					: entry.error instanceof Error
						? entry.error.message
						: String(entry.error);
			outcomesByIndex.set(entry.index, {
				id: meta?.lane.id ?? `lane-${entry.index}`,
				hand: entry.hand,
				startedMs: entry.startedMs,
				finishedMs: entry.finishedMs,
				durationMs: entry.durationMs,
				ok: entry.ok,
				aborted: entry.aborted,
				...(entry.ok ? { value: entry.value } : {}),
				...(err === undefined ? {} : { error: err }),
			});
		}
		for (const index of runResult.notStarted) {
			const meta = bound[index];
			if (meta === undefined || outcomesByIndex.has(index)) {
				continue;
			}
			outcomesByIndex.set(index, {
				id: meta.lane.id,
				hand: meta.hand,
				startedMs: 0,
				finishedMs: 0,
				durationMs: 0,
				ok: false,
				aborted: true,
				error: "Not started (aborted)",
			});
		}

		const outcomes: ParallelLaneOutcome<TValue>[] = [];
		for (let index = 0; index < bound.length; index += 1) {
			const outcome = outcomesByIndex.get(index);
			if (outcome !== undefined) {
				outcomes.push(outcome);
			}
		}

		return {
			ok: !runResult.aborted && runResult.notStarted.length === 0 && outcomes.every((lane) => lane.ok),
			aborted: runResult.aborted,
			overlapMs: runResult.overlapMs,
			lanes: outcomes,
		};
	}

	async permissions(): Promise<PermissionsReport> {
		if (this.options.host?.checkPermissions !== undefined) {
			return await this.options.host.checkPermissions();
		}
		if (this.platform === "win32") {
			const win = await import("@opencua/core/windows");
			const perms = new win.WindowsPermissions();
			const [accessibility, screen, appleEvents] = await Promise.all([
				perms.check("accessibility"),
				perms.check("screen"),
				perms.check("apple-events"),
			]);
			return { accessibility, screen, appleEvents };
		}
		if (this.platform !== "darwin") {
			throw this.unsupportedPlatform("permissions");
		}
		const core = await import("@opencua/core");
		const perms = new core.MacOSPermissions();
		const [accessibility, screen, appleEvents] = await Promise.all([
			perms.check("accessibility"),
			perms.check("screen"),
			perms.check("apple-events"),
		]);
		return { accessibility, screen, appleEvents };
	}

	async windows(): Promise<readonly WindowInfo[]> {
		if (this.options.host?.listWindows !== undefined) {
			return await this.options.host.listWindows();
		}
		if (this.platform === "win32") {
			const win = await import("@opencua/core/windows");
			return await new win.WindowsWindows(
				this.options.windowsHostOptions?.driver,
				this.options.windowsHostOptions?.workerOptions,
			).list();
		}
		if (this.platform !== "darwin") {
			throw this.unsupportedPlatform("windows");
		}
		const core = await import("@opencua/core");
		return await new core.MacOSWindows().list();
	}

	readonly clipboard = {
		read: async (): Promise<ClipboardReadResult> => {
			if (this.options.host?.readClipboard !== undefined) {
				return await this.options.host.readClipboard();
			}
			if (this.platform === "win32") {
				const win = await import("@opencua/core/windows");
				return await win.readWindowsClipboard(
					this.options.windowsHostOptions?.driver,
					this.options.windowsHostOptions?.workerOptions,
				);
			}
			if (this.platform !== "darwin") {
				throw this.unsupportedPlatform("clipboard.read");
			}
			const core = await import("@opencua/core");
			return core.readClipboard();
		},
		write: async (input: ClipboardWriteInput): Promise<ClipboardWriteResult> => {
			this.assertNotStopped();
			if (this.options.host?.writeClipboard !== undefined) {
				return await this.options.host.writeClipboard(input);
			}
			if (this.platform === "win32") {
				const win = await import("@opencua/core/windows");
				return await win.writeWindowsClipboard(
					input,
					this.options.windowsHostOptions?.driver,
					this.options.windowsHostOptions?.workerOptions,
				);
			}
			if (this.platform !== "darwin") {
				throw this.unsupportedPlatform("clipboard.write");
			}
			const core = await import("@opencua/core");
			return core.writeClipboard(input);
		},
	};

	async close(): Promise<void> {
		if (this.computerPromise !== undefined) {
			await this.computerPromise.catch(() => undefined);
		}
		if (this.ownsComputer && this.computer !== undefined) {
			this.computer.endTask?.();
			await this.computer.close();
			this.computer = undefined;
			this.ownsComputer = false;
		}
	}

	async [Symbol.asyncDispose](): Promise<void> {
		await this.close();
	}

	private assertNotStopped(): void {
		const status = this.stopStatus();
		if (status.stopped) {
			throw new SdkError(describeUserStop(status), {
				code: "USER_STOPPED",
				...(status.reason === undefined ? {} : { detail: status.reason }),
			});
		}
	}

	private async invokeMenu(
		pid: number,
		path: readonly string[],
		options?: InvokeMenuOptions,
	): Promise<InvokeMenuResult> {
		if (this.options.host?.invokeMenu !== undefined) {
			return await this.options.host.invokeMenu(pid, path, options);
		}
		if (this.platform === "win32") {
			const win = await import("@opencua/core/windows");
			if (this.computer instanceof win.WindowsHostComputer) {
				return await this.computer.invokeMenu(pid, path, options);
			}
			return await win.invokeWindowsMenu(pid, path, {
				...options,
				...(this.options.windowsHostOptions?.driver === undefined
					? {}
					: { driver: this.options.windowsHostOptions.driver }),
				...(this.options.windowsHostOptions?.workerOptions === undefined
					? {}
					: { workerOptions: this.options.windowsHostOptions.workerOptions }),
			});
		}
		if (this.platform !== "darwin") {
			throw this.unsupportedPlatform("invokeMenu");
		}
		const core = await import("@opencua/core");
		return await core.invokeMenu(pid, path, undefined, options);
	}

	private unsupportedPlatform(operation: string): SdkError {
		return new SdkError(
			`OpenCUA has no built-in host backend for platform "${this.platform}" (${operation}). Pass a custom computer/host or connect through connectOpenCUA().`,
			{ code: "PLATFORM_UNSUPPORTED", detail: this.platform },
		);
	}

	private async ensureComputer(): Promise<ComputerInterface> {
		if (this.computer !== undefined) {
			return this.computer;
		}
		if (this.computerPromise === undefined) {
			const loader =
				this.platform === "win32"
					? import("@opencua/core/windows").then(
							(win) =>
								new win.WindowsHostComputer({
									delivery: this.options.delivery ?? "background",
									...this.options.windowsHostOptions,
								}),
						)
					: this.platform === "darwin"
						? import("@opencua/core").then(
								(core) =>
									new core.MacOSHostComputer({
										delivery: this.options.delivery ?? "background",
										...this.options.hostOptions,
									}),
							)
						: Promise.reject(this.unsupportedPlatform("computer"));
			this.computerPromise = loader
				.then((created) => {
					if (this.computer === undefined) {
						this.computer = created;
						this.ownsComputer = true;
					}
					return this.computer;
				})
				.finally(() => {
					this.computerPromise = undefined;
				});
		}
		return await this.computerPromise;
	}
}

export function createOpenCUA(options?: OpenCUAOptions): OpenCUA {
	return new OpenCUA(options);
}

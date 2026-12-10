import type { AppInfo, AppState } from "../accessibility/types.js";
import { runInInputScope } from "../computer/input-scope.js";
import type { ComputerInterface, ScreenshotResult } from "../computer/interface.js";
import { type ScreenshotViewport, screenshotPointToScreen } from "../computer/viewport.js";
import type {
	AppStateOptions,
	ComputerCapabilities,
	DragOptions,
	InputDelivery,
	KeyOptions,
	Point,
	PointerOptions,
	ScrollOptions,
	SelectTextOptions,
} from "../types/index.js";

export type VmTool =
	| "utm"
	| "qemu"
	| "parallels"
	| "vmware"
	| "virtualbox"
	| "tart"
	| "lima"
	| "orbstack"
	| "docker"
	| "virtualization";

/** A running process: its executable's path and its whole command line, as `ps` reports them. */
export interface VmProcess {
	readonly pid: number;
	readonly ppid?: number;
	/** The process it runs for when the system names one: a service's parent is launchd, not the app that uses it. */
	readonly responsiblePid?: number;
	readonly executable: string;
	readonly args: string;
}

export interface VmHostWindow {
	readonly id: number;
	readonly ownerPid: number;
	readonly ownerName: string;
	readonly title: string;
}

export interface DetectedVm {
	readonly tool: VmTool;
	/** The guest's name when it can be told (its window's title, a -name argument, its bundle's file name). */
	readonly name?: string;
	/** The process that runs the guest. */
	readonly pid: number;
	/** The ids of the host windows that show the guest's display; none for a headless guest. */
	readonly windows: readonly number[];
	/** "window": driven by pixels and input sent to that host window. "cli": no window, only its tool's CLI reaches it. */
	readonly drive: "window" | "cli";
}

const VIRTUALIZATION_XPC = "com.apple.Virtualization.VirtualMachine";
/** The executables whose command line names or tells apart a guest; every other process is matched by path alone. */
const READS_ARGUMENTS: ReadonlySet<string> = new Set([
	"QEMULauncher",
	"prl_vm_app",
	"vmware-vmx",
	"VirtualBoxVM",
	"VBoxHeadless",
	"tart",
	"limactl",
	"OrbStack Helper",
]);

/**
 * Whether detectVirtualMachines reads the command line of a process running `executable`. A process reader fills in
 * `args` only for these, so a listing of every process asks the kernel for a handful of command lines, not all of them.
 */
export function vmReadsArguments(executable: string): boolean {
	const name = baseName(executable);
	return /^qemu-system-/.test(name) || READS_ARGUMENTS.has(name);
}

/** Whether detectVirtualMachines reads the parent and responsible process of a process running `executable`. */
export function vmReadsOwner(executable: string): boolean {
	return baseName(executable) === VIRTUALIZATION_XPC;
}
/** The windows a VM app shows that are no guest's display. */
const MANAGER_TITLES: ReadonlySet<string> = new Set(["", "UTM", "Control Center", "Virtual Machine Library"]);

function baseName(path: string): string {
	return path.slice(path.lastIndexOf("/") + 1);
}

function firstMatch(text: string, pattern: RegExp): string | undefined {
	const found = pattern.exec(text)?.[1]?.trim();
	return found === undefined || found === "" ? undefined : found;
}

interface Guest {
	readonly tool: VmTool;
	name?: string;
	readonly pid: number;
	/** The process whose windows show it; absent for a guest with no display. */
	readonly hostPid?: number;
	/** Whether the host shows one window per guest among others, matched by the guest's name. */
	readonly sharedHost?: boolean;
}

/**
 * The virtual machines running now, from the process list and the open windows: one entry per guest, with the host
 * windows that show its display. A VM app with no guest started (its library or settings open) is no entry, and a guest
 * seen twice (through its tool's process and the virtualization process under it) is one.
 */
export function detectVirtualMachines(
	processes: readonly VmProcess[],
	windows: readonly VmHostWindow[],
): readonly DetectedVm[] {
	const byPid = new Map(processes.map((process) => [process.pid, process]));
	const pidsOf = (name: string) =>
		processes.filter((process) => baseName(process.executable) === name).map((process) => process.pid);
	const utmApp = processes.find((process) => process.executable.endsWith("/UTM.app/Contents/MacOS/UTM"))?.pid;
	const parallelsApps = pidsOf("prl_client_app");
	const fusionApps = pidsOf("VMware Fusion");
	const guests: Guest[] = [];

	for (const process of processes) {
		const name = baseName(process.executable);
		const args = process.args;
		if (/^qemu-system-/.test(name) || name === "QEMULauncher") {
			// Lima's and Docker's QEMU are counted through the tool that started them.
			if (args.includes("/.lima/") || process.executable.includes("/Docker.app/")) continue;
			const guestName = firstMatch(args, /\s-name\s+(.+?)(?:,|\s+-|$)/);
			const named = guestName === undefined ? {} : { name: guestName };
			if (process.executable.includes("/UTM.app/")) {
				guests.push({ tool: "utm", ...named, pid: process.pid, ...hosted(utmApp), sharedHost: true });
			} else {
				const headless = /\s-nographic\b|\s-display\s+none\b/.test(args);
				guests.push({ tool: "qemu", ...named, pid: process.pid, ...(headless ? {} : { hostPid: process.pid }) });
			}
		} else if (name === "prl_vm_app") {
			const guestName = firstMatch(args, /\/([^/]+)\.pvm(?:\s|\/|$)/);
			guests.push({
				tool: "parallels",
				...(guestName === undefined ? {} : { name: guestName }),
				pid: process.pid,
				...hosted(parallelsApps[0]),
				sharedHost: true,
			});
		} else if (name === "vmware-vmx") {
			const guestName = firstMatch(args, /\/([^/]+)\.vmx(?:\s|$)/);
			guests.push({
				tool: "vmware",
				...(guestName === undefined ? {} : { name: guestName }),
				pid: process.pid,
				...hosted(fusionApps[0]),
				sharedHost: true,
			});
		} else if (name === "VirtualBoxVM" || name === "VBoxHeadless") {
			const guestName = firstMatch(args, /\s--comment\s+(.+?)\s+--startvm\b/);
			guests.push({
				tool: "virtualbox",
				...(guestName === undefined ? {} : { name: guestName }),
				pid: process.pid,
				...(name === "VirtualBoxVM" ? { hostPid: process.pid } : {}),
			});
		} else if (name === "tart" && /\srun\s/.test(args)) {
			const guestName = firstMatch(args, /\srun\s+(?:-\S+\s+)*([^-\s]\S*)/);
			guests.push({
				tool: "tart",
				...(guestName === undefined ? {} : { name: guestName }),
				pid: process.pid,
				...(/\s--no-graphics\b/.test(args) ? {} : { hostPid: process.pid }),
			});
		} else if (name === "limactl" && /\shostagent\s/.test(args)) {
			const guestName = firstMatch(args, /\/\.lima\/([^/]+)\//);
			guests.push({ tool: "lima", ...(guestName === undefined ? {} : { name: guestName }), pid: process.pid });
		} else if (name === "OrbStack Helper" && /\svmgr\b/.test(args)) {
			guests.push({ tool: "orbstack", pid: process.pid });
		} else if (name === "com.docker.virtualization" || name === "com.docker.hyperkit") {
			guests.push({ tool: "docker", name: "Docker Desktop", pid: process.pid });
		} else if (name === VIRTUALIZATION_XPC) {
			const ownerPid = process.responsiblePid ?? process.ppid;
			const parent = ownerPid === undefined ? undefined : byPid.get(ownerPid);
			if (parent === undefined || baseName(parent.executable) === "launchd") {
				guests.push({ tool: "virtualization", pid: process.pid });
			} else if (parent.pid === utmApp) {
				guests.push({ tool: "utm", pid: process.pid, hostPid: parent.pid, sharedHost: true });
			} else if (!runsItsOwnGuest(parent)) {
				guests.push({
					tool: "virtualization",
					name: baseName(parent.executable),
					pid: process.pid,
					hostPid: parent.pid,
				});
			}
		}
	}

	const guestWindows = (hostPid: number) =>
		windows.filter((window) => window.ownerPid === hostPid && !MANAGER_TITLES.has(window.title.trim()));
	const taken = new Set<number>();
	const shown = new Map<Guest, readonly number[]>();
	// Named guests first: a host with one window per guest tells them apart by title.
	for (const guest of guests) {
		if (guest.hostPid === undefined) continue;
		const candidates = guestWindows(guest.hostPid);
		const name = guest.name;
		const own =
			guest.sharedHost !== true
				? candidates
				: name === undefined
					? []
					: candidates.filter((window) => window.title.includes(name));
		for (const window of own) taken.add(window.id);
		shown.set(
			guest,
			own.map((window) => window.id),
		);
	}
	for (const guest of guests) {
		if (guest.hostPid === undefined || guest.sharedHost !== true || (shown.get(guest)?.length ?? 0) > 0) continue;
		const unnamed = guests.filter(
			(other) => other.hostPid === guest.hostPid && (shown.get(other)?.length ?? 0) === 0,
		);
		const left = guestWindows(guest.hostPid).filter((window) => !taken.has(window.id));
		// Which leftover window is which guest's cannot be told when several guests are unmatched.
		if (unnamed.length !== 1 || left.length === 0) continue;
		for (const window of left) taken.add(window.id);
		shown.set(
			guest,
			left.map((window) => window.id),
		);
		const title = left[0]?.title;
		if (guest.name === undefined && title !== undefined) guest.name = title;
	}

	return guests.map((guest) => {
		const ids = shown.get(guest) ?? [];
		return {
			tool: guest.tool,
			...(guest.name === undefined ? {} : { name: guest.name }),
			pid: guest.pid,
			windows: ids,
			drive: ids.length > 0 ? "window" : "cli",
		};
	});
}

function hosted(hostPid: number | undefined): { readonly hostPid?: number } {
	return hostPid === undefined ? {} : { hostPid };
}

/** Whether a process is itself counted as a guest, so the virtualization process under it is the same guest. */
function runsItsOwnGuest(process: VmProcess): boolean {
	const name = baseName(process.executable);
	return (
		name === "tart" ||
		name === "limactl" ||
		name === "OrbStack Helper" ||
		name === "com.docker.virtualization" ||
		/^qemu-system-/.test(name) ||
		// Docker Desktop's virtualization service runs for its backend process, not for com.docker.virtualization.
		process.executable.includes("/Docker.app/") ||
		process.executable.includes("/OrbStack.app/")
	);
}

export interface VmCliCapability {
	readonly tool: VmTool;
	readonly command: string;
	/** Where it is on this Mac; absent when it is not installed. */
	readonly path?: string;
	readonly allows: {
		readonly list: boolean;
		/** Start, stop, suspend. */
		readonly lifecycle: boolean;
		/** Capture the guest's screen to a file. */
		readonly screenshot: boolean;
		/** Send key events to the guest. */
		readonly keys: boolean;
		readonly pointer: boolean;
		/** Run a command inside the guest. */
		readonly exec: boolean;
	};
	/** What it needs (guest tools, credentials) and what it cannot do. */
	readonly notes: string;
}

interface CliEntry extends Omit<VmCliCapability, "path"> {
	readonly knownPaths: readonly string[];
}

/**
 * What each tool's own CLI allows, from its documentation (utmctl: docs.getutm.app/scripting; prlctl: the Parallels
 * Desktop developers guide; VBoxManage: the VirtualBox manual ch. 8; vmrun: Broadcom's Fusion "Syntax of vmrun
 * Commands"; limactl: lima-vm.io; orb: docs.orbstack.dev). No stock CLI moves a pointer in the guest.
 */
const CLI_TABLE: readonly CliEntry[] = [
	{
		tool: "utm",
		command: "utmctl",
		knownPaths: ["/Applications/UTM.app/Contents/MacOS/utmctl"],
		allows: { list: true, lifecycle: true, screenshot: false, keys: false, pointer: false, exec: true },
		notes: "list/status/start/suspend/stop/attach (serial)/ip-address; exec and file need the guest agent. No screenshot, no keys.",
	},
	{
		tool: "parallels",
		command: "prlctl",
		knownPaths: ["/usr/local/bin/prlctl", "/Applications/Parallels Desktop.app/Contents/MacOS/prlctl"],
		allows: { list: true, lifecycle: true, screenshot: true, keys: true, pointer: false, exec: true },
		notes: "capture writes a PNG; send-key-event sends one key press or release; exec needs Parallels Tools and a Pro or Business edition.",
	},
	{
		tool: "virtualbox",
		command: "VBoxManage",
		knownPaths: ["/usr/local/bin/VBoxManage", "/Applications/VirtualBox.app/Contents/MacOS/VBoxManage"],
		allows: { list: true, lifecycle: true, screenshot: true, keys: true, pointer: false, exec: true },
		notes: "controlvm screenshotpng, keyboardputscancode and keyboardputstring; guestcontrol runs commands with Guest Additions and guest credentials.",
	},
	{
		tool: "vmware",
		command: "vmrun",
		knownPaths: [
			"/Applications/VMware Fusion.app/Contents/Library/vmrun",
			"/Applications/VMware Fusion.app/Contents/Public/vmrun",
		],
		allows: { list: true, lifecycle: true, screenshot: true, keys: false, pointer: false, exec: true },
		notes: "captureScreen, runProgramInGuest and runScriptInGuest need VMware Tools and the guest's user name and password. No key injection.",
	},
	{
		tool: "tart",
		command: "tart",
		knownPaths: ["/opt/homebrew/bin/tart", "/usr/local/bin/tart"],
		allows: { list: true, lifecycle: true, screenshot: false, keys: false, pointer: false, exec: false },
		notes: "list/run/stop/suspend/ip; commands run in the guest over ssh to `tart ip`.",
	},
	{
		tool: "lima",
		command: "limactl",
		knownPaths: ["/opt/homebrew/bin/limactl", "/usr/local/bin/limactl"],
		allows: { list: true, lifecycle: true, screenshot: true, keys: false, pointer: false, exec: true },
		notes: "list/start/stop/shell/copy; shell runs a command in the guest; a screenshot of the guest display is a limactl command.",
	},
	{
		tool: "orbstack",
		command: "orb",
		knownPaths: ["/usr/local/bin/orb", "/opt/homebrew/bin/orb", "/Applications/OrbStack.app/Contents/MacOS/bin/orb"],
		allows: { list: true, lifecycle: true, screenshot: false, keys: false, pointer: false, exec: true },
		notes: "orb -m <machine> <command> runs in a Linux machine; orbctl lists, starts and stops them. Machines have no display.",
	},
	{
		tool: "docker",
		command: "docker",
		knownPaths: ["/usr/local/bin/docker", "/opt/homebrew/bin/docker"],
		allows: { list: true, lifecycle: true, screenshot: false, keys: false, pointer: false, exec: true },
		notes: "Reaches the containers (ps, start, stop, exec), not the Linux VM that runs them; neither has a display.",
	},
	{
		tool: "qemu",
		command: "qemu monitor",
		knownPaths: [],
		allows: { list: false, lifecycle: true, screenshot: true, keys: true, pointer: false, exec: false },
		notes: "No stock CLI: screendump, sendkey, stop and cont go over the monitor (HMP/QMP), only for a guest started with a monitor socket.",
	},
];

/**
 * Each VM tool's CLI and what it allows, with where it is on this Mac. `find(command, knownPaths)` answers the path of
 * an installed CLI or undefined, by looking only: no CLI is run.
 */
export function vmCliCapabilities(
	find: (command: string, knownPaths: readonly string[]) => string | undefined,
): readonly VmCliCapability[] {
	return CLI_TABLE.map(({ knownPaths, ...entry }) => {
		const path = knownPaths.length === 0 && entry.tool === "qemu" ? undefined : find(entry.command, knownPaths);
		return path === undefined ? entry : { ...entry, path };
	});
}

export interface VmWindowTarget {
	readonly tool: VmTool;
	/** The process that owns the window showing the guest. */
	readonly pid: number;
	readonly windowId: number;
	readonly name?: string;
}

function guestHasNoAccessibility(what: string): Error {
	return new Error(
		`${what} is not available for a virtual machine: a guest exposes no host accessibility, so its controls have no ids. Use the screenshot's pixels (click x,y) and keys.`,
	);
}

/**
 * One virtual machine shown in a host window (UTM, QEMU, Parallels, any tool with a window), driven the only way a
 * guest can be from the host: the pixels of that window, and pointer and keyboard input sent to that window of that
 * process. It composes the host computer, so capture and input take the host's background route and reach no other
 * window. Points are pixels of the window's screenshot.
 */
export class VMWindowComputer implements ComputerInterface {
	readonly capabilities: ComputerCapabilities;
	readonly delivery?: InputDelivery;

	constructor(
		private readonly host: ComputerInterface,
		private readonly target: VmWindowTarget,
	) {
		this.capabilities = { ...host.capabilities, supportsAccessibility: false };
		if (host.delivery !== undefined) this.delivery = host.delivery;
	}

	async screenshot(): Promise<ScreenshotResult> {
		const state = await this.observe(true);
		return {
			data: Buffer.from(state.screenshotBase64, "base64"),
			mimeType: state.screenshotMimeType ?? "image/png",
			width: state.screenshotWidth,
			height: state.screenshotHeight,
		};
	}

	/** The target is the guest's window for the life of this computer. */
	setTarget(): void {}

	async move(position: Point): Promise<void> {
		const screen = await this.toScreen(position);
		await this.aimed(() => this.host.move(screen));
	}

	async click(position: Point, options?: PointerOptions): Promise<void> {
		const screen = await this.toScreen(position);
		await this.aimed(() => this.host.click(screen, options));
	}

	async rightClick(position: Point, options?: PointerOptions): Promise<void> {
		const screen = await this.toScreen(position);
		await this.aimed(() => this.host.rightClick(screen, options));
	}

	async middleClick(position: Point, options?: PointerOptions): Promise<void> {
		const screen = await this.toScreen(position);
		await this.aimed(() => this.host.middleClick(screen, options));
	}

	async doubleClick(position: Point, options?: PointerOptions): Promise<void> {
		const screen = await this.toScreen(position);
		await this.aimed(() => this.host.doubleClick(screen, options));
	}

	async type(text: string): Promise<void> {
		await this.aimed(() => this.host.type(text));
	}

	async key(key: string, options?: KeyOptions): Promise<void> {
		await this.aimed(() => this.host.key(key, options));
	}

	async scroll(options: ScrollOptions): Promise<void> {
		const position = options.position === undefined ? undefined : await this.toScreen(options.position);
		await this.aimed(() => this.host.scroll(position === undefined ? options : { ...options, position }));
	}

	async drag(options: DragOptions): Promise<void> {
		const viewport = await this.viewport();
		const from = mapped(options.from, viewport);
		const to = mapped(options.to, viewport);
		const waypoints = options.waypoints?.map((point) => mapped(point, viewport));
		await this.aimed(() =>
			this.host.drag({ ...options, from, to, ...(waypoints === undefined ? {} : { waypoints }) }),
		);
	}

	async getCursorPosition(): Promise<Point> {
		return await this.host.getCursorPosition();
	}

	async getScreenSize(): Promise<{ width: number; height: number }> {
		const state = await this.observe(false);
		return { width: state.screenshotWidth, height: state.screenshotHeight };
	}

	/** The host's state of the guest's window: its pixels, and the host app's own controls around the guest (a toolbar). */
	async getAppState(_targetPid?: number, options?: AppStateOptions): Promise<AppState> {
		return await this.host.getAppState(this.target.pid, {
			...options,
			windowId: this.target.windowId,
			requireWindow: true,
		});
	}

	assertObservationCurrent(_targetPid: number, observationKey: string): void {
		this.host.assertObservationCurrent(this.target.pid, observationKey);
	}

	async getScreenshotViewport(): Promise<ScreenshotViewport | undefined> {
		return await this.host.getScreenshotViewport(this.target.pid);
	}

	async listApps(): Promise<AppInfo[]> {
		return [
			{
				name: this.target.name ?? this.target.tool,
				bundleId: `vm.${this.target.tool}`,
				pid: this.target.pid,
				isRunning: true,
			},
		];
	}

	async setValue(_targetPid: number, _elementIndex: number, _value: string): Promise<void> {
		throw guestHasNoAccessibility("setValue");
	}

	async selectText(
		_targetPid: number,
		_elementIndex: number,
		_options: SelectTextOptions,
	): Promise<{ readonly verified: boolean } | undefined> {
		throw guestHasNoAccessibility("selectText");
	}

	async performAction(_targetPid: number, _elementIndex: number, _action: string): Promise<void> {
		throw guestHasNoAccessibility("performAction");
	}

	/** There is no accessibility element to press under a point of a guest; the caller clicks the point instead. */
	async pressAtPosition(_targetPid: number, _position: Point): Promise<boolean> {
		return false;
	}

	/** Text reaches a guest as keys only (see type). */
	async typeIntoFocused(): Promise<boolean> {
		return false;
	}

	/** The host computer is not this one's to close. */
	async close(): Promise<void> {}

	private async observe(includeScreenshot: boolean): Promise<AppState> {
		return await this.getAppState(this.target.pid, { includeScreenshot, includeAccessibilityTree: false });
	}

	private async viewport(): Promise<ScreenshotViewport> {
		let viewport = await this.host.getScreenshotViewport(this.target.pid);
		if (viewport === undefined) {
			await this.observe(false);
			viewport = await this.host.getScreenshotViewport(this.target.pid);
		}
		if (viewport === undefined) {
			throw new Error(
				`window ${this.target.windowId} of the virtual machine cannot be captured, so no point maps to it`,
			);
		}
		return viewport;
	}

	private async toScreen(point: Point): Promise<Point> {
		return mapped(point, await this.viewport());
	}

	private async aimed<T>(action: () => Promise<T>): Promise<T> {
		return await runInInputScope({ target: { pid: this.target.pid, windowId: this.target.windowId } }, action);
	}
}

/** A screenshot point on the screen; a point outside the screenshot is refused instead of clamped onto its edge. */
function mapped(point: Point, viewport: ScreenshotViewport): Point {
	if (point.x < 0 || point.y < 0 || point.x > viewport.screenshotWidth || point.y > viewport.screenshotHeight) {
		throw new Error(
			`(${point.x}, ${point.y}) is outside the ${viewport.screenshotWidth}x${viewport.screenshotHeight} screenshot of the virtual machine's window; nothing was sent`,
		);
	}
	return screenshotPointToScreen(point, viewport);
}

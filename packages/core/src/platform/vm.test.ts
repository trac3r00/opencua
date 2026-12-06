import { describe, expect, it } from "bun:test";
import type { AppState } from "../accessibility/types.js";
import { currentInputScope } from "../computer/input-scope.js";
import type { ComputerInterface } from "../computer/interface.js";
import { VMWindowComputer, type VmHostWindow, type VmProcess, detectVirtualMachines, vmCliCapabilities } from "./vm.js";

function process(pid: number, ppid: number, executable: string, extraArgs = ""): VmProcess {
	return { pid, ppid, executable, args: extraArgs === "" ? executable : `${executable} ${extraArgs}` };
}

function window(id: number, ownerPid: number, ownerName: string, title: string): VmHostWindow {
	return { id, ownerPid, ownerName, title };
}

const UTM_APP = "/Applications/UTM.app/Contents/MacOS/UTM";
const QEMU_LAUNCHER =
	"/Applications/UTM.app/Contents/XPCServices/QEMUHelper.xpc/Contents/MacOS/QEMULauncher.app/Contents/MacOS/QEMULauncher";
const VZ_XPC =
	"/System/Library/Frameworks/Virtualization.framework/Versions/A/XPCServices/com.apple.Virtualization.VirtualMachine.xpc/Contents/MacOS/com.apple.Virtualization.VirtualMachine";
const PARALLELS = "/Applications/Parallels Desktop.app/Contents/MacOS/prl_client_app";
const PARALLELS_VM = "/Applications/Parallels Desktop.app/Contents/MacOS/Parallels VM.app/Contents/MacOS/prl_vm_app";
const FUSION = "/Applications/VMware Fusion.app/Contents/MacOS/VMware Fusion";
const VMX = "/Applications/VMware Fusion.app/Contents/Library/vmware-vmx";
const VBOX_VM = "/Applications/VirtualBox.app/Contents/Resources/VirtualBoxVM.app/Contents/MacOS/VirtualBoxVM";

describe("detectVirtualMachines #given the processes and windows each tool runs a guest with #when detected #then one entry per guest names its tool, its name and the windows that show it", () => {
	it("finds a UTM guest on QEMU and the UTM window titled with its name, not the library window", () => {
		const vms = detectVirtualMachines(
			[
				process(500, 1, UTM_APP),
				process(510, 1, "/Applications/UTM.app/Contents/XPCServices/QEMUHelper.xpc/Contents/MacOS/QEMUHelper"),
				process(520, 510, QEMU_LAUNCHER, "-L /share -S -name Ubuntu 24.04 -smp cpus=4"),
			],
			[window(11, 500, "UTM", "UTM"), window(12, 500, "UTM", "Ubuntu 24.04")],
		);

		expect(vms).toEqual([{ tool: "utm", name: "Ubuntu 24.04", pid: 520, windows: [12], drive: "window" }]);
	});

	it("finds a UTM guest on Apple's virtualization through its XPC child", () => {
		const vms = detectVirtualMachines(
			[process(500, 1, UTM_APP), process(530, 500, VZ_XPC)],
			[window(11, 500, "UTM", "UTM"), window(13, 500, "UTM", "macOS Guest")],
		);

		expect(vms).toEqual([{ tool: "utm", name: "macOS Guest", pid: 530, windows: [13], drive: "window" }]);
	});

	it("reports no guest for UTM with only its library open", () => {
		expect(detectVirtualMachines([process(500, 1, UTM_APP)], [window(11, 500, "UTM", "UTM")])).toEqual([]);
	});

	it("finds a QEMU started by hand with its own window, and one with no display as cli only", () => {
		const vms = detectVirtualMachines(
			[
				process(600, 1, "/opt/homebrew/bin/qemu-system-aarch64", "-name debian,process=deb -m 4G"),
				process(601, 1, "/opt/homebrew/bin/qemu-system-x86_64", "-nographic -m 2G"),
			],
			[window(21, 600, "qemu-system-aarch64", "QEMU (debian)")],
		);

		expect(vms).toEqual([
			{ tool: "qemu", name: "debian", pid: 600, windows: [21], drive: "window" },
			{ tool: "qemu", pid: 601, windows: [], drive: "cli" },
		]);
	});

	it("finds a Parallels guest by its .pvm and the Parallels window titled with its name, not Control Center", () => {
		const vms = detectVirtualMachines(
			[
				process(700, 1, PARALLELS),
				process(710, 1, PARALLELS_VM, "--openvm /Users/me/Parallels/Windows 11.pvm --vmid {5b1c}"),
			],
			[window(31, 700, "Parallels Desktop", "Control Center"), window(32, 700, "Parallels Desktop", "Windows 11")],
		);

		expect(vms).toEqual([{ tool: "parallels", name: "Windows 11", pid: 710, windows: [32], drive: "window" }]);
	});

	it("finds a VMware Fusion guest by its .vmx and its window, not the library", () => {
		const vms = detectVirtualMachines(
			[
				process(800, 1, FUSION),
				process(
					810,
					1,
					VMX,
					"-s vmx.noUIBuildNumberCheck=TRUE /Users/me/Virtual Machines/Fedora.vmwarevm/Fedora.vmx",
				),
			],
			[window(41, 800, "VMware Fusion", "Virtual Machine Library"), window(42, 800, "VMware Fusion", "Fedora")],
		);

		expect(vms).toEqual([{ tool: "vmware", name: "Fedora", pid: 810, windows: [42], drive: "window" }]);
	});

	it("finds a VirtualBox guest with its own window, and a headless one as cli only", () => {
		const vms = detectVirtualMachines(
			[
				process(900, 1, VBOX_VM, "--comment Kali --startvm 6f0a --no-startvm-errormsgbox"),
				process(
					901,
					1,
					"/Applications/VirtualBox.app/Contents/MacOS/VBoxHeadless",
					"--comment build --startvm 77aa",
				),
				process(902, 1, "/Applications/VirtualBox.app/Contents/MacOS/VirtualBox"),
			],
			[
				window(51, 900, "VirtualBoxVM", "Kali [Running] - Oracle VirtualBox"),
				window(52, 902, "VirtualBox", "Oracle VirtualBox Manager"),
			],
		);

		expect(vms).toEqual([
			{ tool: "virtualbox", name: "Kali", pid: 900, windows: [51], drive: "window" },
			{ tool: "virtualbox", name: "build", pid: 901, windows: [], drive: "cli" },
		]);
	});

	it("finds a Tart guest once, not again through its virtualization process", () => {
		const vms = detectVirtualMachines(
			[process(1000, 1, "/opt/homebrew/bin/tart", "run sequoia-base"), process(1001, 1000, VZ_XPC)],
			[window(61, 1000, "tart", "sequoia-base")],
		);

		expect(vms).toEqual([{ tool: "tart", name: "sequoia-base", pid: 1000, windows: [61], drive: "window" }]);
	});

	it("finds the headless guests of Docker Desktop, Lima and OrbStack as cli only", () => {
		const vms = detectVirtualMachines(
			[
				process(1354, 1, "/Applications/Docker.app/Contents/MacOS/com.docker.virtualization", "--kernel k"),
				process(1365, 1354, VZ_XPC),
				process(1400, 1, "/opt/homebrew/bin/limactl", "hostagent --pidfile /Users/me/.lima/default/ha.pid default"),
				process(
					1401,
					1400,
					"/opt/homebrew/bin/qemu-system-aarch64",
					"-name lima-default -pidfile /Users/me/.lima/default/qemu.pid",
				),
				process(
					1500,
					1,
					"/Applications/OrbStack.app/Contents/Frameworks/OrbStack Helper.app/Contents/MacOS/OrbStack Helper",
					"vmgr -build-id 1",
				),
			],
			[window(71, 8449, "Docker Desktop", "Docker Desktop")],
		);

		expect(vms).toEqual([
			{ tool: "docker", name: "Docker Desktop", pid: 1354, windows: [], drive: "cli" },
			{ tool: "lima", name: "default", pid: 1400, windows: [], drive: "cli" },
			{ tool: "orbstack", pid: 1500, windows: [], drive: "cli" },
		]);
	});

	it("counts Docker Desktop's guest once when its virtualization service is launchd's child and runs for the backend", () => {
		const vms = detectVirtualMachines(
			[
				process(1, 0, "/sbin/launchd"),
				process(1227, 1, "/Applications/Docker.app/Contents/MacOS/com.docker.backend"),
				process(1354, 1227, "/Applications/Docker.app/Contents/MacOS/com.docker.virtualization"),
				{ ...process(1365, 1, VZ_XPC), responsiblePid: 1227 },
			],
			[],
		);

		expect(vms).toEqual([{ tool: "docker", name: "Docker Desktop", pid: 1354, windows: [], drive: "cli" }]);
	});

	it("does not name a guest after launchd when nothing says which app its service runs for", () => {
		const vms = detectVirtualMachines([process(1, 0, "/sbin/launchd"), process(1601, 1, VZ_XPC)], []);

		expect(vms).toEqual([{ tool: "virtualization", pid: 1601, windows: [], drive: "cli" }]);
	});

	it("names any other guest of Apple's virtualization by the app that runs it, with that app's windows", () => {
		const vms = detectVirtualMachines(
			[process(1600, 1, "/Applications/VirtualBuddy.app/Contents/MacOS/VirtualBuddy"), process(1601, 1600, VZ_XPC)],
			[window(81, 1600, "VirtualBuddy", "macOS 15")],
		);

		expect(vms).toEqual([
			{ tool: "virtualization", name: "VirtualBuddy", pid: 1601, windows: [81], drive: "window" },
		]);
	});
});

describe("vmCliCapabilities #given where each tool's CLI is on this Mac #when asked #then every tool says what its CLI allows and whether it is installed", () => {
	it("reports a CLI found on the Mac with its path, and the others without one", () => {
		const table = vmCliCapabilities((command) => (command === "docker" ? "/usr/local/bin/docker" : undefined));

		expect(table.find((entry) => entry.tool === "docker")).toMatchObject({
			command: "docker",
			path: "/usr/local/bin/docker",
			allows: { list: true, exec: true, screenshot: false, keys: false, pointer: false },
		});
		expect(table.filter((entry) => entry.path !== undefined).map((entry) => entry.tool)).toEqual(["docker"]);
	});

	it("looks for utmctl and vmrun inside their apps, where they are installed", () => {
		const asked = new Map<string, readonly string[]>();
		vmCliCapabilities((command, knownPaths) => {
			asked.set(command, knownPaths);
			return undefined;
		});

		expect(asked.get("utmctl")).toContain("/Applications/UTM.app/Contents/MacOS/utmctl");
		expect(asked.get("vmrun")).toContain("/Applications/VMware Fusion.app/Contents/Library/vmrun");
	});

	it("says which CLIs can capture the guest's screen and send it keys, as their documentation states", () => {
		const table = new Map(vmCliCapabilities(() => undefined).map((entry) => [entry.command, entry.allows]));

		expect(table.get("utmctl")).toMatchObject({ lifecycle: true, exec: true, screenshot: false, keys: false });
		expect(table.get("prlctl")).toMatchObject({ lifecycle: true, screenshot: true, keys: true });
		expect(table.get("VBoxManage")).toMatchObject({ lifecycle: true, screenshot: true, keys: true, exec: true });
		expect(table.get("vmrun")).toMatchObject({ lifecycle: true, screenshot: true, keys: false, exec: true });
		expect([...table.values()].every((allows) => allows.pointer === false)).toBe(true);
	});
});

interface HostCall {
	readonly method: string;
	readonly args: readonly unknown[];
	readonly target: { readonly pid: number; readonly windowId?: number } | undefined;
}

function fakeHost(): { readonly host: ComputerInterface; readonly calls: HostCall[] } {
	const calls: HostCall[] = [];
	const record =
		(method: string) =>
		async (...args: unknown[]) => {
			calls.push({ method, args, target: currentInputScope()?.target });
		};
	const state = {
		app: "UTM",
		bundleId: "com.utmapp.UTM",
		pid: 500,
		screenshotBase64: Buffer.from("guest pixels").toString("base64"),
		screenshotWidth: 800,
		screenshotHeight: 600,
		screenshotMimeType: "image/png",
		elements: [],
	} as unknown as AppState;
	const host = {
		capabilities: {
			supportsScreenshot: true,
			supportsInput: true,
			supportsAccessibility: true,
			supportsClipboard: true,
		},
		delivery: "background",
		getAppState: async (pid: number, options: unknown) => {
			calls.push({ method: "getAppState", args: [pid, options], target: currentInputScope()?.target });
			return state;
		},
		// The guest's window is at (100, 50) on the screen and shown at half its size in the screenshot.
		getScreenshotViewport: async () => ({
			windowBounds: { x: 100, y: 50, width: 1600, height: 1200 },
			screenshotWidth: 800,
			screenshotHeight: 600,
		}),
		click: record("click"),
		rightClick: record("rightClick"),
		doubleClick: record("doubleClick"),
		move: record("move"),
		type: record("type"),
		key: record("key"),
		scroll: record("scroll"),
		drag: record("drag"),
		typeIntoFocused: async () => true,
		close: async () => undefined,
	} as unknown as ComputerInterface;
	return { host, calls };
}

const TARGET = { tool: "utm", pid: 500, windowId: 12, name: "Ubuntu 24.04" } as const;

describe("VMWindowComputer #given a guest shown in a host window #when driven #then pixels come from that window and input goes to that window of that process only", () => {
	it("answers the capture of the guest's window as the screenshot, and its size as the screen size", async () => {
		const { host, calls } = fakeHost();
		const vm = new VMWindowComputer(host, TARGET);

		const shot = await vm.screenshot();

		expect(shot).toMatchObject({ width: 800, height: 600, mimeType: "image/png" });
		expect(shot.data.toString()).toBe("guest pixels");
		expect(calls[0]).toMatchObject({ method: "getAppState", args: [500, { windowId: 12, includeScreenshot: true }] });
		expect(await vm.getScreenSize()).toEqual({ width: 800, height: 600 });
	});

	it("maps a click on the screenshot to the screen and aims it at the guest's window", async () => {
		const { host, calls } = fakeHost();
		const vm = new VMWindowComputer(host, TARGET);

		await vm.click({ x: 400, y: 300 });

		expect(calls.at(-1)).toEqual({
			method: "click",
			args: [{ x: 900, y: 650 }, undefined],
			target: { pid: 500, windowId: 12 },
		});
	});

	it("refuses a point outside the captured window before anything is sent", async () => {
		const { host, calls } = fakeHost();
		const vm = new VMWindowComputer(host, TARGET);

		await expect(vm.click({ x: 801, y: 10 })).rejects.toThrow("outside");
		await expect(vm.drag({ from: { x: 10, y: 10 }, to: { x: 10, y: 700 } })).rejects.toThrow("outside");

		expect(calls.filter((call) => call.method !== "getAppState")).toEqual([]);
	});

	it("maps both ends of a drag and a scroll's position", async () => {
		const { host, calls } = fakeHost();
		const vm = new VMWindowComputer(host, TARGET);

		await vm.drag({ from: { x: 0, y: 0 }, to: { x: 800, y: 600 } });
		await vm.scroll({ direction: "down", amount: 3, position: { x: 400, y: 300 } });

		expect(calls.map((call) => [call.method, call.args[0], call.target])).toEqual([
			["drag", { from: { x: 100, y: 50 }, to: { x: 1700, y: 1250 } }, { pid: 500, windowId: 12 }],
			["scroll", { direction: "down", amount: 3, position: { x: 900, y: 650 } }, { pid: 500, windowId: 12 }],
		]);
	});

	it("sends text and keys to the guest's window", async () => {
		const { host, calls } = fakeHost();
		const vm = new VMWindowComputer(host, TARGET);

		await vm.type("ls -la");
		await vm.key("Return", { modifiers: ["control"] });

		expect(calls).toEqual([
			{ method: "type", args: ["ls -la"], target: { pid: 500, windowId: 12 } },
			{ method: "key", args: ["Return", { modifiers: ["control"] }], target: { pid: 500, windowId: 12 } },
		]);
	});

	it("refuses what needs the host's accessibility of guest controls, which a guest does not have", async () => {
		const { host, calls } = fakeHost();
		const vm = new VMWindowComputer(host, TARGET);

		await expect(vm.setValue(500, 3, "x")).rejects.toThrow("no host accessibility");
		await expect(vm.performAction(500, 3, "AXPress")).rejects.toThrow("no host accessibility");
		await expect(vm.selectText(500, 3, { selection: "text", text: "x" })).rejects.toThrow("no host accessibility");
		expect(await vm.pressAtPosition(500, { x: 1, y: 1 })).toBe(false);
		expect(vm.capabilities.supportsAccessibility).toBe(false);
		expect(calls).toEqual([]);
	});

	it("lists the guest as its one app", async () => {
		const { host } = fakeHost();

		expect(await new VMWindowComputer(host, TARGET).listApps()).toEqual([
			{ name: "Ubuntu 24.04", bundleId: "vm.utm", pid: 500, isRunning: true },
		]);
	});
});

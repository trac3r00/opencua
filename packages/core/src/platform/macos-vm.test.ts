import { describe, expect, it } from "bun:test";
import { listProcessIds, parentProcessId, parseProcessArguments, processArguments } from "./macos-ffi/process-info.js";
import { findCli } from "./macos-vm.js";
import { type VmHostWindow, type VmProcess, detectVirtualMachines, vmReadsArguments, vmReadsOwner } from "./vm.js";

/** A KERN_PROCARGS2 record: argc, the executable path, `padding` NULs, then each argument and the environment. */
function record(path: string, args: readonly string[], padding = 3, environment: readonly string[] = []): Buffer {
	const count = Buffer.alloc(4);
	count.writeInt32LE(args.length);
	const strings = [...args, ...environment].map((part) => Buffer.from(`${part}\0`, "utf8"));
	return Buffer.concat([count, Buffer.from(path, "utf8"), Buffer.alloc(padding), ...strings]);
}

describe("parseProcessArguments #given a process's KERN_PROCARGS2 record #when read #then its arguments are joined by spaces as ps prints them", () => {
	it("skips the executable path and its padding, keeps spaces inside an argument, and stops before the environment", () => {
		const prl = "/Applications/Parallels Desktop.app/Contents/MacOS/Parallels VM.app/Contents/MacOS/prl_vm_app";

		expect(
			parseProcessArguments(record(prl, [prl, "--openvm", "/Users/me/Windows 11.pvm"], 7, ["HOME=/Users/me"])),
		).toBe(`${prl} --openvm /Users/me/Windows 11.pvm`);
	});

	it("reads UTF-8 arguments", () => {
		expect(parseProcessArguments(record("/bin/q", ["/bin/q", "-name", "우분투 24.04"], 1))).toBe(
			"/bin/q -name 우분투 24.04",
		);
	});

	it("answers nothing for a record cut short, one with no argument, or one with no path end", () => {
		const whole = record("/bin/q", ["/bin/q", "-m", "2G"]);

		expect(parseProcessArguments(whole.subarray(0, whole.byteLength - 2))).toBeUndefined();
		expect(parseProcessArguments(record("/bin/q", []))).toBeUndefined();
		expect(parseProcessArguments(Buffer.from([1, 0, 0, 0, 47, 98]))).toBeUndefined();
		expect(parseProcessArguments(Buffer.alloc(2))).toBeUndefined();
	});
});

describe.skipIf(process.platform !== "darwin")(
	"process reads #given this test's own process #when read from the kernel #then they agree with what Node knows of it",
	() => {
		it("lists a child this test started, names this process as its parent, and reads its command line", async () => {
			// The shell prints only once it runs, so its command line is its own, not the forked copy of this process.
			const child = Bun.spawn(["/bin/sh", "-c", "echo ready; read x", "sh", "two words"], {
				stdin: "pipe",
				stdout: "pipe",
				stderr: "ignore",
			});
			try {
				const first = await child.stdout.getReader().read();
				expect(new TextDecoder().decode(first.value)).toBe("ready\n");
				expect(listProcessIds()).toContain(child.pid);
				expect(parentProcessId(child.pid)).toBe(process.pid);
				expect(processArguments(child.pid)).toBe("/bin/sh -c echo ready; read x sh two words");
			} finally {
				child.kill();
				await child.exited;
			}
		});

		it("answers nothing for a pid no process holds", () => {
			expect(parentProcessId(2 ** 31 - 2)).toBeUndefined();
			expect(processArguments(2 ** 31 - 2)).toBeUndefined();
		});
	},
);

describe("vmReadsArguments and vmReadsOwner #given every kind of guest process #when a reader fills in only what they ask for #then detection is unchanged", () => {
	const UTM = "/Applications/UTM.app/Contents/MacOS/UTM";
	const VZ =
		"/System/Library/Frameworks/Virtualization.framework/Versions/A/XPCServices/com.apple.Virtualization.VirtualMachine.xpc/Contents/MacOS/com.apple.Virtualization.VirtualMachine";
	const full: readonly VmProcess[] = [
		{ pid: 1, ppid: 0, executable: "/sbin/launchd", args: "/sbin/launchd" },
		{ pid: 500, ppid: 1, executable: UTM, args: UTM },
		{
			pid: 520,
			ppid: 510,
			executable: "/Applications/UTM.app/Contents/XPCServices/QEMUHelper.xpc/Contents/MacOS/QEMULauncher",
			args: "QEMULauncher -L /share -name Ubuntu 24.04 -smp 4",
		},
		{ pid: 530, ppid: 500, executable: VZ, args: VZ },
		{ pid: 600, ppid: 1, executable: "/opt/homebrew/bin/qemu-system-aarch64", args: "qemu -name debian -m 4G" },
		{ pid: 601, ppid: 1, executable: "/opt/homebrew/bin/qemu-system-x86_64", args: "qemu -nographic" },
		{ pid: 602, ppid: 1, executable: "/opt/homebrew/bin/qemu-system-x86_64", args: "qemu /Users/me/.lima/a/" },
		{ pid: 700, ppid: 1, executable: "/A/prl_client_app", args: "/A/prl_client_app" },
		{ pid: 710, ppid: 1, executable: "/A/prl_vm_app", args: "/A/prl_vm_app --openvm /Users/me/Win 11.pvm" },
		{ pid: 800, ppid: 1, executable: "/A/VMware Fusion", args: "/A/VMware Fusion" },
		{ pid: 810, ppid: 1, executable: "/A/vmware-vmx", args: "/A/vmware-vmx /Users/me/Kali.vmx" },
		{ pid: 900, ppid: 1, executable: "/A/VirtualBoxVM", args: "/A/VirtualBoxVM --comment Fedora --startvm x" },
		{ pid: 910, ppid: 1, executable: "/A/VBoxHeadless", args: "/A/VBoxHeadless --comment Alpine --startvm y" },
		{ pid: 1000, ppid: 1, executable: "/opt/homebrew/bin/tart", args: "tart run sonoma" },
		{ pid: 1001, ppid: 1, executable: "/opt/homebrew/bin/tart", args: "tart list" },
		{ pid: 1100, ppid: 1, executable: "/opt/homebrew/bin/limactl", args: "limactl hostagent /Users/me/.lima/dev/" },
		{ pid: 1200, ppid: 1, executable: "/A/OrbStack Helper", args: "/A/OrbStack Helper vmgr" },
		{ pid: 1300, ppid: 1, executable: "/A/Docker.app/com.docker.backend", args: "/A/Docker.app/com.docker.backend" },
		{ pid: 1305, ppid: 1300, executable: "/A/Docker.app/com.docker.virtualization", args: "/A/x --kernel k" },
		{ pid: 1310, ppid: 1, responsiblePid: 1300, executable: VZ, args: VZ },
		{ pid: 1400, ppid: 1, executable: "/A/Other.app/Other", args: "/A/Other.app/Other" },
		{ pid: 1410, ppid: 1, responsiblePid: 1400, executable: VZ, args: VZ },
		{ pid: 1420, ppid: 1, executable: VZ, args: VZ },
	];
	const windows: readonly VmHostWindow[] = [
		{ id: 12, ownerPid: 500, ownerName: "UTM", title: "Ubuntu 24.04" },
		{ id: 21, ownerPid: 600, ownerName: "qemu-system-aarch64", title: "QEMU (debian)" },
		// Parallels and VMware show no guest window here, so their guests' names come from the command line alone.
		{ id: 51, ownerPid: 900, ownerName: "VirtualBoxVM", title: "Fedora" },
		{ id: 61, ownerPid: 1400, ownerName: "Other", title: "Guest" },
	];

	it("keeps every guest, name and window when only the asked-for command lines and owners are read", () => {
		const read = full.map(({ ppid, responsiblePid, ...process }): VmProcess => {
			const owner = vmReadsOwner(process.executable);
			return {
				...process,
				...(owner && ppid !== undefined ? { ppid } : {}),
				...(owner && responsiblePid !== undefined ? { responsiblePid } : {}),
				args: vmReadsArguments(process.executable) ? process.args : process.executable,
			};
		});
		const expected = detectVirtualMachines(full, windows);

		expect(expected.map((vm) => vm.name ?? vm.tool)).toEqual([
			"Ubuntu 24.04",
			"utm",
			"debian",
			"qemu",
			"Win 11",
			"Kali",
			"Fedora",
			"Alpine",
			"sonoma",
			"dev",
			"orbstack",
			"Docker Desktop",
			"Other",
			"virtualization",
		]);
		expect(detectVirtualMachines(read, windows)).toEqual(expected);
	});
});

describe("findCli #given a tool's known install paths and PATH #when looked for #then the first place that holds it is answered, and nothing is run", () => {
	it("prefers a known install path over PATH", () => {
		const present = new Set(["/Applications/UTM.app/Contents/MacOS/utmctl", "/usr/local/bin/utmctl"]);

		expect(
			findCli("utmctl", ["/Applications/UTM.app/Contents/MacOS/utmctl"], "/usr/local/bin:/usr/bin", (path) =>
				present.has(path),
			),
		).toBe("/Applications/UTM.app/Contents/MacOS/utmctl");
	});

	it("finds it on PATH, and answers nothing when it is nowhere", () => {
		expect(findCli("docker", [], "/usr/bin::/usr/local/bin", (path) => path === "/usr/local/bin/docker")).toBe(
			"/usr/local/bin/docker",
		);
		expect(findCli("prlctl", ["/usr/local/bin/prlctl"], undefined, () => false)).toBeUndefined();
	});
});

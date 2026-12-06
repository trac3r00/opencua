import { describe, expect, it } from "bun:test";
import { findCli, parseProcesses } from "./macos-vm.js";

describe("parseProcesses #given ps listings of executables and of command lines #when joined #then each process has its path, spaces and all, and its whole command line", () => {
	it("keeps a path with spaces whole and takes the arguments from the other listing", () => {
		const processes = parseProcesses(
			[
				"  710     1 /Applications/Parallels Desktop.app/Contents/MacOS/Parallels VM.app/Contents/MacOS/prl_vm_app",
				" 1354   999 /Applications/Docker.app/Contents/MacOS/com.docker.virtualization",
				"",
			].join("\n"),
			[
				"  710 /Applications/Parallels Desktop.app/Contents/MacOS/Parallels VM.app/Contents/MacOS/prl_vm_app --openvm /Users/me/Windows 11.pvm",
				" 1354 /Applications/Docker.app/Contents/MacOS/com.docker.virtualization --kernel k",
			].join("\n"),
		);

		expect(processes).toEqual([
			{
				pid: 710,
				ppid: 1,
				executable: "/Applications/Parallels Desktop.app/Contents/MacOS/Parallels VM.app/Contents/MacOS/prl_vm_app",
				args: "/Applications/Parallels Desktop.app/Contents/MacOS/Parallels VM.app/Contents/MacOS/prl_vm_app --openvm /Users/me/Windows 11.pvm",
			},
			{
				pid: 1354,
				ppid: 999,
				executable: "/Applications/Docker.app/Contents/MacOS/com.docker.virtualization",
				args: "/Applications/Docker.app/Contents/MacOS/com.docker.virtualization --kernel k",
			},
		]);
	});

	it("uses the executable as the command line of a process that exited between the two listings", () => {
		expect(parseProcesses("  42  1 /usr/bin/true\n", "")).toEqual([
			{ pid: 42, ppid: 1, executable: "/usr/bin/true", args: "/usr/bin/true" },
		]);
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

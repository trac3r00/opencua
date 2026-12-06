import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { responsibleProcess } from "./macos-ffi/process-info.js";
import {
	type DetectedVm,
	type VmCliCapability,
	type VmHostWindow,
	type VmProcess,
	detectVirtualMachines,
	vmCliCapabilities,
} from "./vm.js";

const PS_TIMEOUT_MILLISECONDS = 2_000;

/**
 * The processes of two `ps` listings joined by pid: one of each executable's path, one of each whole command line. An
 * executable's path can hold spaces ("Parallels Desktop.app"), so it cannot be cut from the command line.
 */
export function parseProcesses(executables: string, commandLines: string): readonly VmProcess[] {
	const args = new Map<number, string>();
	for (const line of commandLines.split("\n")) {
		const found = /^\s*(\d+)\s+(.*)$/.exec(line);
		if (found?.[1] !== undefined && found[2] !== undefined) args.set(Number(found[1]), found[2]);
	}
	const processes: VmProcess[] = [];
	for (const line of executables.split("\n")) {
		const found = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
		if (found?.[1] === undefined || found[2] === undefined || found[3] === undefined) continue;
		const pid = Number(found[1]);
		processes.push({ pid, ppid: Number(found[2]), executable: found[3], args: args.get(pid) ?? found[3] });
	}
	return processes;
}

function ps(columns: string): string {
	return execFileSync("/bin/ps", ["-axo", columns], {
		encoding: "utf8",
		timeout: PS_TIMEOUT_MILLISECONDS,
		maxBuffer: 16 * 1024 * 1024,
	});
}

/**
 * The virtual machines running on this Mac, with which of `windows` show them: read from the process list alone, no VM
 * tool is asked or run. None when the process list cannot be read.
 */
export function readVirtualMachines(windows: readonly VmHostWindow[]): readonly DetectedVm[] {
	try {
		const processes = parseProcesses(ps("pid=,ppid=,comm="), ps("pid=,args=")).map((process) => {
			// Only a service needs asking: every other guest process is started by its tool.
			const owner = process.ppid === 1 ? responsibleProcess(process.pid) : undefined;
			return owner === undefined ? process : { ...process, responsiblePid: owner };
		});
		return detectVirtualMachines(processes, windows);
	} catch {
		return [];
	}
}

/** Where a CLI is: the first of its known install paths, else the first PATH directory, that holds it. Looks only. */
export function findCli(
	command: string,
	knownPaths: readonly string[],
	pathVariable: string | undefined = process.env["PATH"],
	exists: (path: string) => boolean = existsSync,
): string | undefined {
	const onPath = (pathVariable ?? "")
		.split(":")
		.filter((directory) => directory.length > 0)
		.map((directory) => join(directory, command));
	return [...knownPaths, ...onPath].find(exists);
}

/** What each VM tool's CLI allows and whether it is installed here; nothing is run. */
export function readVmCliCapabilities(): readonly VmCliCapability[] {
	return vmCliCapabilities((command, knownPaths) => findCli(command, knownPaths));
}

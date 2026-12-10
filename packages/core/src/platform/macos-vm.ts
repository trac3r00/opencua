import { existsSync } from "node:fs";
import { join } from "node:path";
import {
	listProcessIds,
	parentProcessId,
	processArguments,
	processExecutablePath,
	responsibleProcess,
} from "./macos-ffi/process-info.js";
import {
	type DetectedVm,
	type VmCliCapability,
	type VmHostWindow,
	type VmProcess,
	detectVirtualMachines,
	vmCliCapabilities,
	vmReadsArguments,
	vmReadsOwner,
} from "./vm.js";

/**
 * Every process with its executable's path, read from the kernel in this process: running `ps` took about 80 ms per
 * read and blocked the server's event loop for all of it. Only the processes detectVirtualMachines tells apart by their
 * command line or owner are asked for those.
 */
function readProcesses(): readonly VmProcess[] {
	const processes: VmProcess[] = [];
	for (const pid of listProcessIds()) {
		const executable = processExecutablePath(pid);
		if (executable === undefined) continue;
		const ppid = vmReadsOwner(executable) ? parentProcessId(pid) : undefined;
		// Only a service needs asking: every other guest process is started by its tool.
		const responsiblePid = ppid === 1 ? responsibleProcess(pid) : undefined;
		processes.push({
			pid,
			...(ppid === undefined ? {} : { ppid }),
			...(responsiblePid === undefined ? {} : { responsiblePid }),
			executable,
			args: (vmReadsArguments(executable) ? processArguments(pid) : undefined) ?? executable,
		});
	}
	return processes;
}

/**
 * The virtual machines running on this Mac, with which of `windows` show them: read from the process list alone, no VM
 * tool is asked or run. None when the process list cannot be read.
 */
export function readVirtualMachines(windows: readonly VmHostWindow[]): readonly DetectedVm[] {
	try {
		return detectVirtualMachines(readProcesses(), windows);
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

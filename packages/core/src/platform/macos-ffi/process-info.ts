import type { KoffiFunc } from "koffi";
import { koffi } from "./koffi.js";

/**
 * What the kernel says about the process at a pid. A pid alone names whichever process holds it now, so anything
 * that remembers a process across time (a worker claim, an owned surface, a window lease) keeps its start time too.
 * Both answers come from the kernel's own record of the process, not from memory the process can rewrite (its
 * arguments, which is what `ps -o comm=` prints).
 */
const PROC_PIDTBSDINFO = 3;
/** sizeof(struct proc_bsdinfo); pbi_start_tvsec and pbi_start_tvusec are its last two uint64 fields. */
const PROC_BSD_INFO_BYTES = 136;
/** pbi_ppid follows pbi_flags, pbi_status, pbi_xstatus and pbi_pid (four uint32 fields). */
const PROC_PARENT_PID_OFFSET = 16;
const PROC_START_SECONDS_OFFSET = 120;
const PROC_START_MICROSECONDS_OFFSET = 128;
/** PROC_PIDPATHINFO_MAXSIZE: four times MAXPATHLEN. */
const PATH_BUFFER_BYTES = 4096;

/** CTL_KERN, KERN_PROCARGS2: a process's argument count, executable path and arguments, as `ps -o args=` reads them. */
const CTL_KERN = 1;
const KERN_PROCARGS2 = 49;
/** The kernel's default kern.argmax: the most argument bytes one process can hold. */
const ARGUMENT_BUFFER_BYTES = 1024 * 1024;

type PidInfo = KoffiFunc<(pid: number, flavor: number, argument: number, buffer: Buffer, bufferSize: number) => number>;
type PidPath = KoffiFunc<(pid: number, buffer: Buffer, size: number) => number>;
type ListPids = KoffiFunc<(buffer: Buffer | null, bufferSize: number) => number>;
type Sysctl = KoffiFunc<
	(name: Buffer, nameLength: number, old: Buffer, oldLength: Buffer, value: null, valueLength: number) => number
>;

let pidInfo: PidInfo | undefined;
let pidPath: PidPath | undefined;
let listPids: ListPids | undefined;
let sysctl: Sysctl | undefined;
let argumentBuffer: Buffer | undefined;
let responsibleFor: KoffiFunc<(pid: number) => number> | undefined;

/** Each function is bound on its first use, so a platform without libproc can still load this module. */
function libSystem(): ReturnType<typeof koffi.load> {
	return koffi.load("/usr/lib/libSystem.B.dylib");
}

/**
 * When `pid` started, to the microsecond, as "<seconds>.<microseconds>" since the epoch; undefined when no process
 * holds the pid or the platform does not say. A later process that reuses the pid starts at another time. The value
 * is the same in every process that asks, whatever its time zone or locale.
 */
let processStartTimeForTesting: ((pid: number) => string | undefined) | undefined;

export function setProcessStartTimeForTesting(read: ((pid: number) => string | undefined) | undefined): void {
	processStartTimeForTesting = read;
}

export function processStartTime(pid: number): string | undefined {
	if (processStartTimeForTesting !== undefined) return processStartTimeForTesting(pid);
	const info = bsdInfo(pid);
	return info === undefined
		? undefined
		: `${info.readBigUInt64LE(PROC_START_SECONDS_OFFSET)}.${info.readBigUInt64LE(PROC_START_MICROSECONDS_OFFSET)}`;
}

/** The kernel's proc_bsdinfo of `pid`; undefined when no process holds the pid or the platform does not say. */
function bsdInfo(pid: number): Buffer | undefined {
	if (process.platform !== "darwin" || !Number.isSafeInteger(pid) || pid <= 0) return undefined;
	pidInfo ??= libSystem().func(
		"int proc_pidinfo(int pid, int flavor, uint64_t arg, void *buffer, int buffersize)",
	) as PidInfo;
	const info = Buffer.alloc(PROC_BSD_INFO_BYTES);
	return pidInfo(pid, PROC_PIDTBSDINFO, 0, info, PROC_BSD_INFO_BYTES) === PROC_BSD_INFO_BYTES ? info : undefined;
}

/** The pid of the process that started `pid` (1, launchd, for apps and services); undefined when it cannot say. */
export function parentProcessId(pid: number): number | undefined {
	return bsdInfo(pid)?.readUInt32LE(PROC_PARENT_PID_OFFSET);
}

/** Every pid on this Mac, read from the kernel in one call; none off macOS. */
export function listProcessIds(): readonly number[] {
	if (process.platform !== "darwin") return [];
	listPids ??= libSystem().func("int proc_listallpids(void *buffer, int buffersize)") as ListPids;
	// The count grows between asking and reading, so the buffer has room to spare and is read again when filled.
	for (let capacity = Math.max(listPids(null, 0), 0) + 256; ; capacity *= 2) {
		const buffer = Buffer.alloc(capacity * 4);
		const count = listPids(buffer, buffer.byteLength);
		if (count <= 0) return [];
		if (count < capacity) {
			return Array.from({ length: count }, (_, index) => buffer.readInt32LE(index * 4)).filter((pid) => pid > 0);
		}
	}
}

/**
 * A process's command line from its KERN_PROCARGS2 record (argc, the executable path, NUL padding, then argc
 * NUL-terminated arguments and the environment), joined by spaces as `ps -o args=` prints it. Undefined when the record
 * is cut short or names no argument.
 */
export function parseProcessArguments(record: Buffer): string | undefined {
	if (record.byteLength < 4) return undefined;
	const count = record.readInt32LE(0);
	const pathEnd = record.indexOf(0, 4);
	if (count <= 0 || pathEnd < 0) return undefined;
	let start = pathEnd;
	while (start < record.byteLength && record[start] === 0) start += 1;
	const parts: string[] = [];
	for (let index = 0; index < count; index += 1) {
		const end = record.indexOf(0, start);
		if (end < 0) return undefined;
		parts.push(record.subarray(start, end).toString("utf8"));
		start = end + 1;
	}
	return parts.join(" ");
}

/**
 * The command line `pid` was started with, read from the kernel (no `ps` is run); undefined when it cannot be read,
 * as for another user's process.
 */
export function processArguments(pid: number): string | undefined {
	if (process.platform !== "darwin" || !Number.isSafeInteger(pid) || pid <= 0) return undefined;
	sysctl ??= libSystem().func(
		"int sysctl(void *name, uint32_t namelen, void *oldp, void *oldlenp, void *newp, size_t newlen)",
	) as Sysctl;
	argumentBuffer ??= Buffer.alloc(ARGUMENT_BUFFER_BYTES);
	const name = Buffer.alloc(12);
	name.writeInt32LE(CTL_KERN, 0);
	name.writeInt32LE(KERN_PROCARGS2, 4);
	name.writeInt32LE(pid, 8);
	const length = Buffer.alloc(8);
	length.writeBigUInt64LE(BigInt(argumentBuffer.byteLength));
	if (sysctl(name, 3, argumentBuffer, length, null, 0) !== 0) return undefined;
	return parseProcessArguments(argumentBuffer.subarray(0, Number(length.readBigUInt64LE())));
}

/** The file `pid` is executing, as the kernel resolves it from the open executable; undefined when it cannot say. */
export function processExecutablePath(pid: number): string | undefined {
	if (process.platform !== "darwin" || !Number.isSafeInteger(pid) || pid <= 0) return undefined;
	pidPath ??= libSystem().func("int32_t proc_pidpath(int32_t pid, _Out_ uint8_t *buffer, uint32_t size)") as PidPath;
	const path = Buffer.alloc(PATH_BUFFER_BYTES);
	const length = pidPath(pid, path, path.byteLength);
	return length > 0 ? path.subarray(0, length).toString("utf8") : undefined;
}

/**
 * The process `pid` runs for, as the system attributes it: an XPC service's parent is launchd, while this names the
 * app that asked for it (read live: the virtualization service of Docker Desktop runs for com.docker.backend).
 * Undefined when the system names none, or the process itself.
 */
export function responsibleProcess(pid: number): number | undefined {
	if (process.platform !== "darwin" || !Number.isSafeInteger(pid) || pid <= 0) return undefined;
	try {
		responsibleFor ??= libSystem().func(
			"int32_t responsibility_get_pid_responsible_for_pid(int32_t pid)",
		) as KoffiFunc<(pid: number) => number>;
		const owner = responsibleFor(pid);
		return owner > 0 && owner !== pid ? owner : undefined;
	} catch {
		return undefined;
	}
}

import type { KoffiFunc } from "koffi";
import { koffi } from "./koffi.js";
import { listOnscreenWindows } from "./window-list.js";

/**
 * AppKit's Save and Open panels draw inside the app's window but run in a separate XPC service,
 * one per app, whose "responsible" process is that app. Keyboard events posted to the app never
 * reach the panel's fields, so input for an open panel has to be posted to its service.
 */
const SERVICE_NAME = "com.apple.appkit.xpc.openAndSavePanelService";
const MAX_PIDS = 8192;
const PATH_BUFFER_BYTES = 4096;

const libSystem = koffi.load("/usr/lib/libSystem.B.dylib");
const procListAllPids = libSystem.func(
	"int32_t proc_listallpids(_Out_ int32_t *buffer, int32_t bufferSize)",
) as KoffiFunc<(buffer: Int32Array, bufferSize: number) => number>;
const procPidPath = libSystem.func(
	"int32_t proc_pidpath(int32_t pid, _Out_ uint8_t *buffer, uint32_t size)",
) as KoffiFunc<(pid: number, buffer: Buffer, size: number) => number>;
const responsiblePid = libSystem.func("int32_t responsibility_get_pid_responsible_for_pid(int32_t pid)") as KoffiFunc<
	(pid: number) => number
>;

/** The file panel service working for `appPid`, or undefined when there is none. */
export function filePanelServicePid(appPid: number): number | undefined {
	const pids = new Int32Array(MAX_PIDS);
	const count = procListAllPids(pids, pids.byteLength);
	const path = Buffer.alloc(PATH_BUFFER_BYTES);
	for (let index = 0; index < Math.min(count, MAX_PIDS); index++) {
		const pid = pids[index];
		if (pid === undefined || pid <= 0) {
			continue;
		}
		if (isFilePanelService(pid, path) && responsiblePid(pid) === appPid) {
			return pid;
		}
	}
	return undefined;
}

function isFilePanelService(pid: number, path: Buffer): boolean {
	const length = procPidPath(pid, path, path.byteLength);
	return length > 0 && path.subarray(0, length).toString("utf8").includes(SERVICE_NAME);
}

/**
 * The app a UI service process draws for: an XPC service or app extension (the file panel service, a share sheet)
 * whose "responsible" process is that app. Undefined for any other process, an app among them.
 */
export function serviceClientPid(pid: number): number | undefined {
	const path = Buffer.alloc(PATH_BUFFER_BYTES);
	const length = procPidPath(pid, path, path.byteLength);
	if (length <= 0) {
		return undefined;
	}
	const executable = path.subarray(0, length).toString("utf8");
	if (!executable.includes(".xpc/") && !executable.includes(".appex/")) {
		return undefined;
	}
	const client = responsiblePid(pid);
	return client > 0 && client !== pid ? client : undefined;
}

/** The app whose Save and Open panels process `pid` draws, or undefined when `pid` is not a file panel service. */
export function filePanelServiceClient(pid: number): number | undefined {
	if (!isFilePanelService(pid, Buffer.alloc(PATH_BUFFER_BYTES))) {
		return undefined;
	}
	const client = responsiblePid(pid);
	return client > 0 ? client : undefined;
}

/** Window levels up to AppKit's modal panel level: a panel the service draws sits at one of these, never above. */
const MAX_PANEL_WINDOW_LAYER = 8;

/**
 * Where the panel service's on-screen window stands: `front` when it lies in front of every ordinary window of
 * `appPid` (the panel is that app's frontmost UI), `behind` when the app has a window in front of it, `none` when the
 * service shows no window (its panel is drawn inside the app's own window, or none is open).
 */
export function filePanelServiceWindowOrder(appPid: number, servicePid: number): "front" | "behind" | "none" {
	const windows = listOnscreenWindows() ?? [];
	const panel = windows.findIndex(
		(window) => window.ownerPid === servicePid && window.layer <= MAX_PANEL_WINDOW_LAYER,
	);
	if (panel === -1) {
		return "none";
	}
	const app = windows.findIndex((window) => window.ownerPid === appPid && window.layer === 0);
	return app === -1 || panel < app ? "front" : "behind";
}

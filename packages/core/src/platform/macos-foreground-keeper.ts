import { onInputTarget } from "../computer/input-scope.js";
import { ForegroundKeeper } from "./foreground-keeper.js";
import { frontProcessPid, setFrontProcessOfWindowNoWindows } from "./macos-ffi/skylight.js";
import { listWindows } from "./macos-ffi/window-list.js";
import { keyboardBusy } from "./macos-focus-keyboard.js";
import { hidPhysicalInputProbe } from "./macos-physical-intent.js";

const FAST_RESTORE_ATTEMPTS = 24;
const FAST_RESTORE_POLL_MILLISECONDS = 25;

/**
 * Only hand back through WindowServer, without raising windows. A LaunchServices reopen can activate a second
 * later, after the person has switched or started typing, with no way to check or cancel it at delivery.
 */
async function restorePersonApp(pid: number, unopposed: () => boolean, thief: number): Promise<boolean> {
	let windowId: number | undefined;
	// An app still finishing its launch takes the front again and again (Chrome held it 0.8 s against three slower
	// tries), so the front is handed back on every short poll until it stays.
	for (let attempt = 0; attempt < FAST_RESTORE_ATTEMPTS; attempt += 1) {
		const window = listWindows({ onScreenOnly: true })?.find(
			(candidate) =>
				candidate.ownerPid === pid &&
				candidate.layer === 0 &&
				(windowId === undefined || candidate.id === windowId),
		);
		if (window === undefined || !unopposed() || !setFrontProcessOfWindowNoWindows(window.id)) return false;
		windowId = window.id;
		await new Promise((resolve) => setTimeout(resolve, FAST_RESTORE_POLL_MILLISECONDS));
		const front = frontProcessPid();
		if (front === pid) return true;
		if (front !== thief) return false;
	}
	return false;
}

/** A keeper for the native host, told about every scoped input OpenCUA sends. */
export function startNativeForegroundKeeper(): ForegroundKeeper {
	const keeper = new ForegroundKeeper({
		frontmostPid: frontProcessPid,
		keyboardBusy,
		person: hidPhysicalInputProbe,
		restore: restorePersonApp,
		now: () => Date.now(),
	});
	onInputTarget((pid) => keeper.noteInput(pid));
	return keeper;
}

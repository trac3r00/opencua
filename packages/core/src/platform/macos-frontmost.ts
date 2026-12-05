import { frontProcessPid } from "./macos-ffi/skylight.js";
import { getRunningApplications } from "./macos-ffi/workspace.js";

/**
 * The app in front. The WindowServer's front process is asked first: it is one call where AppKit's answer takes a read
 * of every running app, and a launching app holds the front before AppKit reports any app active.
 */
export function frontmostPid(): number | undefined {
	return frontProcessPid() ?? getRunningApplications().find((application) => application.isActive)?.pid;
}

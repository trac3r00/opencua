import { onlineDisplayBounds } from "./macos-ffi/display-list.js";
import { listPowerAssertions } from "./macos-ffi/power-assertions.js";
import { DISPLAY_SLEEP_ASSERTION_NAME } from "./macos-ffi/power.js";
import { processExecutablePath } from "./macos-ffi/process-info.js";
import { spaceTypeFor, spacesForWindows } from "./macos-ffi/sls-spaces.js";
import { listWindows } from "./macos-ffi/window-list.js";
import { frontmostPid } from "./macos-frontmost.js";
import { type Watching, frontAppFullScreen, watchingFrom } from "./watching.js";

/** The WindowServer's type of a Space an app made by going full screen (a desktop is 0). */
const FULL_SCREEN_SPACE_TYPE = 4;

function onFullScreenSpace(windowId: number): boolean {
	return (spacesForWindows([windowId]).get(windowId) ?? []).some(
		(spaceId) => spaceTypeFor(spaceId) === FULL_SCREEN_SPACE_TYPE,
	);
}

/**
 * Whether this Mac shows a person watching without giving input (see watchingFrom), read from the power assertions,
 * the on-screen window list and the Spaces: no app is asked anything, no prompt is raised, nothing is changed.
 */
export function readWatching(): Watching | undefined {
	return watchingFrom({
		assertions: listPowerAssertions(),
		ownHoldName: DISPLAY_SLEEP_ASSERTION_NAME,
		executableOf: processExecutablePath,
		fullScreen: frontAppFullScreen(
			listWindows({ onScreenOnly: true }) ?? [],
			frontmostPid(),
			onlineDisplayBounds() ?? [],
			onFullScreenSpace,
		),
	});
}

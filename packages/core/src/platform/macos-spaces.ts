import { setTimeout as sleep } from "node:timers/promises";
import { whileUserAway } from "../computer/host-interaction-policy.js";
import type { InputDelivery } from "../types/index.js";
import { raiseWindowInApp } from "./macos-ffi/accessibility.js";
import { onlineDisplayIdentifiers } from "./macos-ffi/display-list.js";
import { managedDisplaySpaces, spacesForWindows } from "./macos-ffi/sls-spaces.js";
import { activateApplication } from "./macos-ffi/workspace.js";
import { type DisplaySpaces, type SpaceWindow, layoutSpaces } from "./spaces.js";
import { readUserPresence, userPresentWouldRaise } from "./user-presence.js";

/**
 * Every display's Spaces with the given windows on them, read from the WindowServer: nothing is changed. The windows
 * are ones listed with their Spaces (listTopLevelWindows withSpaces); one that names none is on none.
 */
export function readSpacesLayout(
	windows: readonly {
		readonly id: number;
		readonly ownerName: string;
		readonly space?: { readonly spaceIds: readonly number[] };
	}[],
): readonly DisplaySpaces[] {
	const placed: SpaceWindow[] = windows.map((window) => ({
		id: window.id,
		ownerName: window.ownerName,
		spaceIds: window.space?.spaceIds ?? [],
	}));
	return layoutSpaces(managedDisplaySpaces(), placed, onlineDisplayIdentifiers());
}

const SPACE_SWITCH_POLL_MILLISECONDS = 100;
/** The Space animation takes about 0.7 s; a switch not seen after this long did not happen. */
const SPACE_SWITCH_POLLS = 25;

function shownSpaces(): ReadonlySet<number> {
	return new Set(managedDisplaySpaces().map((display) => display.currentSpaceId));
}

function onShownSpace(windowId: number): boolean {
	const shown = shownSpaces();
	return (spacesForWindows([windowId]).get(windowId) ?? []).some((space) => shown.has(space));
}

/**
 * Switches the person's display to the Space `windowId` is on, the way macOS itself does it: the window's app is
 * brought forward and the window raised, and the display follows it there. That changes what the person looks at, so
 * background delivery does it only while they are away (read here, right before) and refuses otherwise with nothing
 * done; attended delivery always may. Answers whether the window's Space is shown afterwards. No private Space call is
 * used: macOS has no supported way to show a Space that holds no window.
 */
export async function showSpaceOfWindow(pid: number, windowId: number, delivery: InputDelivery): Promise<boolean> {
	if (onShownSpace(windowId)) {
		return true;
	}
	if (delivery !== "attended") {
		const presence = readUserPresence();
		if (presence.present) {
			throw userPresentWouldRaise("Switching to the window's Space", presence, "space");
		}
	}
	whileUserAway(() => {
		activateApplication(pid);
		raiseWindowInApp(pid, windowId);
	});
	for (let attempt = 0; attempt < SPACE_SWITCH_POLLS; attempt += 1) {
		await sleep(SPACE_SWITCH_POLL_MILLISECONDS);
		if (onShownSpace(windowId)) {
			return true;
		}
	}
	return false;
}

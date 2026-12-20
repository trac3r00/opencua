import { setTimeout as sleep } from "node:timers/promises";
import { whileUserAway } from "../computer/host-interaction-policy.js";
import type { InputDelivery } from "../types/index.js";
import { isAccessibilityWindow, raiseWindowInApp } from "./macos-ffi/accessibility.js";
import { onlineDisplayIdentifiers } from "./macos-ffi/display-list.js";
import { managedDisplaySpaces, spacesForWindows } from "./macos-ffi/sls-spaces.js";
import { activateApplication } from "./macos-ffi/workspace.js";
import { type DisplaySpaces, type SpaceWindow, layoutSpaces, spaceOfWindow } from "./spaces.js";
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

function targetOf(windowId: number) {
	const spaceIds = spacesForWindows([windowId]).get(windowId);
	if (!spaceIds?.length) return undefined;
	const layout = readSpacesLayout([{ id: windowId, ownerName: "", space: { spaceIds } }]);
	const place = spaceOfWindow(layout, windowId);
	if (!place || place.displayId === undefined || place.space.kind === "system") return undefined;
	// A sticky window may already be visible. Never switch on a partial or multiple membership.
	if (!place.space.current && spaceIds.some((id) => id !== place.space.id)) return undefined;
	const row = layout.find((display) => display.display === place.display);
	if (!row?.spaces.some((space) => space.current)) return undefined;
	return {
		display: place.display.toUpperCase(),
		displayId: place.displayId,
		spaceId: place.space.id,
		current: place.space.current,
	};
}

function requireSwitchAllowed(delivery: InputDelivery): void {
	if (delivery === "attended") return;
	const presence = readUserPresence();
	if (presence.present) throw userPresentWouldRaise("Switching to the window's Space", presence, "space");
}

// App activation competes for focus even across displays. Hold one lane through confirmation, not just the AX call.
let pendingSwitch = Promise.resolve();

/**
 * Switches the person's display to the Space `windowId` is on, the way macOS itself does it: the window's app is
 * brought forward and the window raised, and the display follows it there. That changes what the person looks at, so
 * background delivery does it only while they are away (read here, right before) and refuses otherwise with nothing
 * done; attended delivery always may. Answers whether the window's Space is shown afterwards. No private Space call is
 * used: macOS has no supported way to show a Space that holds no window.
 */
export async function showSpaceOfWindow(pid: number, windowId: number, delivery: InputDelivery): Promise<boolean> {
	if (![pid, windowId].every((id) => Number.isSafeInteger(id) && id > 0)) return false;
	const requested = targetOf(windowId);
	if (!requested) return false;

	// Pin the destination at submission. An id can move to another display or be reused while waiting.
	const targetState = () => {
		const live = targetOf(windowId);
		if (
			!live ||
			live.display !== requested.display ||
			live.displayId !== requested.displayId ||
			live.spaceId !== requested.spaceId
		) {
			return "stale";
		}
		return live.current ? "shown" : "hidden";
	};

	const result = pendingSwitch.then(async () => {
		if (!isAccessibilityWindow(pid, windowId)) return false;
		const state = targetState();
		if (state !== "hidden") return state === "shown";
		requireSwitchAllowed(delivery);
		if (!whileUserAway(() => activateApplication(pid))) return false;

		// Activation alone can change Spaces; avoid an unnecessary raise, especially if the person returned.
		if (!isAccessibilityWindow(pid, windowId)) return false;
		const afterActivation = targetState();
		if (afterActivation !== "hidden") return afterActivation === "shown";
		requireSwitchAllowed(delivery);
		if (!whileUserAway(() => raiseWindowInApp(pid, windowId))) return false;

		for (let attempt = 0; attempt < SPACE_SWITCH_POLLS; attempt += 1) {
			await sleep(SPACE_SWITCH_POLL_MILLISECONDS);
			const current = targetState();
			if (current !== "hidden") return current === "shown" && isAccessibilityWindow(pid, windowId);
		}
		return false;
	});
	pendingSwitch = result.then(
		() => undefined,
		() => undefined,
	);
	return result;
}

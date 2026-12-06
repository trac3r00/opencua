import type { DisplaySpaces, InputDelivery, TopLevelWindow, UserPresence } from "@opencua/core";
import { readSpacesLayout, readUserPresence, showSpaceOfWindow } from "@opencua/core";

/** What the session needs of Spaces; tests inject fakes so the real displays are neither read nor switched. */
export interface SpacesAccess {
	/** Every display's Spaces with these windows on them (windows listed with their Spaces). */
	readonly layout: (windows: readonly TopLevelWindow[]) => readonly DisplaySpaces[];
	/** Switches the person's display to the Space of a window; answers whether that Space is shown afterwards. */
	readonly show: (pid: number, windowId: number) => Promise<boolean>;
	readonly presence: () => UserPresence;
}

export function nativeSpacesAccess(delivery: InputDelivery): SpacesAccess {
	return {
		layout: readSpacesLayout,
		show: (pid, windowId) => showSpaceOfWindow(pid, windowId, delivery),
		presence: readUserPresence,
	};
}

/** The Spaces of every display for list_windows: the Space shown says so, the others leave the field out. */
export function spacesListing(layout: readonly DisplaySpaces[]): readonly Record<string, unknown>[] {
	return layout.map(({ display, displayId, spaces }) => ({
		...(displayId === undefined ? {} : { display_id: displayId }),
		display,
		spaces: spaces.map(({ index, name, kind, id, current, windows }) => ({
			index,
			name,
			kind,
			id,
			...(current ? { current } : {}),
			windows,
		})),
	}));
}

/**
 * What get_capabilities says of Spaces: how many each display has and which it shows, and what reaches a window on a
 * Space that is not shown. The limits are the ones the window read and input paths enforce (see OFF_SPACE_NOTE in
 * guarded-session.ts), stated as facts an agent can plan with.
 */
export function spacesCapability(layout: readonly DisplaySpaces[]): Record<string, unknown> {
	return {
		displays: layout.map(({ display, displayId, spaces }) => ({
			...(displayId === undefined ? { display } : { display_id: displayId }),
			spaces: spaces.length,
			current: spaces.find((space) => space.current)?.name ?? null,
		})),
		other_space: {
			list: true,
			read_and_press: "only while its app exposes the window to accessibility there (usually its focused window)",
			keys: "only while it is its app's focused window",
			pointer: false,
			switch: "attended delivery, or background while the person is away",
			how: "run_script apple.spaces().show(window_id); a Space that holds no window cannot be shown",
		},
	};
}

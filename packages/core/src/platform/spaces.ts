import { matchedDisplayIds, uniqueSpaceIds } from "./display-placement.js";
import type { ManagedDisplaySpaces } from "./macos-ffi/sls-spaces.js";

/** A desktop, a Space an app made by going full screen (one app, or two in Split View), or one the system keeps. */
export type SpaceKind = "desktop" | "fullscreen" | "system";

export interface SpaceEntry {
	/** Its place on its display's Spaces bar, from 1, as Mission Control lays them out left to right. */
	readonly index: number;
	readonly id: number;
	readonly kind: SpaceKind;
	/** What Mission Control calls it: "Desktop 3" (desktops are numbered across displays), or the full-screen app. */
	readonly name: string;
	readonly current: boolean;
	readonly windows: readonly number[];
}

export interface DisplaySpaces {
	/** The WindowServer's identifier of the display: a UUID, or "Main" when displays share their Spaces. */
	readonly display: string;
	/** The display's id as observations name it (display.id); absent when it could not be matched. */
	readonly displayId?: number;
	readonly spaces: readonly SpaceEntry[];
}

/** A window as far as its place among Spaces goes. A window on every Space names them all; one on none names none. */
export interface SpaceWindow {
	readonly id: number;
	readonly ownerName: string;
	readonly spaceIds: readonly number[];
}

const DESKTOP_SPACE_TYPE = 0;
const FULL_SCREEN_SPACE_TYPE = 4;

function kindOf(type: number): SpaceKind {
	return type === DESKTOP_SPACE_TYPE ? "desktop" : type === FULL_SCREEN_SPACE_TYPE ? "fullscreen" : "system";
}

/**
 * Every display's Spaces in the order Mission Control shows them, each with its windows. `displays` is what the
 * WindowServer lists (see managedDisplaySpaces); `displayIds` maps its display identifiers to display ids.
 */
export function layoutSpaces(
	displays: readonly ManagedDisplaySpaces[],
	windows: readonly SpaceWindow[],
	displayIds: ReadonlyMap<string, number>,
): readonly DisplaySpaces[] {
	let desktops = 0;
	const matched = matchedDisplayIds(displays, displayIds);
	const unique = uniqueSpaceIds(displays);
	return displays.map((display) => {
		const displayId = matched.get(display.displayIdentifier);
		return {
			display: display.displayIdentifier,
			...(displayId === undefined ? {} : { displayId }),
			spaces: display.spaces.map((space, position) => {
				const kind = kindOf(space.type);
				const unambiguous = unique.has(space.id);
				const onIt = unambiguous ? windows.filter((window) => window.spaceIds.includes(space.id)) : [];
				if (kind === "desktop") desktops += 1;
				const apps = [...new Set(onIt.map((window) => window.ownerName))];
				return {
					index: position + 1,
					id: space.id,
					kind,
					name:
						kind === "desktop"
							? `Desktop ${desktops}`
							: kind === "system"
								? "System"
								: apps.length === 0
									? "Full screen"
									: apps.join(" & "),
					current: unambiguous && space.id === display.currentSpaceId,
					windows: onIt.map((window) => window.id),
				};
			}),
		};
	});
}

/** Prefer a unique shown Space for a sticky window; never guess between multiple destinations. */
export function spaceOfWindow(
	layout: readonly DisplaySpaces[],
	windowId: number,
): (Pick<DisplaySpaces, "display" | "displayId"> & { readonly space: SpaceEntry }) | undefined {
	const holding = layout.flatMap((display) =>
		display.spaces
			.filter((space) => space.windows.includes(windowId))
			.map((space) => ({
				display: display.display,
				...(display.displayId === undefined ? {} : { displayId: display.displayId }),
				space,
			})),
	);
	if (holding.length <= 1) return holding[0];
	const shown = holding.filter((place) => place.space.current);
	return shown.length === 1 ? shown[0] : undefined;
}

import type { DisplayInventoryEntry } from "../accessibility/types.js";
import { maskedCaptureWindows } from "./capture-mask.js";
import { displayOverlaps } from "./display-placement.js";
import { focusedWindowIdForPid, windowMinimizedForPid, windowTitlesForPid } from "./macos-ffi/accessibility.js";
import { onlineDisplayBounds, onlineDisplayInfo } from "./macos-ffi/display-list.js";
import { filePanelServiceClient } from "./macos-ffi/file-panel-service.js";
import { screenCaptureAllowed } from "./macos-ffi/screenshot.js";
import { type ManagedDisplaySpaces, managedDisplaySpaces, spacesForWindows } from "./macos-ffi/sls-spaces.js";
import { listWindows } from "./macos-ffi/window-list.js";
import { applicationIsHidden, runningBundleId } from "./macos-ffi/workspace.js";
import { frontmostPid } from "./macos-frontmost.js";
import { openWindowsForTargeting } from "./macos-open-windows.js";
import {
	type DrawnWindow,
	type ScreenStack,
	type StackingBounds,
	type WindowStacking,
	stackWindows,
} from "./window-stacking.js";

/**
 * Every window drawn now, front to back, with the app in front, in one read of the WindowServer (see raisedOverPerson).
 * A window of a Save or Open panel's service counts as its app's. Undefined when the listing cannot be read.
 */
export function readScreenStack(): ScreenStack | undefined {
	const drawn = listWindows({ onScreenOnly: true });
	if (drawn === undefined) {
		return undefined;
	}
	const apps = new Map<number, number>();
	const appOf = (ownerPid: number): number => {
		let app = apps.get(ownerPid);
		if (app === undefined) {
			app = filePanelServiceClient(ownerPid) ?? ownerPid;
			apps.set(ownerPid, app);
		}
		return app;
	};
	return { frontPid: frontmostPid(), windows: drawn.map((window) => ({ ...window, appPid: appOf(window.ownerPid) })) };
}

export interface TopLevelWindow {
	readonly id: number;
	readonly ownerPid: number;
	readonly ownerName: string;
	readonly title: string;
	readonly bounds: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
	/** Where the window lives among Spaces; absent when the WindowServer places it on none (unknown or on every Space). */
	readonly space?: WindowSpace;
	/** Its Space was not asked for (see TopLevelWindowOptions.about), so a missing `space` says nothing. */
	readonly spaceNotAsked?: true;
	/** A browser's private (incognito) window; set only for apps listed in privacyFor. */
	readonly private?: true;
	/** A password manager's or authentication prompt's window: there, but every capture masks it. Not said with `about`. */
	readonly masked?: true;
	/** Its app is hidden (the person hid it): drawn on no display, though its Space may be the one shown. */
	readonly hidden?: true;
	readonly minimized?: true;
	/** Its place among the app windows drawn now; absent for a window not drawn (another Space, minimized, hidden). */
	readonly stacking?: WindowStacking;
	/** The display holding most of the window, and its backing scale; set only where more than one display is online. */
	readonly displayId?: number;
	readonly scaleFactor?: number;
	/** The window its app reports as focused over accessibility; set only for apps listed in focusFor. */
	readonly focused?: true;
}

/** Mark the windows whose captures are masked, so a listing says they are there. */
export function markMaskedWindows(
	windows: readonly TopLevelWindow[],
	bundleIdOf: (pid: number) => string | undefined,
): readonly TopLevelWindow[] {
	const masked = new Set(maskedCaptureWindows(windows, bundleIdOf));
	return windows.map((window) => (masked.has(window) ? { ...window, masked: true } : window));
}

/** Mark the windows of the apps the person hid, asking each app once. */
export function markHiddenAppWindows(
	windows: readonly TopLevelWindow[],
	isHidden: (pid: number) => boolean,
): readonly TopLevelWindow[] {
	const answers = new Map<number, boolean>();
	return windows.map((window) => {
		let hidden = answers.get(window.ownerPid);
		if (hidden === undefined) {
			hidden = isHidden(window.ownerPid);
			answers.set(window.ownerPid, hidden);
		}
		return hidden ? { ...window, hidden: true } : window;
	});
}

/**
 * Browsers name a private window only in the title they give accessibility ("Page - Brave (Private)", "(Incognito)",
 * "InPrivate", "Private Browsing"); the WindowServer title is the page title alone.
 */
export function isPrivateBrowserTitle(title: string): boolean {
	return /(\((private|incognito)\)|inprivate|private browsing)\s*$/i.test(title.trim());
}

/** Mark the private windows of the apps asked, asking each app's accessibility titles once. */
export function markPrivateWindows(
	windows: readonly TopLevelWindow[],
	privacyFor: readonly number[],
	titlesOfApp: (pid: number) => ReadonlyMap<number, string>,
): readonly TopLevelWindow[] {
	const wanted = new Set(privacyFor);
	const answers = new Map<number, ReadonlyMap<number, string>>();
	return windows.map((window) => {
		if (!wanted.has(window.ownerPid)) {
			return window;
		}
		let titles = answers.get(window.ownerPid);
		if (titles === undefined) {
			try {
				titles = titlesOfApp(window.ownerPid);
			} catch {
				titles = new Map();
			}
			answers.set(window.ownerPid, titles);
		}
		return isPrivateBrowserTitle(titles.get(window.id) ?? window.title) ? { ...window, private: true } : window;
	});
}

export interface WindowSpace {
	readonly spaceIds: readonly number[];
	/** On the Space its display shows now; false means it is parked on another Space. */
	readonly current: boolean;
	/** The display that owns the Space, by the WindowServer's display identifier. */
	readonly display?: string;
}

export interface TopLevelWindowOptions {
	/** Include windows on other Spaces when the caller is using background delivery. */
	readonly includeOffscreen?: boolean;
	/**
	 * Apps (by pid, or "all") whose untitled windows get their titles from the apps themselves over
	 * accessibility. The WindowServer hides every window title from a process without Screen Recording,
	 * while each app still names its own windows. It costs one accessibility request per app asked, so a
	 * caller that only compares window ids leaves it out. With Screen Recording the apps are not asked: the
	 * WindowServer's titles are then complete.
	 */
	readonly titlesFor?: "all" | readonly number[];
	/** Say which Space and display each window is on, whether that Space is the one shown now, and whether its app is hidden. */
	readonly withSpaces?: boolean;
	/** False leaves out whether each app is hidden, which costs a request per app that draws no window. */
	readonly withHidden?: boolean;
	/**
	 * Ask for the Spaces and hidden state only of app `pid`'s windows (a panel service's for it too) and of windows newer
	 * than `afterId`: each costs a request, and an action on the app changes no other. The rest say `spaceNotAsked`. One
	 * drawn window is asked about besides, so a listing that names no Space still means the WindowServer named none.
	 * It goes with `withSpaces`: without that neither is asked for any window, so this narrows nothing, and no window
	 * says `spaceNotAsked`.
	 * With or without it, no window says `masked`: that costs a bundle id lookup per app, before and after every action, and the listings
	 * around an action only compare windows. A capture decides on its own what it masks, never from a listing.
	 */
	readonly about?: { readonly pid: number; readonly afterId?: number };
	/** Apps (by pid) whose private browser windows are marked; one accessibility request per app. */
	readonly privacyFor?: readonly number[];
	/**
	 * Say where each drawn window stands front to back, what covers it (windows above the app layer included), how much of
	 * it is on a display and uncovered, and which is the frontmost app's front window.
	 */
	readonly withStacking?: boolean;
	/**
	 * Only this app's windows. Titles, privacy, Spaces and hidden state are then asked for its windows alone (each costs
	 * a request per window or per app), while stacking still counts every window of the listing.
	 */
	readonly ownerPid?: number;
	/** Say which display each window is mostly on, and its scale factor, where more than one display is online. */
	readonly withDisplays?: boolean;
	/** Apps (by pid) whose focused window is marked; one accessibility request per app. */
	readonly focusFor?: readonly number[];
}

/** A source of on-screen top-level windows, front to back as the WindowServer stacks them, as the MCP session consumes it. */
export type WindowProbe = (options?: TopLevelWindowOptions) => Promise<readonly TopLevelWindow[]>;

/** On-screen top-level windows, for detecting side effects an action caused outside the observed window. */
export async function listTopLevelWindows(options: TopLevelWindowOptions = {}): Promise<readonly TopLevelWindow[]> {
	const windows = await openWindowsForTargeting(undefined, { includeOffscreen: options.includeOffscreen === true });
	const drawnFrontToBack = options.withStacking === true ? (listWindows({ onScreenOnly: true }) ?? []) : [];
	const summaries: TopLevelWindow[] = [];
	for (const window of windows) {
		const ownerPid = window.owner?.processId;
		if (ownerPid === undefined) {
			continue;
		}
		summaries.push({
			id: window.id,
			ownerPid,
			ownerName: window.owner?.name ?? "",
			title: window.title ?? "",
			...(window.onScreen === false &&
			options.ownerPid === ownerPid &&
			options.focusFor?.includes(ownerPid) &&
			windowMinimizedForPid(ownerPid, window.id) === true
				? { minimized: true as const }
				: {}),
			bounds: {
				x: Math.round(window.bounds.x),
				y: Math.round(window.bounds.y),
				width: Math.round(window.bounds.width),
				height: Math.round(window.bounds.height),
			},
		});
	}
	const wanted =
		options.ownerPid === undefined ? summaries : summaries.filter((window) => window.ownerPid === options.ownerPid);
	// With Screen Recording the WindowServer already names every window that has a title (measured: asking 26 apps about
	// 90 untitled windows found none), and asking them cost up to 1.6 s, so the apps are asked only without it.
	const filled =
		options.titlesFor === undefined || screenCaptureAllowed()
			? wanted
			: fillWindowTitles(wanted, options.titlesFor, windowTitlesForPid);
	const marked =
		options.privacyFor === undefined ? filled : markPrivateWindows(filled, options.privacyFor, windowTitlesForPid);
	const titled = options.about === undefined ? markMaskedWindows(marked, runningBundleId) : marked;
	const appsDrawingWindows = new Set(
		windows.flatMap((window) => (window.onScreen === true ? [window.owner?.processId] : [])),
	);
	const { about } = options;
	const drawnWindow = windows.find((window) => window.onScreen === true)?.id;
	const asked =
		about === undefined
			? titled
			: titled.filter(
					(window) =>
						window.id === drawnWindow ||
						window.ownerPid === about.pid ||
						(about.afterId !== undefined && window.id > about.afterId) ||
						filePanelServiceClient(window.ownerPid) === about.pid,
				);
	const askedIds = new Set(asked.map((window) => window.id));
	const askedApps = new Set(asked.map((window) => window.ownerPid));
	const placed =
		options.withSpaces === true
			? markHiddenAppWindows(
					placeOnSpaces(titled, spacesForWindows(asked.map((window) => window.id)), managedDisplaySpaces()),
					(pid) =>
						options.withHidden !== false &&
						askedApps.has(pid) &&
						!appsDrawingWindows.has(pid) &&
						applicationIsHidden(pid),
				)
			: titled;
	const told =
		options.withSpaces === true && asked.length < titled.length
			? placed.map((window) => (askedIds.has(window.id) ? window : { ...window, spaceNotAsked: true as const }))
			: placed;
	const displayed = options.withDisplays === true ? placeOnDisplays(told, onlineDisplayInfo()) : told;
	const focused =
		options.focusFor === undefined
			? displayed
			: markFocusedWindows(displayed, options.focusFor, focusedWindowIdForPid);
	return options.withStacking === true
		? markStacking(
				focused,
				drawnFrontToBack,
				frontmostPid(),
				onlineDisplayBounds() ?? [],
				new Set(summaries.map((window) => window.id)),
			)
		: focused;
}

/**
 * Give each listed window that is drawn its stacking. Order and covers come from `drawnFrontToBack`, the on-screen
 * listing with every layer: only that listing is in drawing order (the all-windows one a caller with off-Space windows
 * reads is not), and only it holds the menu bar, Dock and floating panels that cover app windows. `listed` names every
 * window of the listing when `windows` is a part of it: a window's z and covers do not depend on which part was asked.
 */
export function markStacking(
	windows: readonly TopLevelWindow[],
	drawnFrontToBack: readonly DrawnWindow[],
	frontmostPid: number | undefined,
	displays: readonly StackingBounds[],
	listed: ReadonlySet<number> = new Set(windows.map((window) => window.id)),
): readonly TopLevelWindow[] {
	const stacking = stackWindows(drawnFrontToBack, listed, frontmostPid, displays);
	return windows.map((window) => {
		const place = stacking.get(window.id);
		return place === undefined ? window : { ...window, stacking: place };
	});
}

/**
 * Give each window the display holding most of it. With one display the answer is the same for every window, so
 * nothing is added; a window on no known display is left as it was.
 */
export function placeOnDisplays(
	windows: readonly TopLevelWindow[],
	displays: readonly DisplayInventoryEntry[] | undefined,
): readonly TopLevelWindow[] {
	if (displays === undefined || displays.length < 2) {
		return windows;
	}
	return windows.map((window) => {
		const display = displayOverlaps(window.bounds, displays)[0]?.display;
		return display === undefined ? window : { ...window, displayId: display.id, scaleFactor: display.scaleFactor };
	});
}

/** Mark the window each of the apps asked has focused, asking each once; an app that cannot answer marks nothing. */
export function markFocusedWindows(
	windows: readonly TopLevelWindow[],
	focusFor: readonly number[],
	focusedWindowOf: (pid: number) => number | undefined,
): readonly TopLevelWindow[] {
	const focused = new Map<number, number | undefined>();
	for (const pid of new Set(focusFor)) {
		try {
			focused.set(pid, focusedWindowOf(pid));
		} catch {
			focused.set(pid, undefined);
		}
	}
	return windows.map((window) => (focused.get(window.ownerPid) === window.id ? { ...window, focused: true } : window));
}

/** Give each window its Spaces, their display, and whether one of them is the Space its display shows now. */
export function placeOnSpaces(
	windows: readonly TopLevelWindow[],
	spacesByWindow: ReadonlyMap<number, readonly number[]>,
	displays: readonly ManagedDisplaySpaces[],
): readonly TopLevelWindow[] {
	const displayOfSpace = new Map<number, string>();
	const shown = new Set<number>();
	for (const display of displays) {
		shown.add(display.currentSpaceId);
		for (const space of display.spaces) displayOfSpace.set(space.id, display.displayIdentifier);
	}
	return windows.map((window) => {
		const spaceIds = spacesByWindow.get(window.id);
		if (spaceIds === undefined || spaceIds.length === 0) return window;
		const display = spaceIds.map((id) => displayOfSpace.get(id)).find((name) => name !== undefined);
		return {
			...window,
			space: {
				spaceIds,
				current: spaceIds.some((id) => shown.has(id)),
				...(display === undefined ? {} : { display }),
			},
		};
	});
}

/**
 * Give each untitled window of the apps asked for the title its app reports for it. Each app is asked
 * at most once; an app that cannot answer leaves its windows as they were.
 */
export function fillWindowTitles(
	windows: readonly TopLevelWindow[],
	titlesFor: "all" | readonly number[],
	titlesOfApp: (pid: number) => ReadonlyMap<number, string>,
): readonly TopLevelWindow[] {
	const wanted = titlesFor === "all" ? undefined : new Set(titlesFor);
	const answers = new Map<number, ReadonlyMap<number, string>>();
	return windows.map((window) => {
		if (window.title !== "" || (wanted !== undefined && !wanted.has(window.ownerPid))) {
			return window;
		}
		let titles = answers.get(window.ownerPid);
		if (titles === undefined) {
			try {
				titles = titlesOfApp(window.ownerPid);
			} catch {
				titles = new Map();
			}
			answers.set(window.ownerPid, titles);
		}
		const title = titles.get(window.id);
		return title === undefined || title === "" ? window : { ...window, title };
	});
}

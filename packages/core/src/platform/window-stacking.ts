export interface StackingBounds {
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
}

/** A window as the on-screen WindowServer listing gives it, in that listing's front-to-back order. */
export interface DrawnWindow {
	readonly id: number;
	readonly ownerPid: number;
	readonly ownerName: string;
	readonly layer: number;
	/** 0 is fully transparent; absent when the listing did not say. */
	readonly alpha?: number;
	readonly bounds: StackingBounds;
}

/** A window in front that covers part of another, named so a caller can tell whose it is without listing it. */
export interface Occluder {
	readonly id: number;
	readonly app: string;
	/** Present only for a cover absent from the full target inventory, before any app filter. */
	readonly unlistedOwnerPid?: number;
}

export interface WindowStacking {
	/** 0 is the frontmost listed window; each listed window behind it counts up. */
	readonly z: number;
	/** Windows in front that cover part of it on a display, front first, the menu bar and floating panels included. */
	readonly occludedBy: readonly Occluder[];
	/** Share of the window's area that is on a display and that no window in front covers, 0..1 to two decimals. */
	readonly visibleFraction: number;
	/** The front window of the frontmost app; at most one window carries it. */
	readonly frontmost?: true;
}

interface Box {
	readonly left: number;
	readonly top: number;
	readonly right: number;
	readonly bottom: number;
}

/** The pointer itself is a WindowServer window at the cursor level (kCGCursorWindowLevel); it is not a window. */
const CURSOR_LAYER = 2147483630;
/**
 * The Dock's level (kCGDockWindowLevel). The Dock hosts its bar in a window spanning a whole display and draws only the
 * bar, which the listing does not locate, so that host covers nothing. A display-spanning window at any other level,
 * as the lock screen, covers what it spans.
 */
export const DOCK_LAYER = 20;
/**
 * OpenCUA's own overlays (the cursor overlay with its window markers, the buddy HUD) are click-through drawings over
 * the person's windows, not windows that hide them. Matched by process name so another session's overlay counts too.
 */
const OWN_OVERLAY_OWNERS: ReadonlySet<string> = new Set(["cursor-overlay", "buddy-hud"]);

/**
 * Where each listed window stands in the stack, given every on-screen window front to back as the WindowServer lists
 * them: which windows in front cover part of it on a display, and how much of it is on a display and uncovered.
 *
 * Listed windows (the answer's) take a z and cover what is behind them. An unlisted window above the app layer (menu
 * bar, status items, floating panels, other apps' always-on-top windows, the lock screen) covers without taking a z,
 * unless it is fully transparent, is the pointer, or is the Dock's display-spanning host. Unlisted windows at or below
 * the app layer cover nothing.
 * `displays` empty means the layout is unknown, and then nothing counts as off screen.
 */
export function stackWindows(
	drawnFrontToBack: readonly DrawnWindow[],
	listed: ReadonlySet<number>,
	frontmostPid: number | undefined,
	displays: readonly StackingBounds[],
): ReadonlyMap<number, WindowStacking> {
	const stacking = new Map<number, WindowStacking>();
	const displayBoxes = displays.map(boxOf);
	const covering: { readonly occluder: Occluder; readonly box: Box }[] = [];
	let frontmostTaken = false;
	for (const window of drawnFrontToBack) {
		if (OWN_OVERLAY_OWNERS.has(window.ownerName)) continue;
		const box = boxOf(window.bounds);
		const occluder = { id: window.id, app: window.ownerName };
		if (!listed.has(window.id)) {
			if (coversAsUnlisted(window, box, displayBoxes)) {
				covering.push({ occluder: { ...occluder, unlistedOwnerPid: window.ownerPid }, box });
			}
			continue;
		}
		const onScreen = displayBoxes.length === 0 ? [box] : clipAll([box], displayBoxes);
		const occludedBy: Occluder[] = [];
		const covered: Box[] = [];
		for (const front of covering) {
			const pieces = clipAll(onScreen, [front.box]);
			if (pieces.length > 0) {
				occludedBy.push(front.occluder);
				covered.push(...pieces);
			}
		}
		const area = areaOf(box);
		const frontmost: boolean = !frontmostTaken && window.ownerPid === frontmostPid;
		frontmostTaken ||= frontmost;
		stacking.set(window.id, {
			z: stacking.size,
			occludedBy,
			visibleFraction: area === 0 ? 0 : Math.round(((unionArea(onScreen) - unionArea(covered)) / area) * 100) / 100,
			...(frontmost ? { frontmost: true } : {}),
		});
		covering.push({ occluder, box });
	}
	return stacking;
}

/** A drawn window with its title and the app it belongs to: its owner, or the app a helper process draws it for. */
export interface StackedWindow extends DrawnWindow {
	readonly title: string;
	/** A Save or Open panel's service process draws the panel for the app that asked for it. */
	readonly appPid: number;
}

/** One read of the screen: every drawn window front to back, and the app in front. */
export interface ScreenStack {
	readonly frontPid: number | undefined;
	readonly windows: readonly StackedWindow[];
}

/** A window an action left over what the person could see of their own windows. */
export interface RaisedWindow {
	readonly id: number;
	/** The app it belongs to (see StackedWindow.appPid). */
	readonly pid: number;
	readonly app: string;
	readonly title: string;
	/** The apps whose windows it newly hides part of, front first. */
	readonly over: readonly string[];
}

function hides(window: DrawnWindow): boolean {
	return !OWN_OVERLAY_OWNERS.has(window.ownerName) && window.layer !== CURSOR_LAYER && window.alpha !== 0;
}

function sameBounds(a: StackingBounds, b: StackingBounds): boolean {
	return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

/**
 * The windows of the `driven` apps (the app an action drove, and any app it handed documents to) that hide, after the
 * action, part of another app's window the person could see before it: a document that opened under their front
 * window but over the window beside it, a window that came up over the one they type in, a window the action moved
 * onto theirs. An app behind the person's orders what it opens just under their front window, over everything else, so
 * their front window alone does not tell. What a driven window, or any other, already hid before the action is not
 * counted, nor a window of theirs they moved meanwhile. OpenCUA's own overlays, the pointer and fully transparent
 * windows hide nothing. Nothing is named when the driven app was the person's own front app: its windows are theirs.
 */
export function raisedOverPerson(
	before: ScreenStack,
	after: ScreenStack,
	driven: ReadonlySet<number>,
): readonly RaisedWindow[] {
	if (before.frontPid !== undefined && driven.has(before.frontPid)) {
		return [];
	}
	const seen = new Map<number, { readonly bounds: StackingBounds; readonly visible: readonly Box[] }>();
	const inFront: Box[] = [];
	for (const window of before.windows) {
		if (!hides(window)) continue;
		const box = boxOf(window.bounds);
		if (window.layer === 0 && !driven.has(window.appPid)) {
			seen.set(window.id, { bounds: window.bounds, visible: inFront.reduce(subtract, [box]) });
		}
		// Above the app layer only the driven apps' windows count as hiding (a sheet, a menu): the Dock's host window
		// spans a whole display and draws only its bar.
		if (window.layer === 0 || driven.has(window.appPid)) inFront.push(box);
	}
	const raised: RaisedWindow[] = [];
	after.windows.forEach((window, index) => {
		if (!driven.has(window.appPid) || !hides(window)) return;
		const box = boxOf(window.bounds);
		const over: string[] = [];
		for (const behind of after.windows.slice(index + 1)) {
			const person = seen.get(behind.id);
			if (person === undefined || !sameBounds(person.bounds, behind.bounds) || over.includes(behind.ownerName)) {
				continue;
			}
			if (clipAll(person.visible, [box]).length > 0) over.push(behind.ownerName);
		}
		if (over.length > 0) {
			raised.push({ id: window.id, pid: window.appPid, app: window.ownerName, title: window.title, over });
		}
	});
	return raised;
}

/**
 * Whether the windows of the `driven` apps are the same in both reads: the same windows with the same frames, each
 * behind the same number of other apps' windows. A read that differs from the one before it is of windows still
 * opening, closing or being ordered.
 */
export function appWindowsSettled(first: ScreenStack, second: ScreenStack, driven: ReadonlySet<number>): boolean {
	const place = (stack: ScreenStack): string => {
		let others = 0;
		const places: string[] = [];
		for (const window of stack.windows) {
			if (!driven.has(window.appPid)) {
				if (window.layer === 0) others += 1;
				continue;
			}
			const { x, y, width, height } = window.bounds;
			places.push(`${window.id}:${x},${y},${width},${height}@${others}`);
		}
		return places.join(" ");
	};
	return place(first) === place(second);
}

/** What is left of `boxes` once `cut` is taken out of each: up to four strips around the part `cut` covers. */
function subtract(boxes: readonly Box[], cut: Box): Box[] {
	return boxes.flatMap((box) => {
		const common = intersection(box, cut);
		if (common === undefined) return [box];
		return [
			{ left: box.left, top: box.top, right: box.right, bottom: common.top },
			{ left: box.left, top: common.bottom, right: box.right, bottom: box.bottom },
			{ left: box.left, top: common.top, right: common.left, bottom: common.bottom },
			{ left: common.right, top: common.top, right: box.right, bottom: common.bottom },
		].filter((strip) => strip.left < strip.right && strip.top < strip.bottom);
	});
}

function coversAsUnlisted(window: DrawnWindow, box: Box, displays: readonly Box[]): boolean {
	return (
		window.layer > 0 &&
		window.layer !== CURSOR_LAYER &&
		window.alpha !== 0 &&
		!(window.layer === DOCK_LAYER && displays.some((display) => contains(box, display)))
	);
}

function contains(outer: Box, inner: Box): boolean {
	return (
		outer.left <= inner.left && outer.top <= inner.top && outer.right >= inner.right && outer.bottom >= inner.bottom
	);
}

/** Every non-empty intersection of a box in `boxes` with a box in `clips`. */
function clipAll(boxes: readonly Box[], clips: readonly Box[]): Box[] {
	return boxes.flatMap((box) => clips.flatMap((clip) => intersection(box, clip) ?? []));
}

function boxOf(bounds: StackingBounds): Box {
	return { left: bounds.x, top: bounds.y, right: bounds.x + bounds.width, bottom: bounds.y + bounds.height };
}

function areaOf(box: Box): number {
	return Math.max(0, box.right - box.left) * Math.max(0, box.bottom - box.top);
}

function intersection(a: Box, b: Box): Box | undefined {
	const box = {
		left: Math.max(a.left, b.left),
		top: Math.max(a.top, b.top),
		right: Math.min(a.right, b.right),
		bottom: Math.min(a.bottom, b.bottom),
	};
	return box.left < box.right && box.top < box.bottom ? box : undefined;
}

/**
 * Exact area of a union of boxes: cut the plane into vertical strips at every box edge, and in each strip add the
 * length of the merged vertical spans of the boxes that cross it, so an area two boxes share counts once.
 */
function unionArea(boxes: readonly Box[]): number {
	const edges = [...new Set(boxes.flatMap((box) => [box.left, box.right]))].sort((a, b) => a - b);
	let area = 0;
	let left: number | undefined;
	for (const right of edges) {
		if (left === undefined) {
			left = right;
			continue;
		}
		const stripLeft = left;
		left = right;
		const spans = boxes
			.filter((box) => box.left <= stripLeft && box.right >= right)
			.map((box) => [box.top, box.bottom] as const)
			.sort((a, b) => a[0] - b[0]);
		let covered = 0;
		let reach = Number.NEGATIVE_INFINITY;
		for (const [top, bottom] of spans) {
			const from = Math.max(top, reach);
			if (bottom > from) {
				covered += bottom - from;
				reach = bottom;
			}
		}
		area += (right - stripLeft) * covered;
	}
	return area;
}

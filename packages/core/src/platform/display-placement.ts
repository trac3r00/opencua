import type { DisplayInventoryEntry } from "../accessibility/types.js";
import type { ManagedDisplaySpaces } from "./macos-ffi/sls-spaces.js";

/** A display a window overlaps, with the overlap in square points. */
export interface DisplayOverlap {
	readonly display: DisplayInventoryEntry;
	readonly area: number;
}

/** A runner-up display within this share of the largest overlap holds about as much of the window. */
const AMBIGUOUS_OVERLAP_SHARE = 0.1;

/** The displays a window overlaps in global points, the one holding most of it first. */
export function displayOverlaps(
	window: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
	displays: readonly DisplayInventoryEntry[] | undefined,
): readonly DisplayOverlap[] {
	if (displays === undefined) {
		return [];
	}
	return displays
		.map((display) => {
			const width = Math.min(window.x + window.width, display.x + display.width) - Math.max(window.x, display.x);
			const height = Math.min(window.y + window.height, display.y + display.height) - Math.max(window.y, display.y);
			return { display, area: Math.max(0, width) * Math.max(0, height) };
		})
		.filter(({ area }) => area > 0)
		.sort((left, right) => right.area - left.area);
}

/** Whether the window straddles its top two displays about evenly, so neither clearly owns it. */
export function overlapIsAmbiguous(overlaps: readonly DisplayOverlap[]): boolean {
	const [first, second] = overlaps;
	return (
		first !== undefined && second !== undefined && first.area - second.area <= first.area * AMBIGUOUS_OVERLAP_SHARE
	);
}

/** Only one-to-one matches are safe across separately sampled CG and WindowServer inventories. */
export function matchedDisplayIds(
	managed: readonly ManagedDisplaySpaces[],
	identifiers: Iterable<readonly [string, number]>,
): ReadonlyMap<string, number> {
	const online = Array.from(identifiers, ([name, id]) => ({ name: name.toUpperCase(), id }));
	const names = managed.map((row) => row.displayIdentifier.toUpperCase());
	const matches = new Map<string, number>();
	for (const row of managed) {
		const name = row.displayIdentifier.toUpperCase();
		if (!name || names.indexOf(name) !== names.lastIndexOf(name)) continue;
		if (name === "MAIN" && managed.length !== 1) continue;
		const candidates = online.filter((entry) => entry.name === name);
		const id = candidates[0]?.id;
		if (id === undefined || candidates.some((entry) => entry.id !== id)) continue;
		if (online.some((entry) => entry.id === id && entry.name !== name && names.includes(entry.name))) continue;
		matches.set(row.displayIdentifier, id);
	}
	return matches;
}

/** Window membership names only a Space id, so a duplicated id cannot be attributed to either display. */
export function uniqueSpaceIds(managed: readonly ManagedDisplaySpaces[]): ReadonlySet<number> {
	const counts = new Map<number, number>();
	for (const row of managed) {
		for (const { id } of row.spaces) counts.set(id, (counts.get(id) ?? 0) + 1);
	}
	const unique = new Set<number>();
	for (const [id, count] of counts) {
		if (count === 1 && Number.isSafeInteger(id) && id > 0) unique.add(id);
	}
	return unique;
}

/**
 * The Space each display shows now, by display id. The WindowServer names displays by UUID; with "Displays have
 * separate Spaces" off it lists a single "Main" entry. A single UUID can just be a partial snapshot.
 */
export function activeSpacesByDisplay(
	displayIds: readonly number[],
	uuidOf: (displayId: number) => string | undefined,
	managed: readonly ManagedDisplaySpaces[],
): ReadonlyMap<number, number> {
	const identifiers: [string, number][] = [];
	for (const id of displayIds) {
		const uuid = uuidOf(id);
		if (uuid !== undefined) identifiers.push([uuid, id]);
	}
	const matched = matchedDisplayIds(managed, identifiers);
	const unique = uniqueSpaceIds(managed);
	const active = new Map<number, number>();
	for (const { displayIdentifier, currentSpaceId, spaces } of managed) {
		if (!unique.has(currentSpaceId) || !spaces.some((space) => space.id === currentSpaceId)) continue;
		if (managed.length === 1 && displayIdentifier.toUpperCase() === "MAIN") {
			for (const id of displayIds) active.set(id, currentSpaceId);
		} else {
			const id = matched.get(displayIdentifier);
			if (id !== undefined) active.set(id, currentSpaceId);
		}
	}
	return active;
}

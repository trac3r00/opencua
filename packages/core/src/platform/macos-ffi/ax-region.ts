import type { Point, Rect } from "../../types/index.js";

// Buddy's lasso reads what accessibility shows at a few points of the region, so an agent knows the controls there by
// role and name beside the region's pixels and text.

export interface RegionAxElement {
	readonly role: string;
	readonly title?: string;
	readonly value?: string;
}

/** Reads the element at a screen point; undefined when nothing answers there. */
export type RegionAxProbe = (x: number, y: number) => RegionAxElement | undefined;

const MAX_GRID = 3;
/** Sample points along one side stay at least this many points apart, so a thin rect is not read three times over. */
const MIN_SPACING = 8;
const DEFAULT_MAX_ENTRIES = 9;
/** A text area's value is its whole document; the summary keeps its start. */
const MAX_TEXT_LENGTH = 80;

function samplesAlong(size: number, grid: number): number {
	return Math.max(1, Math.min(grid, Math.floor(size / MIN_SPACING)));
}

/**
 * The points a region is read at: the centers of the cells of a grid over it, `grid` by `grid` (at most 3 by 3).
 * A side too short for the grid gets fewer points, down to its center alone.
 */
export function sampleRegionPoints(rect: Readonly<Rect>, grid = MAX_GRID): readonly Point[] {
	const side = Math.max(1, Math.min(MAX_GRID, Math.floor(grid)));
	const columns = samplesAlong(rect.width, side);
	const rows = samplesAlong(rect.height, side);
	const points: Point[] = [];
	for (let row = 0; row < rows; row += 1) {
		for (let column = 0; column < columns; column += 1) {
			points.push({
				x: rect.x + (rect.width * (column + 0.5)) / columns,
				y: rect.y + (rect.height * (row + 0.5)) / rows,
			});
		}
	}
	return points;
}

function quoted(text: string): string {
	const single = text.replace(/\s+/g, " ").trim();
	return JSON.stringify(single.length > MAX_TEXT_LENGTH ? `${single.slice(0, MAX_TEXT_LENGTH)}...` : single);
}

function describeElement({ role, title, value }: RegionAxElement): string {
	const named = title === undefined || title.trim() === "" ? role : `${role} ${quoted(title)}`;
	return value === undefined || value.trim() === "" ? named : `${named} = ${quoted(value)}`;
}

/**
 * One line naming the distinct elements, in the order they were read: `AXButton "Save"; AXTextField "Search" =
 * "hello"`. Elements with the same role, title and value are named once; past `maxEntries` the rest are counted.
 * Empty when there is no element.
 */
export function summarizeRegionAxElements(
	elements: readonly RegionAxElement[],
	maxEntries = DEFAULT_MAX_ENTRIES,
): string {
	const distinct = new Map<string, RegionAxElement>();
	for (const element of elements) {
		if (element.role === "") continue;
		distinct.set(JSON.stringify([element.role, element.title ?? "", element.value ?? ""]), element);
	}
	const entries = [...distinct.values()];
	const shown = entries.slice(0, Math.max(0, maxEntries)).map(describeElement);
	const hidden = entries.length - shown.length;
	return [...shown, ...(hidden > 0 ? [`+${hidden} more`] : [])].join("; ");
}

/** The system-wide hit test, or undefined where there is none: loaded on first use, so other platforms load nothing native. */
async function nativeProbe(): Promise<RegionAxProbe | undefined> {
	if (process.platform !== "darwin") return undefined;
	const { readElementSummaryAtScreenPoint } = await import("./accessibility.js");
	return readElementSummaryAtScreenPoint;
}

/**
 * A summary of the elements accessibility shows inside `region` (global screen points, top-left origin), read at the
 * points of sampleRegionPoints through `probe`, or the system-wide hit test when it is left out. Empty when
 * accessibility is unavailable or not trusted. A probe that fails (an app that does not answer in time) ends the read
 * with the elements found before it, since each further point would wait out the same timeout and the summary only
 * adds to the region's pixels.
 */
export async function readAxSummaryAtRegion(region: Readonly<Rect>, probe?: RegionAxProbe): Promise<string> {
	const read = probe ?? (await nativeProbe());
	if (read === undefined) return "";
	const elements: RegionAxElement[] = [];
	try {
		for (const point of sampleRegionPoints(region)) {
			const element = read(point.x, point.y);
			if (element !== undefined) elements.push(element);
		}
	} catch {
		// Deliberate: the elements read before the failure are the summary.
	}
	return summarizeRegionAxElements(elements);
}

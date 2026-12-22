import { normalizeText } from "../accessibility/normalize-text.js";

interface Frame {
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
}

/** An element as a caption is looked for: what it says and where it is drawn. */
export interface Placed {
	readonly role: string;
	readonly label: string | null;
	readonly value?: string | null;
	readonly frame?: Frame;
}

type Side = "left" | "above" | "right" | "below";

/** How far a caption may stand from its field on each side, in heights of the caption's own line. */
const REACH: Readonly<Record<Side, number>> = { left: 16, above: 1.5, right: 4, below: 1 };
/** To the right of a field and below it forms put hints as often as names, so only a text as short as a name counts. */
const NAME_LENGTH = 40;
const NAME_WORDS = 4;
/** A box of a code: no wider than this many of its heights, and no further from the last box than one of them. */
const CODE_BOX_WIDTH = 4;

/** What an element says. An app that reports one text as both its label and its value says it once. */
export function writtenOn({ label, value }: Placed): string {
	return normalizeText(label) === normalizeText(value) ? (label ?? "") : `${label ?? ""} ${value ?? ""}`.trim();
}

function visibleFrame({ frame }: Placed): Frame | undefined {
	return frame !== undefined && frame.width > 0 && frame.height > 0 ? frame : undefined;
}

/** What marks a short text as advice to the person rather than the name of a field. */
const ADVICE =
	/[.!?\u2026\u3002\uff01\uff1f]$|(?:세요|나요|니다|니까)$|\b(?:you|your|we|our|use|must|never|forgot|reset)\b/iu;

function readsAsName(text: Placed): boolean {
	const words = normalizeText(writtenOn(text));
	return words.length <= NAME_LENGTH && words.split(" ").length <= NAME_WORDS && !ADVICE.test(words);
}

function namesItself({ role, label }: Placed): boolean {
	return normalizeText(label) !== "" || role.includes("Secure");
}

/** The distance from `field` to `text` when the text stands on that side within reach, else undefined. */
function gapOn(side: Side, field: Frame, text: Frame): number | undefined {
	const line = text.height;
	const middle = text.y + line / 2;
	const onFirstLine = middle >= field.y && middle <= field.y + Math.min(field.height, line * 2);
	const overlaps = text.x < field.x + field.width && text.x + text.width > field.x;
	const beside = side === "left" || side === "right";
	if (beside ? !onFirstLine : !overlaps) return undefined;
	const gap = {
		left: field.x - (text.x + text.width),
		right: text.x - (field.x + field.width),
		above: field.y - (text.y + line),
		below: text.y - (field.y + field.height),
	}[side];
	return gap >= -line / 2 && gap <= line * REACH[side] ? gap : undefined;
}

function nearestGap(side: Side, text: Placed, entries: readonly Placed[]): number | undefined {
	const frame = visibleFrame(text);
	if (frame === undefined) return undefined;
	const gaps = entries.flatMap((entry) => {
		const at = visibleFrame(entry);
		const gap = at === undefined ? undefined : gapOn(side, at, frame);
		return gap === undefined ? [] : [gap];
	});
	return gaps.length === 0 ? undefined : Math.min(...gaps);
}

/** Whether another field stands between `field` and a text `gap` away on its line. */
function isTaken(
	side: Side,
	field: Placed,
	at: Frame,
	gap: number,
	slack: number,
	entries: readonly Placed[],
): boolean {
	if (side === "above" || side === "below") return false;
	return entries.some((entry) => {
		const frame = entry === field ? undefined : visibleFrame(entry);
		if (frame === undefined || frame.y >= at.y + at.height || frame.y + frame.height <= at.y) return false;
		const toEntry = side === "left" ? at.x - (frame.x + frame.width) : frame.x - (at.x + at.width);
		return toEntry >= -slack && toEntry < gap;
	});
}

/** The box right before this one in a row of like-sized boxes a code is typed into, one part each. */
function previousBox<T extends Placed>(field: T, entries: readonly T[]): T | undefined {
	const at = visibleFrame(field);
	if (at === undefined || at.width > at.height * CODE_BOX_WIDTH) return undefined;
	return entries.find((entry) => {
		const frame = visibleFrame(entry);
		if (entry === field || frame === undefined) return false;
		const gap = at.x - (frame.x + frame.width);
		const alike = Math.abs(frame.width - at.width) + Math.abs(frame.height - at.height) <= at.height / 4;
		return alike && Math.abs(frame.y - at.y) <= at.height / 4 && gap >= -at.width / 4 && gap <= at.height;
	});
}

function overlapWidth(a: Frame, b: Frame): number {
	return Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
}

/** The texts a field may go by. They are `certain` when one stands to its left or above it, where forms put names. */
export interface Caption {
	readonly texts: readonly Placed[];
	readonly certain: boolean;
}

interface Named {
	readonly text: Placed;
	readonly side: Side;
}

/**
 * What each field goes by, as a person reads a form: the nearest text to its left on its first line, else the one right
 * above it, else the short texts to its right and right below it. A text names one field, or the fields side by side
 * under it: one that another field took on an earlier side is passed over. The boxes of a code go by one caption
 * together. A field with nothing of the kind around it is left out.
 */
export function captionsOf<T extends Placed>(entries: readonly T[], texts: readonly Placed[]): ReadonlyMap<T, Caption> {
	const captions = new Map<T, Named[]>();
	const owned = new Set<Placed>();
	const passedOver = new Map<T, Placed>();
	const isCertain = (field: T): boolean =>
		captions.get(field)?.some(({ side }) => side === "left" || side === "above") === true;
	const aboveGaps = new Map(
		texts.flatMap((text) => {
			const gap = nearestGap("above", text, entries);
			return gap === undefined ? [] : [[text, gap] as const];
		}),
	);
	const settled = new Map<Placed, boolean>();
	/**
	 * Whether a text above a field is rather the name under the field before it: nearer to that one, which has no caption
	 * but this. Each text is settled once, those over that field first, as a form is read from the top.
	 */
	const namesFieldOver = (text: Placed): boolean => {
		const known = settled.get(text);
		if (known !== undefined) return known;
		settled.set(text, false);
		const frame = visibleFrame(text);
		const gap = aboveGaps.get(text);
		const verdict =
			frame !== undefined &&
			gap !== undefined &&
			readsAsName(text) &&
			entries.some((entry) => {
				const at = captions.has(entry) || namesItself(entry) ? undefined : visibleFrame(entry);
				const under = at === undefined ? undefined : gapOn("below", at, frame);
				if (at === undefined || under === undefined || Math.max(under, 0) >= gap) return false;
				return ![...aboveGaps.keys()].some(
					(other) =>
						!owned.has(other) &&
						other.frame !== undefined &&
						gapOn("above", at, other.frame) !== undefined &&
						!namesFieldOver(other),
				);
			});
		settled.set(text, verdict);
		return verdict;
	};
	const assign = (side: Side, candidates: readonly Placed[]): void => {
		const nearest = new Map<T, { readonly text: Placed; readonly gap: number; readonly overlap: number }>();
		const closest = new Map<Placed, number>();
		for (const field of entries) {
			const at = visibleFrame(field);
			if (at === undefined || isCertain(field)) continue;
			let best: { text: Placed; gap: number; overlap: number } | undefined;
			for (const text of candidates) {
				const frame = owned.has(text) ? undefined : visibleFrame(text);
				const gap = frame === undefined ? undefined : gapOn(side, at, frame);
				if (frame === undefined || gap === undefined) continue;
				if (best === undefined || gap < best.gap) best = { text, gap, overlap: overlapWidth(at, frame) };
			}
			if (best === undefined) continue;
			const line = best.text.frame?.height ?? 0;
			if (isTaken(side, field, at, best.gap, line / 2, entries)) continue;
			if (side === "above" && namesFieldOver(best.text)) {
				if (best.gap <= line) passedOver.set(field, best.text);
				continue;
			}
			nearest.set(field, best);
			closest.set(best.text, Math.min(best.gap, closest.get(best.text) ?? best.gap));
		}
		const level = [...nearest].filter(
			([, { text, gap }]) => gap - (closest.get(text) ?? gap) <= (text.frame?.height ?? 0) / 2,
		);
		if (side === "below") level.sort(([, one], [, other]) => other.overlap - one.overlap);
		for (const [field, { text }] of level) {
			if (side === "below" && owned.has(text)) continue;
			captions.set(field, [...(captions.get(field) ?? []), { text, side }]);
			owned.add(text);
		}
	};
	assign("left", texts);
	assign("above", texts);
	const runs = codeRuns(entries, isCertain);
	const names = texts.filter(readsAsName);
	assign("right", names);
	assign("below", names);
	return new Map(
		entries.flatMap((field) => {
			const own = captions.get(field) ?? [];
			const shared = sharedCaption(runs.get(field), captions);
			const contested = passedOver.get(field);
			const all = shared === undefined ? own : [shared, ...own];
			if (all.length === 0) return contested === undefined ? [] : [[field, { texts: [contested], certain: false }]];
			const certain = all.some(({ side }) => side === "left" || side === "above");
			return [[field, { texts: all.map(({ text }) => text), certain }]];
		}),
	);
}

/** The rows of boxes a code is typed into, by each box; a box with a caption of its own to its left or above starts one. */
function codeRuns<T extends Placed>(
	entries: readonly T[],
	startsRun: (field: T) => boolean,
): ReadonlyMap<T, readonly T[]> {
	const runs = new Map<T, T[]>();
	const inOrder = entries.filter((field) => visibleFrame(field) !== undefined && !startsRun(field));
	inOrder.sort((one, other) => (one.frame?.x ?? 0) - (other.frame?.x ?? 0));
	for (const field of inOrder) {
		const before = namesItself(field) ? undefined : previousBox(field, entries);
		if (before === undefined) continue;
		const run = runs.get(before) ?? [before];
		run.push(field);
		runs.set(before, run);
		runs.set(field, run);
	}
	return runs;
}

/** The one caption of a row of code boxes, or undefined when each box has its own below it, as two short fields do. */
function sharedCaption<T extends Placed>(
	run: readonly T[] | undefined,
	captions: ReadonlyMap<T, readonly Named[]>,
): Named | undefined {
	const head = run?.[0];
	if (run === undefined || head === undefined) return undefined;
	const under = (field: T): Named | undefined => captions.get(field)?.find(({ side }) => side === "below");
	if (run.every((field) => under(field) !== undefined)) return undefined;
	if (namesItself(head)) return { text: { ...head, value: null }, side: "left" };
	const first = captions.get(head)?.[0];
	return (
		first ?? run.map(under).find((named) => named !== undefined) ?? captions.get(run[run.length - 1] ?? head)?.[0]
	);
}

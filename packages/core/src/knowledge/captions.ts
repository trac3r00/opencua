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
const SIDES: readonly Side[] = ["left", "above", "right", "below"];

/** How far a caption may stand from its field on each side, in heights of the caption's own line. */
const REACH: Readonly<Record<Side, number>> = { left: 16, above: 1.5, right: 4, below: 1 };
/** To the right of a field and below it forms put hints as often as names, so only a text as short as a name counts. */
const NAME_LENGTH = 40;
const NAME_WORDS = 4;
/** A text no more than this much nearer to one field than to the next may name either. */
const CLOSE_CALL = 3;
/** As many names below their fields, evenly spaced, show a form is laid out so; fewer can be help under a field. */
const STEADY_ROWS = 3;
/** A box of a code: no wider than this many of its heights, and no further from the last box than one of them. */
const CODE_BOX_WIDTH = 4;

/** What an element says. An app that reports one text as both its label and its value says it once. */
export function writtenOn({ label, value }: Placed): string {
	return normalizeText(label) === normalizeText(value) ? (label ?? "") : `${label ?? ""} ${value ?? ""}`.trim();
}

function visibleFrame({ frame }: Placed): Frame | undefined {
	return frame !== undefined && frame.width > 0 && frame.height > 0 ? frame : undefined;
}

function rowHeight(entries: readonly Placed[], texts: readonly Placed[]): number {
	if (entries.length * texts.length < 4096) return 0;
	let tallestHeight = 1;
	for (const item of [...entries, ...texts]) {
		const frame = visibleFrame(item);
		if (
			frame === undefined ||
			!Number.isFinite(frame.x) ||
			!Number.isFinite(frame.y) ||
			!Number.isFinite(frame.width) ||
			!Number.isFinite(frame.height) ||
			Math.abs(frame.y) > 2 ** 31
		) {
			return 0;
		}
		tallestHeight = Math.max(tallestHeight, frame.height);
	}
	const maxTopToTop = (1 + Math.max(REACH.above, REACH.below)) * tallestHeight;
	return Math.ceil(maxTopToTop + tallestHeight);
}

function nearby<T extends Placed>(items: readonly T[], height: number): (anchor: Placed) => readonly T[] {
	if (!Number.isFinite(height) || height === 0) return () => items;
	const rows = new Map<number, T[]>();
	for (const item of items) {
		if (item.frame === undefined) return () => items;
		const row = Math.floor(item.frame.y / height);
		for (const index of [row - 1, row, row + 1]) {
			const inRow = rows.get(index) ?? [];
			inRow.push(item);
			rows.set(index, inRow);
		}
	}
	return (anchor) => {
		if (anchor.frame === undefined) return items;
		return rows.get(Math.floor(anchor.frame.y / height)) ?? [];
	};
}

/** What marks a short text as advice to the person rather than the name of a field. */
const ADVICE =
	/[.!?\u2026\u3002\uff01\uff1f]$|(?:세요|나요|니다|니까)$|^(?:you|we|use|please|never|forgot)\b|^(?:reset|change|show|hide)\s(?:(?:your|my|the)\s)?password$|\bmust\b|^(?:at least|minimum|caps lock)\b|^최소\s?\d|^(?:optional|required|recommended|weak|fair|medium|good|strong|very strong)$|^(?:선택|필수)(?:\s?(?:사항|입력|항목))?$/iu;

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

/** How far two frames run beside each other: in height for a text to the right, in width for one below. */
function along(side: "right" | "below", a: Frame, b: Frame): number {
	return side === "right"
		? Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y)
		: Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
}

/** The texts a field may go by; `certain` when its own stands to its left or above it, where forms put names. */
export interface Caption {
	readonly texts: readonly Placed[];
	readonly certain: boolean;
}

/** Whether two texts stand as far from their fields as each other, as the names of one form do. */
function isSameGap(one: number, other: number): boolean {
	return Math.abs(one - other) <= 1;
}

interface Candidate {
	readonly text: Placed;
	readonly gap: number;
	/** How far it runs along the field, which settles two texts about as near. */
	readonly along: number;
}

function isCloser(one: Candidate, other: Candidate): boolean {
	return Math.abs(one.gap - other.gap) <= 1 ? one.along > other.along : one.gap < other.gap;
}

interface Named {
	readonly text: Placed;
	readonly side: Side;
	readonly gap: number;
}

/**
 * What each field goes by, as a person reads a form: the nearest text to its left on its first line, else the one right
 * above it, else the short texts to its right and right below it, which also count when nearer than the one above. A
 * text names one field, or the fields side by side under it: one that another field took on an earlier side is passed
 * over. The boxes of a code go by one caption together, unless each has a name of its own. A field with nothing of the
 * kind around it is left out.
 */
export function captionsOf<T extends Placed>(entries: readonly T[], texts: readonly Placed[]): ReadonlyMap<T, Caption> {
	const height = rowHeight(entries, texts);
	const fieldsNear = nearby(entries, height);
	const textsNear = nearby(texts, height);
	const captions = new Map<T, Named[]>();
	const sharedCounts = new Map<Placed, number>();
	const repeats = texts.filter((text) => repeatsLabel(text, fieldsNear(text)));
	const owned = new Set<Placed>(repeats);
	/** The text a field would go by had it not gone to another; it counts when the field is left without a name. */
	const passedOver = new Map<T, Placed>();
	/** How far a text that names the field before it stands from that field, and whether the form reads the other way too. */
	const claims = new Map<
		Placed,
		{ readonly gap: number; readonly unsure: boolean; readonly row: number; readonly doubted: boolean }
	>();
	const isCertain = (field: T): boolean =>
		captions.get(field)?.some(({ side }) => side === "left" || side === "above") === true;
	const hasTextBelow = (field: T, words: string): boolean => {
		const at = visibleFrame(field);
		return textsNear(field).some((text) => {
			const frame = visibleFrame(text);
			if (at === undefined || frame === undefined || normalizeText(writtenOn(text)) !== words) return false;
			return gapOn("below", at, frame) !== undefined;
		});
	};
	const below = new Map<Placed, Map<number, number>>();
	/**
	 * How many names from this text down stand below their fields, each as far from its own as `behind`: the last field
	 * then has a text below it. None when the last text stands over the last field, or over one with that very label, as
	 * in a form with its names above.
	 */
	const namesBelow = (text: Placed, behind: number): number => {
		const counted = below.get(text) ?? new Map<number, number>();
		below.set(text, counted);
		const known = counted.get(behind);
		if (known !== undefined) return known;
		counted.set(behind, 0);
		const frame = visibleFrame(text);
		const words = normalizeText(writtenOn(text));
		const counts = fieldsNear(text).flatMap((field) => {
			const at = captions.has(field) ? undefined : visibleFrame(field);
			if (at === undefined || frame === undefined || gapOn("above", at, frame) === undefined) return [];
			if (namesItself(field)) return normalizeText(field.label) !== words || hasTextBelow(field, words) ? [0] : [-1];
			const next = textsNear(field).flatMap((other) => {
				const place = other === text || owned.has(other) || !readsAsName(other) ? undefined : visibleFrame(other);
				const gap = place === undefined ? undefined : gapOn("below", at, place);
				return gap !== undefined && isSameGap(gap, behind) ? [namesBelow(other, behind)] : [];
			});
			return [Math.max(0, ...next) || -1];
		});
		const count = counts.includes(-1) ? 0 : 1 + Math.max(0, ...counts);
		counted.set(behind, count);
		return count;
	};
	/** A labelled field with its label written below it shows how the form is laid out. */
	const showsNamesBelow = entries.some(
		(field) => namesItself(field) && hasTextBelow(field, normalizeText(field.label)),
	);
	const isNamedFrom = { left: forwardNames("left"), above: forwardNames("above") };
	/**
	 * For a side forms put names on: whether a text there is rather the name of the field before it, to whose right or
	 * under which it stands: nearer to that one, which has no caption as near as this. Each text is settled once, those
	 * of the fields before it first, as a form is read.
	 */
	function forwardNames(side: "left" | "above"): (text: Placed) => boolean {
		const gaps = new Map(
			texts.flatMap((text) => {
				const gap = nearestGap(side, text, fieldsNear(text));
				return gap === undefined ? [] : [[text, gap] as const];
			}),
		);
		const settled = new Map<Placed, boolean>();
		/** Whether the field has another caption; `doubts` takes what makes a no a guess, `rows` how many came before. */
		const hasOther = (field: T, at: Frame, text: Placed, behind: number, doubts: Placed[], rows: number[]): boolean =>
			textsNear(field).some((other) => {
				if (other === text || owned.has(other) || other.frame === undefined) return false;
				const above = gapOn("above", at, other.frame);
				if (above !== undefined && above > behind) {
					if (isBefore(other)) {
						rows.push(claims.get(other)?.row ?? 0);
						if (claims.get(other)?.doubted) doubts.push(other);
						return false;
					}
					if (other.frame.height <= (text.frame?.height ?? 0) + 1) doubts.push(other);
					return side === "above" && namesBelow(text, behind) === 0;
				}
				if (side === "left" && above !== undefined) return true;
				const gap = gaps.has(other) ? gapOn(side, at, other.frame) : undefined;
				if (gap === undefined || isTaken(side, field, at, gap, other.frame.height / 2, fieldsNear(field)))
					return false;
				if (!isBefore(other)) return true;
				rows.push(claims.get(other)?.row ?? 0);
				if (claims.get(other)?.doubted) doubts.push(other);
				return false;
			});
		const isBefore = (text: Placed): boolean => {
			const known = settled.get(text);
			if (known !== undefined) return known;
			settled.set(text, false);
			const frame = visibleFrame(text);
			const gap = gaps.get(text);
			if (frame === undefined || gap === undefined || !readsAsName(text)) return false;
			const verdict = fieldsNear(text).some((field) => {
				const at = captions.has(field) || namesItself(field) ? undefined : visibleFrame(field);
				const behind = at === undefined ? undefined : gapOn(side === "left" ? "right" : "below", at, frame);
				if (at === undefined || behind === undefined || Math.max(behind, 0) >= gap) return false;
				const doubts: Placed[] = [];
				const rows: number[] = [];
				if (hasOther(field, at, text, behind, doubts, rows)) return false;
				const row = 1 + Math.max(0, ...rows);
				const after = side === "left" ? STEADY_ROWS : namesBelow(text, behind);
				const isSteady = after > 0 && (showsNamesBelow || row - 1 + after >= STEADY_ROWS);
				const doubted = doubts.length > 0;
				claims.set(text, { gap: behind, row, doubted, unsure: doubted || gap - behind <= CLOSE_CALL || !isSteady });
				return true;
			});
			settled.set(text, verdict);
			return verdict;
		};
		return isBefore;
	}
	const assign = (side: "left" | "above"): void => {
		const nearest = new Map<T, { readonly text: Placed; readonly gap: number }>();
		const closest = new Map<Placed, number>();
		for (const field of entries) {
			const at = visibleFrame(field);
			if (at === undefined || isCertain(field)) continue;
			let best: Candidate | undefined;
			for (const text of textsNear(field)) {
				const frame = owned.has(text) ? undefined : visibleFrame(text);
				const gap = frame === undefined ? undefined : gapOn(side, at, frame);
				if (at === undefined || frame === undefined || gap === undefined) continue;
				const found = { text, gap, along: side === "above" ? along("below", at, frame) : 0 };
				if (best === undefined || isCloser(found, best)) best = found;
			}
			if (best === undefined) {
				const repeat = repeats.find((text) => {
					const gap = text.frame === undefined ? undefined : gapOn(side, at, text.frame);
					return (
						gap !== undefined && !isTaken(side, field, at, gap, (text.frame?.height ?? 0) / 2, fieldsNear(field))
					);
				});
				if (repeat !== undefined && !namesItself(field)) passedOver.set(field, repeat);
				continue;
			}
			const line = best.text.frame?.height ?? 0;
			if (isTaken(side, field, at, best.gap, line / 2, fieldsNear(field))) continue;
			if (isNamedFrom[side](best.text)) {
				passedOver.set(field, best.text);
				continue;
			}
			nearest.set(field, best);
			closest.set(best.text, Math.min(best.gap, closest.get(best.text) ?? best.gap));
		}
		for (const [field, { text, gap }] of nearest) {
			if (gap - (closest.get(text) ?? gap) > (text.frame?.height ?? 0) / 2) continue;
			captions.set(field, [{ text, side, gap }]);
			sharedCounts.set(text, (sharedCounts.get(text) ?? 0) + 1);
			owned.add(text);
		}
	};
	const isShared = (text: Placed): boolean => (sharedCounts.get(text) ?? 0) > 1;
	/** A text above a field can be the heading of the form, so one nearer to the field on another side counts as well. */
	const mayTakeHint = (field: T, gap: number): boolean =>
		captions
			.get(field)
			?.every(
				({ side, text, gap: taken }) => side !== "left" && (side !== "above" || gap < taken || isShared(text)),
			) !== false;
	/** Gives each text still free to the field it stands nearest to on this side, or most along when several are level. */
	const assignHints = (side: "right" | "below"): void => {
		for (const text of texts) {
			const frame = owned.has(text) || !readsAsName(text) ? undefined : visibleFrame(text);
			if (frame === undefined) continue;
			const line = frame.height;
			const near = fieldsNear(text).flatMap((field) => {
				const at = visibleFrame(field);
				const gap = at === undefined ? undefined : gapOn(side, at, frame);
				if (
					at === undefined ||
					gap === undefined ||
					!mayTakeHint(field, gap) ||
					isTaken(side, field, at, gap, line / 2, fieldsNear(field))
				)
					return [];
				return [{ field, gap, along: along(side, at, frame) }];
			});
			const closest = Math.min(...near.map(({ gap }) => gap));
			const [best, ...others] = near.filter(({ gap }) => gap - closest <= line / 2);
			if (best === undefined) continue;
			const { field, gap } = others.reduce((most, other) => (other.along > most.along ? other : most), best);
			captions.set(field, [...(captions.get(field) ?? []), { text, side, gap }]);
			owned.add(text);
		}
	};
	assign("left");
	assign("above");
	assignHints("right");
	assignHints("below");
	/** Whether a caption is this field's alone. A heading also stands over a box next to it that has no text above. */
	const isOwn = (field: T, { text, side }: Named): boolean => {
		const frame = visibleFrame(text);
		if (isShared(text) || side !== "above" || frame === undefined) return !isShared(text);
		return !fieldsNear(text).some((other) => {
			const at = other === field ? undefined : visibleFrame(other);
			if (at === undefined || gapOn("above", at, frame) === undefined) return false;
			return captions.get(other)?.some((named) => named.side === "above") !== true;
		});
	};
	const hasOwnName = (field: T, sides: readonly Side[] = SIDES): boolean =>
		namesItself(field) ||
		captions.get(field)?.some((named) => sides.includes(named.side) && isOwn(field, named)) === true;
	/** A text that went to another field counts for this one too unless its own is clearly a name of the same kind. */
	const mayBeNamedBy = (text: Placed | undefined, named: readonly Named[]): Placed | undefined => {
		const claim = text === undefined ? undefined : claims.get(text);
		if (named.length === 0 || claim?.unsure === true) return text;
		if (claim === undefined) return undefined;
		const isAlike = (own: Named): boolean =>
			isSameGap(own.gap, claim.gap) && own.text.frame?.height === text?.frame?.height;
		return named.some(isAlike) ? undefined : text;
	};
	const runs = codeRuns(entries, (field) => hasOwnName(field, ["left", "above"]));
	return new Map(
		entries.flatMap((field) => {
			const named = captions.get(field) ?? [];
			const own = named.map(({ text }) => text);
			const run = runs.get(field) ?? [];
			const shared = run.every((box) => hasOwnName(box))
				? []
				: run.flatMap((box) => namesOf(box, captions.get(box)));
			const contested = mayBeNamedBy(passedOver.get(field), named);
			const all = [...shared, ...own, ...(contested === undefined ? [] : [contested])];
			return all.length === 0 ? [] : [[field, { texts: all, certain: isCertain(field) }]];
		}),
	);
}

function namesOf(box: Placed, captions: readonly Named[] = []): readonly Placed[] {
	const texts = captions.map(({ text }) => text);
	return namesItself(box) ? [{ ...box, value: null }, ...texts] : texts;
}

function standsOverBoth(text: Frame, one: Placed, other: Placed): boolean {
	const [first, second] = [one, other].map((field) => {
		const at = visibleFrame(field);
		return at === undefined ? undefined : gapOn("above", at, text);
	});
	return first !== undefined && second !== undefined && Math.abs(first - second) <= text.height / 2;
}

/** Whether a text only repeats the label its nearest field has of its own, and is no heading over the next one too. */
function repeatsLabel(text: Placed, entries: readonly Placed[]): boolean {
	const frame = visibleFrame(text);
	const words = normalizeText(writtenOn(text));
	if (frame === undefined || words === "") return false;
	const distance = (field: Placed): number => {
		const at = visibleFrame(field);
		if (at === undefined) return Number.POSITIVE_INFINITY;
		return Math.min(...SIDES.map((side) => Math.max(gapOn(side, at, frame) ?? Number.POSITIVE_INFINITY, 0)));
	};
	return entries.some((field) => {
		if (normalizeText(field.label) !== words) return false;
		const own = distance(field);
		if (own === Number.POSITIVE_INFINITY) return false;
		return entries.every(
			(other) => other === field || (own < distance(other) && !standsOverBoth(frame, field, other)),
		);
	});
}

/** The rows of boxes a code is typed into, by each box; a box with a name of its own to its left or above starts one. */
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

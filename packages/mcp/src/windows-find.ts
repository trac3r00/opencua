import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import type { AXTreeElement, AppState, Point, Rect } from "@opencua/core";
import { axScrollActionFor, matchElements, normalizeText, parseElementIndex } from "@opencua/core/light";
import type { WindowsHostComputer } from "@opencua/core/windows";
import { staleRef } from "./snapshot-refs.js";
import type { RunStepReport } from "./tool-result.js";
import { DEFAULT_FIND_PAGES, type RunStep, elementQueryFromInput } from "./tool-schemas.js";

type Search = Extract<RunStep, { type: "reveal" }>;
type Evidence = NonNullable<RunStepReport["found"]>;
type Area = { runtimeId: string; role: string; label: string | null };

function identity(el: AXTreeElement) {
	return "runtimeId" in el && typeof el.runtimeId === "string" ? el.runtimeId : undefined;
}

function shown(el: AXTreeElement, clip: Rect | undefined) {
	const { x, y, width, height } = el.frame;
	if (!clip || width <= 0 || height <= 0 || ("offscreen" in el && el.offscreen)) return false;
	const cx = x + width / 2;
	const cy = y + height / 2;
	return cx >= clip.x && cx < clip.x + clip.width && cy >= clip.y && cy < clip.y + clip.height;
}

/** Windows traversal IDs change when virtualized rows are recycled. Only the provider ID pins a scroll area. */
export function bindScrollArea(state: AppState, find: Search["find"]): Area | undefined {
	const within = find?.scroll_within;
	if (within === undefined) return;
	const matches =
		typeof within === "string"
			? state.elements.filter((el) => el.id === parseElementIndex(within))
			: matchElements(state.elements, elementQueryFromInput(within)).map((m) => m.element);
	const [area] = matches;
	if (!area || matches.length !== 1 || !area.actions.includes(axScrollActionFor(find?.direction ?? "down")))
		throw new Error("find.scroll_within must identify one observed area scrollable in that direction");
	const runtimeId = identity(area);
	if (!runtimeId || !shown(area, state.windowBounds)) throw staleRef("Scroll area unavailable");
	return { runtimeId, role: area.role, label: area.label };
}

function descendants(state: AppState, area: AXTreeElement) {
	const tree = new Map(state.elements.map((el) => [el.id, el]));
	const ids = new Set(area.children);
	for (const id of ids) {
		for (const child of tree.get(id)?.children ?? []) ids.add(child);
	}
	return state.elements.filter((el) => ids.has(el.id) && el.id !== area.id);
}

interface SearchContext {
	readonly computer: WindowsHostComputer;
	readonly signal: AbortSignal;
	readonly preflight: () => Promise<void>;
	readonly refresh: () => Promise<AppState>;
}

function visibleRegion(bounds: Rect | undefined, area?: Rect): Rect | undefined {
	if (!bounds || !area) return bounds;
	const x = Math.max(bounds.x, area.x);
	const y = Math.max(bounds.y, area.y);
	const width = Math.min(bounds.x + bounds.width, area.x + area.width) - x;
	const height = Math.min(bounds.y + bounds.height, area.y + area.height) - y;
	return width > 0 && height > 0 ? { x, y, width, height } : undefined;
}

async function pixelMatch(
	ctx: SearchContext,
	state: AppState,
	region: Rect | undefined,
	query: ReturnType<typeof elementQueryFromInput>,
	index: number | undefined,
) {
	if (!region || state.elements.some((el) => el.secure)) throw new Error("OCR requires a non-protected window");
	if (state.elementsTruncated) throw staleRef("Observe the complete UIA tree before OCR");
	await ctx.preflight();
	const read = await ctx.computer.recognizeWindowText(state.pid, { region });
	ctx.signal.throwIfAborted();
	if ("unavailable" in read) return read;
	const exact = normalizeText(query.label);
	const parts = [query.text, query.labelContains, query.valueContains].map(normalizeText).filter(Boolean);
	const matches: { text: string; frame: Rect }[] = [];
	const inside = (frame: Rect) =>
		frame.width > 0 &&
		frame.height > 0 &&
		frame.x >= region.x &&
		frame.y >= region.y &&
		frame.x + frame.width <= region.x + region.width &&
		frame.y + frame.height <= region.y + region.height;
	for (const entry of read.entries) {
		const line = normalizeText(entry.text);
		if (!inside(entry.frame) || (exact && line !== exact) || !parts.every((part) => line.includes(part))) continue;
		// A single OCR line can span several controls. Its midpoint is not the location of a substring.
		if (exact || parts.some((part) => part === line)) {
			matches.push({ text: entry.text, frame: entry.frame });
		} else {
			const words = entry.words?.filter(
				(word) => inside(word.frame) && parts.every((part) => normalizeText(word.text).includes(part)),
			);
			if (!words?.length) return { unavailable: "unlocalized-substring" as const };
			matches.push(...words);
		}
	}
	if (matches.length > 1 && index === undefined) throw new Error("Ambiguous OCR match; specify target_index");
	return { match: matches[index ?? 0], lines: read.entries.map((e) => [e.text, e.frame]) };
}

type SearchResult =
	| { element: AXTreeElement; found: Evidence }
	| { point: Point; found: Evidence }
	| { reason: string; found: Evidence };

// Windows frames are already physical screen points. Re-read the window after each UIA action so the
// eventual target ID and the worker's active element map always refer to the same walk.
export async function findWindowsTarget(
	ctx: SearchContext,
	initial: AppState,
	step: Pick<Search, "target" | "target_index" | "find"> & { click: boolean },
	plan: { area: Area | undefined; allowOcr: boolean },
): Promise<SearchResult> {
	const direction = step.find?.direction ?? "down";
	const action = axScrollActionFor(direction);
	const limit = step.find?.max_pages ?? DEFAULT_FIND_PAGES;
	const query = elementQueryFromInput(step.target);
	const onlyPixels = step.find?.vision === "only";
	let vision = step.find?.vision === "off" ? "off" : "not-needed";
	let allowOcr = plan.allowOcr;
	let state = initial;
	let pages = 0;
	let scrollItem: Area | undefined;
	let pinned = plan.area;
	let previous: string | undefined;
	let settled = false;
	const evidence = (): Evidence => ({
		direction,
		pages_scrolled: pages,
		vision,
		...(state.elementsTruncated ? { partial_read: "truncated" } : {}),
		...(scrollItem ? { scrolled_into_view: true } : {}),
	});
	for (;;) {
		const areas = state.elements.filter((el) => el.actions.includes(action) && shown(el, state.windowBounds));
		const candidates = pinned
			? areas.filter((el) => identity(el) === pinned?.runtimeId)
			: areas.sort((a, b) => b.frame.width * b.frame.height - a.frame.width * a.frame.height);
		const [area] = candidates;
		if (pinned && (!area || candidates.length !== 1 || area.role !== pinned.role || area.label !== pinned.label))
			throw staleRef("Scroll area changed during search");
		const children = area ? descendants(state, area) : [];
		const rows = pinned ? children : state.elements;
		const matches = onlyPixels ? [] : matchElements(rows, query);
		// Once the query has a UIA identity or ordinal, stay with UIA even if virtualization removes
		// the row on a later page. A pixel namesake cannot stand in for that row.
		if (matches.length || state.elements.some((el) => el.secure)) allowOcr = false;
		if (state.elementsTruncated) {
			allowOcr = false;
			if (vision === "not-needed") vision = "skipped: truncated";
		}
		// Match the Mac threshold: three labelled descendants make a list readable.
		const readable = children.filter((el) => el.label?.trim() || el.value?.trim()).length >= 3;
		let pixelPage: unknown;
		if (onlyPixels || (allowOcr && !readable)) {
			const scope = pinned || !onlyPixels ? area : undefined;
			const region = visibleRegion(state.windowBounds, scope?.frame);
			const read = await pixelMatch(ctx, state, region, query, step.target_index);
			if ("unavailable" in read) {
				if (
					onlyPixels ||
					(read.unavailable !== "recognition-failed" && read.unavailable !== "unlocalized-substring")
				)
					throw new Error(`Window OCR unavailable: ${read.unavailable}`);
				vision = `skipped: ${read.unavailable}`;
				allowOcr = false;
			} else {
				vision = "used";
				pixelPage = read.lines;
			}
			if ("match" in read && read.match) {
				const line = read.match;
				const { x, y, width, height } = line.frame;
				if (step.click) {
					const fresh = await ctx.refresh();
					if (
						!isDeepStrictEqual(fresh.windowBounds, state.windowBounds) ||
						fresh.windowTitle !== state.windowTitle
					)
						throw staleRef("OCR window changed before click");
					let freshRows = fresh.elements;
					if (scope) {
						const id = identity(scope);
						const same = fresh.elements.filter((el) => id && identity(el) === id);
						const current = same[0];
						if (
							same.length !== 1 ||
							!current ||
							current.role !== scope.role ||
							current.label !== scope.label ||
							!current.actions.includes(action) ||
							!shown(current, fresh.windowBounds) ||
							!isDeepStrictEqual(current.frame, scope.frame)
						)
							throw staleRef("OCR scroll area changed before click");
						if (pinned) freshRows = descendants(fresh, current);
					}
					if (!onlyPixels && matchElements(freshRows, query).length)
						throw staleRef("An accessibility match appeared before the OCR click");
					const again = await pixelMatch(ctx, fresh, region, query, step.target_index);
					if ("unavailable" in again || !isDeepStrictEqual(again.match, line))
						throw staleRef("OCR match changed before click");
				}
				return {
					point: { x: Math.floor(x + width / 2), y: Math.floor(y + height / 2) },
					found: { ...evidence(), found_by: "vision", matched_text: line.text },
				};
			}
		}
		let target = matches[step.target_index ?? 0]?.element;
		if (scrollItem) {
			const same = matches.filter((match) => identity(match.element) === scrollItem?.runtimeId);
			target = same[0]?.element;
			if (same.length !== 1 || !target || target.role !== scrollItem.role || target.label !== scrollItem.label)
				throw staleRef("Target changed after scroll into view");
		}
		if (target && shown(target, state.windowBounds) && (!pinned || shown(target, area?.frame))) {
			return { element: target, found: { ...evidence(), found_by: "accessibility" } };
		}
		if (target && !scrollItem && target.actions.includes("AXScrollToVisible")) {
			const runtimeId = identity(target);
			if (!runtimeId) throw staleRef("Scroll item has no provider identity");
			scrollItem = { runtimeId, role: target.role, label: target.label };
			await ctx.preflight();
			await ctx.computer.performAction(state.pid, target.id, "AXScrollToVisible");
			state = await ctx.refresh();
			continue;
		}
		if (!area) return { reason: "No visible UIA scroll area for this direction", found: evidence() };
		const runtimeId = identity(area);
		if (!runtimeId) throw staleRef("Scroll area has no provider identity");
		pinned ??= { runtimeId, role: area.role, label: area.label };
		const signature = JSON.stringify([
			pixelPage,
			"verticalPercent" in area && area.verticalPercent,
			"horizontalPercent" in area && area.horizontalPercent,
			children.map((el) => [el.role, el.label, el.value, el.frame]),
		]);
		if (!settled && (previous === signature || pages >= limit)) {
			await delay(120, undefined, { signal: ctx.signal });
			settled = true;
		} else {
			if (pages >= limit) return { reason: "max_pages reached without a visible target", found: evidence() };
			if (previous === signature) return { reason: "Reached the end of the content", found: evidence() };
			await ctx.preflight();
			await ctx.computer.performAction(state.pid, area.id, action);
			pages++;
			previous = signature;
			settled = false;
		}
		state = await ctx.refresh();
	}
}

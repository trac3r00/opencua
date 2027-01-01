import {
	type AXTreeElement,
	type AppKnowledge,
	type AppState,
	isSecureElement,
	normalizeText,
	parseControlName,
} from "@opencua/core";
import { ACTION_GOAL_MAX_LENGTH } from "./tool-schemas.js";

/**
 * The goal-focused action map an observation answers with when the caller names an `action_goal`: the read's own
 * controls ranked by how literally their names match the goal's words and by what the read shows they support, the
 * menu paths and step sequences earlier runs proved, and what using each did before. Every name in it passed the
 * knowledge privacy filter; no value, typed text or the goal itself is repeated. History is told apart from the read:
 * a learned control or route is a hint until a read shows it.
 */

/** What a read and the knowledge say about it (see AppKnowledge.recall). */
export type KnowledgeRecall = NonNullable<ReturnType<AppKnowledge["recall"]>>;
type History = NonNullable<KnowledgeRecall["history"]>;
type HistoryControl = History["controls"][number];
export type RouteStep = History["routes"][number]["steps"][number];

/** The most an action map may weigh: it rides on an observation, which is already the costly call. */
export const ACTION_MAP_MAX_BYTES = 4096;
const MAX_TERMS = 12;
const MAX_CONTROLS = 12;
const MAX_COMBOS = 4;
const MAX_MENUS = 6;
const MAX_HINTS = 6;
const MAX_SECONDARY = 3;
const MAX_EFFECTS = 2;

const TEXT_SLOT = "<text>";
const AX_NAME = /^AX[A-Za-z]+$/;
const PRESS = "AXPress";
const SET_VALUE = "AXSetValue";
const NOT_SECONDARY: ReadonlySet<string> = new Set([PRESS, SET_VALUE, "AXScrollToVisible", "AXRaise"]);
const TEXT_ENTRY_ROLES: ReadonlySet<string> = new Set([
	"AXTextField",
	"AXSearchField",
	"AXComboBox",
	"AXTextArea",
	"AXSecureTextField",
]);
const UNTOLD_EFFECTS: ReadonlySet<string> = new Set(["none", "changes"]);
const ASCII_WORD = /^[\x20-\x7e]*$/;
const WORD = /[\p{L}\p{N}]+/gu;

const USE_NOTE =
	"Ranked for action_goal. id: this read's element, act with its token. can: run_steps step types the read shows the element supports (secondary:X = perform_secondary_action X). unconfirmed: text field writability unknown, verify before set_value. did/ends: effects seen in earlier runs, not promises. hints and combos with verified:false are history, not shown live. m: goal-word match 0-100.";

export type ActionMapRead = "complete" | "partial" | "diff_only" | "none";
export type ActionRisk = "overwrites_value" | "app_wide" | "opens_window" | "closes_window";

export interface ActionMapControl {
	readonly id: number;
	readonly role: string;
	/** Absent for a secure field, and when the label did not pass the privacy filter. */
	readonly label?: string;
	readonly can: readonly string[];
	/** Actions the read does not confirm but the role suggests: a guess, never `can`. */
	readonly unconfirmed?: readonly string[];
	/** `no_action`: the read shows no action on it (disabled, or display only); a pointer click is unproven. `unconfirmed`: only a guess. */
	readonly status: "usable" | "secure" | "unconfirmed" | "no_action";
	readonly m: number;
	/** The window kind it is in, when not the document window. */
	readonly in?: string;
	/** How many controls of this read share its role and label: a name alone does not pick it. */
	readonly same?: number;
	readonly did?: readonly string[];
	readonly risk?: readonly ActionRisk[];
}

export interface ActionMapCombo {
	/** `route`: a sequence verified in earlier runs; `effect_chain`: one control opened the window the next is in. */
	readonly from: "route" | "effect_chain";
	readonly steps: readonly RouteStep[];
	/** Per step: the live element it names, several when ambiguous, null when it names none in this read. */
	readonly ids: readonly (number | readonly number[] | null)[];
	/** `ready`: its first step is live; `unconfirmed`: the read cannot tell; `stale`: a whole read lacks a control. */
	readonly status: "ready" | "ambiguous" | "unconfirmed" | "stale";
	readonly verified: boolean;
	readonly ok?: number;
	readonly fail?: number;
	readonly ends?: string;
	readonly m: number;
	readonly risk?: readonly ActionRisk[];
}

export interface ActionMapMenu {
	readonly path: readonly string[];
	readonly from: "live" | "learned" | "both";
	readonly id?: number;
	readonly keys?: string;
	readonly did?: readonly string[];
	readonly m: number;
	readonly risk: readonly ActionRisk[];
}

export interface ActionMapHint {
	readonly name: string;
	readonly role: string;
	/** `not_in_read`: the read covered its window whole and did not have it; `unconfirmed`: the read cannot tell. */
	readonly status: "not_in_read" | "unconfirmed";
	/** The window kind that has to be open for it to show. */
	readonly needs?: string;
	readonly did?: readonly string[];
	readonly uses: number;
	readonly m: number;
}

export interface ActionMap {
	readonly read: ActionMapRead;
	readonly reason?: string;
	/** How many words of the goal were compared, and how many listed entries matched one. */
	readonly terms: number;
	readonly matched: number;
	readonly controls: readonly ActionMapControl[];
	readonly combos: readonly ActionMapCombo[];
	readonly menus: readonly ActionMapMenu[];
	readonly hints: readonly ActionMapHint[];
	/** Entries left out by the caps, and live controls whose names may not be told. */
	readonly omitted?: Readonly<Record<string, number>>;
	/** Whether an action can be undone is never known from a read. */
	readonly reversible: "unknown";
	/** The app version the history was learned under. */
	readonly v?: string;
	readonly use: string;
}

export interface ActionMapInput {
	readonly goal: string;
	readonly state: AppState;
	readonly recall?: KnowledgeRecall | undefined;
	/** The caller capped or scoped the read (max_elements, subtree_of, visible_only): it may leave controls out. */
	readonly partial?: boolean;
}

function asciiWord(word: string): boolean {
	return ASCII_WORD.test(word);
}

function wordsOf(text: string): string[] {
	return normalizeText(text.normalize("NFKC")).match(WORD) ?? [];
}

/** The goal's distinct words, in order: any script, a single letter only outside ASCII (one CJK sign is a word). */
export function goalTerms(goal: string): string[] {
	const words = wordsOf(goal.slice(0, ACTION_GOAL_MAX_LENGTH)).filter((word) => word.length >= 2 || !asciiWord(word));
	return [...new Set(words)].slice(0, MAX_TERMS);
}

function minimumPart(word: string): number {
	return asciiWord(word) ? 4 : 2;
}

function sharedPrefix(left: string, right: string): number {
	let at = 0;
	while (at < left.length && at < right.length && left[at] === right[at]) {
		at += 1;
	}
	return at;
}

function wordMatches(word: string, term: string): boolean {
	if (word === term) {
		return true;
	}
	if (
		(word.includes(term) && term.length >= minimumPart(term)) ||
		(term.includes(word) && word.length >= minimumPart(word))
	) {
		return true;
	}
	const prefix = sharedPrefix(word, term);
	return prefix >= minimumPart(term) && prefix >= Math.ceil(0.8 * Math.min(word.length, term.length));
}

/** The share of the goal's words that the texts hold literally, by word, by a part of one, or by a shared stem. */
export function goalMatch(texts: readonly string[], terms: readonly string[]): number {
	if (terms.length === 0) {
		return 0;
	}
	const words = texts.flatMap(wordsOf);
	const hits = terms.filter((term) => words.some((word) => wordMatches(word, term))).length;
	return Math.round((100 * hits) / terms.length);
}

export function shortRole(role: string): string {
	return role.replace(/^AX/, "").toLowerCase();
}

/** For text, an explicit AXValue writability check outranks the legacy action list. */
function supportsSetValue(element: AXTreeElement): boolean | undefined {
	const advertised = element.actions.includes(SET_VALUE);
	if (!TEXT_ENTRY_ROLES.has(element.role)) {
		return advertised;
	}
	return element.valueSettable ?? (advertised ? true : undefined);
}

function canOf(element: AXTreeElement): string[] {
	const actions = element.actions.filter((action) => AX_NAME.test(action));
	const can: string[] = [];
	if (actions.includes(PRESS)) {
		can.push("click");
	}
	if (supportsSetValue(element)) {
		can.push("set_value");
	}
	const secondary = [...new Set(actions.filter((action) => !NOT_SECONDARY.has(action)))]
		.sort()
		.slice(0, MAX_SECONDARY);
	return [...can, ...secondary.map((action) => `secondary:${action}`)];
}

function isCandidate(element: AXTreeElement): boolean {
	return TEXT_ENTRY_ROLES.has(element.role) || canOf(element).length > 0;
}

function looksSecure(element: AXTreeElement, label?: string): boolean {
	return (
		isSecureElement(element) ||
		(label !== undefined && label !== element.label && isSecureElement({ ...element, label }))
	);
}

function tellingEffects(effects: Readonly<Record<string, number>> | undefined): string[] {
	return Object.entries(effects ?? {})
		.filter(([effect]) => !UNTOLD_EFFECTS.has(effect))
		.sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
		.slice(0, MAX_EFFECTS)
		.map(([effect]) => effect);
}

function effectRisks(effects: readonly string[]): ActionRisk[] {
	const risks: ActionRisk[] = [];
	if (effects.some((effect) => effect.startsWith("opens:"))) {
		risks.push("opens_window");
	}
	if (effects.some((effect) => effect.startsWith("closes:"))) {
		risks.push("closes_window");
	}
	return risks;
}

function openedWindowKey(effect: string): string | undefined {
	if (!effect.startsWith("opens:")) {
		return undefined;
	}
	const kind = effect.slice("opens:".length);
	return kind === "popup" ? "popover" : kind;
}

function readOf(state: AppState, partial: boolean): { read: ActionMapRead; reason?: string } {
	if (state.treeSkipped === true) {
		return { read: "none", reason: "no_tree_requested" };
	}
	if (!state.axAvailable) {
		return { read: "none", reason: "accessibility_unavailable" };
	}
	if (state.windowContentUnavailable === true || state.masked === true) {
		return { read: "none", reason: "content_unreadable" };
	}
	if (state.treeOmitted === true) {
		return { read: "diff_only" };
	}
	return partial || state.elementsTruncated === true || state.readTimedOut === true
		? { read: "partial" }
		: { read: "complete" };
}

interface Ranked<T> {
	readonly value: T;
	readonly score: number;
	readonly order: string;
}

function ranked<T>(entries: readonly Ranked<T>[], cap: number): { kept: T[]; dropped: number } {
	const sorted = [...entries].sort((left, right) => right.score - left.score || left.order.localeCompare(right.order));
	return { kept: sorted.slice(0, cap).map((entry) => entry.value), dropped: Math.max(0, sorted.length - cap) };
}

function order(id: number): string {
	return String(id).padStart(10, "0");
}

/**
 * The action map for `goal` over a read: pure, deterministic for the same read and knowledge, and within
 * {@link ACTION_MAP_MAX_BYTES}. Nothing in it is read from the app beyond `state`.
 */
export function buildActionMap({ goal, state, recall, partial = false }: ActionMapInput): ActionMap {
	const terms = goalTerms(goal);
	const { read, reason } = readOf(state, partial);
	const live = read === "none" || read === "diff_only" ? undefined : recall?.live;
	const history = recall?.history;
	const elements = read === "none" || read === "diff_only" ? [] : state.elements;
	const byId = new Map(elements.map((element) => [element.id, element] as const));
	const learned = new Map((history?.controls ?? []).map((control) => [control.key, control] as const));
	const kinds = new Set(live?.kinds ?? []);
	const omitted: Record<string, number> = {};

	type LiveControl = { element: AXTreeElement; label?: string; key?: string; in?: string; secure: boolean };
	const named: LiveControl[] = [];
	if (live !== undefined) {
		const secureIds = new Set(live.secure);
		for (const [id, control] of live.controls) {
			const element = byId.get(id);
			if (element === undefined || secureIds.has(id)) {
				continue;
			}
			if (looksSecure(element, control.label)) {
				named.push({ element, secure: true });
			} else {
				named.push({ element, label: control.label, key: control.key, in: control.in, secure: false });
			}
		}
		for (const id of secureIds) {
			const element = byId.get(id);
			if (element !== undefined) {
				named.push({ element, secure: true });
			}
		}
		const listed = new Set([
			...named.map((control) => control.element.id),
			...live.menus.map((menu) => menu.elementId),
		]);
		const unnamed = elements.filter((element) => !listed.has(element.id) && isCandidate(element)).length;
		if (unnamed > 0) {
			omitted["unnamed"] = unnamed;
		}
	} else {
		for (const element of elements) {
			if (element.role !== "AXMenuItem" && isCandidate(element)) {
				named.push({ element, secure: looksSecure(element) });
			}
		}
	}
	const sameCount = new Map<string, number>();
	const liveByLabel = new Map<string, LiveControl[]>();
	const historyByLabel = new Map<string, HistoryControl[]>();
	const addToBucket = <T>(buckets: Map<string, T[]>, label: string, item: T): void => {
		const bucket = buckets.get(label);
		if (bucket === undefined) {
			buckets.set(label, [item]);
		} else {
			bucket.push(item);
		}
	};
	for (const control of named) {
		if (control.label === undefined) {
			continue;
		}
		const label = normalizeText(control.label);
		const key = `${control.element.role}|${label}`;
		sameCount.set(key, (sameCount.get(key) ?? 0) + 1);
		if (history !== undefined) {
			addToBucket(liveByLabel, label, control);
		}
	}
	for (const control of history?.controls ?? []) {
		addToBucket(historyByLabel, normalizeText(control.label), control);
	}

	const controls = ranked(
		named.map((control): Ranked<ActionMapControl> => {
			const { element } = control;
			const can = control.secure ? [] : canOf(element);
			const guess = !control.secure && supportsSetValue(element) === undefined ? ["set_value"] : [];
			const known = control.key === undefined ? undefined : learned.get(control.key);
			const did = tellingEffects(known?.effects);
			const role = shortRole(element.role);
			const labelForRanking = live === undefined && !control.secure ? element.label : control.label;
			const m = goalMatch(control.secure ? [role] : [labelForRanking ?? role, ...did], terms);
			const status = control.secure
				? "secure"
				: can.length > 0
					? "usable"
					: guess.length > 0
						? "unconfirmed"
						: "no_action";
			const risk = [
				...(!control.secure && can.includes("set_value") && (element.value ?? "").length > 0
					? (["overwrites_value"] as const)
					: []),
				...effectRisks(did),
			];
			const same =
				control.label === undefined ? 0 : (sameCount.get(`${element.role}|${normalizeText(control.label)}`) ?? 0);
			const support = status === "usable" ? 30 : status === "unconfirmed" ? 15 : status === "secure" ? 10 : 0;
			return {
				value: {
					id: element.id,
					role,
					...(control.secure || control.label === undefined ? {} : { label: control.label }),
					can,
					...(guess.length === 0 ? {} : { unconfirmed: guess }),
					status,
					m,
					...(control.in === undefined || control.in === "document" ? {} : { in: control.in }),
					...(same > 1 ? { same } : {}),
					...(did.length === 0 ? {} : { did }),
					...(risk.length === 0 ? {} : { risk }),
				},
				score: m * 2 + support + (did.length > 0 ? 15 : 0) + Math.min(known?.uses ?? 0, 10),
				order: order(element.id),
			};
		}),
		MAX_CONTROLS,
	);

	const liveIdsNamed = (name: string): number[] => {
		const parsed = parseControlName(name);
		const label = normalizeText(parsed.label);
		return (liveByLabel.get(label) ?? [])
			.filter((control) => parsed.role === undefined || shortRole(control.element.role) === parsed.role)
			.map((control) => control.element.id)
			.sort((left, right) => left - right);
	};
	const historyNamed = (name: string): HistoryControl | undefined => {
		const parsed = parseControlName(name);
		const label = normalizeText(parsed.label);
		return historyByLabel
			.get(label)
			?.find((control) => parsed.role === undefined || shortRole(control.role) === parsed.role);
	};
	const liveById = new Map(
		named.filter((control) => !control.secure).map((control) => [control.element.id, control.element] as const),
	);
	/** Whether this read shows the element supports what the step first does. */
	const supports = (step: RouteStep, id: number): boolean => {
		if (!("control" in step)) {
			return step.type === "invoke_menu";
		}
		const element = liveById.get(id);
		if (element === undefined) {
			return false;
		}
		if (step.type === "click") {
			return element.actions.includes(PRESS);
		}
		if (step.type === "set_value") {
			return supportsSetValue(element) === true;
		}
		return element.actions.includes(step.action) && (step.action !== SET_VALUE || supportsSetValue(element) === true);
	};
	const menuKey = (path: readonly string[]): string => path.map(normalizeText).join(" > ");
	const liveMenuIds = new Map((live?.menus ?? []).map((menu) => [menuKey(menu.path), menu.elementId] as const));
	const complete = read === "complete";

	const comboOf = (
		from: ActionMapCombo["from"],
		steps: readonly RouteStep[],
		extra: Pick<ActionMapCombo, "ok" | "fail" | "ends">,
		texts: readonly string[],
	): Ranked<ActionMapCombo> => {
		const ids = steps.map((step): number | number[] | null => {
			if ("control" in step) {
				const found = liveIdsNamed(step.control);
				return found.length === 0 ? null : found.length === 1 ? (found[0] ?? null) : found;
			}
			return step.type === "invoke_menu" ? (liveMenuIds.get(menuKey(step.path)) ?? null) : null;
		});
		const stale = steps.some((step, index) => {
			if (!("control" in step) || ids[index] !== null) {
				return false;
			}
			const known = historyNamed(step.control);
			return complete && known !== undefined && kinds.has(known.in);
		});
		const first = steps[0];
		const firstId = ids[0];
		const firstLive = first !== undefined && typeof firstId === "number" && supports(first, firstId);
		const status: ActionMapCombo["status"] = stale
			? "stale"
			: Array.isArray(firstId)
				? "ambiguous"
				: !firstLive
					? "unconfirmed"
					: ids.some(Array.isArray)
						? "ambiguous"
						: "ready";
		const effects = extra.ends === undefined ? [] : [extra.ends];
		const risk = [
			...(steps.some((step) => step.type === "invoke_menu") ? (["app_wide"] as const) : []),
			...effectRisks(effects),
		];
		const m = goalMatch([...texts, ...effects], terms);
		const support = status === "ready" ? 30 : status === "stale" ? -30 : 0;
		return {
			value: {
				from,
				steps,
				ids,
				status,
				verified: from === "route",
				...(extra.ok === undefined ? {} : { ok: extra.ok }),
				...(extra.fail === undefined || extra.fail === 0 ? {} : { fail: extra.fail }),
				...(extra.ends === undefined ? {} : { ends: extra.ends }),
				m,
				...(risk.length === 0 ? {} : { risk }),
			},
			score: m * 2 + support + (from === "route" ? 20 + Math.min(extra.ok ?? 0, 10) - 2 * (extra.fail ?? 0) : 0),
			order: `${from}|${JSON.stringify(steps)}`,
		};
	};
	const stepTexts = (steps: readonly RouteStep[]): string[] =>
		steps.flatMap((step) =>
			"control" in step ? [parseControlName(step.control).label] : step.type === "invoke_menu" ? step.path : [],
		);

	const routeCombos = (history?.routes ?? []).map((route) =>
		comboOf(
			"route",
			route.steps,
			{ ok: route.ok, fail: route.fail, ...(route.ends === "verified" ? {} : { ends: route.ends }) },
			stepTexts(route.steps),
		),
	);
	const routePrefixes = new Set((history?.routes ?? []).map((route) => JSON.stringify(route.steps.slice(0, 2))));
	const windowOpeners: { step: RouteStep; window: string; effect: string }[] = [
		...(history?.controls ?? []).flatMap((control) =>
			Object.keys(control.effects).flatMap((effect) => {
				const window = openedWindowKey(effect);
				return window === undefined
					? []
					: [{ step: { type: "click" as const, control: control.name }, window, effect }];
			}),
		),
		...(history?.menus ?? []).flatMap((menu) =>
			Object.keys(menu.effects).flatMap((effect) => {
				const window = openedWindowKey(effect);
				return window === undefined
					? []
					: [{ step: { type: "invoke_menu" as const, path: [...menu.path] }, window, effect }];
			}),
		),
	];
	const unverifiedChains = windowOpeners.flatMap(({ step, window, effect }) =>
		(history?.controls ?? [])
			.filter((target) => target.in === window || (window === "popover" && target.in.startsWith("popover")))
			.map(
				(target): RouteStep =>
					TEXT_ENTRY_ROLES.has(target.role)
						? { type: "set_value", control: target.name, value: TEXT_SLOT }
						: { type: "click", control: target.name },
			)
			.map((next) => [step, next])
			.filter((steps) => !routePrefixes.has(JSON.stringify(steps)))
			.map((steps) => comboOf("effect_chain", steps, { ends: effect }, stepTexts(steps)))
			.filter((combo) => combo.value.m > 0),
	);
	const combos = ranked([...routeCombos, ...unverifiedChains], MAX_COMBOS);

	const menuEntries = new Map<string, Ranked<ActionMapMenu>>();
	for (const menu of live?.menus ?? []) {
		const m = goalMatch(menu.path, terms);
		menuEntries.set(menuKey(menu.path), {
			value: { path: [...menu.path], from: "live", id: menu.elementId, m, risk: ["app_wide"] },
			score: m * 2 + 30,
			order: menuKey(menu.path),
		});
	}
	for (const menu of history?.menus ?? []) {
		const key = menuKey(menu.path);
		const id = liveMenuIds.get(key);
		const did = tellingEffects(menu.effects);
		const m = goalMatch([...menu.path, ...did], terms);
		menuEntries.set(key, {
			value: {
				path: [...menu.path],
				from: id === undefined ? "learned" : "both",
				...(id === undefined ? {} : { id }),
				...(menu.keys === undefined ? {} : { keys: menu.keys }),
				...(did.length === 0 ? {} : { did }),
				m,
				risk: ["app_wide", ...effectRisks(did)],
			},
			score: m * 2 + (id === undefined ? 0 : 30) + 15 + Math.min(menu.uses, 10),
			order: key,
		});
	}
	const menus = ranked([...menuEntries.values()], MAX_MENUS);

	const shownKeys = new Set(named.flatMap((control) => (control.key === undefined ? [] : [control.key])));
	const hints = ranked(
		(history?.controls ?? [])
			.filter((control) => !shownKeys.has(control.key))
			.map((control): Ranked<ActionMapHint> => {
				const did = tellingEffects(control.effects);
				const m = goalMatch([control.label, ...did], terms);
				const windowShown = kinds.has(control.in);
				return {
					value: {
						name: control.name,
						role: shortRole(control.role),
						status: complete && windowShown ? "not_in_read" : "unconfirmed",
						...(windowShown || control.in === "document" ? {} : { needs: control.in }),
						...(did.length === 0 ? {} : { did }),
						uses: control.uses,
						m,
					},
					score:
						m * 2 + Math.min(control.uses, 10) + (did.length > 0 ? 5 : 0) - (complete && windowShown ? 20 : 0),
					order: control.key,
				};
			}),
		MAX_HINTS,
	);

	for (const [list, result] of Object.entries({ controls, combos, menus, hints })) {
		if (result.dropped > 0) {
			omitted[list] = result.dropped;
		}
	}
	return fitBestOfEachFirst(
		{
			read,
			...(reason === undefined ? {} : { reason }),
			terms: terms.length,
			matched: 0,
			controls: [],
			combos: [],
			menus: [],
			hints: [],
			reversible: "unknown",
			...(history?.version === undefined ? {} : { v: history.version }),
			use: USE_NOTE,
		},
		{ controls: controls.kept, combos: combos.kept, menus: menus.kept, hints: hints.kept },
		omitted,
	);
}

type Lists = Pick<ActionMap, "controls" | "combos" | "menus" | "hints">;

function fits(map: ActionMap): boolean {
	return Buffer.byteLength(JSON.stringify(map)) <= ACTION_MAP_MAX_BYTES;
}

function fitBestOfEachFirst(base: ActionMap, lists: Lists, omitted: Record<string, number>): ActionMap {
	const kept: { [K in keyof Lists]: Lists[K][number][] } = { controls: [], combos: [], menus: [], hints: [] };
	const keys = ["controls", "combos", "menus", "hints"] as const;
	const queue: { list: keyof Lists; value: Lists[keyof Lists][number] }[] = [];
	const longest = Math.max(...Object.values(lists).map((list) => list.length));
	for (let index = 0; index < longest; index += 1) {
		for (const list of keys) {
			const value = lists[list][index];
			if (value !== undefined) {
				queue.push({ list, value });
			}
		}
	}
	const { v, ...fixed } = base;
	let version = v;
	const assembled = (): ActionMap => {
		const all = [...kept.controls, ...kept.combos, ...kept.menus, ...kept.hints];
		const counts = { ...omitted };
		for (const key of keys) {
			const left = lists[key].length - kept[key].length;
			if (left > 0) {
				counts[key] = (counts[key] ?? 0) + left;
			}
		}
		return {
			...fixed,
			...(version === undefined ? {} : { v: version }),
			matched: all.filter((entry) => entry.m > 0).length,
			...kept,
			...(Object.keys(counts).length === 0 ? {} : { omitted: counts }),
		};
	};
	if (version !== undefined && !fits(assembled())) {
		version = undefined;
	}
	for (const entry of queue) {
		const list: unknown[] = kept[entry.list];
		list.push(entry.value);
		if (!fits(assembled())) {
			list.pop();
		}
	}
	return assembled();
}

/** The map for a target that has no app read to rank (system UI, a whole display): it says so instead of guessing. */
export function unsupportedActionMap(goal: string, reason: string): ActionMap {
	const map: ActionMap = {
		read: "none",
		reason,
		terms: goalTerms(goal).length,
		matched: 0,
		controls: [],
		combos: [],
		menus: [],
		hints: [],
		reversible: "unknown",
		use: USE_NOTE,
	};
	return fits(map) ? map : { ...map, reason: "unsupported" };
}

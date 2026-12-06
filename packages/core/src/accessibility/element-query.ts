import { AX_PRESS_ACTION } from "../computer/actions.js";
import { areSynonyms, hasSynonyms } from "./intent-match.js";
import { normalizeText } from "./normalize-text.js";
import type { AXTreeElement } from "./types.js";

export { normalizeText };

/**
 * What a caller means when it names a control: any combination of constraints, all of which
 * must hold. Roles are matched without the AX prefix and without case, labels are compared
 * with whitespace collapsed, and the text needles are case-insensitive substrings.
 */
export interface ElementQuery {
	readonly role?: string;
	readonly label?: string;
	readonly labelContains?: string;
	readonly valueContains?: string;
	readonly text?: string;
}

export interface ElementMatch {
	readonly element: AXTreeElement;
	readonly score: number;
	/** Which constraints this element satisfied, plus the traits that lifted its rank. */
	readonly matchedBy: readonly string[];
}

const ROLE_PREFIX = "ax";
const SCORE_LABEL = 40;
const SCORE_LABEL_CONTAINS = 25;
const SCORE_TEXT_ON_LABEL = 18;
const SCORE_TEXT_ON_VALUE = 14;
const SCORE_VALUE_CONTAINS = 12;
const SCORE_ROLE = 6;
const SCORE_PRESSABLE = 8;
const SCORE_ACTIONS = 2;
const SCORE_VISIBLE = 1;
/** A substring needle that is the whole label, or that the label starts with, is closer to what was named. */
const SCORE_EXACT_LABEL = 25;
const SCORE_LABEL_PREFIX = 10;
/** The app's own control over one in a web page it shows (Safari's address field over a form's "Email address"). */
const SCORE_NATIVE = 6;
const MIN_TOKEN_LENGTH = 3;
const WEB_AREA_ROLE = "AXWebArea";

function normalizeRole(role: string): string {
	const normalized = normalizeText(role);
	return normalized.startsWith(ROLE_PREFIX) ? normalized.slice(ROLE_PREFIX.length) : normalized;
}

/**
 * Whether an element's role is the wanted one. A tree repeats a handful of roles, so each distinct role is
 * normalized once per call instead of once per element.
 */
function roleMatcher(queryRole: string): (elementRole: string) => boolean {
	const wanted = normalizeRole(queryRole);
	const verdicts = new Map<string, boolean>();
	return (elementRole) => {
		let verdict = verdicts.get(elementRole);
		if (verdict === undefined) {
			verdict = normalizeRole(elementRole) === wanted;
			verdicts.set(elementRole, verdict);
		}
		return verdict;
	};
}

/** A query with every needle normalized once, so matching an element never re-normalizes the query. */
interface CompiledQuery {
	readonly role: ((elementRole: string) => boolean) | undefined;
	readonly label: string | undefined;
	readonly labelContains: string | undefined;
	readonly valueContains: string | undefined;
	readonly text: string | undefined;
}

function normalizedNeedle(value: string | undefined): string | undefined {
	return value === undefined ? undefined : normalizeText(value);
}

function compileQuery(query: ElementQuery): CompiledQuery {
	return {
		role: query.role === undefined ? undefined : roleMatcher(query.role),
		label: normalizedNeedle(query.label),
		labelContains: normalizedNeedle(query.labelContains),
		valueContains: normalizedNeedle(query.valueContains),
		text: normalizedNeedle(query.text),
	};
}

function hasConstraint(query: ElementQuery): boolean {
	for (const value of [query.role, query.label, query.labelContains, query.valueContains, query.text]) {
		if (value !== undefined && normalizeText(value).length > 0) {
			return true;
		}
	}
	return false;
}

function matchOne(element: AXTreeElement, query: CompiledQuery, inWebPage: boolean): ElementMatch | undefined {
	const matchedBy: string[] = [];
	let score = 0;

	if (query.role !== undefined) {
		if (!query.role(element.role)) {
			return undefined;
		}
		matchedBy.push("role");
		score += SCORE_ROLE;
	}
	const label = normalizeText(element.label);
	if (query.label !== undefined) {
		if (query.label.length === 0 || label !== query.label) {
			return undefined;
		}
		matchedBy.push("label");
		score = Math.max(score, SCORE_LABEL);
	}
	if (query.labelContains !== undefined) {
		if (query.labelContains.length === 0 || !label.includes(query.labelContains)) {
			return undefined;
		}
		matchedBy.push("label_contains");
		score = Math.max(score, SCORE_LABEL_CONTAINS);
	}
	const value = normalizeText(element.value);
	if (query.valueContains !== undefined) {
		if (query.valueContains.length === 0 || !value.includes(query.valueContains)) {
			return undefined;
		}
		matchedBy.push("value_contains");
		score = Math.max(score, SCORE_VALUE_CONTAINS);
	}
	if (query.text !== undefined) {
		const wanted = query.text;
		if (wanted.length === 0) {
			return undefined;
		}
		const onLabel = label.includes(wanted);
		if (!onLabel && !value.includes(wanted)) {
			return undefined;
		}
		matchedBy.push("text");
		score = Math.max(score, onLabel ? SCORE_TEXT_ON_LABEL : SCORE_TEXT_ON_VALUE);
	}

	const needle = query.labelContains ?? query.text ?? "";
	if (needle.length > 0 && query.label === undefined && label.includes(needle)) {
		score += label === needle ? SCORE_EXACT_LABEL : label.startsWith(needle) ? SCORE_LABEL_PREFIX : 0;
		if (!inWebPage) {
			score += SCORE_NATIVE;
		}
	}
	if (element.actions.includes(AX_PRESS_ACTION)) {
		matchedBy.push("pressable");
		score += SCORE_PRESSABLE;
	} else if (element.actions.length > 0) {
		score += SCORE_ACTIONS;
	}
	if (element.frame.width > 0 && element.frame.height > 0) {
		score += SCORE_VISIBLE;
	}
	return { element, score, matchedBy };
}

function readingOrder(left: AXTreeElement, right: AXTreeElement): number {
	const vertical = left.frame.y - right.frame.y;
	if (vertical !== 0) {
		return vertical;
	}
	const horizontal = left.frame.x - right.frame.x;
	if (horizontal !== 0) {
		return horizontal;
	}
	return left.id - right.id;
}

/**
 * Every element that satisfies the query, best first. Ranking is deterministic: score, then
 * reading order, so the same screen always resolves the same target and a repeated call cannot
 * drift onto a different control. An empty query matches nothing, so no caller can click
 * "whatever is first".
 */
export function matchElements(elements: readonly AXTreeElement[], query: ElementQuery): readonly ElementMatch[] {
	if (!hasConstraint(query)) {
		return [];
	}
	const compiled = compileQuery(query);
	const webPage = webPageElementIds(elements);
	const matches: ElementMatch[] = [];
	for (const element of elements) {
		const match = matchOne(element, compiled, webPage.has(element.id));
		if (match !== undefined) {
			matches.push(match);
		}
	}
	// Among equally good substring matches the shorter label is the closer one.
	const bySubstring = query.label === undefined && (query.labelContains ?? query.text) !== undefined;
	const labelLength = (match: ElementMatch) => (bySubstring ? normalizeText(match.element.label).length : 0);
	return matches.sort(
		(left, right) =>
			right.score - left.score ||
			labelLength(left) - labelLength(right) ||
			readingOrder(left.element, right.element),
	);
}

/** Every element inside a web page (below an AXWebArea) of the read. */
function webPageElementIds(elements: readonly AXTreeElement[]): ReadonlySet<number> {
	const byId = new Map(elements.map((element) => [element.id, element] as const));
	const inside = new Set<number>();
	const pending = elements.filter((element) => element.role === WEB_AREA_ROLE).flatMap((area) => area.children);
	for (let id = pending.pop(); id !== undefined; id = pending.pop()) {
		if (!inside.has(id)) {
			inside.add(id);
			pending.push(...(byId.get(id)?.children ?? []));
		}
	}
	return inside;
}

/** Past this many, bounded selection loses to a full sort: each insertion may shift every kept item. */
const BOUNDED_SELECTION_MAX = 32;

/**
 * The first `limit` items in stable `compare` order: what sorting a copy and slicing returns, without sorting the
 * rest. A near-miss answer names a handful of controls out of a whole tree.
 */
function firstInOrder<T>(items: readonly T[], compare: (left: T, right: T) => number, limit: number): T[] {
	if (limit > BOUNDED_SELECTION_MAX) {
		return [...items].sort(compare).slice(0, limit);
	}
	const kept: T[] = [];
	for (const item of items) {
		// After every kept item it does not precede, so equal items keep their input order.
		let at = kept.length;
		for (
			let previous = kept[at - 1];
			previous !== undefined && compare(item, previous) < 0;
			previous = kept[at - 1]
		) {
			at -= 1;
		}
		if (at >= limit) continue;
		kept.splice(at, 0, item);
		if (kept.length > limit) kept.pop();
	}
	return kept;
}

function queryTokens(query: ElementQuery): readonly string[] {
	const words = [query.label, query.labelContains, query.valueContains, query.text]
		.filter((value): value is string => value !== undefined)
		.join(" ")
		.split(" ")
		.map((word) => normalizeText(word))
		.filter((word) => word.length >= MIN_TOKEN_LENGTH);
	return [...new Set(words)];
}

/**
 * The candidates worth naming when a query found nothing: elements carrying words the query
 * used or a synonym of what it named (Done for OK), or, when a role was given, that role's own
 * controls in reading order, so the caller learns what the screen actually offers instead of
 * guessing again. A synonym is only ever named here: matchElements never returns one, because a
 * match is acted on and verified against, and Post is not the control a caller naming Send chose.
 */
export function suggestNearMisses(
	elements: readonly AXTreeElement[],
	query: ElementQuery,
	limit: number,
): readonly AXTreeElement[] {
	if (limit <= 0 || !hasConstraint(query)) {
		return [];
	}
	const roleMatches = query.role === undefined ? undefined : roleMatcher(query.role);
	const candidates = roleMatches === undefined ? elements : elements.filter((element) => roleMatches(element.role));
	const tokens = queryTokens(query);
	const named = [query.label, query.labelContains, query.text].map(normalizeText).filter(hasSynonyms);
	const overlapping =
		tokens.length === 0 && named.length === 0
			? []
			: candidates
					.map((element) => {
						const label = normalizeText(element.label);
						const value = normalizeText(element.value);
						const haystack = `${label} ${value}`;
						const synonymous = named.some((phrase) => areSynonyms(phrase, label) || areSynonyms(phrase, value));
						return {
							element,
							overlap: tokens.filter((token) => haystack.includes(token)).length + (synonymous ? 1 : 0),
						};
					})
					.filter((candidate) => candidate.overlap > 0);
	if (overlapping.length > 0) {
		return firstInOrder(
			overlapping,
			(left, right) => right.overlap - left.overlap || readingOrder(left.element, right.element),
			limit,
		).map((candidate) => candidate.element);
	}
	if (query.role !== undefined) {
		return firstInOrder(candidates, readingOrder, limit);
	}
	return [];
}

/** One stable line naming the constraints an answer was matched against. */
export function describeQuery(query: ElementQuery): string {
	const parts: string[] = [];
	if (query.role !== undefined) {
		parts.push(`role=${query.role}`);
	}
	if (query.label !== undefined) {
		parts.push(`label=${JSON.stringify(query.label)}`);
	}
	if (query.labelContains !== undefined) {
		parts.push(`label_contains=${JSON.stringify(query.labelContains)}`);
	}
	if (query.valueContains !== undefined) {
		parts.push(`value_contains=${JSON.stringify(query.valueContains)}`);
	}
	if (query.text !== undefined) {
		parts.push(`text=${JSON.stringify(query.text)}`);
	}
	return parts.join(" ");
}

import { describe, expect, it } from "bun:test";

import {
	type ElementMatch,
	type ElementQuery,
	hasElementMatch,
	matchElements,
	suggestNearMisses,
} from "./element-query.js";
import { INTENT_SYNONYM_GROUPS } from "./intent-match.js";
import type { AXTreeElement } from "./types.js";

// The reference re-normalizes the query for every element and sorts every candidate: slow, and plainly the rule.
const norm = (value: string | null | undefined): string =>
	(value ?? "")
		.replace(/[\u2018\u2019\u201A\u201B\u2032]/g, "'")
		.replace(/[\u201C\u201D\u201E\u201F\u2033]/g, '"')
		.replace(/[\u2010-\u2015\u2212]/g, "-")
		.replace(/\s+/g, " ")
		.trim()
		.toLowerCase();
const normRole = (role: string): string => (norm(role).startsWith("ax") ? norm(role).slice(2) : norm(role));
const reading = (left: AXTreeElement, right: AXTreeElement): number =>
	left.frame.y - right.frame.y || left.frame.x - right.frame.x || left.id - right.id;
const constrained = (query: ElementQuery): boolean =>
	[query.role, query.label, query.labelContains, query.valueContains, query.text].some(
		(value) => value !== undefined && norm(value).length > 0,
	);

function insideWebPage(elements: readonly AXTreeElement[]): Set<number> {
	const byId = new Map(elements.map((element) => [element.id, element] as const));
	const inside = new Set<number>();
	const visit = (id: number): void => {
		if (inside.has(id)) return;
		inside.add(id);
		for (const child of byId.get(id)?.children ?? []) visit(child);
	};
	for (const area of elements) if (area.role === "AXWebArea") for (const child of area.children) visit(child);
	return inside;
}

function referenceMatch(elements: readonly AXTreeElement[], query: ElementQuery): ElementMatch[] {
	if (!constrained(query)) return [];
	const webPage = insideWebPage(elements);
	const needle = norm(query.labelContains ?? query.text);
	const bySubstring = query.label === undefined && (query.labelContains ?? query.text) !== undefined;
	const matches: ElementMatch[] = [];
	for (const element of elements) {
		const label = norm(element.label);
		const value = norm(element.value);
		const matchedBy: string[] = [];
		let score = 0;
		if (query.role !== undefined) {
			if (normRole(element.role) !== normRole(query.role)) continue;
			matchedBy.push("role");
			score += 6;
		}
		if (query.label !== undefined) {
			if (norm(query.label).length === 0 || label !== norm(query.label)) continue;
			matchedBy.push("label");
			score = Math.max(score, 40);
		}
		if (query.labelContains !== undefined) {
			if (norm(query.labelContains).length === 0 || !label.includes(norm(query.labelContains))) continue;
			matchedBy.push("label_contains");
			score = Math.max(score, 25);
		}
		if (query.valueContains !== undefined) {
			if (norm(query.valueContains).length === 0 || !value.includes(norm(query.valueContains))) continue;
			matchedBy.push("value_contains");
			score = Math.max(score, 12);
		}
		if (query.text !== undefined) {
			const wanted = norm(query.text);
			if (wanted.length === 0 || !(label.includes(wanted) || value.includes(wanted))) continue;
			matchedBy.push("text");
			score = Math.max(score, label.includes(wanted) ? 18 : 14);
		}
		if (needle.length > 0 && query.label === undefined && label.includes(needle)) {
			score += label === needle ? 25 : label.startsWith(needle) ? 10 : 0;
			if (!webPage.has(element.id)) score += 6;
		}
		if (element.actions.includes("AXPress")) {
			matchedBy.push("pressable");
			score += 8;
		} else if (element.actions.length > 0) {
			score += 2;
		}
		if (element.frame.width > 0 && element.frame.height > 0) score += 1;
		matches.push({ element, score, matchedBy });
	}
	const labelLength = (match: ElementMatch): number => (bySubstring ? norm(match.element.label).length : 0);
	return matches.sort(
		(left, right) =>
			right.score - left.score || labelLength(left) - labelLength(right) || reading(left.element, right.element),
	);
}

// Two different labels of one group; the matcher's index by term has to agree with this scan of the table.
const synonyms = (left: string, right: string): boolean =>
	left !== right && INTENT_SYNONYM_GROUPS.some((group) => group.includes(left) && group.includes(right));

function referenceNearMisses(elements: readonly AXTreeElement[], query: ElementQuery, limit: number): AXTreeElement[] {
	if (limit <= 0 || !constrained(query)) return [];
	const role = query.role;
	const candidates = role === undefined ? [...elements] : elements.filter((e) => normRole(e.role) === normRole(role));
	const words = [query.label, query.labelContains, query.valueContains, query.text]
		.filter((value): value is string => value !== undefined)
		.join(" ")
		.split(" ")
		.map(norm)
		.filter((word) => word.length >= 3);
	const tokens = [...new Set(words)];
	const named = [query.label, query.labelContains, query.text].map(norm);
	const overlapping = candidates
		.map((element) => ({
			element,
			overlap:
				tokens.filter((token) => `${norm(element.label)} ${norm(element.value)}`.includes(token)).length +
				(named.some((phrase) => synonyms(phrase, norm(element.label)) || synonyms(phrase, norm(element.value)))
					? 1
					: 0),
		}))
		.filter((candidate) => candidate.overlap > 0)
		.sort((left, right) => right.overlap - left.overlap || reading(left.element, right.element));
	if (overlapping.length > 0) return overlapping.slice(0, limit).map((candidate) => candidate.element);
	return role === undefined ? [] : candidates.sort(reading).slice(0, limit);
}

describe("#given seeded generated screens and queries #when matched and near misses are suggested #then both equal the reference", () => {
	it("agrees on 400 cases: empty screens, single elements, tied frames, repeated ids and blank needles", () => {
		let state = 99;
		const next = (count: number): number => {
			state = (Math.imul(state, 1103515245) + 12345) >>> 0;
			return (state >>> 16) % count;
		};
		const pick = <T>(items: readonly T[]): T => {
			const item = items[next(items.length)];
			if (item === undefined) throw new Error("empty pool");
			return item;
		};
		const roles = [
			"AXButton",
			"button",
			" AXButton ",
			"AXStaticText",
			"axbutton",
			"AXTextField",
			"",
			"AX",
			"AXWebArea",
		];
		// Texts a needle's suffix matches but the needle does not, and one-letter needles, so a needle that loses or
		// gains a character matches differently.
		const texts = [null, "", "  ", "Save", "save  as", "Save As File", "Open File", " OPEN ", "re:save", "filed"];
		texts.push("Wave", "pen", "as", "s", "\u201CSave\u201D as", "Open\u2013File");
		// Labels a needle below names by another word, so a near miss can come from a synonym alone.
		texts.push("Done", " OK ", "\uc800\uc7a5");
		const needles = ["s", "a", "wave", "open", "", "  ", "button", "AXButton", "save", "Save As", "open file", "fil"];
		needles.push('"save"', "open-file", "ok", "Confirm");
		const actions = [[], ["AXPress"], ["AXShowMenu"], ["AXShowMenu", "AXPress"]];
		const sizes = [0, 1, 2, 6, 25, 60];
		for (let index = 0; index < 400; index += 1) {
			const elements: AXTreeElement[] = Array.from({ length: pick(sizes) }, (_, position) => ({
				id: next(4) === 0 ? 7 : position,
				role: pick(roles),
				label: pick(texts),
				value: pick(texts),
				frame: { x: pick([0, 10]), y: pick([0, 0, 20, 40]), width: pick([0, 30]), height: pick([0, 12]) },
				actions: [...pick(actions)],
				// Ids of other elements, so some sit below a web area and some web areas contain each other.
				children: next(3) === 0 ? [next(8), next(8)] : [],
			}));
			const query: ElementQuery = {
				...(next(2) === 0 ? { role: pick(roles) } : {}),
				...(next(3) === 0 ? { label: pick(needles) } : {}),
				...(next(3) === 0 ? { labelContains: pick(needles) } : {}),
				...(next(4) === 0 ? { valueContains: pick(needles) } : {}),
				...(next(3) === 0 ? { text: pick(needles) } : {}),
			};
			// Limits below and above the bounded selection cutoff, so both selection paths are compared.
			const limit = pick([0, 1, 3, 5, 40]);
			const expected = referenceMatch(elements, query);
			expect(matchElements(elements, query)).toEqual(expected);
			expect(hasElementMatch(elements, query)).toBe(expected.length > 0);
			expect(suggestNearMisses(elements, query, limit)).toEqual(referenceNearMisses(elements, query, limit));
		}
	});
});

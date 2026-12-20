/* Adapted from minpeter/agent-iphone v0.2.0 agent-iphone-core/src/selector.rs (MIT License). */

import type { PhoneAxElement, PhoneRect } from "./types.js";

const ACTIONABLE_ROLES: ReadonlySet<string> = new Set([
	"button",
	"switch",
	"link",
	"tab",
	"text_field",
	"search_field",
]);

export type PhoneTextMatch =
	| { readonly kind: "exact"; readonly text: string }
	| { readonly kind: "contains"; readonly text: string }
	| { readonly kind: "regex"; readonly source: string; readonly regex: RegExp };

export interface PhoneSelector {
	readonly label?: PhoneTextMatch;
	readonly value?: PhoneTextMatch;
	readonly role?: string;
	readonly id?: PhoneTextMatch;
	readonly hint?: PhoneTextMatch;
	readonly within?: PhoneSelector;
	readonly index?: number;
	readonly enabled?: boolean;
	readonly focused?: boolean;
	readonly selected?: boolean;
}

export class PhoneSelectorError extends Error {
	readonly code: "INVALID_ARGUMENT" | "ELEMENT_NOT_FOUND" | "AMBIGUOUS_SELECTOR";
	readonly candidates: readonly PhoneAxElement[] | undefined;

	constructor(
		code: "INVALID_ARGUMENT" | "ELEMENT_NOT_FOUND" | "AMBIGUOUS_SELECTOR",
		message: string,
		candidates?: readonly PhoneAxElement[],
	) {
		super(message);
		this.name = "PhoneSelectorError";
		this.code = code;
		this.candidates = candidates;
	}
}

function nfcTrim(value: string): string {
	return value.normalize("NFC").trim();
}

function makeRegexMatch(source: string): PhoneTextMatch {
	try {
		return { kind: "regex", source, regex: new RegExp(source) };
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		throw new PhoneSelectorError("INVALID_ARGUMENT", `Invalid regex /${source}/: ${reason}`);
	}
}

function matchText(matcher: PhoneTextMatch, rawValue: string | undefined, firstSegmentCounts: boolean): boolean {
	if (rawValue === undefined) return false;
	const norm = nfcTrim(rawValue);
	switch (matcher.kind) {
		case "exact": {
			if (norm === matcher.text) return true;
			if (firstSegmentCounts) {
				const commaIndex = norm.indexOf(", ");
				if (commaIndex > 0 && norm.slice(0, commaIndex) === matcher.text) {
					return true;
				}
			}
			return false;
		}
		case "contains":
			return norm.toLowerCase().includes(matcher.text.toLowerCase());
		case "regex":
			return matcher.regex.test(norm);
	}
}

function isEmptySelector(selector: PhoneSelector): boolean {
	return (
		selector.label === undefined &&
		selector.value === undefined &&
		selector.role === undefined &&
		selector.id === undefined &&
		selector.hint === undefined &&
		selector.within === undefined &&
		selector.index === undefined &&
		selector.enabled === undefined &&
		selector.focused === undefined &&
		selector.selected === undefined
	);
}

function parseQuotedOrBare(input: string, start: number): { readonly value: string; readonly next: number } {
	if (start >= input.length) {
		throw new PhoneSelectorError("INVALID_ARGUMENT", "Expected selector value");
	}
	const ch = input[start];
	if (ch === '"' || ch === "'") {
		let out = "";
		let i = start + 1;
		while (i < input.length) {
			const c = input[i];
			if (c === "\\" && i + 1 < input.length) {
				out += input[i + 1];
				i += 2;
				continue;
			}
			if (c === ch) {
				return { value: out, next: i + 1 };
			}
			out += c;
			i += 1;
		}
		throw new PhoneSelectorError("INVALID_ARGUMENT", `Unterminated quote in selector: ${input}`);
	}
	let i = start;
	while (i < input.length && !/\s/.test(input[i] ?? "")) {
		i += 1;
	}
	return { value: input.slice(start, i), next: i };
}

function parseRegexLiteral(input: string, start: number): { readonly source: string; readonly next: number } {
	let out = "";
	let i = start + 1;
	while (i < input.length) {
		const c = input[i];
		if (c === "\\" && i + 1 < input.length) {
			out += `\\${input[i + 1] ?? ""}`;
			i += 2;
			continue;
		}
		if (c === "/") {
			return { source: out, next: i + 1 };
		}
		out += c;
		i += 1;
	}
	throw new PhoneSelectorError("INVALID_ARGUMENT", `Unterminated regex in selector: ${input}`);
}

function parseBooleanValue(key: string, raw: string): boolean {
	const lower = raw.toLowerCase();
	if (lower === "true" || lower === "1") return true;
	if (lower === "false" || lower === "0") return false;
	throw new PhoneSelectorError("INVALID_ARGUMENT", `Expected boolean for ${key}, got "${raw}"`);
}

export function parsePhoneSelectorString(raw: string): PhoneSelector {
	const trimmed = raw.trim();
	if (trimmed.length === 0) {
		throw new PhoneSelectorError("INVALID_ARGUMENT", "Selector string cannot be empty");
	}

	const keyPattern = /^(label|value|role|id|hint|within|index|enabled|focused|selected)(~=|\/|=)/;
	if (!keyPattern.test(trimmed)) {
		return { label: { kind: "exact", text: nfcTrim(trimmed) } };
	}

	const result: {
		label?: PhoneTextMatch;
		value?: PhoneTextMatch;
		role?: string;
		id?: PhoneTextMatch;
		hint?: PhoneTextMatch;
		within?: PhoneSelector;
		index?: number;
		enabled?: boolean;
		focused?: boolean;
		selected?: boolean;
	} = {};

	let pos = 0;
	while (pos < trimmed.length) {
		while (pos < trimmed.length && /\s/.test(trimmed[pos] ?? "")) pos += 1;
		if (pos >= trimmed.length) break;

		const slice = trimmed.slice(pos);
		const match = keyPattern.exec(slice);
		if (match === null) {
			throw new PhoneSelectorError("INVALID_ARGUMENT", `Unexpected selector token at "${slice}"`);
		}
		const key = match[1] as string;
		const op = match[2] as string;
		pos += key.length + (op === "/" ? 0 : op.length);

		let textMatch: PhoneTextMatch | undefined;
		let bareValue: string | undefined;
		if (op === "/") {
			const parsed = parseRegexLiteral(trimmed, pos);
			pos = parsed.next;
			textMatch = makeRegexMatch(parsed.source);
		} else {
			const parsed = parseQuotedOrBare(trimmed, pos);
			pos = parsed.next;
			bareValue = parsed.value;
			textMatch =
				op === "~="
					? { kind: "contains", text: nfcTrim(parsed.value) }
					: { kind: "exact", text: nfcTrim(parsed.value) };
		}

		switch (key) {
			case "label":
				result.label = textMatch;
				break;
			case "value":
				result.value = textMatch;
				break;
			case "id":
				result.id = textMatch;
				break;
			case "hint":
				result.hint = textMatch;
				break;
			case "role":
				if (op !== "=" || bareValue === undefined) {
					throw new PhoneSelectorError("INVALID_ARGUMENT", "role selector only supports '='");
				}
				result.role = bareValue.trim().toLowerCase();
				break;
			case "within":
				if (op !== "=" || bareValue === undefined) {
					throw new PhoneSelectorError("INVALID_ARGUMENT", "within selector only supports '='");
				}
				result.within = parsePhoneSelectorString(bareValue);
				break;
			case "index": {
				if (op !== "=" || bareValue === undefined) {
					throw new PhoneSelectorError("INVALID_ARGUMENT", "index selector only supports '='");
				}
				const idx = Number(bareValue);
				if (!Number.isInteger(idx) || idx < 0) {
					throw new PhoneSelectorError(
						"INVALID_ARGUMENT",
						`index must be a non-negative integer, got "${bareValue}"`,
					);
				}
				result.index = idx;
				break;
			}
			case "enabled":
				result.enabled = parseBooleanValue(key, bareValue ?? "");
				break;
			case "focused":
				result.focused = parseBooleanValue(key, bareValue ?? "");
				break;
			case "selected":
				result.selected = parseBooleanValue(key, bareValue ?? "");
				break;
		}
	}

	if (isEmptySelector(result)) {
		throw new PhoneSelectorError("INVALID_ARGUMENT", `Empty selector: ${raw}`);
	}
	return result;
}

export function parsePhoneSelector(input: string | Record<string, unknown>): PhoneSelector {
	if (typeof input === "string") {
		return parsePhoneSelectorString(input);
	}
	const out: {
		label?: PhoneTextMatch;
		value?: PhoneTextMatch;
		role?: string;
		id?: PhoneTextMatch;
		hint?: PhoneTextMatch;
		within?: PhoneSelector;
		index?: number;
		enabled?: boolean;
		focused?: boolean;
		selected?: boolean;
	} = {};

	if (typeof input["label"] === "string") out.label = { kind: "exact", text: nfcTrim(input["label"]) };
	if (typeof input["label_contains"] === "string") {
		out.label = { kind: "contains", text: nfcTrim(input["label_contains"]) };
	}
	if (typeof input["label_regex"] === "string") out.label = makeRegexMatch(input["label_regex"]);
	if (typeof input["value"] === "string") out.value = { kind: "exact", text: nfcTrim(input["value"]) };
	if (typeof input["value_contains"] === "string") {
		out.value = { kind: "contains", text: nfcTrim(input["value_contains"]) };
	}
	if (typeof input["id"] === "string") out.id = { kind: "exact", text: nfcTrim(input["id"]) };
	if (typeof input["hint"] === "string") out.hint = { kind: "exact", text: nfcTrim(input["hint"]) };
	if (typeof input["role"] === "string") out.role = input["role"].trim().toLowerCase();
	if (typeof input["enabled"] === "boolean") out.enabled = input["enabled"];
	if (typeof input["focused"] === "boolean") out.focused = input["focused"];
	if (typeof input["selected"] === "boolean") out.selected = input["selected"];
	if (typeof input["index"] === "number") {
		if (!Number.isInteger(input["index"]) || input["index"] < 0) {
			throw new PhoneSelectorError("INVALID_ARGUMENT", "selector.index must be a non-negative integer");
		}
		out.index = input["index"];
	}
	if (typeof input["within"] === "string" || (typeof input["within"] === "object" && input["within"] !== null)) {
		out.within = parsePhoneSelector(input["within"] as string | Record<string, unknown>);
	}

	if (isEmptySelector(out)) {
		throw new PhoneSelectorError("INVALID_ARGUMENT", "Selector object must specify at least one predicate");
	}
	return out;
}

function rectContainsCenter(container: PhoneRect, inner: PhoneRect): boolean {
	const cx = inner.x + inner.width / 2;
	const cy = inner.y + inner.height / 2;
	return (
		cx >= container.x &&
		cx <= container.x + container.width &&
		cy >= container.y &&
		cy <= container.y + container.height
	);
}

function matchesDirectPredicates(element: PhoneAxElement, selector: PhoneSelector): boolean {
	if (selector.label !== undefined && !matchText(selector.label, element.label, true)) return false;
	if (selector.value !== undefined && !matchText(selector.value, element.value, false)) return false;
	if (selector.id !== undefined && !matchText(selector.id, element.identifier, false)) return false;
	if (selector.hint !== undefined && !matchText(selector.hint, element.hint, false)) return false;
	if (selector.role !== undefined && element.role.toLowerCase() !== selector.role) return false;
	if (selector.enabled !== undefined && element.enabled !== selector.enabled) return false;
	if (selector.focused !== undefined && element.focused !== selector.focused) return false;
	if (selector.selected !== undefined && element.selected !== selector.selected) return false;
	return true;
}

export function findPhoneElements(
	elements: readonly PhoneAxElement[],
	selectorInput: string | Record<string, unknown> | PhoneSelector,
): readonly PhoneAxElement[] {
	const selector: PhoneSelector =
		typeof selectorInput === "string"
			? parsePhoneSelectorString(selectorInput)
			: "label" in selectorInput &&
					(typeof selectorInput.label === "string" ||
						"label_contains" in selectorInput ||
						"label_regex" in selectorInput)
				? parsePhoneSelector(selectorInput as Record<string, unknown>)
				: (selectorInput as PhoneSelector);

	const containers = selector.within !== undefined ? findPhoneElements(elements, selector.within) : undefined;

	const matched = elements.filter((element) => {
		if (!matchesDirectPredicates(element, selector)) return false;
		if (containers !== undefined) {
			return containers.some(
				(container) => container.index !== element.index && rectContainsCenter(container.frame, element.frame),
			);
		}
		return true;
	});

	if (selector.index !== undefined) {
		const picked = matched[selector.index];
		return picked === undefined ? [] : [picked];
	}
	return matched;
}

export function resolveOnePhoneElement(
	elements: readonly PhoneAxElement[],
	selectorInput: string | Record<string, unknown> | PhoneSelector,
): PhoneAxElement {
	const matches = findPhoneElements(elements, selectorInput);
	if (matches.length === 0) {
		throw new PhoneSelectorError("ELEMENT_NOT_FOUND", "No iOS/iPadOS element matched selector");
	}
	if (matches.length === 1) {
		return matches[0] as PhoneAxElement;
	}
	const actionable = matches.filter((el) => el.actionable || ACTIONABLE_ROLES.has(el.role.toLowerCase()));
	if (actionable.length === 1) {
		return actionable[0] as PhoneAxElement;
	}
	throw new PhoneSelectorError(
		"AMBIGUOUS_SELECTOR",
		`Selector matched ${String(matches.length)} elements; add role=, within=, or index= to disambiguate`,
		matches,
	);
}

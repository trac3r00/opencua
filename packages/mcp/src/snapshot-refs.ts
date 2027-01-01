import { ToolFailure, type ToolFailureFields } from "@opencua/core/light";
import type { ToolContent, ToolResult } from "./tool-result.js";

const STALE_REF: ToolFailureFields = {
	code: "STALE_REF",
	delivery: "not_sent",
	retry: "safe",
	hint: "Observe the app again and use only that snapshot's refs and token.",
};

/** A ref or token that no longer names the current observation, caught before anything is sent. */
export function staleRef(message: string): ToolFailure {
	return new ToolFailure(message, STALE_REF);
}

export class StaleElementRef extends ToolFailure {
	constructor() {
		super("STALE_REF: the element ref does not belong to the supplied observation_token; observe again.", STALE_REF);
		this.name = "StaleElementRef";
	}
}

/** Numeric strings remain supported; explicit refs bind the id to the exact one-use observation. */
export function resolveSnapshotRefs(input: unknown, tool?: string): unknown {
	if (!isJsonObject(input)) return input;
	// Resolve every lane before dispatch, copying only paths containing explicit refs. Nested
	// arguments cannot choose their own token: only the top-level run_parallel batches can.
	const visit = (value: unknown, key: string, token: unknown, depth: number): unknown => {
		if (depth > 256) throw new StaleElementRef();
		if (key === "element_index" && typeof value === "string" && value.startsWith("@")) {
			const match = /^@([^:]+):e(\d+)$/.exec(value);
			if (match === null || match[1] !== token || !isElementId(match[2])) throw new StaleElementRef();
			return match[2];
		}
		if (Array.isArray(value)) {
			const batches = tool === "run_parallel" && depth === 1 && key === "batches";
			let copy: unknown[] | undefined;
			for (let i = 0; i < value.length; i++) {
				const item: unknown = value[i];
				const lane = batches && isJsonObject(item) ? item["observation_token"] : token;
				const resolved = visit(item, "", lane, depth + 1);
				if (resolved !== item) {
					copy ??= value.slice();
					copy[i] = resolved;
				}
			}
			return copy ?? value;
		}
		if (!isJsonObject(value)) return value;
		let copy: Record<string, unknown> | undefined;
		for (const field of Object.keys(value)) {
			const item = value[field];
			const resolved = visit(item, field, token, depth + 1);
			if (resolved !== item) {
				copy ??= { ...value };
				copy[field] = resolved;
			}
		}
		return copy ?? value;
	};
	return visit(input, "", input["observation_token"], 0);
}

/** The JSON object a text item holds, or undefined for any other text. */
export function parseJsonObject(text: string): Record<string, unknown> | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return undefined;
	}
	return isJsonObject(parsed) ? parsed : undefined;
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isElementId(value: unknown): boolean {
	const id = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
	return typeof id === "number" && Number.isSafeInteger(id) && id >= 0;
}

/** Whether a value names an element: an `id` or `element_index` field anywhere in it, or a table row. */
function namesElement(value: unknown): boolean {
	if (Array.isArray(value)) return value.some(namesElement);
	if (typeof value === "object" && value !== null) {
		for (const [key, entry] of Object.entries(value)) {
			if (key === "id" || key === "element_index" ? isElementId(entry) : namesElement(entry)) return true;
		}
		return false;
	}
	return namesRow(value);
}

function namesRow(value: unknown): boolean {
	if (typeof value !== "string") return false;
	const match = /^(\d+)\t/.exec(value);
	return match !== null && Number.isSafeInteger(Number(match[1]));
}

function namesAnyElement(payload: Record<string, unknown>): boolean {
	if (namesElement(payload["elements"]) || namesElement(payload["matches"]) || namesElement(payload["nearMisses"])) {
		return true;
	}
	const changes = payload["axChanges"];
	if (typeof changes === "object" && changes !== null) {
		if ("added" in changes && namesElement(changes.added)) return true;
		if (
			"changed" in changes &&
			Array.isArray(changes.changed) &&
			changes.changed.some(
				(change) =>
					typeof change === "object" && change !== null && "after" in change && namesElement(change.after),
			)
		) {
			return true;
		}
	}
	const rows = payload["element_rows"];
	return Array.isArray(rows) && rows.some(namesRow);
}

/**
 * Say how to write a ref for the ids a payload names: `@<token>:e<id>`, which binds an id to this exact observation.
 * One template instead of one ref per id: the map repeated the 36-character token for every element and was a third of
 * an observation's bytes. A payload without a token or without ids comes back as the same object.
 */
export function withSnapshotRefFormat(payload: Record<string, unknown>): Record<string, unknown> {
	const token = payload["observation_token"];
	if (typeof token !== "string" || !namesAnyElement(payload)) return payload;
	return { ...payload, element_ref_format: `@${token}:e{id}` };
}

/** {@link withSnapshotRefFormat} for one content item: JSON object text gains the template, anything else is kept. */
export function withSnapshotRefText(item: ToolContent): ToolContent {
	if (item.type !== "text") return item;
	const payload = parseJsonObject(item.text);
	if (payload === undefined) return item;
	const projected = withSnapshotRefFormat(payload);
	return projected === payload ? item : { ...item, text: JSON.stringify(projected) };
}

export function withSnapshotRefs(result: ToolResult): ToolResult {
	return { ...result, content: result.content.map(withSnapshotRefText) };
}

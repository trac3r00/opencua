import type { ToolContent, ToolResult } from "./tool-result.js";

/**
 * Test support: deterministic tool results shaped like what tools answer (tokens, element ids in every place the
 * snapshot-ref projection looks, table rows, diffs, timing, indented and non-JSON text), for differential tests of
 * the result wrapper. `next(count)` returns an integer in [0, count).
 */
export function seededPicker(seed: number): {
	readonly next: (count: number) => number;
	readonly pick: <T>(items: readonly T[]) => T;
} {
	let state = seed >>> 0;
	const next = (count: number): number => {
		state = (Math.imul(state, 1103515245) + 12345) >>> 0;
		return (state >>> 16) % count;
	};
	const pick = <T>(items: readonly T[]): T => {
		const item = items[next(items.length)];
		if (item === undefined) throw new Error("empty pool");
		return item;
	};
	return { next, pick };
}

const IDS: readonly unknown[] = [0, 1, 42, -1, 1.5, "7", "07", "x", "", null, 2 ** 53, true, Number.POSITIVE_INFINITY];
const ROWS: readonly unknown[] = ["12\tButton\tSave", "0\t", "x\tText", "", "-3\tRow", "007\tCell", 5, "\t"];

export function seededPayload(seed: number): Record<string, unknown> {
	const { next, pick } = seededPicker(seed);
	const control = (): Record<string, unknown> =>
		next(3) === 0 ? { role: "AXButton", nested: { id: pick(IDS) } } : { id: pick(IDS), role: "AXButton" };
	const list = (): unknown[] =>
		Array.from({ length: pick([0, 0, 1, 3]) }, () => (next(4) === 0 ? pick(ROWS) : control()));
	const payload: Record<string, unknown> = {};
	if (next(5) !== 0) payload["observation_token"] = pick(["tok-a", "", 5, "3f0c2a8e-1b7d"]);
	if (next(2) === 0) payload["elements"] = list();
	if (next(3) === 0) payload["element_rows"] = Array.from({ length: pick([0, 1, 4]) }, () => pick(ROWS));
	if (next(3) === 0)
		payload["matches"] = list().map((entry) => (next(2) === 0 ? { element_index: pick(IDS) } : entry));
	if (next(4) === 0) payload["nearMisses"] = list();
	if (next(3) === 0) {
		payload["axChanges"] = pick([
			{ added: list(), removed: list(), changed: [{ before: control(), after: control() }, "junk"] },
			{ removed: list() },
			{ changed: [{ before: control() }] },
			[control()],
			"none",
		]);
	}
	if (next(4) === 0) payload["timing_ms"] = pick([{ capture: 3 }, [4, 5], null, 7]);
	if (next(6) === 0) payload["element_ref_format"] = "stale";
	if (next(8) === 0) Object.defineProperty(payload, "__proto__", { value: { id: 1 }, enumerable: true });
	if (next(3) === 0) payload["note"] = pick(["plain", "line\nbreak", "\u2028", "e\u0301"]);
	return payload;
}

/** Up to three content items: compact, indented or non-object JSON text, plain text and images, in any order. */
export function seededToolResult(seed: number): ToolResult {
	const { next, pick } = seededPicker(seed);
	const item = (index: number): ToolContent => {
		switch (next(7)) {
			case 0:
				return { type: "image", data: "aW1hZ2U=", mimeType: "image/png" };
			case 1:
				return { type: "text", text: pick(["plain response", "[1,2]", "null", '"text"', "{broken"]) };
			case 2:
				return { type: "text", text: JSON.stringify(seededPayload(seed * 31 + index), null, 2) };
			default:
				return { type: "text", text: JSON.stringify(seededPayload(seed * 31 + index)) };
		}
	};
	const content = Array.from({ length: pick([0, 1, 1, 2, 3]) }, (_, index) => item(index));
	const isError = [undefined, true, false][next(3)];
	return isError === undefined ? { content } : { content, isError };
}

export function seededTiming(seed: number): { total: number; [key: string]: number | undefined } {
	const { next, pick } = seededPicker(seed);
	return {
		total: pick([0, 12.5, 1e21, Number.NaN]),
		...(next(2) === 0 ? { handler: 3 } : {}),
		...(next(3) === 0 ? { bytes: 2048 } : {}),
		...(next(4) === 0 ? { capture: undefined } : {}),
	};
}

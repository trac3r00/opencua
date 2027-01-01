import { describe, expect, it } from "bun:test";
import { seededToolResult } from "./seeded-tool-results.js";
import { StaleElementRef, resolveSnapshotRefs, withSnapshotRefs } from "./snapshot-refs.js";
import { type ToolResult, textResult } from "./tool-result.js";

/** Every id the payload names, collected in full, then the template when there is a token and at least one id. */
function referenceWithSnapshotRefs(result: ToolResult): ToolResult {
	const content = result.content.map((item) => {
		if (item.type !== "text") return item;
		let parsed: unknown;
		try {
			parsed = JSON.parse(item.text);
		} catch {
			return item;
		}
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return item;
		const payload = Object.fromEntries(Object.entries(parsed));
		const token = payload["observation_token"];
		if (typeof token !== "string") return item;
		const ids = new Set<number>();
		const collect = (value: unknown): void => {
			if (Array.isArray(value)) {
				for (const entry of value) collect(entry);
			} else if (typeof value === "object" && value !== null) {
				for (const [key, entry] of Object.entries(value)) {
					if (key === "id" || key === "element_index") {
						const id = typeof entry === "string" && /^\d+$/.test(entry) ? Number(entry) : entry;
						if (typeof id === "number" && Number.isSafeInteger(id) && id >= 0) ids.add(id);
					} else collect(entry);
				}
			} else if (typeof value === "string" && /^\d+\t/.test(value)) {
				ids.add(Number(value.split("\t", 1)[0]));
			}
		};
		for (const field of ["elements", "matches", "nearMisses"]) collect(payload[field]);
		const changes = payload["axChanges"];
		if (typeof changes === "object" && changes !== null) {
			if ("added" in changes) collect(changes.added);
			if ("changed" in changes && Array.isArray(changes.changed)) {
				for (const change of changes.changed) {
					if (typeof change === "object" && change !== null && "after" in change) collect(change.after);
				}
			}
		}
		const rows = payload["element_rows"];
		if (Array.isArray(rows)) {
			for (const row of rows) {
				if (typeof row !== "string") continue;
				// An empty column is not id zero, even though Number("") is zero.
				const [column, role] = row.split("\t", 2);
				if (role === undefined || !column || !/^\d+$/.test(column)) continue;
				const id = Number(column);
				if (Number.isSafeInteger(id) && id >= 0) ids.add(id);
			}
		}
		if (ids.size === 0) return item;
		return { ...item, text: JSON.stringify({ ...payload, element_ref_format: `@${token}:e{id}` }) };
	});
	return { ...result, content };
}

describe("snapshot refs", () => {
	it("#given a matching token #when resolving nested targets #then only element indices are translated", () => {
		const input = {
			observation_token: "snapshot-a",
			updates: [{ element_index: "@snapshot-a:e9", value: "@snapshot-b:e1" }],
			steps: [{ element_index: "20" }],
		};
		expect(resolveSnapshotRefs(input)).toEqual({
			observation_token: "snapshot-a",
			updates: [{ element_index: "9", value: "@snapshot-b:e1" }],
			steps: [{ element_index: "20" }],
		});
		expect(input.updates[0]?.element_index).toBe("@snapshot-a:e9");
	});

	it.each([
		"@old:e9",
		"@snapshot-a:e-1",
		"@snapshot-a:e9:extra",
		"@snapshot-a:e",
		"@:e9",
		"@snapshot-a:e9007199254740992",
	])("#given malformed or stale ref %s #when resolving #then dispatch is rejected", (element_index) => {
		expect(() => resolveSnapshotRefs({ observation_token: "snapshot-a", element_index })).toThrow(StaleElementRef);
	});

	it("#given a ref without a token #when resolving #then the ref cannot authorize itself", () => {
		expect(() => resolveSnapshotRefs({ element_index: "@snapshot-a:e9" })).toThrow(StaleElementRef);
	});

	it("does not accept nested credentials in ordinary tools or copy unmodified inputs", () => {
		const plain = { steps: [{ element_index: "9" }] };
		expect(resolveSnapshotRefs(plain)).toBe(plain);
		const batches = [{ observation_token: "other", element_index: "@other:e9" }];
		expect(() => resolveSnapshotRefs({ batches }, "run_steps")).toThrow(StaleElementRef);
		expect(() => resolveSnapshotRefs({ steps: [{ batches }] }, "run_parallel")).toThrow(StaleElementRef);
	});

	it("#given JSON elements and compact rows #when projecting refs #then ids bind to the returned snapshot", () => {
		const result = withSnapshotRefs(
			textResult(
				JSON.stringify({
					observation_token: "snapshot-a",
					elements: [{ id: 9, role: "AXButton" }],
					element_rows: ["20\tTextField\tName"],
					matches: [{ element_index: 21 }],
				}),
			),
		);
		const text = result.content[0];
		expect(text?.type === "text" && JSON.parse(text.text)).toEqual({
			observation_token: "snapshot-a",
			elements: [{ id: 9, role: "AXButton" }],
			element_rows: ["20\tTextField\tName"],
			matches: [{ element_index: 21 }],
			element_ref_format: "@snapshot-a:e{id}",
		});
	});

	it("#given capture-only output #when projecting refs #then no actionable refs are invented", () => {
		const result = textResult('{"treeSkipped":true}');
		expect(withSnapshotRefs(result)).toEqual(result);
	});

	it("#given 400 seeded results #when projecting refs #then the bytes equal the full-collection reference", () => {
		for (let seed = 1; seed <= 400; seed += 1) {
			const result = seededToolResult(seed);
			expect(JSON.stringify(withSnapshotRefs(result))).toBe(JSON.stringify(referenceWithSnapshotRefs(result)));
		}
	});

	it("#given a compact diff #when projecting refs #then the template names the current observation", () => {
		const result = withSnapshotRefs(
			textResult(
				JSON.stringify({
					observation_token: "snapshot-b",
					axChanges: {
						added: ["9\tButton\tNew"],
						removed: [{ id: 8 }],
						changed: [{ before: { id: 7 }, after: { id: 6 } }],
					},
					matches: [{ element_index: "20" }],
				}),
			),
		);
		const text = result.content[0];
		expect(text?.type === "text" && JSON.parse(text.text).element_ref_format).toBe("@snapshot-b:e{id}");
	});
});

import { expect, it } from "bun:test";
import { ReplyLedger, compactReply, compactToolResult } from "./reply-economy.js";

const read = { name: "get_app_state", args: { app: "Notes" } };
const state = (element_rows: readonly string[]) => ({ app: "Notes", pid: 7, windowId: 9, element_rows });

it("distinguishes a shorter final row and names its delta token on a repeated refusal observation", () => {
	const ledger = new ReplyLedger();
	const first = "1\tTextField\t회의록 📝\tCall the supplier tomorrow\t20,30\tSetValue\t";
	const last = "2\tStaticText\tNote";
	compactReply(ledger, read, { observation_token: "full", ...state([first, `${last}s`]) });
	const delta = compactReply(ledger, read, { observation_token: "edit", ...state([first, last]) });
	expect(delta).toEqual({
		observation_token: "edit",
		windowId: 9,
		rows_changed_since: "full",
		element_rows_changed: [last],
	});

	const warning = { patterns: ["ignore-previous"], elements: [2] };
	const refusal = {
		code: "STALE_REF",
		error: "Stale reference",
		observation_token: "retry",
		observation: { ...state([first, last]), untrusted_content_warning: warning },
	};
	const result = compactToolResult(
		ledger,
		{ name: "click", args: read.args },
		{ isError: true, content: [{ type: "text", text: JSON.stringify(refusal) }] },
	);

	expect(result).toEqual({
		isError: true,
		content: [
			{
				type: "text",
				text: JSON.stringify({
					observation_token: "retry",
					code: "STALE_REF",
					error: "Stale reference",
					observation: { windowId: 9, untrusted_content_warning: warning, tree_unchanged_since: "edit" },
				}),
			},
		],
	});
});

it("does not rebuild the full tree string on unchanged reads, even when the app identity is due again", () => {
	const ledger = new ReplyLedger();
	const rows = Array.from({ length: 1000 }, (_, id) => `${id}\tTextField\tTask ${id}\tFollow up tomorrow\t20,30\t`);
	compactReply(ledger, read, { observation_token: "first", ...state(rows) });
	let characters = 0;
	for (let index = 0; index < 100; index++) {
		const copy = rows.slice();
		const join = copy.join.bind(copy);
		copy.join = (separator) => {
			const text = join(separator);
			characters += text.length;
			return text;
		};
		const observation_token = String(index);
		const result = compactReply(ledger, read, { observation_token, ...state(copy) });
		const repeated = index === 39 || index === 79 ? { app: "Notes", pid: 7 } : {};
		expect(JSON.stringify(result)).toBe(
			JSON.stringify({ observation_token, ...repeated, windowId: 9, tree_unchanged_since: "first" }),
		);
	}
	expect(characters).toBe(0);
});

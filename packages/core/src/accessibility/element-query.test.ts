import { describe, expect, it } from "bun:test";

import { describeQuery, matchElements, suggestNearMisses } from "./element-query.js";
import type { AXTreeElement } from "./types.js";

function el(partial: Partial<AXTreeElement> & { id: number; role: string }): AXTreeElement {
	return {
		label: null,
		value: null,
		frame: { x: 0, y: 0, width: 10, height: 10 },
		actions: [],
		children: [],
		...partial,
	};
}

it("ranks a native control above a web match even with a wide, cyclic child list", () => {
	const elements = [
		el({ id: 1, role: "AXWebArea", children: [2] }),
		el({ id: 2, role: "AXGroup", children: new Array<number>(1_000_000).fill(3) }),
		el({ id: 3, role: "AXButton", label: "Open", children: [2, 99] }),
		el({ id: 4, role: "AXButton", label: "Open" }),
	];
	expect(matchElements(elements, { text: "open" }).map((match) => match.element.id)).toEqual([4, 3]);
});

it("breaks substring ties by normalized length even when ids repeat", () => {
	const long = el({ id: 7, role: "AXButton", label: "Report today" });
	const short = el({ id: 7, role: "AXButton", label: "Report     \t  1" });
	const matches = matchElements([long, short], { text: "report" });
	expect(matches.map((match) => match.element)).toEqual([short, long]);
	expect(Object.keys(matches[0] ?? {}).sort()).toEqual(["element", "matchedBy", "score"]);
});

describe("#given a pressable control and decoys sharing its label #when queried #then the pressable control outranks them", () => {
	it("ranks the AXPress button above the static text with the same label", () => {
		const elements = [
			el({ id: 1, role: "AXStaticText", label: "Save", frame: { x: 0, y: 30, width: 40, height: 12 } }),
			el({
				id: 2,
				role: "AXButton",
				label: "Save",
				actions: ["AXPress"],
				frame: { x: 0, y: 60, width: 60, height: 24 },
			}),
		];

		const matches = matchElements(elements, { label: "Save" });

		expect(matches.map((match) => match.element.id)).toEqual([2, 1]);
		expect(matches[0]?.matchedBy).toContain("label");
		expect(matches[0]?.matchedBy).toContain("pressable");
		expect(matches[0]?.score).toBeGreaterThan(matches[1]?.score ?? 0);
	});
});

describe("#given role aliases and case differences #when querying by role #then matching ignores the AX prefix and letter case", () => {
	it("matches button to AXButton, axbutton to AXButton, and is case-insensitive", () => {
		const elements = [
			el({ id: 1, role: "AXButton", label: "Open", actions: ["AXPress"] }),
			el({ id: 2, role: "AXTextField", label: "Note", actions: ["AXSetValue"] }),
			el({ id: 3, role: "AXStaticText", value: "Ready" }),
		];

		expect(matchElements(elements, { role: "button" }).map((match) => match.element.id)).toEqual([1]);
		expect(matchElements(elements, { role: "axbutton" }).map((match) => match.element.id)).toEqual([1]);
		expect(matchElements(elements, { role: "TEXTFIELD" }).map((match) => match.element.id)).toEqual([2]);
	});
});

describe("#given whitespace noise in labels #when querying by substring #then matching is normalized", () => {
	it("collapses whitespace and ignores case on both sides", () => {
		const elements = [
			el({ id: 1, role: "AXButton", label: "  Save   As… ", actions: ["AXPress"] }),
			el({ id: 2, role: "AXButton", label: "Open", actions: ["AXPress"] }),
		];

		expect(matchElements(elements, { labelContains: "save as" }).map((match) => match.element.id)).toEqual([1]);
	});
});

describe("#given text that only lives in the value #when querying #then value matches are found and rank below label matches", () => {
	it("finds value text, and prefers the same text when it is the label", () => {
		const elements = [
			el({ id: 5, role: "AXStaticText", value: "Ready" }),
			el({ id: 6, role: "AXStaticText", label: "Ready" }),
		];

		expect(matchElements(elements, { text: "ready" }).map((match) => match.element.id)).toEqual([6, 5]);
		expect(matchElements(elements, { valueContains: "ready" }).map((match) => match.element.id)).toEqual([5]);
	});
});

describe("#given equally scored matches #when ranked #then reading order decides and repeated calls agree", () => {
	it("orders by score, then y, then x, then id", () => {
		const elements = [
			el({
				id: 7,
				role: "AXButton",
				label: "Next",
				actions: ["AXPress"],
				frame: { x: 0, y: 100, width: 20, height: 20 },
			}),
			el({
				id: 8,
				role: "AXButton",
				label: "Next",
				actions: ["AXPress"],
				frame: { x: 50, y: 20, width: 20, height: 20 },
			}),
			el({
				id: 9,
				role: "AXButton",
				label: "Next",
				actions: ["AXPress"],
				frame: { x: 10, y: 20, width: 20, height: 20 },
			}),
		];

		const first = matchElements(elements, { label: "Next" }).map((match) => match.element.id);
		const second = matchElements([...elements].reverse(), { label: "Next" }).map((match) => match.element.id);

		expect(first).toEqual([9, 8, 7]);
		expect(second).toEqual(first);
	});
});

describe("#given nothing matches #when the query misses #then the result is empty and near misses teach the caller what is there", () => {
	const elements = [
		el({
			id: 1,
			role: "AXButton",
			label: "Save As…",
			actions: ["AXPress"],
			frame: { x: 0, y: 10, width: 40, height: 20 },
		}),
		el({
			id: 2,
			role: "AXButton",
			label: "Open",
			actions: ["AXPress"],
			frame: { x: 0, y: 40, width: 40, height: 20 },
		}),
		el({
			id: 3,
			role: "AXButton",
			label: "Close",
			actions: ["AXPress"],
			frame: { x: 0, y: 70, width: 40, height: 20 },
		}),
	];

	it("returns no matches for a label nothing carries", () => {
		expect(matchElements(elements, { label: "Save" })).toEqual([]);
	});

	it("suggests the candidates that share words with the query", () => {
		const misses = suggestNearMisses(elements, { label: "Save Document" }, 3);

		expect(misses.map((element) => element.id)).toEqual([1]);
	});

	it("falls back to the role's own controls in reading order when no words overlap", () => {
		const misses = suggestNearMisses(elements, { role: "button", label: "Zebra" }, 2);

		expect(misses.map((element) => element.id)).toEqual([1, 2]);
	});

	it("returns nothing when there is neither word overlap nor a role to narrow the field", () => {
		expect(suggestNearMisses(elements, { label: "Zebra" }, 3)).toEqual([]);
	});
});

describe("#given a label that differs in wording but not intent #when the query misses #then the intended control is named as a near miss and never matched", () => {
	const button = (id: number, label: string, y: number) =>
		el({ id, role: "AXButton", label, actions: ["AXPress"], frame: { x: 0, y, width: 40, height: 20 } });

	it("names Done for OK, Send for 보내기 and the × control for close", () => {
		const elements = [button(1, "Done", 10), button(2, "Send", 40), button(3, "×", 70), button(4, "Open", 100)];

		expect(suggestNearMisses(elements, { label: "OK" }, 3).map((element) => element.id)).toEqual([1]);
		expect(suggestNearMisses(elements, { text: "보내기" }, 3).map((element) => element.id)).toEqual([2]);
		expect(suggestNearMisses(elements, { labelContains: "close" }, 3).map((element) => element.id)).toEqual([3]);
	});

	it("ranks a control that is a synonym and shares a word above one that only shares the word", () => {
		const elements = [button(1, "Log file", 10), button(2, "Login", 40)];

		expect(suggestNearMisses(elements, { label: "log in" }, 3).map((element) => element.id)).toEqual([2, 1]);
	});

	it("never matches a synonym, so no action or check lands on a control the caller did not name", () => {
		const elements = [button(1, "Done", 10), button(2, "Post", 40)];

		expect(matchElements(elements, { label: "OK" })).toEqual([]);
		expect(matchElements(elements, { text: "send" })).toEqual([]);
		expect(matchElements(elements, { labelContains: "confirm" })).toEqual([]);
	});

	it("names nothing for a label that shares no word or synonym with any element", () => {
		const elements = [button(1, "Open", 10), button(2, "Close", 40)];

		expect(suggestNearMisses(elements, { label: "OK" }, 3)).toEqual([]);
	});
});

describe("#given a structured query #when described for an answer #then the description names each constraint it carries", () => {
	it("joins the constraints in a fixed order", () => {
		expect(describeQuery({ role: "button", labelContains: "Save" })).toBe('role=button label_contains="Save"');
		expect(describeQuery({ label: "Open", valueContains: "ready" })).toBe('label="Open" value_contains="ready"');
		expect(describeQuery({ text: "hello world" })).toBe('text="hello world"');
	});
});

describe("#given a query with no constraints #when it is matched #then nothing matches and nothing is suggested", () => {
	const elements = [el({ id: 1, role: "AXButton", label: "Open", actions: ["AXPress"] })];

	it("returns no matches for an empty or whitespace-only query", () => {
		expect(matchElements(elements, {})).toEqual([]);
		expect(matchElements(elements, { label: "   " })).toEqual([]);
		expect(suggestNearMisses(elements, {}, 3)).toEqual([]);
	});
});

describe("#given Safari's address field and a web form's Email address field #when label_contains is Address", () => {
	it("#then the label that starts with the needle, outside the web page, outranks the pressable web field", () => {
		const elements = [
			el({ id: 1, role: "AXWebArea", label: "Sign up", children: [2] }),
			el({
				id: 2,
				role: "AXTextField",
				label: "Email address",
				actions: ["AXPress"],
				frame: { x: 0, y: 10, width: 200, height: 20 },
			}),
			el({
				id: 3,
				role: "AXTextField",
				label: "Address and search",
				actions: ["AXConfirm"],
				frame: { x: 0, y: 40, width: 300, height: 20 },
			}),
		];

		expect(matchElements(elements, { labelContains: "Address" })[0]?.element.id).toBe(3);
	});

	it("#then an exact label outranks every substring match", () => {
		const elements = [
			el({ id: 1, role: "AXButton", label: "Address book", actions: ["AXPress"] }),
			el({ id: 2, role: "AXTextField", label: "Address" }),
		];

		expect(matchElements(elements, { labelContains: "address" })[0]?.element.id).toBe(2);
	});

	it("#then among equal substring matches the shorter label wins", () => {
		const elements = [
			el({
				id: 1,
				role: "AXTextField",
				label: "Your home postal address",
				frame: { x: 0, y: 0, width: 9, height: 9 },
			}),
			el({ id: 2, role: "AXTextField", label: "Work address", frame: { x: 0, y: 50, width: 9, height: 9 } }),
		];

		expect(matchElements(elements, { labelContains: "address" })[0]?.element.id).toBe(2);
	});
});

describe("#given TextEdit's smart quotes, dashes and no-break spaces #when a contains needle uses plain ones", () => {
	it("#then the needle matches on both sides after normalization", () => {
		const elements = [
			el({ id: 1, role: "AXTextArea", value: "It\u2019s a \u201Cgood\u201D day \u2014 really\u00A0so" }),
		];

		expect(matchElements(elements, { valueContains: 'It\'s a "good" day - really so' })).toHaveLength(1);
		expect(matchElements(elements, { valueContains: "it\u2018s" })).toHaveLength(1);
	});
});

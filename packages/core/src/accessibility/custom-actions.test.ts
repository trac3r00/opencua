import { describe, expect, it } from "bun:test";
import { listedActionFor, observedActionName, readableActionNames } from "./custom-actions.js";
import { normalizeAxTree } from "./normalize.js";

const MOVE_DOWN = "Name:Move Down\nTarget:0x0\nSelector:(null)";
const MOVE_TO_BOTTOM = "Name:Move To Bottom\nTarget:0x0\nSelector:(null)";

describe("#given the action names an app lists for a row with custom actions #when they are made readable #then each custom action is its name, once", () => {
	it("names a custom action by its Name field and drops the repeat AppKit lists", () => {
		expect(readableActionNames(["AXPress", MOVE_DOWN, MOVE_TO_BOTTOM, MOVE_DOWN, MOVE_TO_BOTTOM])).toEqual([
			"AXPress",
			"Move Down",
			"Move To Bottom",
		]);
	});

	it("leaves standard actions as they are, in their order", () => {
		expect(readableActionNames(["AXShowMenu", "AXConfirm"])).toEqual(["AXShowMenu", "AXConfirm"]);
	});

	it("keeps a custom action whose name is empty as the app listed it, since nothing else names it", () => {
		const unnamed = "Name:\nTarget:0x0\nSelector:(null)";

		expect(readableActionNames([unnamed])).toEqual([unnamed]);
	});
});

describe("#given a readable action name #when the app's own listing is searched #then the name the app performs is found", () => {
	it("finds the listed custom action for its readable name", () => {
		expect(listedActionFor(["AXPress", MOVE_DOWN, MOVE_TO_BOTTOM], "Move To Bottom")).toBe(MOVE_TO_BOTTOM);
	});

	it("answers nothing for a name no custom action has", () => {
		expect(listedActionFor(["AXPress", MOVE_DOWN], "Delete")).toBeUndefined();
	});
});

describe("#given an action named as the element table shows it #when its accessibility name is asked for #then it is the name checks are made on", () => {
	it.each([
		["Raise", "AXRaise"],
		["ShowMenu", "AXShowMenu"],
		["AXPress", "AXPress"],
		// A row lists no AXOpen itself; the cell that names its file does, so the name is still the AX one.
		["Open", "AXOpen"],
	])("gives %s as %s", (asked, name) => {
		expect(observedActionName(["AXRaise", "AXShowMenu", "AXPress"], asked)).toBe(name);
	});

	it("keeps a custom action the element lists by its readable name", () => {
		expect(observedActionName(["AXPress", "Move Down"], "Move Down")).toBe("Move Down");
	});

	it.each(["select", "select_add"])("keeps %s, which sets a row selection and is no action name", (asked) => {
		expect(observedActionName(["AXShowDefaultUI"], asked)).toBe(asked);
	});
});

describe("#given a walked tree #when it is normalized #then elements list readable action names", () => {
	it("rewrites custom actions on the elements it keeps", () => {
		const [cell] = normalizeAxTree([
			{
				id: 4,
				role: "AXCell",
				label: "Incomplete, Send bench report",
				value: null,
				frame: { x: 0, y: 0, width: 10, height: 10 },
				actions: ["AXPress", MOVE_DOWN, MOVE_DOWN],
				children: [],
			},
		]);

		expect(cell?.actions).toEqual(["AXPress", "Move Down"]);
	});
});

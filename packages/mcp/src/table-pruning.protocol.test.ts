import { afterEach, describe, expect, it } from "bun:test";
import type { AXTreeElement } from "@opencua/core";
import { finderListWindow, remindersAllList, showFixture, textEditSaveSheet } from "./protocol-app-fixtures.js";
import { createHarness, jsonPayload } from "./protocol-client-harness.js";
import { FakeGuardedComputer } from "./protocol-test-harness.js";

let closeHarness: (() => Promise<void>) | undefined;

afterEach(async () => {
	if (closeHarness !== undefined) {
		await closeHarness();
		closeHarness = undefined;
	}
});

type Shape = Partial<AXTreeElement> & { readonly id: number; readonly role: string };

function element(shape: Shape): AXTreeElement {
	return {
		label: null,
		value: null,
		frame: { x: 100, y: 40, width: 60, height: 20 },
		actions: [],
		children: [],
		...shape,
	};
}

interface Row {
	readonly idCell: string;
	readonly ids: readonly number[];
	readonly role: string;
	readonly label: string;
	readonly value: string;
	readonly frame: string;
	readonly actions: string;
	readonly children: readonly number[];
}

/** The ids an id cell names: one id, or several as a comma list in which `a-b` is every id from a to b. */
function idsOf(cell: string): number[] {
	return cell.split(",").flatMap((part) => {
		const [from, to] = part.split("-").map(Number);
		if (from === undefined) return [];
		return Array.from({ length: (to ?? from) - from + 1 }, (_unused, index) => from + index);
	});
}

function parse(row: string): Row {
	const [ids = "", role = "", label = "", value = "", frame = "", actions = "", children = ""] = row.split("\t");
	return {
		idCell: ids,
		ids: idsOf(ids),
		role,
		label,
		value,
		frame,
		actions,
		children: children === "" ? [] : idsOf(children),
	};
}

async function observed(
	computer: FakeGuardedComputer,
	more: Record<string, unknown> = {},
): Promise<{ readonly rows: readonly Row[]; readonly payload: Record<string, unknown> }> {
	const harness = await createHarness(computer);
	closeHarness = harness.close;
	const payload = jsonPayload(
		await harness.client.callTool({ name: "get_app_state", arguments: { app: "Finder", ...more } }),
	);
	const listed = payload["element_rows"];
	if (!Array.isArray(listed)) throw new Error("the reply carries no element_rows");
	return { rows: listed.map((row) => parse(String(row))), payload };
}

async function rowsOf(elements: readonly Shape[], more: Record<string, unknown> = {}): Promise<readonly Row[]> {
	const computer = new FakeGuardedComputer();
	computer.extraElements.push(...elements.map(element));
	return (await observed(computer, more)).rows;
}

const rowOf = (rows: readonly Row[], id: number): Row | undefined => rows.find((row) => row.ids.includes(id));

describe("element table #given a container that only wraps #when the tree is listed #then its row is left out and what it holds moves up", () => {
	it("leaves out an unlabelled group, split group, scroll area, layout area or cell that holds one element", async () => {
		const wrappers = ["AXGroup", "AXSplitGroup", "AXScrollArea", "AXLayoutArea", "AXCell"];
		const rows = await rowsOf([
			{ id: 5000, role: "AXWindow", label: "Doc", children: wrappers.map((_role, index) => 5001 + index * 2) },
			...wrappers.flatMap((role, index) => [
				{ id: 5001 + index * 2, role, children: [5002 + index * 2] },
				{ id: 5002 + index * 2, role: "AXButton", label: `Go ${index}`, actions: ["AXPress"] },
			]),
		]);

		expect(rowOf(rows, 5000)?.children).toEqual([5002, 5004, 5006, 5008, 5010]);
		for (const wrapper of [5001, 5003, 5005, 5007, 5009]) expect(rowOf(rows, wrapper)).toBeUndefined();
		expect(rowOf(rows, 5006)).toMatchObject({ role: "Button", label: "Go 2", actions: "Press" });
	});

	it("leaves out a chain of such wrappers and keeps the element at its end", async () => {
		const rows = await rowsOf([
			{ id: 5000, role: "AXWindow", label: "Doc", children: [5001] },
			{ id: 5001, role: "AXScrollArea", children: [5002] },
			{ id: 5002, role: "AXGroup", children: [5003] },
			{ id: 5003, role: "AXOutline", label: "files", children: [5004, 5005] },
			{ id: 5004, role: "AXButton", label: "A", actions: ["AXPress"] },
			{ id: 5005, role: "AXButton", label: "B", actions: ["AXPress"] },
		]);

		expect(rowOf(rows, 5000)?.children).toEqual([5003]);
		expect(rowOf(rows, 5003)?.children).toEqual([5004, 5005]);
	});

	it("keeps a wrapper that has a label, a value, an action or several elements, and one of another role", async () => {
		const rows = await rowsOf([
			{ id: 5000, role: "AXWindow", label: "Doc", children: [5001, 5003, 5005, 5007, 5010] },
			{ id: 5001, role: "AXGroup", label: "Format", children: [5002] },
			{ id: 5002, role: "AXButton", label: "Bold", actions: ["AXPress"] },
			{ id: 5003, role: "AXScrollArea", actions: ["AXScrollDownByPage"], children: [5004] },
			{ id: 5004, role: "AXButton", label: "Italic", actions: ["AXPress"] },
			{ id: 5005, role: "AXGroup", value: "3 of 9", children: [5006] },
			{ id: 5006, role: "AXButton", label: "Next", actions: ["AXPress"] },
			{ id: 5007, role: "AXGroup", children: [5008, 5009] },
			{ id: 5008, role: "AXButton", label: "Left", actions: ["AXPress"] },
			{ id: 5009, role: "AXButton", label: "Right", actions: ["AXPress"] },
			{ id: 5010, role: "AXRow", children: [5011] },
			{ id: 5011, role: "AXStaticText", value: "notes.txt" },
		]);

		expect(rowOf(rows, 5000)?.children).toEqual([5001, 5003, 5005, 5007, 5010]);
		for (const kept of [5001, 5003, 5005, 5007, 5010]) expect(rowOf(rows, kept)).toBeDefined();
	});

	it("leaves out a wrapper that says its parent's label again as the parent's only element", async () => {
		const label = "Incomplete, Call the supplier back";
		const rows = await rowsOf([
			{ id: 5000, role: "AXList", label: "All", children: [5001] },
			{ id: 5001, role: "AXCell", label, actions: ["AXPress"], children: [5002] },
			{ id: 5002, role: "AXGroup", label, children: [5003, 5004] },
			{ id: 5003, role: "AXCheckBox", label: "Incomplete", actions: ["AXPress"] },
			{ id: 5004, role: "AXTextField", value: "Call the supplier back", actions: ["AXConfirm"] },
		]);

		expect(rowOf(rows, 5002)).toBeUndefined();
		expect(rowOf(rows, 5001)).toMatchObject({ label, children: [5003, 5004] });
	});

	it("keeps the grouping of several elements when the wrapper around their group is left out", async () => {
		const rows = await rowsOf([
			{ id: 5000, role: "AXToolbar", label: "Tools", children: [5001, 5005] },
			{ id: 5001, role: "AXGroup", children: [5002] },
			{ id: 5002, role: "AXGroup", children: [5003, 5004] },
			{ id: 5003, role: "AXButton", label: "Bold", actions: ["AXPress"] },
			{ id: 5004, role: "AXButton", label: "Italic", actions: ["AXPress"] },
			{ id: 5005, role: "AXButton", label: "Share", actions: ["AXPress"] },
		]);

		expect(rowOf(rows, 5000)?.children).toEqual([5002, 5005]);
		expect(rowOf(rows, 5002)?.children).toEqual([5003, 5004]);
	});

	it("keeps the row of an overlay's own element", async () => {
		const computer = new FakeGuardedComputer();
		computer.extraElements.push(
			element({ id: 5000, role: "AXGroup", children: [5001] }),
			element({ id: 5001, role: "AXButton", label: "OK", actions: ["AXPress"] }),
		);
		const frame = { x: 100, y: 40, width: 60, height: 20 };
		computer.stateExtras = { overlays: [{ elementId: 5000, role: "AXPopover", title: null, frame }] };

		const { rows } = await observed(computer);

		expect(rowOf(rows, 5000)).toMatchObject({ role: "Group", children: [5001] });
	});
});

describe("element table #given text or an image that says what the element beside it says #when the tree is listed #then it is left out", () => {
	it("leaves out a static text, image or unknown element that repeats its parent's label or a control's beside it", async () => {
		const rows = await rowsOf([
			{ id: 5000, role: "AXWindow", label: "Doc", children: [5001, 5002, 5003, 5006] },
			{ id: 5001, role: "AXStaticText", value: "File Format:" },
			{ id: 5002, role: "AXPopUpButton", label: "File Format:", value: "Rich Text", actions: ["AXPress"] },
			{ id: 5003, role: "AXButton", label: "Share", actions: ["AXPress"], children: [5004, 5005] },
			{ id: 5004, role: "AXImage", label: "Share" },
			{ id: 5005, role: "AXStaticText", label: "Share", value: "Share" },
			{ id: 5006, role: "AXCell", label: "Work, 5 reminders", actions: ["AXPress"], children: [5007, 5008] },
			{ id: 5007, role: "AXUnknown", label: "Work, 5 reminders" },
			{ id: 5008, role: "AXStaticText", label: "5", value: "5" },
		]);

		for (const repeated of [5001, 5004, 5005, 5007]) expect(rowOf(rows, repeated)).toBeUndefined();
		expect(rowOf(rows, 5000)?.children).toEqual([5002, 5003, 5006]);
		expect(rowOf(rows, 5003)?.children).toEqual([]);
		expect(rowOf(rows, 5006)?.children).toEqual([5008]);
	});

	it("keeps text that says something else, text that can be acted on, and text beside text", async () => {
		const rows = await rowsOf([
			{ id: 5000, role: "AXWindow", label: "Doc", children: [5001, 5002, 5003, 5004, 5005, 5006, 5007] },
			{ id: 5001, role: "AXStaticText", value: "Save As:" },
			{ id: 5002, role: "AXTextField", value: "Untitled", actions: ["AXConfirm"] },
			{ id: 5003, role: "AXStaticText", label: "Doc", value: "3 pages" },
			{ id: 5004, role: "AXStaticText", value: "Print", actions: ["AXPress"] },
			{ id: 5005, role: "AXStaticText", label: "Total" },
			{ id: 5006, role: "AXStaticText", value: "Total" },
			{ id: 5007, role: "AXButton", label: "Print", actions: ["AXPress"] },
		]);

		for (const kept of [5001, 5003, 5004, 5005, 5006]) expect(rowOf(rows, kept)).toBeDefined();
	});
});

describe("element table #given many rows that say the same #when the tree is listed #then three are listed whole and the rest by id in one row", () => {
	const list = (count: number): Shape[] => [
		{
			id: 5000,
			role: "AXOutline",
			label: "files",
			children: Array.from({ length: count }, (_u, row) => 5001 + row * 3),
		},
		...Array.from({ length: count }, (_unused, row): Shape[] => [
			{ id: 5001 + row * 3, role: "AXRow", children: [5002 + row * 3, 5003 + row * 3] },
			{ id: 5002 + row * 3, role: "AXTextField", value: `file-${row}.txt`, actions: ["AXConfirm"] },
			{
				id: 5003 + row * 3,
				role: "AXStaticText",
				value: "Plain Text",
				frame: { x: 300, y: 40 + row * 20, width: 80, height: 16 },
			},
		]).flat(),
	];

	it("names every element of the rest in one row with their role, text and actions, and no frame", async () => {
		const rows = await rowsOf(list(8));

		const kinds = rows.filter((row) => row.value === "Plain Text");
		expect(kinds.map((row) => row.ids)).toEqual([[5003], [5006], [5009], [5012, 5015, 5018, 5021, 5024]]);
		expect(kinds.at(-1)).toMatchObject({ role: "StaticText", label: "", frame: "", actions: "" });
		// Every row still names its own kind cell, so which row a merged id belongs to is not lost.
		expect(rowOf(rows, 5016)?.children).toEqual([5017, 5018]);
		expect(rows.filter((row) => row.value.startsWith("file-"))).toHaveLength(8);
	});

	it("writes ids that follow one another as a range", async () => {
		const rows = await rowsOf([
			{ id: 5000, role: "AXGroup", label: "Rating", children: [5001, 5002, 5003, 5004, 5005, 5006] },
			...[5001, 5002, 5003, 5004, 5005, 5006].map((id) => ({
				id,
				role: "AXButton",
				label: "Star",
				actions: ["AXPress"],
			})),
		]);

		expect(rows.filter((row) => row.label === "Star").map((row) => row.ids)).toEqual([
			[5001],
			[5002],
			[5003],
			[5004, 5005, 5006],
		]);
		expect(rows.find((row) => row.ids.length === 3)).toMatchObject({
			idCell: "5004-5006",
			role: "Button",
			actions: "Press",
		});
	});

	it("lists elements that say the same but do something else, or hold something, each in its own row", async () => {
		const stars = [5001, 5002, 5003, 5004, 5005, 5006];
		const items = [5010, 5012, 5014, 5016, 5018];
		const rows = await rowsOf([
			{ id: 5000, role: "AXGroup", label: "Rating", children: [...stars, ...items] },
			...stars.map((id, index) => ({
				id,
				role: "AXButton",
				label: "Star",
				actions: [index < 3 ? "AXPress" : "AXShowMenu"],
			})),
			...items.flatMap((id) => [
				{ id, role: "AXGroup", label: "Item", children: [id + 1] },
				{ id: id + 1, role: "AXTextField", value: `note ${id}`, actions: ["AXConfirm"] },
			]),
		]);

		expect(rows.every((row) => row.ids.length === 1)).toBe(true);
		expect(rows.filter((row) => row.label === "Star").map((row) => row.actions)).toEqual([
			"Press",
			"Press",
			"Press",
			"ShowMenu",
			"ShowMenu",
			"ShowMenu",
		]);
		expect(rows.filter((row) => row.label === "Item").map((row) => row.children)).toEqual(
			items.map((id) => [id + 1]),
		);
	});

	it("lists four of a kind, elements that hold others, and elements with no text of their own, one by one", async () => {
		const rows = await rowsOf([
			...list(4),
			{ id: 6000, role: "AXToolbar", label: "Tools", children: [6001, 6002, 6003, 6004, 6005, 6006] },
			...[6001, 6002, 6003, 6004, 6005, 6006].map((id, index) => ({
				id,
				role: "AXButton",
				actions: ["AXPress"],
				frame: { x: 10 + index * 30, y: 300, width: 24, height: 24 },
			})),
		]);

		expect(rows.every((row) => row.ids.length === 1 && row.frame !== "")).toBe(true);
		expect(rows.filter((row) => row.value === "Plain Text")).toHaveLength(4);
		expect(rows.filter((row) => row.role === "Row")).toHaveLength(4);
		expect(rows.filter((row) => row.role === "Button" && row.label === "")).toHaveLength(6);
	});
});

describe("element table #given frames #when the tree is listed #then an element that holds nothing is its centre and one that holds others its whole rect", () => {
	it("writes x,y for a leaf and x,y,w,h for a container, and says so in the column name", async () => {
		const computer = new FakeGuardedComputer();
		computer.extraElements.push(
			element({
				id: 5000,
				role: "AXToolbar",
				label: "Tools",
				frame: { x: 0, y: 0, width: 400, height: 52 },
				children: [5001],
			}),
			element({
				id: 5001,
				role: "AXButton",
				label: "Back",
				actions: ["AXPress"],
				frame: { x: 196, y: 12, width: 32, height: 28 },
			}),
		);

		const { rows, payload } = await observed(computer);

		expect(rowOf(rows, 5000)?.frame).toBe("0,0,400,52");
		expect(rowOf(rows, 5001)?.frame).toBe("212,26");
		expect(payload["element_columns"]).toBe("id\trole\tlabel\tvalue\tframe(x,y,w,h; x,y=centre)\tactions\tchildren");
	});
});

describe("element table #given a read that names its own element budget #when the tree is listed #then every element has its own whole row", () => {
	it("lists wrappers, repeated text and whole frames", async () => {
		const rows = await rowsOf(
			[
				{ id: 5000, role: "AXWindow", label: "Doc", children: [5001, 5003] },
				{ id: 5001, role: "AXGroup", children: [5002] },
				{
					id: 5002,
					role: "AXButton",
					label: "Go",
					actions: ["AXPress"],
					frame: { x: 10, y: 10, width: 20, height: 20 },
				},
				{ id: 5003, role: "AXStaticText", value: "Doc" },
			],
			{ max_elements: 500 },
		);

		expect(rowOf(rows, 5001)).toMatchObject({ role: "Group", children: [5002] });
		expect(rowOf(rows, 5002)?.frame).toBe("10,10,20,20");
		expect(rowOf(rows, 5003)).toBeDefined();
	});
});

describe("element table #given trees shaped like real apps' #when they are listed #then nothing an agent acts on or reads is lost", () => {
	it.each([textEditSaveSheet, finderListWindow, remindersAllList])(
		"keeps every control, field and text of %p",
		async (fixture) => {
			const whole = new FakeGuardedComputer();
			showFixture(whole, fixture());
			const every = (await observed(whole, { max_elements: 2000 })).rows;
			await closeHarness?.();
			const computer = new FakeGuardedComputer();
			showFixture(computer, fixture());

			const { rows, payload } = await observed(computer);

			const omitted = Number(payload["elements_out_of_view_omitted"] ?? 0);
			const named = new Map(rows.flatMap((row) => row.ids.map((id) => [id, row] as const)));
			const said = new Set(rows.flatMap((row) => [row.label, row.value]));
			let unlisted = 0;
			for (const full of every) {
				const id = full.ids[0] ?? -1;
				const row = named.get(id);
				if (row === undefined) {
					unlisted += 1;
					if (omitted === 0) {
						// Left out as a wrapper or as repeated text: it does nothing, and what it says is still said.
						expect(full.actions).toBe("");
						expect(full.role).not.toBe("TextField");
						for (const text of [full.label, full.value]) expect(text === "" || said.has(text)).toBe(true);
					}
					continue;
				}
				expect(row).toMatchObject({ role: full.role, label: full.label, value: full.value, actions: full.actions });
			}
			expect(unlisted).toBeGreaterThan(omitted);
			for (const row of rows) for (const child of row.children) expect(named.has(child)).toBe(true);
		},
	);
});

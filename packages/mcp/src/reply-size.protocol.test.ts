import { afterEach, describe, expect, it } from "bun:test";
import type { AXTreeElement } from "@opencua/core";
import {
	type AppFixture,
	finderListWindow,
	remindersAllList,
	showFixture,
	textEditMenuBar,
	textEditSaveSheet,
} from "./protocol-app-fixtures.js";
import { createHarness, jsonPayload, jsonText } from "./protocol-client-harness.js";
import { FakeGuardedComputer } from "./protocol-test-harness.js";
import { WalkOrderComputer } from "./protocol-walk-order-computer.js";

let closeHarness: (() => Promise<void>) | undefined;

afterEach(async () => {
	if (closeHarness !== undefined) {
		await closeHarness();
		closeHarness = undefined;
	}
});

async function showing(fixture: AppFixture) {
	const computer = new FakeGuardedComputer();
	showFixture(computer, fixture);
	const harness = await createHarness(computer);
	closeHarness = harness.close;
	return harness;
}

type Harness = Awaited<ReturnType<typeof showing>>;

const observe = (harness: Harness, more: Record<string, unknown> = {}) =>
	harness.client.callTool({ name: "get_app_state", arguments: { app: "Finder", ...more } });

async function tokenOf(harness: Harness): Promise<string> {
	return String(jsonPayload(await observe(harness))["observation_token"]);
}

const bytes = (result: unknown): number => Buffer.byteLength(jsonText(result));

function rows(result: unknown): string[] {
	const listed = jsonPayload(result)["element_rows"];
	if (!Array.isArray(listed)) throw new Error("the reply carries no element_rows");
	return listed.map(String);
}

/**
 * What a reply may cost a model, in bytes, for trees shaped like the ones a recorded benchmark read. Each budget is
 * the size measured after the reply was last trimmed plus a tenth; a change that outgrows one made replies dearer and
 * says by how much. Measured before the trimming of 2026-12-05, after it, and after the table left out what only
 * repeats (wrappers, repeated text, identical rows past three, the size of a leaf): observations 11,573 / 20,076 /
 * 38,877, then 9,117 / 15,970 / 20,182 (now 6,990 / 11,951 / 13,479); an action answered with its whole tree 25,703 /
 * 51,303 / 66,821, then 8,927 / 16,198 / 20,122 (now 6,800 / 12,179 / 13,423); one answered with its diff 2,003 to
 * 4,171 (now 749 to 1,301); find_elements 1,793 to 2,137 (now 1,489 to 1,717); the menu bar 11,346 (now 2,873).
 */
const BUDGETS = [
	{ fixture: textEditSaveSheet, observation: 7_700, wholeTreeAction: 7_500, click: 950, write: 1_450, find: 1_900 },
	{ fixture: finderListWindow, observation: 13_150, wholeTreeAction: 13_400, click: 950, write: 1_450, find: 1_700 },
	{ fixture: remindersAllList, observation: 14_850, wholeTreeAction: 14_800, click: 950, write: 1_450, find: 1_650 },
] as const;

describe("reply size #given trees shaped like real apps' #when the server answers #then each reply stays within its byte budget", () => {
	it.each(BUDGETS)("observes $fixture.name within $observation bytes", async ({ fixture, observation }) => {
		const harness = await showing(fixture());

		expect(bytes(await observe(harness))).toBeLessThanOrEqual(observation);
	});

	it.each(BUDGETS)("answers a click with its diff within $click bytes", async ({ fixture, click }) => {
		const harness = await showing(fixture());
		const token = await tokenOf(harness);

		const clicked = await harness.client.callTool({
			name: "click",
			arguments: { app: "Finder", observation_token: token, element_index: "9" },
		});

		expect(clicked.isError).not.toBe(true);
		expect(bytes(clicked)).toBeLessThanOrEqual(click);
	});

	it.each(BUDGETS)("answers a value write with its diff within $write bytes", async ({ fixture, write }) => {
		const harness = await showing(fixture());
		const token = await tokenOf(harness);

		const written = await harness.client.callTool({
			name: "set_value",
			arguments: { app: "Finder", observation_token: token, element_index: "20", value: "bench-sentence" },
		});

		expect(jsonPayload(written)["effect"]).toBe("confirmed");
		expect(bytes(written)).toBeLessThanOrEqual(write);
	});

	it.each(BUDGETS)(
		"answers a click with the whole tree within $wholeTreeAction bytes",
		async ({ fixture, wholeTreeAction }) => {
			const harness = await showing(fixture());
			const token = await tokenOf(harness);

			const clicked = await harness.client.callTool({
				name: "click",
				arguments: { app: "Finder", observation_token: token, element_index: "9", full_state: true },
			});

			expect(clicked.isError).not.toBe(true);
			expect(bytes(clicked)).toBeLessThanOrEqual(wholeTreeAction);
		},
	);

	it.each(BUDGETS)("finds text fields within $find bytes", async ({ fixture, find }) => {
		const harness = await showing(fixture());

		const found = await harness.client.callTool({
			name: "find_elements",
			arguments: { app: "Finder", query: { role: "TextField" } },
		});

		expect(jsonPayload(found)["found"]).toBe(true);
		expect(bytes(found)).toBeLessThanOrEqual(find);
	});

	it("reads an app's menu bar within 3,200 bytes", async () => {
		const harness = await showing(textEditMenuBar());

		const menus = await observe(harness, { app_only: true, include_menu_bar: true });

		expect(bytes(menus)).toBeLessThanOrEqual(3_200);
	});
});

describe("reply size #given a walk that renumbers what follows a new element #when twelve calls add and complete reminders #then the replies stay within the flow's budget", () => {
	/**
	 * What twelve compact replies may cost together, and any one after the first read: the size measured plus a tenth.
	 * With ids that are positions in the walk (stableIds: false) this flow measures 56,215 in all: an added reminder
	 * renumbers every row after it, so its diff runs to 8,447 and the next read sends the tree whole again (11,414).
	 * With ids that stay with their elements it measures 22,458, and no reply after the first read is over 1,771.
	 */
	const FLOW_BUDGET = 24_700;
	const LATER_REPLY_BUDGET = 1_950;

	it("answers every call after the first read with what changed, in all within 24,700 bytes", async () => {
		const computer = new WalkOrderComputer({ stableIds: true });
		showFixture(computer, remindersAllList());
		const harness = await createHarness(computer, undefined, undefined, { serverOptions: { replies: "compact" } });
		closeHarness = harness.close;
		const tree = computer.extraElements;
		const the = (role: string, text: string): AXTreeElement => {
			const found = tree.find((element) => element.role === role && (element.label ?? element.value) === text);
			if (found === undefined) throw new Error(`no ${role} "${text}"`);
			return found;
		};
		const inCell = (title: string, role: string): AXTreeElement => {
			const cell = tree.find((element) => element.role === "AXCell" && element.label?.endsWith(title) === true);
			const held = new Set(cell?.children.flatMap((id) => [id, ...(tree.find((e) => e.id === id)?.children ?? [])]));
			const found = tree.find((element) => element.role === role && held.has(element.id));
			if (found === undefined) throw new Error(`no ${role} in "${title}"`);
			return found;
		};
		let fresh = 9000;
		/** Reminders puts a new reminder first in its list, and every reminder below it moves down a row. */
		const addReminder = (): void => {
			const list = the("AXList", "All");
			for (const element of tree) {
				if (element.frame.x >= 284 && element.frame.y >= 120 && element !== list) {
					element.frame = { ...element.frame, y: element.frame.y + 44 };
				}
			}
			const id = fresh;
			fresh += 4;
			const label = "Incomplete, New Reminder";
			const frame = { x: 284, y: 120, width: 996, height: 44 };
			tree.splice(
				tree.indexOf(list) + 1,
				0,
				{ id, role: "AXCell", label, value: null, frame, actions: ["Press"], children: [id + 1] },
				{ id: id + 1, role: "AXGroup", label, value: null, frame, actions: [], children: [id + 2, id + 3] },
				{
					id: id + 2,
					role: "AXCheckBox",
					label: "Incomplete",
					value: null,
					frame,
					actions: ["Press"],
					children: [],
				},
				{
					id: id + 3,
					role: "AXTextField",
					label: null,
					value: "New Reminder",
					frame,
					actions: ["Confirm"],
					children: [],
				},
			);
			list.children.unshift(id);
		};
		const relabel = (from: string, to: string): void => {
			for (const element of tree) {
				if (element.label?.includes(from) === true) element.label = element.label.replace(from, to);
				if (element.value === from) element.value = to;
			}
		};
		const complete = (title: string): void => {
			const box = inCell(title, "AXCheckBox");
			for (const element of tree) {
				if (element === box || element.label === `Incomplete, ${title}`) {
					element.label = (element.label ?? "").replace("Incomplete", "Completed");
				}
			}
		};
		let token = "";
		const sizes: number[] = [];
		const send = async (name: string, more: Record<string, unknown> = {}): Promise<void> => {
			const reply = await harness.client.callTool({
				name,
				arguments: {
					app: "Finder",
					...(name === "click" || name === "set_value" ? { observation_token: token } : {}),
					...more,
				},
			});
			expect(reply.isError).not.toBe(true);
			const payload = jsonPayload(reply);
			expect(payload).not.toHaveProperty("ids_renumbered");
			if (typeof payload["observation_token"] === "string") token = payload["observation_token"];
			sizes.push(bytes(reply));
		};
		const id = (element: AXTreeElement): string => String(computer.observedId(element.id));
		const third = "Reminder 3: call the supplier back";
		const fifth = "Reminder 5: call the supplier back";

		await send("get_app_state");
		const add = id(the("AXButton", "Add Reminder"));
		addReminder();
		await send("click", { element_index: add });
		const title = id(the("AXTextField", "New Reminder"));
		relabel("New Reminder", "Buy oat milk");
		await send("set_value", { element_index: title, value: "Buy oat milk" });
		await send("get_app_state");
		const thirdBox = id(inCell(third, "AXCheckBox"));
		complete(third);
		await send("click", { element_index: thirdBox });
		await send("get_app_state");
		const fifthBox = id(inCell(fifth, "AXCheckBox"));
		complete(fifth);
		await send("click", { element_index: fifthBox });
		await send("get_app_state");
		the("AXTextField", "Search").value = "supplier";
		await send("set_value", { element_index: id(the("AXTextField", "Search")), value: "supplier" });
		addReminder();
		await send("click", { element_index: add });
		await send("find_elements", { query: { role: "TextField" } });
		await send("get_app_state");

		expect(sizes).toHaveLength(12);
		expect(Math.max(...sizes.slice(1))).toBeLessThanOrEqual(LATER_REPLY_BUDGET);
		expect(sizes.reduce((total, size) => total + size, 0)).toBeLessThanOrEqual(FLOW_BUDGET);
	});
});

describe("reply shape #given an action answered with its whole tree #when it is rendered #then it is the table an observation uses", () => {
	it("sends rows under element_columns, never one JSON object per element", async () => {
		const harness = await showing(finderListWindow());
		const token = await tokenOf(harness);

		const clicked = jsonPayload(
			await harness.client.callTool({
				name: "click",
				arguments: { app: "Finder", observation_token: token, element_index: "9", full_state: true },
			}),
		);

		expect(clicked["elements"]).toBeUndefined();
		expect(clicked["element_columns"]).toBe("id\trole\tlabel\tvalue\tframe(x,y,w,h; x,y=centre)\tactions\tchildren");
		expect(clicked["element_rows"]).toContainEqual("9\tButton\tOpen\t\t25,40\tPress\t");
	});
});

describe("reply shape #given a list longer than its window shows #when it is observed with no element budget #then rows scrolled out of view are capped and counted", () => {
	it("keeps every row in view and 60 beyond it, and says how many more there are", async () => {
		const harness = await showing(remindersAllList());

		const observed = await observe(harness);
		const payload = jsonPayload(observed);
		const listed = rows(observed);

		// 61 reminders of 4 elements each at 44 px a row from y=120 in a 1344 px window: 28 start in view, 33 do not.
		expect(payload["elements_out_of_view_omitted"]).toBe(33 * 4 - 60);
		expect(listed.some((row) => row.includes("Reminder 28: call the supplier back"))).toBe(true);
		expect(listed.some((row) => row.includes("Reminder 61: call the supplier back"))).toBe(false);
		// The list still names only elements the reply carries: a row that stands for several names each by id.
		const ids = new Set(
			listed.flatMap((row) =>
				(row.split("\t")[0] ?? "").split(",").flatMap((part) => {
					const [first = "", last = first] = part.split("-");
					return Array.from({ length: Number(last) - Number(first) + 1 }, (_unused, at) =>
						String(Number(first) + at),
					);
				}),
			),
		);
		const children = listed.flatMap((row) => (row.split("\t")[6] ?? "").split(",").filter((id) => id !== ""));
		expect(children.every((id) => ids.has(id))).toBe(true);
	});

	it("lists every row when the caller names its own element budget", async () => {
		const harness = await showing(remindersAllList());

		const observed = await observe(harness, { max_elements: 2000 });

		expect(jsonPayload(observed)["elements_out_of_view_omitted"]).toBeUndefined();
		expect(rows(observed).some((row) => row.includes("Reminder 61: call the supplier back"))).toBe(true);
	});

	it("still finds a row that was left out of the table", async () => {
		const harness = await showing(remindersAllList());

		const found = jsonPayload(
			await harness.client.callTool({
				name: "find_elements",
				arguments: { app: "Finder", query: { value_contains: "Reminder 61:" } },
			}),
		);

		expect(found["matchCount"]).toBe(1);
	});
});

describe("reply shape #given an app with windows the agent cannot bind #when it is observed #then only its other named windows are listed, by id and title", () => {
	it("lists titled windows once each, without bounds, and leaves the list off an action's answer", async () => {
		const harness = await showing(remindersAllList());

		const observed = jsonPayload(await observe(harness));
		const token = String(observed["observation_token"]);
		const clicked = jsonPayload(
			await harness.client.callTool({
				name: "click",
				arguments: { app: "Finder", observation_token: token, element_index: "9" },
			}),
		);

		expect(observed["windowCandidates"]).toEqual([{ id: 45802, title: "Window" }]);
		expect(clicked["windowCandidates"]).toBeUndefined();
	});

	it("caps a long list at 8 windows and counts the rest", async () => {
		const harness = await showing(textEditSaveSheet());

		const observed = jsonPayload(await observe(harness));

		expect(observed["windowCandidates"]).toHaveLength(8);
		expect(observed["windowCandidatesOmitted"]).toBe(7);
	});
});

describe("reply shape #given an observation #when it is rendered #then nothing in it can be mistaken for the token", () => {
	it("leaves the walk's internal key out and puts the token first", async () => {
		const harness = await showing(finderListWindow());

		const text = jsonText(await observe(harness));

		expect(text.startsWith('{"observation_token":"')).toBe(true);
		expect(text).not.toContain("observationKey");
	});
});

describe("reply shape #given an app-level read with the menu bar #when it is rendered #then menus are paths, not one row per item", () => {
	it("nests each menu's item titles under its title", async () => {
		const harness = await showing(textEditMenuBar());

		const payload = jsonPayload(await observe(harness, { app_only: true, include_menu_bar: true }));
		const menus = payload["menu_bar"] as Record<string, unknown[]>;

		expect(menus["File"]?.slice(0, 3)).toEqual([
			"New",
			"Open…",
			{
				"Open Recent": [
					"bench-sentence.rtf",
					"Harbor Lights.rtf",
					"Winter Retreat Meeting Notes.rtf",
					"Clear Menu",
				],
			},
		]);
		expect(Object.keys(menus)).toEqual(["TextEdit", "File", "Edit", "Format", "View", "Window", "Help"]);
		expect(
			rows(await observe(harness, { app_only: true, include_menu_bar: true })).some((row) =>
				row.includes("MenuItem"),
			),
		).toBe(false);
	});
});

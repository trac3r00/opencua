import { afterEach, describe, expect, it } from "bun:test";
import type { AXTreeElement } from "@opencua/core";
import { createHarness, jsonPayload, observe } from "./protocol-client-harness.js";
import { FakeGuardedComputer } from "./protocol-test-harness.js";

let closeHarness: (() => Promise<void>) | undefined;

afterEach(async () => {
	if (closeHarness !== undefined) {
		await closeHarness();
		closeHarness = undefined;
	}
});

const NAME_FIELD = 132;

/**
 * TextEdit's Save sheet as read live. A write holds the app active, its zoom button's glyph group gains one element,
 * and every element walked after it (the whole sheet) gets the next id: the "Save As:" label takes the field's id.
 */
class SaveSheetApp extends FakeGuardedComputer {
	private name = "Untitled.rtf";
	private shift = 0;

	constructor() {
		super();
		this.walkSheet();
	}

	override async setValue(pid: number, id: number, value: string): Promise<void> {
		await super.setValue(pid, id, value);
		this.name = value;
		this.shift = 1;
		this.walkSheet();
	}

	private walkSheet(): void {
		const sheet: AXTreeElement[] = [
			{
				id: NAME_FIELD - 1 + this.shift,
				role: "AXStaticText",
				label: null,
				value: "Save As:",
				frame: { x: 184, y: 91, width: 74, height: 18 },
				actions: [],
				children: [],
			},
			{
				id: NAME_FIELD + this.shift,
				role: "AXTextField",
				label: null,
				value: this.name,
				frame: { x: 264, y: 87, width: 232, height: 26 },
				actions: ["AXShowMenu", "AXConfirm"],
				children: [],
			},
		];
		this.extraElements.splice(0, this.extraElements.length, ...sheet);
	}
}

describe("#given a Save sheet whose elements take the next id while the app is held active for a write", () => {
	it("#when set_value writes the name field #then the read-back follows the field, not the label that took its id", async () => {
		const harness = await createHarness(new SaveSheetApp());
		closeHarness = harness.close;
		const token = await observe(harness);

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "set_value",
				arguments: {
					app: "Finder",
					observation_token: token,
					element_index: String(NAME_FIELD),
					value: "club_raw_notes.txt",
				},
			}),
		);

		expect(payload["setValue"]).toMatchObject({
			element_index: NAME_FIELD,
			requested_value: "club_raw_notes.txt",
			observed_value: "club_raw_notes.txt",
			verified: true,
		});
	});

	it("#when set_fields writes the name field #then its step reads the field back as well", async () => {
		const harness = await createHarness(new SaveSheetApp());
		closeHarness = harness.close;
		const token = await observe(harness);

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "set_fields",
				arguments: {
					app: "Finder",
					observation_token: token,
					updates: [{ element_index: String(NAME_FIELD), value: "club_raw_notes.txt" }],
				},
			}),
		);

		expect(payload["setFields"]).toMatchObject({
			verified: 1,
			steps: [{ element_index: NAME_FIELD, observed_value: "club_raw_notes.txt", status: "verified" }],
		});
	});
});

describe("#given an Open panel's file list with one row selected", () => {
	it("#when the list is observed as a table #then the selected row says so and the other row does not", async () => {
		const computer = new FakeGuardedComputer();
		const row = (id: number, selected: boolean): AXTreeElement => ({
			id,
			role: "AXRow",
			label: null,
			value: null,
			frame: { x: 155, y: 158 + id, width: 708, height: 20 },
			actions: ["AXShowDefaultUI", "AXShowAlternateUI"],
			children: [],
			...(selected ? { selected: true as const } : {}),
		});
		computer.extraElements.push(row(106, true), row(136, false));
		const harness = await createHarness(computer);
		closeHarness = harness.close;

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "get_app_state",
				arguments: { app: "Finder", element_format: "table" },
			}),
		);
		const rows = payload["element_rows"];
		if (!Array.isArray(rows)) throw new Error("the observation carried no element rows");
		const cells = (id: number): string[] =>
			String(rows.find((entry) => String(entry).startsWith(`${id}\t`))).split("\t");

		expect(cells(106)[3]).toBe("selected");
		expect(cells(136)[3]).toBe("");
	});
});

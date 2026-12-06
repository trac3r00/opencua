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

const PICKER_ID = 30;

/**
 * A host with a date picker, which reads as the date it holds in one fixed form whatever form it was written in, as
 * the macOS host reads AppKit's picker. `holdsAfterWrite` is what the picker holds once written: the date asked for,
 * or another one when its app does not take the date as given.
 */
class PickerHost extends FakeGuardedComputer {
	holdsAfterWrite = "2027-01-15";
	/** Keys the write leaves to be typed, for a picker that takes no value over accessibility. */
	keysLeft: string | undefined;
	private readonly picker: AXTreeElement = {
		id: PICKER_ID,
		role: "AXDateTimeArea",
		label: "Due",
		value: "2026-12-05",
		frame: { x: 10, y: 140, width: 98, height: 24 },
		actions: ["AXIncrement", "AXDecrement"],
		children: [],
	};

	constructor() {
		super();
		this.extraElements.push(this.picker);
	}

	override async setValue(pid: number, id: number, value: string): Promise<void> {
		await super.setValue(pid, id, value);
		if (id === PICKER_ID && this.keysLeft === undefined) this.picker.value = this.holdsAfterWrite;
	}

	takeValueKeys(_pid: number): string | undefined {
		const keys = this.keysLeft;
		this.keysLeft = undefined;
		return keys;
	}

	override async type(text: string): Promise<void> {
		await super.type(text);
		this.picker.value = this.holdsAfterWrite;
	}
}

async function setDate(computer: PickerHost, value: string): Promise<Record<string, unknown>> {
	const harness = await createHarness(computer);
	closeHarness = harness.close;
	const token = await observe(harness);
	return jsonPayload(
		await harness.client.callTool({
			name: "set_value",
			arguments: { app: "Finder", observation_token: token, element_index: String(PICKER_ID), value },
		}),
	);
}

describe("#given a date picker, which reads back in its own form whatever form its date was written in", () => {
	it("#when a date is set in words #then the reply reads the picker's form back and says the date is the one asked for", async () => {
		const reply = await setDate(new PickerHost(), "15 January 2027");

		expect(reply["setValue"]).toMatchObject({
			requested_value: "15 January 2027",
			observed_value: "2027-01-15",
			verified: true,
		});
		expect(reply).toMatchObject({ route: "accessibility", delivery: "background" });
	});

	it("#when the picker ends on another date than the one asked for #then the reply says so, with the date it holds", async () => {
		const computer = new PickerHost();
		computer.holdsAfterWrite = "2027-01-10";

		const reply = await setDate(computer, "15 January 2027");

		expect(reply["setValue"]).toMatchObject({ observed_value: "2027-01-10", verified: false });
	});

	it("#when the picker takes only keys #then they are typed to the app after the write, and the reply names that route", async () => {
		const computer = new PickerHost();
		computer.keysLeft = "1/15/2027";

		const reply = await setDate(computer, "2027-01-15");

		expect(computer.effects.filter((effect) => effect.kind === "setValue" || effect.kind === "type")).toEqual([
			{ kind: "setValue", pid: expect.any(Number), id: PICKER_ID, value: "2027-01-15" },
			{ kind: "type", text: "1/15/2027" },
		]);
		expect(reply).toMatchObject({ route: "synthetic_events", delivery: "background" });
		expect(reply["setValue"]).toMatchObject({ observed_value: "2027-01-15", verified: true });
	});

	it("#when it is one of several fields set in one call #then it is read back as a date like the write that sets it alone", async () => {
		const harness = await createHarness(new PickerHost());
		closeHarness = harness.close;
		const token = await observe(harness);

		const reply = jsonPayload(
			await harness.client.callTool({
				name: "set_fields",
				arguments: {
					app: "Finder",
					observation_token: token,
					updates: [
						{ element_index: "20", value: "Send bench report" },
						{ element_index: String(PICKER_ID), value: "January 15, 2027" },
					],
				},
			}),
		);

		expect(reply["setFields"]).toMatchObject({
			steps: [
				{ element_index: 20, status: "verified" },
				{ element_index: PICKER_ID, observed_value: "2027-01-15", status: "verified" },
			],
		});
	});
});

describe("#given a text field that holds a date as text", () => {
	it("#when it is set in another form than it reads back #then the write is not said to be read back: only a picker's value is a date", async () => {
		const computer = new FakeGuardedComputer();
		computer.valueWriteEffect = "ignore";
		computer.fieldValues.set(20, "2027-01-15");
		const harness = await createHarness(computer);
		closeHarness = harness.close;
		const token = await observe(harness);

		const reply = jsonPayload(
			await harness.client.callTool({
				name: "set_value",
				arguments: { app: "Finder", observation_token: token, element_index: "20", value: "15 January 2027" },
			}),
		);

		expect(reply["setValue"]).toMatchObject({ observed_value: "2027-01-15", verified: false });
	});
});

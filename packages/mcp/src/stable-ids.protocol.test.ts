import { afterEach, describe, expect, it } from "bun:test";
import { createHarness, jsonPayload } from "./protocol-client-harness.js";
import { WalkOrderComputer } from "./protocol-walk-order-computer.js";

let closeHarness: (() => Promise<void>) | undefined;

afterEach(async () => {
	if (closeHarness !== undefined) {
		await closeHarness();
		closeHarness = undefined;
	}
});

/** A server on a computer whose walk numbers elements by position: the fake's Open (9), Note (20) and Status (21). */
async function serving(stableIds: boolean) {
	const computer = new WalkOrderComputer({ stableIds });
	const harness = await createHarness(computer, undefined, undefined, { serverOptions: { replies: "compact" } });
	closeHarness = harness.close;
	const call = async (name: string, args: Record<string, unknown>) => {
		const result = await harness.client.callTool({ name, arguments: { app: "Finder", ...args } });
		return { failed: result.isError === true, payload: jsonPayload(result) };
	};
	return { computer, call, observe: async () => (await call("get_app_state", {})).payload };
}

const actions = (computer: WalkOrderComputer) => computer.effects.filter((effect) => effect.kind !== "close");

describe("stable element ids #given a walk that renumbers what follows a new element #when the window is read again #then the reply lists the new element alone and every id still reaches its own", () => {
	it("keeps the ids the first read gave, lists one new row, and writes to the field its id named before", async () => {
		const { computer, call, observe } = await serving(true);
		computer.hiddenElementIds.add(9);
		const first = await observe();
		expect(first["element_rows"]).toEqual([
			"0\tTextField\tNote\tdraft\t70,82\tSetValue\t",
			"1\tTextField\tStatus\tqueued\t70,112\tSetValue\t",
		]);

		// Open now comes first in the walk: Note and Status are its positions 1 and 2.
		computer.hiddenElementIds.delete(9);
		const second = await observe();

		expect(second["rows_changed_since"]).toBe(first["observation_token"]);
		expect(second["element_rows_changed"]).toEqual(["2\tButton\tOpen\t\t25,40\tPress\t"]);
		expect(second).not.toHaveProperty("element_ids_gone");
		expect(second).not.toHaveProperty("ids_renumbered");
		const written = await call("set_value", {
			observation_token: second["observation_token"],
			element_index: "0",
			value: "kept",
		});
		expect(written.failed).toBe(false);
		expect(actions(computer)).toEqual([{ kind: "setValue", pid: 1234, id: 20, value: "kept" }]);
	});

	it("lists every row after the new element again when ids are positions in the walk", async () => {
		const { computer, observe } = await serving(false);
		computer.hiddenElementIds.add(9);
		await observe();

		computer.hiddenElementIds.delete(9);
		const second = await observe();

		expect(second["element_rows"]).toEqual([
			"0\tButton\tOpen\t\t25,40\tPress\t",
			"1\tTextField\tNote\tdraft\t70,82\tSetValue\t",
			"2\tTextField\tStatus\tqueued\t70,112\tSetValue\t",
		]);
	});
});

describe("stable element ids #given a control relabelled since it was read #when its old id is used with the newest token #then it is refused as a stale ref", () => {
	it("sends nothing for the old id, and acts on the control under its new one", async () => {
		const { computer, call, observe } = await serving(true);
		await observe();
		computer.elementLabelOverrides.set(9, "Close");
		const second = await observe();
		expect(second["element_rows_changed"]).toEqual(["3\tButton\tClose\t\t25,40\tPress\t"]);
		expect(second["element_ids_gone"]).toEqual(["0"]);

		const stale = await call("click", { observation_token: second["observation_token"], element_index: "0" });

		expect(stale.failed).toBe(true);
		expect(stale.payload["code"]).toBe("STALE_REF");
		expect(actions(computer)).toEqual([]);
		const pressed = await call("click", {
			observation_token: stale.payload["observation_token"],
			element_index: "3",
		});
		expect(pressed.failed).toBe(false);
		expect(actions(computer)).toEqual([{ kind: "performAction", pid: 1234, id: 9, action: "AXPress" }]);
	});
});

describe("stable element ids #given an element that is gone #when another appears #then the id that is gone is not given again", () => {
	it("numbers the newcomer above every id the window has used", async () => {
		const { computer, observe } = await serving(true);
		await observe();
		computer.hiddenElementIds.add(21);
		const without = await observe();
		expect(without["element_ids_gone"]).toEqual(["2"]);

		computer.extraElements.push({
			id: 300,
			role: "AXButton",
			label: "Print",
			value: null,
			frame: { x: 10, y: 130, width: 30, height: 20 },
			actions: ["AXPress"],
			children: [],
		});
		const withNew = await observe();

		expect(withNew["element_rows_changed"]).toEqual(["3\tButton\tPrint\t\t25,140\tPress\t"]);
		expect(withNew["element_ids_gone"]).toEqual(["2"]);
	});
});

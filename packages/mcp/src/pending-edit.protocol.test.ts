import { afterEach, describe, expect, it } from "bun:test";
import { createHarness, jsonPayload, observe } from "./protocol-client-harness.js";
import { FakeGuardedComputer } from "./protocol-test-harness.js";

let closeHarness: (() => Promise<void>) | undefined;

afterEach(async () => {
	if (closeHarness !== undefined) {
		await closeHarness();
		closeHarness = undefined;
	}
});

/**
 * A host that makes a text field the one being edited before it writes it, as the macOS host does for a field nobody
 * was editing, and says so once when asked (takeBegunEdit).
 */
class EditingHost extends FakeGuardedComputer {
	beginsEdit = true;
	private begun: number | undefined;

	override async setValue(pid: number, id: number, value: string): Promise<void> {
		await super.setValue(pid, id, value);
		this.begun = this.beginsEdit ? id : undefined;
	}

	takeBegunEdit(_pid: number): number | undefined {
		const id = this.begun;
		this.begun = undefined;
		return id;
	}
}

async function write(computer: EditingHost): Promise<Record<string, unknown>> {
	const harness = await createHarness(computer);
	closeHarness = harness.close;
	const token = await observe(harness);
	const reply = jsonPayload(
		await harness.client.callTool({
			name: "set_value",
			arguments: { app: "Finder", observation_token: token, element_index: "20", value: "1/15/27" },
		}),
	);
	const report = reply["setValue"];
	if (typeof report !== "object" || report === null) throw new Error("the reply carries no setValue report");
	return Object.fromEntries(Object.entries(report));
}

describe("#given a date written into a field nobody was editing, which Reminders shows at once and stores only when the edit ends (read live)", () => {
	it("#when the write made the field the one being edited #then the reply says the text is read back and still to be entered, and how", async () => {
		const report = await write(new EditingHost());

		expect(report).toMatchObject({
			element_index: 20,
			observed_value: "1/15/27",
			verified: true,
			pending_edit: true,
		});
		expect(report["commit_hint"]).toEqual(expect.any(String));
	});

	it("#when the field was being edited already #then the reply adds nothing: its edit is the caller's own", async () => {
		const computer = new EditingHost();
		computer.beginsEdit = false;

		const report = await write(computer);

		expect(report).toMatchObject({ verified: true });
		expect(report).not.toHaveProperty("pending_edit");
		expect(report).not.toHaveProperty("commit_hint");
	});
});

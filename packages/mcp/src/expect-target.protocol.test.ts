import { afterEach, describe, expect, it } from "bun:test";
import { createHarness, jsonPayload, jsonText, observe } from "./protocol-client-harness.js";
import { FakeGuardedComputer } from "./protocol-test-harness.js";

/** Writing the note inserts a row above it, so every element below moves to a new id, as list UIs do. */
class RowInsertingComputer extends FakeGuardedComputer {
	override async setValue(pid: number, id: number, value: string): Promise<void> {
		await super.setValue(pid, id, value);
		this.hiddenElementIds.add(20);
		this.extraElements.push(
			{
				id: 22,
				role: "AXRow",
				label: "Inserted row",
				value: null,
				frame: { x: 10, y: 60, width: 120, height: 10 },
				actions: [],
				children: [],
			},
			{
				id: 23,
				role: "AXTextField",
				label: "Note",
				value,
				frame: { x: 10, y: 70, width: 120, height: 24 },
				actions: ["AXSetValue"],
				children: [],
			},
		);
	}
}

let closeHarness: (() => Promise<void>) | undefined;

afterEach(async () => {
	await closeHarness?.();
	closeHarness = undefined;
});

describe("run_steps #given an expect check that names its element by role and label #when the action renumbers the UI #then the check follows the element", () => {
	it("verifies the moved field by description where its old id no longer exists", async () => {
		const harness = await createHarness(new RowInsertingComputer());
		closeHarness = harness.close;
		const token = await observe(harness);

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "run_steps",
				arguments: {
					app: "Finder",
					observation_token: token,
					steps: [{ type: "set_value", element_index: "20", value: "alpha" }],
					expect: {
						checks: [
							{ target: { role: "textfield", label: "Note" }, value: "alpha" },
							{ element_index: "20", value: "alpha" },
						],
					},
				},
			}),
		);

		expect(payload["verification"]).toMatchObject({
			verified: false,
			checks: [
				{
					check: 'role=textfield label="Note" value is "alpha"',
					verified: true,
					actual: 'element 23 value "alpha"',
				},
				{ check: "element 20 exists", verified: false, actual: "absent" },
			],
		});
	});
});

describe("verify_state #given checks that name elements by description #when the app is re-read #then each resolves against that read", () => {
	it("matches text on label or value, takes the best match for a role, and confirms a description is gone", async () => {
		const computer = new FakeGuardedComputer();
		computer.hiddenElementIds.add(9);
		const harness = await createHarness(computer);
		closeHarness = harness.close;
		const token = await observe(harness);

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "verify_state",
				arguments: {
					app: "Finder",
					observation_token: token,
					checks: [
						{ target: { text: "draft" }, label: "Note" },
						{ target: { role: "AXTextField", label_contains: "stat" }, value: "queued" },
						{ target: { role: "button", label: "Open" }, exists: false },
					],
				},
			}),
		);

		expect(payload["verified"]).toBe(true);
		expect(payload["checks"]).toEqual([
			{ check: 'text="draft" label is "Note"', verified: true, actual: 'element 20 label "Note"' },
			{
				check: 'role=AXTextField label_contains="stat" value is "queued"',
				verified: true,
				actual: 'element 21 value "queued"',
			},
			{ check: 'role=button label="Open" is absent', verified: true, actual: "absent" },
		]);
	});

	it("reports the element still matching a description expected to be gone", async () => {
		const harness = await createHarness();
		closeHarness = harness.close;
		const token = await observe(harness);

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "verify_state",
				arguments: {
					app: "Finder",
					observation_token: token,
					checks: [{ target: { label: "Open" }, exists: false }],
				},
			}),
		);

		expect(payload["verified"]).toBe(false);
		expect(payload["checks"]).toEqual([
			{ check: 'label="Open" is absent', verified: false, actual: 'element 9 AXButton "Open"' },
		]);
	});

	it.each([
		["both element_index and target", { element_index: "20", target: { label: "Note" } }],
		["neither element_index nor target", { value: "draft" }],
		["an empty target", { target: {}, exists: false }],
	])("refuses a check with %s before reading the app", async (_name, check) => {
		const harness = await createHarness();
		closeHarness = harness.close;
		const token = await observe(harness);
		const reads = harness.computer.stateCalls;

		const result = await harness.client.callTool({
			name: "verify_state",
			arguments: { app: "Finder", observation_token: token, checks: [check] },
		});

		expect(result.isError).toBe(true);
		expect(jsonText(result)).toContain("element_index or target");
		expect(harness.computer.stateCalls).toBe(reads);
	});
});

describe("run_script #given app.verify with a described element #when it runs #then the check resolves by description", () => {
	it("verifies a field named by label and value text", async () => {
		const harness = await createHarness();
		closeHarness = harness.close;

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "run_script",
				arguments: {
					read_only: true,
					code: `
						const finder = apple.app("Finder");
						await finder.observe();
						const checked = await finder.verify([{ target: { label: "Status", valueContains: "que" }, value: "queued" }]);
						return checked.verified;
					`,
				},
			}),
		);

		expect(payload).toMatchObject({ ok: true, value: true });
	});
});

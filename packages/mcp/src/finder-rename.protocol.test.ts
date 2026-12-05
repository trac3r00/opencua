import { afterEach, describe, expect, it } from "bun:test";
import { createHarness, jsonPayload, observe } from "./protocol-client-harness.js";

let closeHarness: (() => Promise<void>) | undefined;

afterEach(async () => {
	if (closeHarness !== undefined) {
		await closeHarness();
		closeHarness = undefined;
	}
});

async function finderWithNameFieldInRow() {
	const harness = await createHarness();
	closeHarness = harness.close;
	harness.computer.extraElements.push({
		id: 300,
		role: "AXRow",
		label: null,
		value: null,
		frame: { x: 0, y: 60, width: 400, height: 30 },
		actions: ["AXOpen"],
		children: [20],
	});
	return harness;
}

describe("#given the name field of a Finder file row, which only changes what Finder displays", () => {
	it("#when set_value writes a new name #then it is refused naming File > Rename and nothing is written", async () => {
		const harness = await finderWithNameFieldInRow();
		const token = await observe(harness);

		const result = await harness.client.callTool({
			name: "set_value",
			arguments: { app: "Finder", observation_token: token, element_index: "20", value: "Renamed" },
		});

		expect(result.isError).toBe(true);
		expect(JSON.stringify(result.content)).toContain("File > Rename");
		expect(harness.computer.effects.some((effect) => effect.kind === "setValue")).toBe(false);
	});

	it("#when a run_steps set_value step writes it #then the step is refused before anything is sent", async () => {
		const harness = await finderWithNameFieldInRow();
		const token = await observe(harness);

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "run_steps",
				arguments: {
					app: "Finder",
					observation_token: token,
					steps: [{ type: "set_value", element_index: "20", value: "Renamed" }],
				},
			}),
		);

		expect(JSON.stringify(payload)).toContain("File > Rename");
		expect(harness.computer.effects.some((effect) => effect.kind === "setValue")).toBe(false);
	});

	it("#when set_fields writes it #then the field is skipped before anything is sent", async () => {
		const harness = await finderWithNameFieldInRow();
		const token = await observe(harness);

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "set_fields",
				arguments: {
					app: "Finder",
					observation_token: token,
					updates: [{ element_index: "20", value: "Renamed" }],
				},
			}),
		);

		expect(JSON.stringify(payload)).toContain("File > Rename");
		expect(harness.computer.effects.some((effect) => effect.kind === "setValue")).toBe(false);
	});

	it("#when the field is Get Info's name field (its window titled after the item it names) #then the written name is not called verified, since Finder renames the file only once it commits the field", async () => {
		const harness = await createHarness();
		closeHarness = harness.close;
		harness.computer.fieldValues.set(20, "notes.txt");
		harness.computer.stateExtras = { windowTitle: "notes.txt Info" };
		const token = await observe(harness);

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "set_value",
				arguments: { app: "Finder", observation_token: token, element_index: "20", value: "minutes.txt" },
			}),
		);

		expect(payload["setValue"]).toMatchObject({ verified: false, commit_needed: true });
		expect(payload["effect"]).not.toBe("confirmed");
	});

	it("#when the field is no file row's (a toolbar field) #then the read-back verifies it as before", async () => {
		const harness = await createHarness();
		closeHarness = harness.close;
		const token = await observe(harness);

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "set_value",
				arguments: { app: "Finder", observation_token: token, element_index: "20", value: "Renamed" },
			}),
		);

		expect(payload["setValue"]).toMatchObject({ verified: true });
		expect(payload["setValue"]).not.toHaveProperty("commit_needed");
	});
});

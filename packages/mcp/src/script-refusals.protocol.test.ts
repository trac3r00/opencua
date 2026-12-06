import { afterEach, describe, expect, it } from "bun:test";
import { ToolFailure } from "@opencua/core";
import { createHarness, jsonPayload } from "./protocol-client-harness.js";
import { FakeGuardedComputer } from "./protocol-test-harness.js";

let closeHarness: (() => Promise<void>) | undefined;

afterEach(async () => {
	if (closeHarness !== undefined) {
		await closeHarness();
		closeHarness = undefined;
	}
});

/** A Save panel's name field, whose guard refuses a path before anything is written (SAVE_NAME_IS_PATH). */
class SavePanelField extends FakeGuardedComputer {
	override async setValue(pid: number, id: number, value: string): Promise<void> {
		if (value === "boom") throw new Error("the field went away");
		if (value.includes("/")) {
			throw new ToolFailure(`set_value refused: "${value}" is a path. Nothing was sent.`, {
				code: "SAVE_NAME_IS_PATH",
				delivery: "not_sent",
				retry: "never",
				hint: "Go to the folder first, then give the name field just the file name.",
			});
		}
		await super.setValue(pid, id, value);
	}
}

async function runScript(code: string) {
	const harness = await createHarness(new SavePanelField());
	closeHarness = harness.close;
	const result = await harness.client.callTool({ name: "run_script", arguments: { code } });
	return { harness, result, payload: jsonPayload(result) };
}

describe("run_script #given a guard that refuses a step before sending anything", () => {
	it("#when the script sets a path into the Save name field #then the call returns the refusal as a value and the script goes on", async () => {
		const { result, payload, harness } = await runScript(`
			const app = apple.app("Finder");
			await app.observe();
			const refused = await app.setValue(20, "/tmp/notes.txt");
			await app.setValue(20, "notes.txt");
			return refused;
		`);

		expect(result.isError).not.toBe(true);
		expect(payload).toMatchObject({
			ok: true,
			value: { ok: false, refused: "SAVE_NAME_IS_PATH", hint: expect.stringContaining("Go to the folder") },
		});
		expect(harness.computer.effects).toContainEqual({ kind: "setValue", pid: 1234, id: 20, value: "notes.txt" });
		expect(payload["actions"]).toContainEqual(expect.objectContaining({ status: "refused:SAVE_NAME_IS_PATH" }));
	});

	it("#when a step fails for a real error #then it still throws and ends the script", async () => {
		const { result, payload } = await runScript(`
			const app = apple.app("Finder");
			await app.observe();
			await app.setValue(20, "boom");
			return "not reached";
		`);

		expect(result.isError).toBe(true);
		expect(payload["value"]).toBeUndefined();
	});
});

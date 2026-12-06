import { afterEach, describe, expect, it } from "bun:test";
import { ToolFailure } from "@opencua/core";
import { createHarness, jsonPayload, observe } from "./protocol-client-harness.js";

let closeHarness: (() => Promise<void>) | undefined;

afterEach(async () => {
	if (closeHarness !== undefined) {
		await closeHarness();
		closeHarness = undefined;
	}
});

async function start() {
	const harness = await createHarness();
	closeHarness = harness.close;
	return harness;
}

const setNote = (token: string, value: string) => ({
	name: "set_value",
	arguments: { app: "Finder", observation_token: token, element_index: "20", value },
});

describe("observation token #given an action the driver refuses before sending anything #when the next action uses the same token #then it goes out", () => {
	it("keeps the token: nothing was sent, so what was observed still stands", async () => {
		const harness = await start();
		const token = await observe(harness);
		harness.computer.inputError = new ToolFailure("set_value refused: the name field takes a file name", {
			code: "SAVE_NAME_IS_PATH",
			delivery: "not_sent",
			retry: "never",
			hint: "Go to the folder first.",
		});

		const refused = await harness.client.callTool(setNote(token, "/tmp/report"));
		const retried = await harness.client.callTool(setNote(token, "report"));

		expect(refused.isError).toBe(true);
		expect(jsonPayload(refused)["code"]).toBe("SAVE_NAME_IS_PATH");
		expect(retried.isError).not.toBe(true);
		expect(harness.computer.effects).toContainEqual({ kind: "setValue", pid: 1234, id: 20, value: "report" });
	});

	it("still spends the token once: the retry that went out consumed it", async () => {
		const harness = await start();
		const token = await observe(harness);
		harness.computer.inputError = new ToolFailure("refused", {
			code: "ACTION_NOT_APPLICABLE",
			delivery: "not_sent",
			retry: "safe",
			hint: "Use another action.",
		});
		await harness.client.callTool(setNote(token, "first"));
		await harness.client.callTool(setNote(token, "second"));

		const reused = await harness.client.callTool(setNote(token, "third"));

		expect(jsonPayload(reused)["reason"]).toBe("stale-observation-token");
		expect(harness.computer.effects.filter((effect) => effect.kind === "setValue")).toEqual([
			{ kind: "setValue", pid: 1234, id: 20, value: "second" },
		]);
	});
});

describe("observation token #given a token copied with an invisible character inside it #when it is used #then it is the token that was issued", () => {
	it("ignores a zero-width space and surrounding whitespace", async () => {
		const harness = await start();
		const token = await observe(harness);
		const copied = ` ${token.slice(0, 20)}\u200B${token.slice(20)}\n`;

		const acted = await harness.client.callTool(setNote(copied, "typed"));

		expect(acted.isError).not.toBe(true);
		expect(harness.computer.effects).toContainEqual({ kind: "setValue", pid: 1234, id: 20, value: "typed" });
	});
});

describe("observation token #given an action that failed with its delivery unknown #when the same token is used again #then it is refused", () => {
	it("stays consumed: the app may have taken the input, so its tree is observed again first", async () => {
		const harness = await start();
		const token = await observe(harness);
		harness.computer.inputError = new Error("AXUIElementPerformAction failed with AXError -25205");

		const failed = await harness.client.callTool(setNote(token, "first"));
		const reused = await harness.client.callTool(setNote(token, "second"));

		expect(failed.isError).toBe(true);
		expect(jsonPayload(reused)["reason"]).toBe("stale-observation-token");
		expect(harness.computer.effects.filter((effect) => effect.kind === "setValue")).toEqual([]);
	});
});

describe("observation token #given a read that fails before anything is read #when the earlier token is used #then it still works", () => {
	it.each([
		{ tool: "get_app_state", arguments: { app: "Finder", window_id: 999 } },
		{ tool: "find_elements", arguments: { app: "Finder", window_id: 999, query: { label: "Note" } } },
	])("keeps the token after $tool of a window that does not exist", async ({ tool, arguments: read }) => {
		const harness = await start();
		const token = await observe(harness);
		harness.computer.missingWindowIds.add(999);

		const missing = await harness.client.callTool({ name: tool, arguments: read });
		const acted = await harness.client.callTool(setNote(token, "kept"));

		expect(missing.isError).toBe(true);
		expect(acted.isError).not.toBe(true);
		expect(harness.computer.effects).toContainEqual({ kind: "setValue", pid: 1234, id: 20, value: "kept" });
	});

	it("drops the token when the failed read had replaced what was observed", async () => {
		const harness = await start();
		const token = await observe(harness);
		harness.computer.stateError = new Error("the app stopped answering mid-read");

		await harness.client.callTool({ name: "get_app_state", arguments: { app: "Finder" } });
		const acted = await harness.client.callTool(setNote(token, "lost"));

		expect(jsonPayload(acted)["reason"]).toBe("stale-observation-token");
		expect(harness.computer.effects.filter((effect) => effect.kind === "setValue")).toEqual([]);
	});
});

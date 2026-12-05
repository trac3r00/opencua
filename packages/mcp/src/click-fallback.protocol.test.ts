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

describe("#given a control that rejects AXPress #when it is clicked by element id #then the click falls back to its centre instead of failing", () => {
	it("clicks the element centre through the pointer route and reports the fallback", async () => {
		const harness = await createHarness();
		closeHarness = harness.close;
		harness.computer.performActionError = new Error("AXUIElementPerformAction failed with AXError -25206");
		harness.computer.elementFrames.set(9, { x: 100, y: 200, width: 40, height: 20 });
		const token = await observe(harness);

		const result = await harness.client.callTool({
			name: "click",
			arguments: { app: "Finder", observation_token: token, element_index: "9" },
		});

		expect(result.isError).not.toBe(true);
		expect(harness.computer.effects).toContainEqual({ kind: "click", point: { x: 120, y: 210 } });
		expect(jsonPayload(result)).toMatchObject({
			actionDispatched: true,
			route: "synthetic_events",
			fallback: { from: "accessibility", reason: "AXUIElementPerformAction failed with AXError -25206" },
		});
	});
});

describe("#given a click #when preflight runs #then only screen-coordinate input requires unchanged window bounds", () => {
	it.each([
		[{ element_index: "9" }, false],
		[{ x: 10, y: 10 }, true],
	])("click %o requires same bounds: %s", async (target, requireSameBounds) => {
		const harness = await createHarness();
		closeHarness = harness.close;
		const token = await observe(harness);

		await harness.client.callTool({
			name: "click",
			arguments: { app: "Finder", observation_token: token, ...target },
		});

		expect(harness.computer.preflightOptions.at(-1)).toEqual({ requireSameBounds });
	});
});

describe("#given an element id that no longer names the observed control #when it is clicked #then nothing falls back", () => {
	it("refuses without clicking anywhere", async () => {
		const harness = await createHarness();
		closeHarness = harness.close;
		harness.computer.performActionError = new Error("element 9 is now AXRow, not the observed control");
		harness.computer.elementFrames.set(9, { x: 100, y: 200, width: 40, height: 20 });
		const token = await observe(harness);

		await harness.client.callTool({
			name: "click",
			arguments: { app: "Finder", observation_token: token, element_index: "9" },
		});

		expect(harness.computer.effects.some((effect) => effect.kind === "click")).toBe(false);
	});
});

describe("#given a Save sheet's Save button as pressed live: it lists AXPress, the press lands, and the panel answers AXError -25205", () => {
	async function clickSave() {
		const harness = await createHarness();
		closeHarness = harness.close;
		harness.computer.performActionLateAnswer = new Error("AXUIElementPerformAction failed with AXError -25205");
		harness.computer.elementFrames.set(9, { x: 100, y: 200, width: 40, height: 20 });
		const token = await observe(harness);
		return { harness, token };
	}

	it("#when the read after it shows the sheet's effect #then the click reports the press and no pointer click presses a second time", async () => {
		const { harness, token } = await clickSave();

		const result = await harness.client.callTool({
			name: "click",
			arguments: { app: "Finder", observation_token: token, element_index: "9" },
		});

		expect(result.isError).not.toBe(true);
		expect(harness.computer.effects.filter((effect) => effect.kind === "click")).toEqual([]);
		expect(harness.computer.effects.filter((effect) => effect.kind === "performAction")).toHaveLength(1);
		expect(jsonPayload(result)).toMatchObject({ route: "accessibility", axErrorOverruled: -25205 });
	});

	it("#when the read shows nothing came of it #then the error is reported and still no pointer click is sent", async () => {
		const { harness, token } = await clickSave();
		harness.computer.postActionSummary = { added: 0, removed: 0, changed: 0 };

		const result = await harness.client.callTool({
			name: "click",
			arguments: { app: "Finder", observation_token: token, element_index: "9" },
		});

		expect(result.isError).toBe(true);
		expect(JSON.stringify(result.content)).toContain("AXError -25205");
		expect(harness.computer.effects.filter((effect) => effect.kind === "click")).toEqual([]);
	});
});

describe("#given a row of an Open panel's file list, where a pointer click sent to the app selects nothing (read live)", () => {
	class OpenPanel extends FakeGuardedComputer {
		async filePanelRow(_pid: number, elementIndex: number): Promise<boolean> {
			return elementIndex === 9;
		}
	}

	async function commandClick(elementIndex: string, modifiers: readonly string[]) {
		const harness = await createHarness(new OpenPanel());
		closeHarness = harness.close;
		harness.computer.elementFrames.set(9, { x: 100, y: 200, width: 400, height: 20 });
		harness.computer.elementFrames.set(20, { x: 100, y: 240, width: 400, height: 20 });
		const token = await observe(harness);
		const result = await harness.client.callTool({
			name: "click",
			arguments: { app: "Finder", observation_token: token, element_index: elementIndex, modifiers },
		});
		return { harness, result };
	}

	it("#when the row is command-clicked #then it is added to the selection through select_add and no pointer click is sent", async () => {
		const { harness, result } = await commandClick("9", ["cmd"]);

		expect(result.isError).not.toBe(true);
		expect(harness.computer.effects).toContainEqual({
			kind: "performAction",
			pid: 1234,
			id: 9,
			action: "select_add",
		});
		expect(harness.computer.effects.filter((effect) => effect.kind === "click")).toEqual([]);
		expect(jsonPayload(result)).toMatchObject({ route: "accessibility" });
	});

	it("#when a run_steps click step command-clicks it #then the step takes the same route", async () => {
		const harness = await createHarness(new OpenPanel());
		closeHarness = harness.close;
		harness.computer.elementFrames.set(9, { x: 100, y: 200, width: 400, height: 20 });
		const token = await observe(harness);

		await harness.client.callTool({
			name: "run_steps",
			arguments: {
				app: "Finder",
				observation_token: token,
				steps: [{ type: "click", element_index: "9", modifiers: ["command"] }],
			},
		});

		expect(harness.computer.effects).toContainEqual({
			kind: "performAction",
			pid: 1234,
			id: 9,
			action: "select_add",
		});
		expect(harness.computer.effects.filter((effect) => effect.kind === "click")).toEqual([]);
	});

	it("#when the command-clicked element is no file panel row #then the pointer click with the modifier goes out as before", async () => {
		const { harness } = await commandClick("20", ["cmd"]);

		expect(harness.computer.effects.some((effect) => effect.kind === "click")).toBe(true);
		expect(harness.computer.effects.some((effect) => effect.kind === "performAction")).toBe(false);
	});

	it("#when the row is shift-clicked #then it stays a pointer click: only a command-click adds one row", async () => {
		const { harness } = await commandClick("9", ["shift"]);

		expect(harness.computer.effects.some((effect) => effect.kind === "performAction")).toBe(false);
	});
});

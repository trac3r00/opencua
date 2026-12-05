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

/** An Open panel whose default button (Open) is element 9; the panel service draws it. */
class OpenPanelApp extends FakeGuardedComputer {
	async filePanelDefaultButton(_pid: number, elementIndex: number): Promise<boolean> {
		return elementIndex === 9;
	}
}

describe("#given an Open panel drawn by the panel service", () => {
	it("#when its default button is clicked #then Return presses it and no accessibility press is sent", async () => {
		const computer = new OpenPanelApp();
		const harness = await createHarness(computer);
		closeHarness = harness.close;
		const token = await observe(harness);

		const clicked = jsonPayload(
			await harness.client.callTool({
				name: "click",
				arguments: { app: "Finder", observation_token: token, element_index: 9 },
			}),
		);

		expect(computer.effects.filter((effect) => effect.kind === "performAction")).toEqual([]);
		expect(computer.effects.filter((effect) => effect.kind === "key")).toEqual([{ kind: "key", key: "return" }]);
		expect(clicked).toMatchObject({ actionDispatched: true, route: "synthetic_events" });
	});

	it("#when another of its buttons is clicked #then it is pressed over accessibility as before", async () => {
		const computer = new OpenPanelApp();
		const harness = await createHarness(computer);
		closeHarness = harness.close;
		const token = await observe(harness);

		await harness.client.callTool({
			name: "click",
			arguments: { app: "Finder", observation_token: token, element_index: 20 },
		});

		expect(computer.effects.filter((effect) => effect.kind === "key")).toEqual([]);
		expect(computer.effects.filter((effect) => effect.kind === "performAction")).toEqual([
			{ kind: "performAction", pid: 1234, id: 20, action: "AXPress" },
		]);
	});
});

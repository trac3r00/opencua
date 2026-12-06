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

/** A file panel showing Go to Folder, whose path field is element 20. */
class GoToFolderApp extends FakeGuardedComputer {
	async goToFolderPathField(_pid: number, elementIndex: number): Promise<boolean> {
		return elementIndex === 20;
	}
}

async function showingGoToFolder() {
	const computer = new GoToFolderApp();
	const harness = await createHarness(computer);
	closeHarness = harness.close;
	return { computer, harness, token: await observe(harness) };
}

const sent = (computer: FakeGuardedComputer) =>
	computer.effects.filter((effect) => effect.kind === "key" || effect.kind === "performAction");

describe("#given Go to Folder open with a path in its field", () => {
	it.each(["AXConfirm", "Confirm"])(
		"#when %s is performed on the path field #then Return goes to the sheet, which is what goes to the folder",
		async (action) => {
			const { computer, harness, token } = await showingGoToFolder();

			const confirmed = await harness.client.callTool({
				name: "perform_secondary_action",
				arguments: { app: "Finder", observation_token: token, element_index: "20", action },
			});

			expect(confirmed.isError).not.toBe(true);
			expect(sent(computer)).toEqual([{ kind: "key", key: "return" }]);
			expect(jsonPayload(confirmed)).toMatchObject({ actionDispatched: true, route: "synthetic_events" });
		},
	);

	it("#when the confirm is one step of a batch #then that step sends Return too", async () => {
		const { computer, harness, token } = await showingGoToFolder();

		const ran = await harness.client.callTool({
			name: "run_steps",
			arguments: {
				app: "Finder",
				observation_token: token,
				steps: [
					{ type: "set_value", element_index: "20", value: "/tmp/bench" },
					{ type: "perform_secondary_action", element_index: "20", action: "AXConfirm" },
				],
			},
		});

		expect(ran.isError).not.toBe(true);
		expect(sent(computer)).toEqual([{ kind: "key", key: "return" }]);
		expect(computer.effects).toContainEqual({ kind: "setValue", pid: 1234, id: 20, value: "/tmp/bench" });
	});

	it("#when another action is performed on the path field #then it is performed as named", async () => {
		const { computer, harness, token } = await showingGoToFolder();

		await harness.client.callTool({
			name: "perform_secondary_action",
			arguments: { app: "Finder", observation_token: token, element_index: "20", action: "AXShowMenu" },
		});

		expect(sent(computer)).toEqual([{ kind: "performAction", pid: 1234, id: 20, action: "AXShowMenu" }]);
	});

	it("#when AXConfirm is performed on any other field #then it is that field's own confirm", async () => {
		const { computer, harness, token } = await showingGoToFolder();

		await harness.client.callTool({
			name: "perform_secondary_action",
			arguments: { app: "Finder", observation_token: token, element_index: "21", action: "AXConfirm" },
		});

		expect(sent(computer)).toEqual([{ kind: "performAction", pid: 1234, id: 21, action: "AXConfirm" }]);
	});
});

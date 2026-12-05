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

async function start(computer = new FakeGuardedComputer()) {
	const harness = await createHarness(computer);
	closeHarness = harness.close;
	return harness;
}

const LATE_ANSWER = new Error(
	"AXUIElementPerformAction failed with AXError -25204 - the app did not answer within the accessibility messaging timeout",
);

describe("#given a read the app cut short #when a described element is not in it #then the miss says the read was partial", () => {
	it.each([
		["timed out", { readTimedOut: true, elementsTruncated: true }, "readTimedOut"],
		["truncated", { elementsTruncated: true }, "elementsTruncated"],
	] as const)("find_elements in a %s read names the cut and how to narrow the read", async (_kind, extras, flag) => {
		const harness = await start();
		harness.computer.stateExtras = extras;

		const result = await harness.client.callTool({
			name: "find_elements",
			arguments: { app: "Finder", query: { label: "Displays" } },
		});
		const payload = jsonPayload(result);

		expect(result.isError).toBeFalsy();
		expect(payload["found"]).toBe(false);
		expect(payload[flag]).toBe(true);
		expect(payload["narrowWith"]).toEqual(["window_id", "subtree_of", "query"]);
	});

	it("click_target in a timed-out read names the cut and dispatches nothing", async () => {
		const harness = await start();
		harness.computer.stateExtras = { readTimedOut: true, elementsTruncated: true };

		const result = await harness.client.callTool({
			name: "click_target",
			arguments: { app: "Finder", query: { label: "Displays" } },
		});
		const payload = jsonPayload(result);

		expect(payload).toMatchObject({ found: false, actionDispatched: false, readTimedOut: true });
		expect(payload["narrowWith"]).toEqual(["window_id", "subtree_of", "query"]);
	});

	it("find_elements in a whole read answers a plain miss", async () => {
		const harness = await start();

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "find_elements",
				arguments: { app: "Finder", query: { label: "Displays" } },
			}),
		);

		expect(payload["found"]).toBe(false);
		expect(payload).not.toHaveProperty("readTimedOut");
		expect(payload).not.toHaveProperty("narrowWith");
	});

	it("scroll-until-found in a truncated list read reports the partial read with the miss", async () => {
		const computer = new FakeGuardedComputer();
		computer.scrollList = {
			rows: Array.from({ length: 12 }, (_, index) => `row-${String(index).padStart(2, "0")}`),
			visibleRows: 5,
			virtualized: true,
		};
		const harness = await start(computer);
		const token = await observe(harness);
		computer.elementsTruncated = true;

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "run_steps",
				arguments: {
					app: "Finder",
					observation_token: token,
					pace: "fast",
					steps: [{ type: "click", target: { text: "row 99" }, find: { vision: "off", max_pages: 30 } }],
				},
			}),
		);
		const report = payload["runSteps"] as { readonly steps: readonly Record<string, unknown>[] };

		expect(report.steps[0]).toMatchObject({ status: "skipped", found: { partial_read: "truncated" } });
	});
});

describe("#given an element_index sent as a JSON number #when a tool or step takes it #then it is read as the element id", () => {
	it("click accepts element_index 9", async () => {
		const harness = await start();
		const token = await observe(harness);

		const result = await harness.client.callTool({
			name: "click",
			arguments: { app: "Finder", observation_token: token, element_index: 9 },
		});

		expect(result.isError).toBeFalsy();
		expect(harness.computer.effects).toContainEqual({ kind: "performAction", pid: 1234, id: 9, action: "AXPress" });
	});

	it("run_steps accepts a step with element_index 9", async () => {
		const harness = await start();
		const token = await observe(harness);

		const result = await harness.client.callTool({
			name: "run_steps",
			arguments: { app: "Finder", observation_token: token, steps: [{ type: "click", element_index: 9 }] },
		});

		expect(result.isError).toBeFalsy();
		expect(jsonPayload(result)["runSteps"]).toMatchObject({ completed: 1 });
	});

	it("a run_script step accepts element_index 9", async () => {
		const harness = await start();

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "run_script",
				arguments: {
					code: `
						const finder = apple.app("Finder");
						await finder.observe();
						await finder.step({ type: "click", element_index: 9 });
						return "clicked";
					`,
				},
			}),
		);

		expect(payload).toMatchObject({ ok: true, value: "clicked" });
		expect(harness.computer.effects).toContainEqual({ kind: "performAction", pid: 1234, id: 9, action: "AXPress" });
	});
});

describe("#given a secondary action the app carried out but answered with an error code (Open panel AXOpen, AXConfirm)", () => {
	it.each([
		["AXOpen", -25205],
		["AXConfirm", -25206],
	] as const)(
		"#when %s answers AXError %d and the read-back shows the UI changed #then it reports success",
		async (action, code) => {
			const harness = await start();
			const token = await observe(harness);
			harness.computer.performActionLateAnswer = new Error(
				`AXUIElementPerformAction(${action}) failed with AXError ${code}`,
			);

			const result = await harness.client.callTool({
				name: "perform_secondary_action",
				arguments: { app: "Finder", observation_token: token, element_index: "9", action },
			});

			expect(result.isError).toBeFalsy();
			expect(jsonPayload(result)).toMatchObject({
				actionDispatched: true,
				axErrorOverruled: code,
				effect: "observed_change",
			});
		},
	);

	it("#when it is a run_steps step and the read-back shows the UI changed #then the step counts as dispatched and the batch goes on", async () => {
		const harness = await start();
		const token = await observe(harness);
		harness.computer.performActionLateAnswer = new Error(
			"AXUIElementPerformAction(AXOpen) failed with AXError -25205",
		);

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "run_steps",
				arguments: {
					app: "Finder",
					observation_token: token,
					steps: [
						{ type: "perform_secondary_action", element_index: "9", action: "AXOpen" },
						{ type: "press_keys", keys: ["escape"] },
					],
				},
			}),
		);

		expect(JSON.stringify(payload)).toContain('"ax_error_overruled":-25205');
		expect(harness.computer.effects).toContainEqual({ kind: "key", key: "escape" });
	});

	it("#when the batch's own read-back saw the folder open and the final read shows no further change #then the batch reports observed_change, as Finder's AXOpen did live", async () => {
		/** The read right after the action shows what it changed; every read after that shows nothing new. */
		class ChangesOnce extends FakeGuardedComputer {
			private shown = false;

			override async getAppState(...args: Parameters<FakeGuardedComputer["getAppState"]>) {
				const acted = this.effects.length > 0;
				this.postActionSummary =
					acted && !this.shown ? { added: 3, removed: 31, changed: 4 } : { added: 0, removed: 0, changed: 0 };
				this.shown = this.shown || acted;
				return await super.getAppState(...args);
			}
		}
		const harness = await start(new ChangesOnce());
		const token = await observe(harness);
		harness.computer.performActionLateAnswer = new Error(
			"AXUIElementPerformAction(AXOpen) failed with AXError -25205",
		);

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "run_steps",
				arguments: {
					app: "Finder",
					observation_token: token,
					steps: [{ type: "perform_secondary_action", element_index: "9", action: "AXOpen" }],
				},
			}),
		);

		expect(payload["runSteps"]).toMatchObject({ uiChanged: true });
		expect(payload["effect"]).toBe("observed_change");
		expect(payload).not.toHaveProperty("escalation");
	});

	it("#when the change shows only on a later read (the opened folder's listing arrives after the action) #then the step counts as dispatched and the batch goes on", async () => {
		/** The first read after the action still shows the old listing; the next one shows the folder opened. */
		class ChangesLate extends FakeGuardedComputer {
			private readsAfterAction = 0;

			override async getAppState(...args: Parameters<FakeGuardedComputer["getAppState"]>) {
				const acted = this.effects.some((effect) => effect.kind === "performAction");
				if (acted) this.readsAfterAction += 1;
				this.postActionSummary =
					acted && this.readsAfterAction === 2
						? { added: 3, removed: 31, changed: 4 }
						: { added: 0, removed: 0, changed: 0 };
				return await super.getAppState(...args);
			}
		}
		const harness = await start(new ChangesLate());
		const token = await observe(harness);
		harness.computer.performActionLateAnswer = new Error(
			"AXUIElementPerformAction(AXOpen) failed with AXError -25205",
		);

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "run_steps",
				arguments: {
					app: "Finder",
					observation_token: token,
					steps: [
						{ type: "perform_secondary_action", element_index: "9", action: "AXOpen" },
						{ type: "press_keys", keys: ["escape"] },
					],
				},
			}),
		);

		expect(JSON.stringify(payload)).toContain('"ax_error_overruled":-25205');
		expect(harness.computer.effects).toContainEqual({ kind: "key", key: "escape" });
	});

	it("#when a run_steps step's read-back shows nothing changed #then the step fails as before", async () => {
		const harness = await start();
		const token = await observe(harness);
		harness.computer.performActionLateAnswer = new Error(
			"AXUIElementPerformAction(AXOpen) failed with AXError -25205",
		);
		harness.computer.postActionSummary = { added: 0, removed: 0, changed: 0 };

		await harness.client.callTool({
			name: "run_steps",
			arguments: {
				app: "Finder",
				observation_token: token,
				steps: [
					{ type: "perform_secondary_action", element_index: "9", action: "AXOpen" },
					{ type: "press_keys", keys: ["escape"] },
				],
			},
		});

		expect(harness.computer.effects.some((effect) => effect.kind === "key")).toBe(false);
	});

	it("#when the read-back shows nothing changed #then the AX error stays an error", async () => {
		const harness = await start();
		const token = await observe(harness);
		harness.computer.performActionLateAnswer = new Error(
			"AXUIElementPerformAction(AXOpen) failed with AXError -25205",
		);
		harness.computer.postActionSummary = { added: 0, removed: 0, changed: 0 };

		const result = await harness.client.callTool({
			name: "perform_secondary_action",
			arguments: { app: "Finder", observation_token: token, element_index: "9", action: "AXOpen" },
		});

		expect(result.isError).toBe(true);
	});
});

describe("#given a press the app took but answered after the messaging timeout (AXError -25204)", () => {
	it("#when the read-back shows its effect #then the click reports success without pressing again", async () => {
		const harness = await start();
		const token = await observe(harness);
		harness.computer.performActionLateAnswer = LATE_ANSWER;
		harness.computer.elementFrames.set(9, { x: 100, y: 200, width: 40, height: 20 });

		const result = await harness.client.callTool({
			name: "click",
			arguments: { app: "Finder", observation_token: token, element_index: "9" },
		});

		expect(result.isError).toBeFalsy();
		expect(jsonPayload(result)).toMatchObject({
			actionDispatched: true,
			answeredLate: true,
			effect: "observed_change",
		});
		expect(harness.computer.effects.filter((effect) => effect.kind === "performAction")).toHaveLength(1);
		expect(harness.computer.effects.some((effect) => effect.kind === "click")).toBe(false);
	});

	it("#when the read-back shows no effect #then the timeout stays an error", async () => {
		const harness = await start();
		const token = await observe(harness);
		harness.computer.performActionLateAnswer = LATE_ANSWER;
		harness.computer.postActionSummary = { added: 0, removed: 0, changed: 0 };

		const result = await harness.client.callTool({
			name: "click",
			arguments: { app: "Finder", observation_token: token, element_index: "9" },
		});

		expect(result.isError).toBe(true);
		expect(harness.computer.effects.some((effect) => effect.kind === "click")).toBe(false);
	});
});

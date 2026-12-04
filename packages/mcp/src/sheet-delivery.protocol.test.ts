import { afterEach, describe, expect, it } from "bun:test";
import type { AXTreeElement } from "@opencua/core";
import { createHarness, jsonPayload, observe } from "./protocol-client-harness.js";
import { FakeGuardedComputer } from "./protocol-test-harness.js";

let closeHarness: (() => Promise<void>) | undefined;

afterEach(async () => {
	if (closeHarness !== undefined) {
		await closeHarness();
		closeHarness = undefined;
	}
});

function element(id: number, role: string, label: string, value: string | null, x = 10): AXTreeElement {
	return { id, role, label, value, frame: { x, y: 300, width: 60, height: 24 }, actions: [], children: [] };
}

/** A Save sheet wider than its window: the Save button sits right of the 500-px observed viewport. */
function sheetComputer(): FakeGuardedComputer {
	const computer = new FakeGuardedComputer();
	computer.extraElements.push({ ...element(30, "AXButton", "Save", null, 642), actions: ["AXPress"] });
	return Object.assign(computer, { aimPointer(): void {} });
}

/** Calculator: pressing its Clear button finds it relabelled All Clear, as the core identity check reports. */
class RelabellingComputer extends FakeGuardedComputer {
	private relabelled = false;

	override async performAction(pid: number, observedId: number, action: string): Promise<void> {
		if (!this.relabelled) {
			this.relabelled = true;
			this.elementLabelOverrides.set(9, "All Clear");
			throw new Error(
				'element 9 is now AXButton "All Clear", not the observed control; observe the app again before acting',
			);
		}
		await super.performAction(pid, observedId, action);
	}
}

function relabellingComputer(): RelabellingComputer {
	const computer = new RelabellingComputer();
	computer.elementLabelOverrides.set(9, "Clear");
	return computer;
}

const presses = (computer: FakeGuardedComputer) => computer.effects.filter((effect) => effect.kind === "performAction");

describe("#given a sheet button outside its window's bounds that supports AXPress #when it is clicked #then it is pressed through accessibility", () => {
	it("#when click_target asks for the accessibility press #then AXPress goes out", async () => {
		const harness = await createHarness(sheetComputer());
		closeHarness = harness.close;

		const result = await harness.client.callTool({
			name: "click_target",
			arguments: { app: "Finder", query: { label: "Save" }, press: "accessibility" },
		});

		expect(result.isError).not.toBe(true);
		expect(presses(harness.computer)).toEqual([{ kind: "performAction", pid: 1234, id: 30, action: "AXPress" }]);
	});

	it.each([[{ target: { label: "Save" } }], [{ element_index: "30" }]])(
		"#when a run_steps click names it by %o #then AXPress goes out",
		async (named) => {
			const harness = await createHarness(sheetComputer());
			closeHarness = harness.close;
			const token = await observe(harness);

			const payload = jsonPayload(
				await harness.client.callTool({
					name: "run_steps",
					arguments: { app: "Finder", observation_token: token, steps: [{ type: "click", ...named }] },
				}),
			);

			expect(payload["runSteps"]).toMatchObject({ steps: [{ status: "dispatched", route: "accessibility" }] });
			expect(presses(harness.computer)).toEqual([{ kind: "performAction", pid: 1234, id: 30, action: "AXPress" }]);
		},
	);

	it("#when click_target asks for the pointer #then the viewport check still refuses it", async () => {
		const harness = await createHarness(sheetComputer());
		closeHarness = harness.close;

		const result = await harness.client.callTool({
			name: "click_target",
			arguments: { app: "Finder", query: { label: "Save" }, press: "pointer" },
		});

		expect(result.isError).toBe(true);
		expect(JSON.stringify(result.content)).toContain("within the observed viewport");
		expect(harness.computer.effects.some((effect) => effect.kind === "click")).toBe(false);
	});
});

describe("#given a press_keys step #when keys is one string #then it is pressed like the press_keys tool", () => {
	it("#when run_steps carries it #then the key goes out", async () => {
		const harness = await createHarness();
		closeHarness = harness.close;
		const token = await observe(harness);

		const result = await harness.client.callTool({
			name: "run_steps",
			arguments: { app: "Finder", observation_token: token, steps: [{ type: "press_keys", keys: "return" }] },
		});

		expect(result.isError).not.toBe(true);
		expect(harness.computer.effects).toContainEqual({ kind: "key", key: "return" });
	});

	it("#when run_script batches it #then the key goes out", async () => {
		const harness = await createHarness();
		closeHarness = harness.close;

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "run_script",
				arguments: {
					code: `const finder = apple.app("Finder"); await finder.observe(); await finder.batch([{ type: "press_keys", keys: "return" }]); return "done";`,
				},
			}),
		);

		expect(payload).toMatchObject({ ok: true, value: "done" });
		expect(harness.computer.effects).toContainEqual({ kind: "key", key: "return" });
	});
});

describe("#given a control relabelled between the read and the press #when the step named it #then only a described target is found again", () => {
	it("#when run_steps described it #then the fresh read finds it and AXPress goes out", async () => {
		const harness = await createHarness(relabellingComputer());
		closeHarness = harness.close;
		const token = await observe(harness);

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "run_steps",
				arguments: {
					app: "Finder",
					observation_token: token,
					steps: [{ type: "click", target: { role: "AXButton", label_contains: "Clear" } }],
				},
			}),
		);

		expect(payload["runSteps"]).toMatchObject({
			steps: [{ status: "dispatched", resolved_element: { id: 9, label: "All Clear" } }],
		});
		expect(presses(harness.computer)).toEqual([{ kind: "performAction", pid: 1234, id: 9, action: "AXPress" }]);
	});

	it("#when run_script clicked a query after observe #then the fresh read finds it", async () => {
		const harness = await createHarness(relabellingComputer());
		closeHarness = harness.close;

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "run_script",
				arguments: {
					code: `const calc = apple.app("Finder"); await calc.observe(); await calc.click({ role: "AXButton", label_contains: "Clear" }); return "pressed";`,
				},
			}),
		);

		expect(payload).toMatchObject({ ok: true, value: "pressed" });
		expect(presses(harness.computer)).toHaveLength(1);
	});

	it("#when run_steps named its id #then the step still fails and nothing is pressed", async () => {
		const harness = await createHarness(relabellingComputer());
		closeHarness = harness.close;
		const token = await observe(harness);

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "run_steps",
				arguments: { app: "Finder", observation_token: token, steps: [{ type: "click", element_index: "9" }] },
			}),
		);

		expect(payload["runSteps"]).toMatchObject({
			steps: [{ status: "failed", reason: expect.stringContaining("not the observed control") }],
		});
		expect(presses(harness.computer)).toEqual([]);
	});
});

describe("#given an element that holds no editable value #when a value is written to it #then it is refused before sending, naming its role", () => {
	const readOnly = [
		element(22, "AXStaticText", "Save As:", "Save As:"),
		element(23, "AXImage", "Icon", null),
		element(24, "AXGroup", "Options", null),
	];

	function readOnlyComputer(): FakeGuardedComputer {
		const computer = new FakeGuardedComputer();
		computer.extraElements.push(...readOnly);
		return computer;
	}

	it.each(readOnly.map((entry) => [entry.role, entry.id]))(
		"#when set_value targets an %s #then it is refused",
		async (role, id) => {
			const harness = await createHarness(readOnlyComputer());
			closeHarness = harness.close;
			const token = await observe(harness);

			const result = await harness.client.callTool({
				name: "set_value",
				arguments: { app: "Finder", observation_token: token, element_index: String(id), value: "report.txt" },
			});

			expect(result.isError).toBe(true);
			expect(jsonPayload(result)).toMatchObject({
				reason: "element-not-editable",
				message: expect.stringContaining(String(role)),
			});
			expect(harness.computer.effects).toEqual([]);
		},
	);

	it("#when a run_steps set_value step targets one #then the step is refused and nothing is written", async () => {
		const harness = await createHarness(readOnlyComputer());
		closeHarness = harness.close;
		const token = await observe(harness);

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "run_steps",
				arguments: {
					app: "Finder",
					observation_token: token,
					steps: [{ type: "set_value", element_index: "22", value: "report.txt" }],
				},
			}),
		);

		expect(payload["runSteps"]).toMatchObject({
			steps: [{ input_dispatched: false, reason: expect.stringContaining("AXStaticText") }],
		});
		expect(harness.computer.effects).toEqual([]);
	});

	it("#when set_fields lists one #then that field is refused and nothing is written", async () => {
		const harness = await createHarness(readOnlyComputer());
		closeHarness = harness.close;
		const token = await observe(harness);

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "set_fields",
				arguments: {
					app: "Finder",
					observation_token: token,
					updates: [{ element_index: "22", value: "report.txt" }],
				},
			}),
		);

		expect(payload["setFields"]).toMatchObject({
			steps: [{ element_index: 22, status: "skipped", reason: expect.stringContaining("AXStaticText") }],
		});
		expect(harness.computer.effects).toEqual([]);
	});

	it("#when set_value targets a text field #then the value is still written", async () => {
		const harness = await createHarness(readOnlyComputer());
		closeHarness = harness.close;
		const token = await observe(harness);

		await harness.client.callTool({
			name: "set_value",
			arguments: { app: "Finder", observation_token: token, element_index: "20", value: "report.txt" },
		});

		expect(harness.computer.effects).toEqual([{ kind: "setValue", pid: 1234, id: 20, value: "report.txt" }]);
	});
});

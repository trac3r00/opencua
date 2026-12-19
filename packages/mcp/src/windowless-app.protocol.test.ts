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

async function windowlessHarness() {
	const computer = new FakeGuardedComputer();
	computer.windowless = true;
	const harness = await createHarness(computer);
	closeHarness = harness.close;
	return harness;
}

describe("#given an app with windows the agent did not open", () => {
	it("#when observed app-only #then no window is read or bound and its token runs File > New at app level", async () => {
		const computer = new FakeGuardedComputer();
		const harness = await createHarness(computer);
		closeHarness = harness.close;

		const observed = jsonPayload(
			await harness.client.callTool({ name: "get_app_state", arguments: { app: "Finder", app_only: true } }),
		);
		const created = await harness.client.callTool({
			name: "invoke_menu",
			arguments: { app: "Finder", observation_token: observed["observation_token"], path: ["File", "New"] },
		});

		expect(observed).toMatchObject({ appOnly: true, observation_token: expect.any(String) });
		expect(observed).not.toHaveProperty("windowless");
		expect(observed).not.toHaveProperty("windowId");
		expect(created.isError).not.toBe(true);
		expect(computer.effects).toContainEqual({ kind: "invokeMenu", pid: 1234, path: ["File", "New"] });
		expect(computer.preflightOptions.at(-1)).toMatchObject({ appLevel: true });
		expect(computer.stateOptions.every((options) => options?.appOnly === true)).toBe(true);
	});

	it("#when the app-only token is used for window input #then it is refused with nothing sent", async () => {
		const computer = new FakeGuardedComputer();
		const harness = await createHarness(computer);
		closeHarness = harness.close;
		const observed = jsonPayload(
			await harness.client.callTool({ name: "get_app_state", arguments: { app: "Finder", app_only: true } }),
		);

		const result = await harness.client.callTool({
			name: "press_keys",
			arguments: { app: "Finder", observation_token: observed["observation_token"], keys: "cmd+w" },
		});

		expect(jsonPayload(result)).toMatchObject({ actionDispatched: false, reason: "window-missing" });
		expect(computer.effects.filter((effect) => effect.kind !== "close")).toEqual([]);
	});
});

describe("#given an app with no window #when it is observed #then the answer is its menu bar with a usable token", () => {
	it("marks the observation windowless and issues an observation token", async () => {
		const harness = await windowlessHarness();

		const payload = jsonPayload(
			await harness.client.callTool({ name: "get_app_state", arguments: { app: "Finder" } }),
		);

		expect(payload["windowless"]).toBe(true);
		expect(typeof payload["windowlessNote"]).toBe("string");
		expect(payload["observation_token"]).toEqual(expect.any(String));
	});

	it("#when Finder's menu bar was read #then the note names its own New Finder Window command and the background folder route", async () => {
		const computer = new FakeGuardedComputer();
		computer.windowless = true;
		const frame = { x: 0, y: 0, width: 10, height: 10 };
		computer.stateExtras = {
			elements: [
				{ id: 1, role: "AXMenuBar", label: null, value: null, frame, actions: [], children: [2] },
				{ id: 2, role: "AXMenuBarItem", label: "File", value: null, frame, actions: [], children: [3] },
				{ id: 3, role: "AXMenu", label: null, value: null, frame, actions: [], children: [4, 5] },
				{ id: 4, role: "AXMenuItem", label: "New Finder Window", value: null, frame, actions: [], children: [] },
				{ id: 5, role: "AXMenuItem", label: "New Folder", value: null, frame, actions: [], children: [] },
			],
		};
		const harness = await createHarness(computer);
		closeHarness = harness.close;

		const payload = jsonPayload(
			await harness.client.callTool({ name: "get_app_state", arguments: { app: "Finder" } }),
		);

		expect(payload["windowlessNote"]).toContain("File > New Finder Window opens one.");
		expect(payload["windowlessNote"]).toContain('open_app with name "Finder" and file set to the folder');
		// The arguments the note names are the ones open_app takes.
		const schema = (await harness.client.listTools()).tools.find((tool) => tool.name === "open_app")?.inputSchema;
		expect(Object.keys(schema?.properties ?? {})).toEqual(expect.arrayContaining(["name", "file"]));
	});

	it("lets invoke_menu use the windowless token as app-level input", async () => {
		const harness = await windowlessHarness();
		const token = await observe(harness);

		const result = await harness.client.callTool({
			name: "invoke_menu",
			arguments: { app: "Finder", observation_token: token, path: ["File", "New Finder Window"] },
		});

		expect(result.isError).not.toBe(true);
		expect(harness.computer.effects).toContainEqual({
			kind: "invokeMenu",
			pid: 1234,
			path: ["File", "New Finder Window"],
		});
		expect(harness.computer.preflightOptions.at(-1)).toMatchObject({ appLevel: true });
	});

	it("lets a script's menu() drive the windowless app", async () => {
		const harness = await windowlessHarness();

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "run_script",
				arguments: { code: `await apple.app("Finder").menu(["File", "New Finder Window"]);` },
			}),
		);

		expect(payload["ok"]).toBe(true);
		expect(harness.computer.effects).toContainEqual({
			kind: "invokeMenu",
			pid: 1234,
			path: ["File", "New Finder Window"],
		});
	});

	it("#when invoke_menu changes nothing #then the reply is one compact object with the menu report and no state", async () => {
		const harness = await windowlessHarness();
		const token = await observe(harness);
		harness.computer.postActionSummary = { added: 0, removed: 0, changed: 0 };

		const result = await harness.client.callTool({
			name: "invoke_menu",
			arguments: { app: "Finder", observation_token: token, path: ["Finder", "Empty Trash…"] },
		});

		expect(result.content).toHaveLength(1);
		const payload = jsonPayload(result);
		expect(payload).toMatchObject({
			actionDispatched: true,
			effect: "no_change",
			invokeMenu: { resolvedPath: ["Finder", "Empty Trash…"] },
		});
		expect(payload["observation_token"]).toEqual(expect.any(String));
		for (const stateKey of ["elements", "axChanges", "visual_context", "display", "windowlessNote"]) {
			expect(payload).not.toHaveProperty(stateKey);
		}
	});

	it("#when invoke_menu is asked for the full state #then the state rides in the same object", async () => {
		const harness = await windowlessHarness();
		const token = await observe(harness);
		harness.computer.postActionSummary = { added: 0, removed: 0, changed: 0 };

		const result = await harness.client.callTool({
			name: "invoke_menu",
			arguments: { app: "Finder", observation_token: token, path: ["Finder", "About Finder"], full_state: true },
		});

		expect(result.content).toHaveLength(1);
		expect(jsonPayload(result)).toMatchObject({
			invokeMenu: { resolvedPath: ["Finder", "About Finder"] },
			visual_context: expect.any(Object),
			element_rows: expect.any(Array),
		});
	});

	it("refuses window input on the windowless token without dispatching it", async () => {
		const harness = await windowlessHarness();
		const token = await observe(harness);

		const result = await harness.client.callTool({
			name: "click",
			arguments: { app: "Finder", observation_token: token, element_index: "9" },
		});

		expect(result.isError).toBe(true);
		expect(jsonPayload(result)).toMatchObject({ actionDispatched: false, reason: "window-missing" });
		expect(harness.computer.effects.filter((effect) => effect.kind !== "close")).toEqual([]);
	});
});

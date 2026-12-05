import { afterEach, describe, expect, it } from "bun:test";
import type { AppState, AppStateOptions } from "@opencua/core";
import { createHarness, jsonPayload, observe } from "./protocol-client-harness.js";
import { FakeGuardedComputer } from "./protocol-test-harness.js";

let closeHarness: (() => Promise<void>) | undefined;

afterEach(async () => {
	if (closeHarness !== undefined) {
		await closeHarness();
		closeHarness = undefined;
	}
});

function replyText(result: object): string {
	return JSON.stringify("content" in result ? result.content : "");
}

describe("#given a hidden app's window whose close button advertises no action", () => {
	it("#when click_target names the title-bar button #then it is pressed through accessibility, never at pointer coordinates", async () => {
		const harness = await createHarness();
		closeHarness = harness.close;
		harness.computer.extraElements.push(
			{
				id: 400,
				role: "AXWindow",
				label: "notes.txt",
				value: null,
				frame: { x: 0, y: 0, width: 500, height: 400 },
				actions: ["AXRaise"],
				children: [401],
			},
			{
				id: 401,
				role: "AXButton",
				label: "close button",
				value: null,
				frame: { x: 8, y: 4, width: 14, height: 14 },
				actions: [],
				children: [],
			},
		);

		const result = await harness.client.callTool({
			name: "click_target",
			arguments: { app: "Finder", query: { label: "close button" } },
		});

		expect(result.isError).not.toBe(true);
		const inputs = harness.computer.effects.filter((effect) => effect.kind !== "close");
		expect(inputs).toEqual([{ kind: "performAction", pid: 1234, id: 401, action: "AXPress" }]);
	});
});

describe("#given a target naming a key queries do not have (value instead of value_contains)", () => {
	it("#when click_target gets it #then it is refused, naming the unknown key and the allowed ones, and nothing is clicked", async () => {
		const harness = await createHarness();
		closeHarness = harness.close;

		const result = await harness.client.callTool({
			name: "click_target",
			arguments: { app: "Finder", query: { role: "TextField", value: "My_Sourdough.txt" } },
		});

		expect(result.isError).toBe(true);
		expect(replyText(result)).toContain("value");
		expect(replyText(result)).toContain("value_contains");
		expect(harness.computer.effects.filter((effect) => effect.kind !== "close")).toEqual([]);
	});

	it("#when a run_script app method gets it #then the script fails with the same explanation instead of matching the first text field", async () => {
		const harness = await createHarness();
		closeHarness = harness.close;

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "run_script",
				arguments: {
					code: `await apple.app("Finder").click({ role: "TextField", value: "My_Sourdough.txt" }); return "clicked";`,
				},
			}),
		);

		expect(payload["ok"]).not.toBe(true);
		expect(JSON.stringify(payload)).toContain("unknown target key");
		expect(harness.computer.effects.filter((effect) => effect.kind !== "close")).toEqual([]);
	});
});

describe("#given an observed text field #when select_text selects a word", () => {
	it("#then the reply carries a fresh observation token like other actions", async () => {
		const harness = await createHarness();
		closeHarness = harness.close;
		const token = await observe(harness);

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "select_text",
				arguments: { app: "Finder", observation_token: token, element_index: "20", text: "draft" },
			}),
		);

		expect(payload["actionDispatched"]).toBe(true);
		expect(payload["observation_token"]).toEqual(expect.any(String));
	});
});

/** An app whose slow control answered in the re-read but not in the observation: every later id is one higher. */
class ShiftedIds extends FakeGuardedComputer {
	reads = 0;

	override async getAppState(targetPid = 1234, options?: AppStateOptions): Promise<AppState> {
		const state = await super.getAppState(targetPid, options);
		this.reads += 1;
		if (this.reads === 1) return state;
		return { ...state, elements: state.elements.map((element) => ({ ...element, id: element.id + 1 })) };
	}
}

describe("#given run_steps naming an element_index from the immediately preceding observation", () => {
	it("#when the step's fresh read numbers that control one higher #then the step acts on the same control and reports its new id", async () => {
		const computer = new ShiftedIds();
		const harness = await createHarness(computer);
		closeHarness = harness.close;
		const observed = jsonPayload(
			await harness.client.callTool({ name: "get_app_state", arguments: { app: "Finder", max_elements: 500 } }),
		);

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "run_steps",
				arguments: {
					app: "Finder",
					observation_token: observed["observation_token"],
					steps: [{ type: "click", element_index: 9 }],
				},
			}),
		);

		expect(JSON.stringify(payload)).not.toContain("not present in the latest observation");
		expect(payload["runSteps"]).toMatchObject({
			completed: 1,
			steps: [{ status: "dispatched", resolved_element: { id: 10, label: "Open" } }],
		});
		expect(computer.effects).toContainEqual({ kind: "performAction", pid: 1234, id: 10, action: "AXPress" });
	});
});

describe("#given a token from an observation that read no element of its window (a sheet the panel service was still showing came back empty)", () => {
	async function unreadWindow(delivery: "attended" | "background" = "background") {
		const harness = await createHarness();
		closeHarness = harness.close;
		harness.computer.delivery = delivery;
		for (const id of [9, 20, 21]) harness.computer.hiddenElementIds.add(id);
		return { harness, token: await observe(harness) };
	}
	const sentKeys = (harness: Awaited<ReturnType<typeof createHarness>>) =>
		harness.computer.effects.filter((effect) => effect.kind === "type" || effect.kind === "key");

	it("#when type_text uses it #then typing is refused and nothing is sent", async () => {
		const { harness, token } = await unreadWindow();

		const result = await harness.client.callTool({
			name: "type_text",
			arguments: { app: "Finder", observation_token: token, text: "/Users/me/work" },
		});

		expect(result.isError).toBe(true);
		expect(jsonPayload(result)).toMatchObject({ reason: "keyboard-target-unread", actionDispatched: false });
		expect(sentKeys(harness)).toEqual([]);
	});

	it("#when press_keys uses it #then the key is refused and nothing is sent", async () => {
		const { harness, token } = await unreadWindow();

		const result = await harness.client.callTool({
			name: "press_keys",
			arguments: { app: "Finder", observation_token: token, keys: "return" },
		});

		expect(result.isError).toBe(true);
		expect(jsonPayload(result)).toMatchObject({ reason: "keyboard-target-unread" });
		expect(sentKeys(harness)).toEqual([]);
	});

	it("#when a run_steps batch types a path and presses Return with it #then the whole batch is refused before any key", async () => {
		const { harness, token } = await unreadWindow();

		const result = await harness.client.callTool({
			name: "run_steps",
			arguments: {
				app: "Finder",
				observation_token: token,
				steps: [
					{ type: "type_text", text: "/Users/me/work" },
					{ type: "press_keys", keys: "return" },
				],
			},
		});

		expect(jsonPayload(result)).toMatchObject({ reason: "keyboard-target-unread" });
		expect(sentKeys(harness)).toEqual([]);
	});

	it("#when the window's elements were read #then typing goes out as before", async () => {
		const harness = await createHarness();
		closeHarness = harness.close;
		const token = await observe(harness);

		const result = await harness.client.callTool({
			name: "type_text",
			arguments: { app: "Finder", observation_token: token, text: "hello" },
		});

		expect(result.isError).not.toBe(true);
		expect(sentKeys(harness)).toEqual([{ kind: "type", text: "hello" }]);
	});

	it("#when delivery is attended, where keys go to the front window the person sees #then typing is not refused", async () => {
		const { harness, token } = await unreadWindow("attended");

		const result = await harness.client.callTool({
			name: "type_text",
			arguments: { app: "Finder", observation_token: token, text: "hello" },
		});

		expect(JSON.stringify(result.content)).not.toContain("keyboard-target-unread");
	});
});

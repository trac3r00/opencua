import { afterEach, describe, expect, it } from "bun:test";
import type { TopLevelWindow } from "@opencua/core";
import { ToolFailure, windowNotAccessible } from "@opencua/core";
import { createHarness, jsonPayload, observe } from "./protocol-client-harness.js";
import { FakeGuardedComputer } from "./protocol-test-harness.js";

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

describe("#given a window the app keeps out of accessibility on another Space", () => {
	it("#when find_elements asks for it by id #then the call is refused with nothing matched, read or sent", async () => {
		const harness = await start();
		harness.computer.stateError = windowNotAccessible(
			{ app: "TextEdit", windowId: 37720, title: "Untitled 2" },
			"other-space",
		);

		const result = await harness.client.callTool({
			name: "find_elements",
			arguments: { app: "Finder", window_id: 37720, query: { role: "AXTextArea" } },
		});
		const payload = jsonPayload(result);

		expect(result.isError).toBe(true);
		expect(payload).toMatchObject({
			code: "WINDOW_NOT_ACCESSIBLE",
			retry: "never",
			disposition: { delivery: "not_sent", evidence: { window_id: 37720, reason: "other-space" } },
		});
		expect(payload).not.toHaveProperty("matches");
		expect(payload).not.toHaveProperty("observation_token");
	});

	it("#when get_app_state asks for it by id #then no tree and no token come back", async () => {
		const harness = await start();
		harness.computer.stateError = windowNotAccessible({ app: "TextEdit", windowId: 37720 }, "not-in-ax");

		const result = await harness.client.callTool({
			name: "get_app_state",
			arguments: { app: "Finder", window_id: 37720 },
		});
		const payload = jsonPayload(result);

		expect(result.isError).toBe(true);
		expect(payload).toMatchObject({
			code: "WINDOW_NOT_ACCESSIBLE",
			retry: "safe",
			disposition: { delivery: "not_sent", evidence: { reason: "not-in-ax" } },
		});
		expect(payload).not.toHaveProperty("elements");
		expect(payload).not.toHaveProperty("observation_token");
	});
});

describe("#given another session's window holding the app's keys", () => {
	it("#when press_keys is refused before any key is posted #then the reply says not sent, safe to retry, and names that session", async () => {
		const harness = await start();
		const token = await observe(harness);
		harness.computer.inputError = new ToolFailure(
			"keyboard input refused: window 71 holds the app's keyboard focus",
			{
				code: "KEY_FOCUS_NOT_OWNED",
				delivery: "not_sent",
				retry: "safe",
				hint: "Nothing was sent.",
				evidence: { focus_window_id: 71, focus_session: "agent-a" },
			},
		);

		const result = await harness.client.callTool({
			name: "press_keys",
			arguments: { app: "Finder", observation_token: token, keys: "return" },
		});

		expect(result.isError).toBe(true);
		expect(jsonPayload(result)).toMatchObject({
			code: "KEY_FOCUS_NOT_OWNED",
			retry: "safe",
			disposition: { delivery: "not_sent", evidence: { focus_session: "agent-a" } },
		});
	});
});

describe("#given an action that opens a window which macOS places on a Space not shown now", () => {
	it("#when the reply lists the windows it opened #then that window is listed and marked as on another Space", async () => {
		const computer = new FakeGuardedComputer();
		const window = (id: number, title: string, current: boolean): TopLevelWindow => ({
			id,
			ownerPid: 1234,
			ownerName: "TextEdit",
			title,
			bounds: { x: 300, y: 150, width: 1000, height: 800 },
			space: { spaceIds: [current ? 1 : 2], current },
		});
		const listed: TopLevelWindow[] = [window(71, "notes.txt", true)];
		const harness = await createHarness(computer, async () => listed);
		closeHarness = harness.close;
		computer.inputGate = async () => {
			listed.push(window(90, "Untitled 3", false));
		};
		const token = await observe(harness);

		const created = jsonPayload(
			await harness.client.callTool({
				name: "press_keys",
				arguments: { app: "Finder", observation_token: token, keys: "cmd+n" },
			}),
		);

		expect(created["new_windows"]).toEqual([{ window_id: 90, title: "Untitled 3", app: "TextEdit", space: "other" }]);
	});
});

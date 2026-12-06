import { afterEach, describe, expect, it } from "bun:test";
import type { AppState, AppStateOptions, InvokeMenuResult, TopLevelWindow } from "@opencua/core";
import { createHarness, jsonPayload } from "./protocol-client-harness.js";
import { FakeGuardedComputer } from "./protocol-test-harness.js";

let closeHarness: (() => Promise<void>) | undefined;

afterEach(async () => {
	if (closeHarness !== undefined) {
		await closeHarness();
		closeHarness = undefined;
	}
});

/** The person's own document in front of the app (window 71 shows a file), which no OpenCUA session opened. */
class PersonsDocument extends FakeGuardedComputer {
	override async getAppState(targetPid = 1234, options?: AppStateOptions): Promise<AppState> {
		if (options?.appOnly !== true) this.windowId = options?.windowId ?? 71;
		const state = await super.getAppState(targetPid, options);
		const bounds = { x: 0, y: 0, width: 800, height: 600 };
		const windowCandidates = [
			{ id: 71, title: "RUTC Schedule", bounds },
			{ id: 90, title: "Untitled", bounds },
		];
		return options?.appOnly === true
			? state
			: {
					...state,
					windowId: this.windowId,
					windowTitle: this.windowId === 71 ? "RUTC Schedule" : "Untitled",
					windowCandidates,
				};
	}

	documentFile(_pid: number, windowId: number): string | undefined {
		return windowId === 71 ? "/Users/me/RUTC Schedule.numbers" : undefined;
	}
}

async function start() {
	const harness = await createHarness(new PersonsDocument());
	closeHarness = harness.close;
	return harness;
}

/** The name the fake computer's app answers to. */
const APP = "Finder";
const PERSONS = 71;
const NEW = 90;
const BOUNDS = { x: 0, y: 0, width: 800, height: 600 };

/**
 * TextEdit as the person left it (now4-opencua-t7-r2): their document in front, which no OpenCUA session opened. Saved
 * (`saved`), it shows a file; unsaved, it shows none, so a read that names no window finds it as any focused window.
 * File > New opens window 90 for the session; the app's focus stays on the person's document.
 */
class PersonsTextEdit extends FakeGuardedComputer {
	readonly open = new Map<number, string>([[PERSONS, "Winter Retreat Meeting Notes"]]);
	saved = false;

	override async invokeMenu(pid: number, path: readonly string[]): Promise<InvokeMenuResult> {
		const answer = await super.invokeMenu(pid, path);
		if (path.at(-1) === "New") this.open.set(NEW, "Untitled");
		return answer;
	}

	override async getAppState(targetPid = 1234, options?: AppStateOptions): Promise<AppState> {
		const appOnly = options?.appOnly === true;
		if (!appOnly) this.windowId = options?.windowId ?? PERSONS;
		const state = await super.getAppState(targetPid, options);
		return appOnly
			? state
			: {
					...state,
					windowId: this.windowId,
					windowTitle: this.open.get(this.windowId) ?? "",
					windowCandidates: [...this.open].map(([id, title]) => ({ id, title, bounds: BOUNDS })),
				};
	}

	documentFile(_pid: number, windowId: number): string | undefined {
		return this.saved && windowId === PERSONS ? "/Users/me/Winter Retreat Meeting Notes.rtf" : undefined;
	}

	readonly probe = async (): Promise<readonly TopLevelWindow[]> =>
		[...this.open].map(([id, title]) => ({
			id,
			ownerPid: 1234,
			ownerName: "TextEdit",
			title,
			bounds: BOUNDS,
			space: { spaceIds: [1], current: true },
		}));
}

async function startTextEdit(saved: boolean) {
	const computer = new PersonsTextEdit();
	computer.saved = saved;
	const harness = await createHarness(computer, computer.probe);
	closeHarness = harness.close;
	return { harness, computer };
}

/** Every JSON block of a reply in one object: invoke_menu answers its outcome and its menu report in two. */
function replyFields(result: unknown): Record<string, unknown> {
	const content =
		typeof result === "object" && result !== null && "content" in result && Array.isArray(result.content)
			? result.content
			: [];
	const fields: Record<string, unknown> = {};
	for (const item of content) {
		if (typeof item === "object" && item !== null && "text" in item && String(item.text).startsWith("{")) {
			Object.assign(fields, jsonPayload({ content: [item] }));
		}
	}
	return fields;
}

describe("#given an app whose focused window is the person's own document", () => {
	it("#when get_app_state names only the app #then nothing is bound to that window: the read is app-level and names it", async () => {
		const harness = await start();

		const payload = jsonPayload(
			await harness.client.callTool({ name: "get_app_state", arguments: { app: "Finder" } }),
		);

		expect(payload["windowId"]).toBeUndefined();
		expect(payload).toMatchObject({ appOnly: true, unboundWindow: { windowId: 71 } });
		expect(payload["observation_token"]).toEqual(expect.any(String));
	});

	it("#when find_elements names only the app #then it does not bind that window either", async () => {
		const harness = await start();

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "find_elements",
				arguments: { app: "Finder", query: { role: "AXButton" } },
			}),
		);

		expect(payload["windowId"]).toBeUndefined();
		expect(payload).toMatchObject({ unboundWindow: { windowId: 71 } });
	});

	it("#when the caller names the window on purpose #then it is bound, and later reads without window_id stay on it", async () => {
		const harness = await start();

		const named = jsonPayload(
			await harness.client.callTool({ name: "get_app_state", arguments: { app: "Finder", window_id: 71 } }),
		);
		const later = jsonPayload(await harness.client.callTool({ name: "get_app_state", arguments: { app: "Finder" } }));

		expect(named["windowId"]).toBe(71);
		expect(later["windowId"]).toBe(71);
		expect(later).not.toHaveProperty("unboundWindow");
	});

	it("#when the session named another window of the app before #then a read without window_id goes to that one", async () => {
		const harness = await start();
		await harness.client.callTool({ name: "get_app_state", arguments: { app: "Finder", window_id: 90 } });

		const later = jsonPayload(
			await harness.client.callTool({
				name: "find_elements",
				arguments: { app: "Finder", query: { role: "AXButton" } },
			}),
		);

		expect(later["windowId"]).toBe(90);
		expect(later).not.toHaveProperty("unboundWindow");
	});
});

describe("#given the person's own document in front of TextEdit and an observation that named no window", () => {
	it("#given it is unsaved, so the read found it #when invoke_menu File > New opens a window #then the reply is read from the new window and its token acts there (now4-opencua-t7-r2)", async () => {
		const { harness, computer } = await startTextEdit(false);
		const observed = jsonPayload(await harness.client.callTool({ name: "get_app_state", arguments: { app: APP } }));

		const created = replyFields(
			await harness.client.callTool({
				name: "invoke_menu",
				arguments: { app: APP, observation_token: observed["observation_token"], path: ["File", "New"] },
			}),
		);
		await harness.client.callTool({
			name: "press_keys",
			arguments: { app: APP, observation_token: created["observation_token"], keys: "a" },
		});

		expect(created).toMatchObject({
			windowId: NEW,
			windowTitle: "Untitled",
			followed_window: { window_id: NEW, title: "Untitled", role: "AXWindow", reason: "window_opened" },
			new_windows: [],
		});
		expect(computer.targetedInputs.at(-1)?.windowId).toBe(NEW);
	});

	it("#given it is unsaved #when run_steps runs File > New #then the batch's reply is read from the new window too", async () => {
		const { harness } = await startTextEdit(false);
		const observed = jsonPayload(await harness.client.callTool({ name: "get_app_state", arguments: { app: APP } }));

		const created = replyFields(
			await harness.client.callTool({
				name: "run_steps",
				arguments: {
					app: APP,
					observation_token: observed["observation_token"],
					steps: [{ type: "invoke_menu", path: ["File", "New"] }],
				},
			}),
		);

		expect(created).toMatchObject({
			windowId: NEW,
			followed_window: { window_id: NEW, reason: "window_opened" },
			new_windows: [],
		});
	});

	it("#given it is saved, so the read was app-level #when invoke_menu File > New opens a window #then the reply is read from the new window, not left at app level", async () => {
		const { harness } = await startTextEdit(true);
		const observed = jsonPayload(await harness.client.callTool({ name: "get_app_state", arguments: { app: APP } }));

		const created = replyFields(
			await harness.client.callTool({
				name: "invoke_menu",
				arguments: { app: APP, observation_token: observed["observation_token"], path: ["File", "New"] },
			}),
		);

		expect(observed).toMatchObject({ appOnly: true, unboundWindow: { windowId: PERSONS } });
		expect(created).toMatchObject({
			windowId: NEW,
			followed_window: { window_id: NEW, reason: "window_opened" },
			new_windows: [],
		});
		expect(created["observation_token"]).toEqual(expect.any(String));
	});

	it("#given the caller named the person's document on purpose #when File > New opens a window #then the reply stays on the named window and lists the new one", async () => {
		const { harness } = await startTextEdit(false);
		const observed = jsonPayload(
			await harness.client.callTool({ name: "get_app_state", arguments: { app: APP, window_id: PERSONS } }),
		);

		const created = replyFields(
			await harness.client.callTool({
				name: "invoke_menu",
				arguments: { app: APP, observation_token: observed["observation_token"], path: ["File", "New"] },
			}),
		);

		expect(created).toMatchObject({
			windowId: PERSONS,
			new_windows: [{ window_id: NEW, title: "Untitled", app: "TextEdit" }],
		});
		expect(created).not.toHaveProperty("followed_window");
	});
});

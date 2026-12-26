import { afterEach, describe, expect, it } from "bun:test";
import type { SystemPrompt, TopLevelWindow, TopLevelWindowOptions } from "@opencua/core";
import { createHarness, jsonPayload } from "./protocol-client-harness.js";
import { FakeGuardedComputer } from "./protocol-test-harness.js";

let closeHarness: (() => Promise<void>) | undefined;

afterEach(async () => {
	if (closeHarness !== undefined) {
		await closeHarness();
		closeHarness = undefined;
	}
});

const WINDOW_BOUNDS = { x: 352, y: 439, width: 920, height: 464 };

function probeWith(windows: readonly TopLevelWindow[]): () => Promise<readonly TopLevelWindow[]> {
	return async () => windows;
}

const WINDOW_REF = expect.stringMatching(/^w-[0-9a-f]{8}$/);
describe("window discovery #given a machine with on-screen windows #when the agent asks what it can target #then it gets ids and geometry", () => {
	it("identifies a minimized document by id without marking a covered sibling minimized", async () => {
		const app = { ownerPid: 1234, ownerName: "Finder", title: "same", bounds: WINDOW_BOUNDS };
		const harness = await createHarness(
			undefined,
			probeWith([
				{ ...app, id: 80, minimized: true },
				{ ...app, id: 81, stacking: { z: 1, occludedBy: [{ id: 2, app: "Slack" }], visibleFraction: 0 } },
			]),
		);
		closeHarness = harness.close;
		const result = jsonPayload(await harness.client.callTool({ name: "list_windows", arguments: { app: "Finder" } }));
		expect(result["windows"]).toEqual([
			expect.objectContaining({ window_id: 80, minimized: true }),
			expect.objectContaining({ window_id: 81, visible_fraction: 0 }),
		]);
		expect(result["windows"]).toEqual([expect.anything(), expect.not.objectContaining({ minimized: true })]);
	});

	it("lists window id, pid, app, title and bounds", async () => {
		const harness = await createHarness(
			undefined,
			probeWith([
				{ id: 38574, ownerPid: 489, ownerName: "Finder", title: "opencua", bounds: WINDOW_BOUNDS },
				{
					id: 38580,
					ownerPid: 76409,
					ownerName: "TextEdit",
					title: "scratch.txt",
					bounds: { ...WINDOW_BOUNDS, x: 213, y: 77 },
				},
			]),
		);
		closeHarness = harness.close;

		const result = await harness.client.callTool({ name: "list_windows", arguments: {} });
		const payload = jsonPayload(result);

		expect(result.isError).toBeFalsy();
		expect(payload["windows"]).toEqual([
			{ window_id: 38574, window_ref: WINDOW_REF, pid: 489, app: "Finder", title: "opencua", bounds: WINDOW_BOUNDS },
			{
				window_id: 38580,
				window_ref: WINDOW_REF,
				pid: 76409,
				app: "TextEdit",
				title: "scratch.txt",
				bounds: { ...WINDOW_BOUNDS, x: 213, y: 77 },
			},
		]);
	});

	it("lists a window on another Space, which attended input can still bring forward and target", async () => {
		const offSpace = {
			id: 8337,
			ownerPid: 42729,
			ownerName: "Calculator",
			title: "Calculator",
			bounds: WINDOW_BOUNDS,
		};
		const harness = await createHarness(undefined, async (options?: TopLevelWindowOptions) =>
			options?.includeOffscreen === true ? [offSpace] : [],
		);
		closeHarness = harness.close;

		const payload = jsonPayload(await harness.client.callTool({ name: "list_windows", arguments: {} }));

		expect(payload["windows"]).toEqual([
			{
				window_id: 8337,
				window_ref: WINDOW_REF,
				pid: 42729,
				app: "Calculator",
				title: "Calculator",
				bounds: WINDOW_BOUNDS,
			},
		]);
	});

	it("says which Space and display each window is on, and what reaches a window on another Space", async () => {
		const asked: (TopLevelWindowOptions | undefined)[] = [];
		const harness = await createHarness(undefined, async (options?: TopLevelWindowOptions) => {
			asked.push(options);
			return [
				{
					id: 1,
					ownerPid: 489,
					ownerName: "Finder",
					title: "here",
					bounds: WINDOW_BOUNDS,
					space: { spaceIds: [3], current: true, display: "main" },
				},
				{
					id: 2,
					ownerPid: 42729,
					ownerName: "Calculator",
					title: "Calculator",
					bounds: WINDOW_BOUNDS,
					space: { spaceIds: [4], current: false, display: "main" },
				},
			];
		});
		closeHarness = harness.close;

		const payload = jsonPayload(await harness.client.callTool({ name: "list_windows", arguments: {} }));

		expect(asked).toEqual([expect.objectContaining({ includeOffscreen: true, withSpaces: true })]);
		expect(payload["windows"]).toEqual([
			{
				window_id: 1,
				window_ref: WINDOW_REF,
				pid: 489,
				app: "Finder",
				title: "here",
				bounds: WINDOW_BOUNDS,
				space: "current",
				space_ids: [3],
				display: "main",
			},
			{
				window_id: 2,
				window_ref: WINDOW_REF,
				pid: 42729,
				app: "Calculator",
				title: "Calculator",
				bounds: WINDOW_BOUNDS,
				space: "other",
				space_ids: [4],
				display: "main",
			},
		]);
		expect(typeof payload["space_note"]).toBe("string");
	});

	it("marks the windows of an app the person hid, so a window on the current Space is not taken as reachable", async () => {
		const harness = await createHarness(undefined, async () => [
			{
				id: 7,
				ownerPid: 911,
				ownerName: "Safari",
				title: "Start Page",
				bounds: WINDOW_BOUNDS,
				space: { spaceIds: [3], current: true, display: "main" },
				hidden: true,
			},
		]);
		closeHarness = harness.close;

		const payload = jsonPayload(await harness.client.callTool({ name: "list_windows", arguments: {} }));

		expect(payload["windows"]).toEqual([expect.objectContaining({ window_id: 7, space: "current", hidden: true })]);
		expect(typeof payload["hidden_note"]).toBe("string");
	});

	it("says in one call what is in front, what covers each window and how much of it shows", async () => {
		const asked: (TopLevelWindowOptions | undefined)[] = [];
		const here = { spaceIds: [3], current: true, display: "main" };
		const harness = await createHarness(undefined, async (options?: TopLevelWindowOptions) => {
			asked.push(options);
			return [
				{
					id: 1,
					ownerPid: 489,
					ownerName: "Finder",
					title: "front",
					bounds: WINDOW_BOUNDS,
					space: here,
					stacking: { z: 0, occludedBy: [], visibleFraction: 1, frontmost: true },
				},
				{
					id: 2,
					ownerPid: 76409,
					ownerName: "TextEdit",
					title: "buried",
					bounds: WINDOW_BOUNDS,
					space: here,
					stacking: { z: 1, occludedBy: [{ id: 1, app: "Finder" }], visibleFraction: 0 },
				},
				{
					id: 3,
					ownerPid: 42729,
					ownerName: "Calculator",
					title: "Calculator",
					bounds: WINDOW_BOUNDS,
					space: { spaceIds: [4], current: false, display: "main" },
				},
			];
		});
		closeHarness = harness.close;

		const payload = jsonPayload(await harness.client.callTool({ name: "list_windows", arguments: {} }));

		expect(asked).toEqual([expect.objectContaining({ withStacking: true })]);
		const placement = { bounds: WINDOW_BOUNDS, space: "current", space_ids: [3], display: "main" };
		expect(payload["windows"]).toEqual([
			{
				window_id: 1,
				window_ref: WINDOW_REF,
				pid: 489,
				app: "Finder",
				title: "front",
				...placement,
				z: 0,
				occluded_by: {},
				visible_fraction: 1,
				frontmost: true,
			},
			{
				window_id: 2,
				window_ref: WINDOW_REF,
				pid: 76409,
				app: "TextEdit",
				title: "buried",
				...placement,
				z: 1,
				occluded_by: { Finder: [1] },
				visible_fraction: 0,
			},
			{
				window_id: 3,
				window_ref: WINDOW_REF,
				pid: 42729,
				app: "Calculator",
				title: "Calculator",
				bounds: WINDOW_BOUNDS,
				space: "other",
				space_ids: [4],
				display: "main",
			},
		]);
	});

	it("names each cover by window id under its app, also when app filters the cover's own app out", async () => {
		const here = { spaceIds: [3], current: true, display: "main" };
		const harness = await createHarness(
			undefined,
			probeWith([
				{
					id: 2,
					ownerPid: 5678,
					ownerName: "Slack",
					title: "front",
					bounds: WINDOW_BOUNDS,
					space: here,
					stacking: { z: 0, occludedBy: [{ id: 8566, app: "Window Server" }], visibleFraction: 0.98 },
				},
				{
					id: 1,
					ownerPid: 1234,
					ownerName: "Finder",
					title: "behind",
					bounds: WINDOW_BOUNDS,
					space: here,
					stacking: {
						z: 1,
						occludedBy: [
							{ id: 8566, app: "Window Server" },
							{ id: 2, app: "Slack" },
							{ id: 3, app: "Slack" },
						],
						visibleFraction: 0,
					},
				},
			]),
		);
		closeHarness = harness.close;

		const payload = jsonPayload(
			await harness.client.callTool({ name: "list_windows", arguments: { app: "Finder" } }),
		);

		expect(payload["windows"]).toEqual([
			expect.objectContaining({
				window_id: 1,
				z: 1,
				occluded_by: { "Window Server": [8566], Slack: [2, 3] },
				visible_fraction: 0,
			}),
		]);
	});

	it("lists only the named app's windows when app is given", async () => {
		const harness = await createHarness(
			undefined,
			probeWith([
				{ id: 1, ownerPid: 1234, ownerName: "Finder", title: "here", bounds: WINDOW_BOUNDS },
				{ id: 2, ownerPid: 5678, ownerName: "Other", title: "there", bounds: WINDOW_BOUNDS },
			]),
		);
		closeHarness = harness.close;

		const payload = jsonPayload(
			await harness.client.callTool({ name: "list_windows", arguments: { app: "Finder" } }),
		);

		expect(payload["windows"]).toEqual([
			{ window_id: 1, window_ref: WINDOW_REF, pid: 1234, app: "Finder", title: "here", bounds: WINDOW_BOUNDS },
		]);
	});

	it("says, for the app asked about, each window's display and scale and which window the app has focused", async () => {
		const asked: (TopLevelWindowOptions | undefined)[] = [];
		const harness = await createHarness(undefined, async (options?: TopLevelWindowOptions) => {
			asked.push(options);
			return [
				{ id: 5, ownerPid: 5678, ownerName: "Other", title: "front", bounds: WINDOW_BOUNDS, displayId: 2 },
				{
					id: 1,
					ownerPid: 1234,
					ownerName: "Finder",
					title: "focused",
					bounds: WINDOW_BOUNDS,
					displayId: 2,
					scaleFactor: 1,
					focused: true,
				},
				{ id: 2, ownerPid: 1234, ownerName: "Finder", title: "behind", bounds: WINDOW_BOUNDS },
			];
		});
		closeHarness = harness.close;

		const payload = jsonPayload(
			await harness.client.callTool({ name: "list_windows", arguments: { app: "Finder" } }),
		);

		expect(asked).toEqual([expect.objectContaining({ withDisplays: true, focusFor: [1234] })]);
		expect(payload["windows"]).toEqual([
			{
				window_id: 1,
				window_ref: WINDOW_REF,
				pid: 1234,
				app: "Finder",
				title: "focused",
				bounds: WINDOW_BOUNDS,
				focused: true,
				display_id: 2,
				scale_factor: 1,
			},
			{ window_id: 2, window_ref: WINDOW_REF, pid: 1234, app: "Finder", title: "behind", bounds: WINDOW_BOUNDS },
		]);
	});

	it("a failed listing is a read-only failure: nothing was sent and retrying is safe", async () => {
		const harness = await createHarness(undefined, async () => {
			throw new Error("window list unreadable");
		});
		closeHarness = harness.close;

		const result = await harness.client.callTool({ name: "list_windows", arguments: {} });

		expect(result.isError).toBe(true);
		expect(jsonPayload(result)).toMatchObject({ code: "TOOL_ERROR", retry: "safe" });
	});

	it("answers with an empty list instead of failing when no window probe is available", async () => {
		const harness = await createHarness();
		closeHarness = harness.close;

		const result = await harness.client.callTool({ name: "list_windows", arguments: {} });

		expect(result.isError).toBeFalsy();
		expect(jsonPayload(result)["windows"]).toEqual([]);
	});
});

class FrontmostComputer extends FakeGuardedComputer {
	override async listApps() {
		return [
			{ name: "Finder", bundleId: "com.apple.finder", pid: 1234, isRunning: true },
			{ name: "Other", bundleId: "com.example.other", pid: 5678, isRunning: true, isFrontmost: true },
		];
	}

	override async getCursorPosition() {
		return { x: 2000, y: 300 };
	}
}

describe("list_displays #given a main display and a secondary display on another Space #when the agent asks #then it learns every display, where the cursor is and which app is in front", () => {
	it("lists each display's geometry, scale and shown Space, and the frontmost app", async () => {
		const harness = await createHarness(new FrontmostComputer(), undefined, undefined, {
			serverOptions: {
				displayProbe: () => [
					{ id: 1, isMain: true, x: 0, y: 0, width: 1728, height: 1117, scaleFactor: 2, activeSpaceId: 6 },
					{ id: 2, x: 1728, y: -200, width: 2560, height: 1440, scaleFactor: 1 },
				],
			},
		});
		closeHarness = harness.close;

		const result = await harness.client.callTool({ name: "list_displays", arguments: {} });

		expect(result.isError).toBeFalsy();
		expect(jsonPayload(result)).toMatchObject({
			displays: [
				{
					id: 1,
					main: true,
					x: 0,
					y: 0,
					width: 1728,
					height: 1117,
					scale_factor: 2,
					active_space_id: 6,
					has_cursor: false,
				},
				{ id: 2, main: false, x: 1728, y: -200, width: 2560, height: 1440, scale_factor: 1, has_cursor: true },
			],
			frontmost_app: { name: "Other", pid: 5678, bundle_id: "com.example.other" },
		});
	});
});

const SCREEN_RECORDING_PROMPT: SystemPrompt = {
	windowId: 17196,
	ownerPid: 1752,
	owner: "universalAccessAuthWarn",
	title: "Screen Recording",
	kind: "permission",
	bounds: { x: 700, y: 300, width: 520, height: 220 },
};

describe("system dialogs #given macOS has a permission prompt on screen #when the agent looks around #then it is told only the person can answer it", () => {
	it("list_windows names the prompt beside the app windows", async () => {
		const harness = await createHarness(undefined, probeWith([]), undefined, {
			systemPromptProbe: () => [SCREEN_RECORDING_PROMPT],
		});
		closeHarness = harness.close;

		const payload = jsonPayload(await harness.client.callTool({ name: "list_windows", arguments: {} }));

		expect(payload["system_prompts"]).toEqual([
			{ owner: "universalAccessAuthWarn", title: "Screen Recording", kind: "permission", window_id: 17196 },
		]);
		expect(String(payload["system_prompt_note"])).toContain("ask_user");
	});

	it("list_windows stays exactly as before when no system dialog is up", async () => {
		const harness = await createHarness(undefined, probeWith([]), undefined, { systemPromptProbe: () => [] });
		closeHarness = harness.close;

		const payload = jsonPayload(await harness.client.callTool({ name: "list_windows", arguments: {} }));

		expect(payload).toMatchObject({ windows: [] });
		expect(payload["timing_ms"]).toMatchObject({ total: expect.any(Number) });
	});

	it("an app observation carries the prompt so the agent does not act into a blocked screen", async () => {
		const computer = new FakeGuardedComputer();
		computer.systemPrompts = [SCREEN_RECORDING_PROMPT];
		const harness = await createHarness(computer);
		closeHarness = harness.close;

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "get_app_state",
				arguments: { app: "Finder", include_screenshot: false },
			}),
		);

		expect(payload["systemPrompts"]).toEqual([
			{ owner: "universalAccessAuthWarn", title: "Screen Recording", kind: "permission", window_id: 17196 },
		]);
		expect(String(payload["systemPromptNote"])).toContain("ask_user");
	});
});

describe("system dialogs #given a prompt stays on screen #when the agent acts #then action answers stay compact", () => {
	it("lists the prompt after an action without repeating the note an observation already gave", async () => {
		const computer = new FakeGuardedComputer();
		computer.systemPrompts = [SCREEN_RECORDING_PROMPT];
		const harness = await createHarness(computer);
		closeHarness = harness.close;
		const observed = jsonPayload(
			await harness.client.callTool({
				name: "get_app_state",
				arguments: { app: "Finder", include_screenshot: false },
			}),
		);

		const acted = jsonPayload(
			await harness.client.callTool({
				name: "press_keys",
				arguments: { app: "Finder", observation_token: observed["observation_token"], keys: ["a"] },
			}),
		);

		expect(acted["systemPrompts"]).toEqual([
			{ owner: "universalAccessAuthWarn", title: "Screen Recording", kind: "permission", window_id: 17196 },
		]);
		expect(acted["systemPromptNote"]).toBeUndefined();
	});
});

describe("screen recording #given the server lacks the permission #when the agent asks for an image #then it gets the elements and the reason, not a prompt", () => {
	it("answers without an image block and says why", async () => {
		const computer = new FakeGuardedComputer();
		computer.screenCaptureDenied = true;
		const harness = await createHarness(computer);
		closeHarness = harness.close;

		const result = await harness.client.callTool({
			name: "get_app_state",
			arguments: { profile: "full", app: "Finder" },
		});
		const payload = jsonPayload(result);

		expect(result.isError).toBeFalsy();
		expect((result.content as { type: string }[]).some((block) => block.type === "image")).toBe(false);
		expect(String(payload["screenshotNote"])).toContain("Screen Recording");
		expect(payload["observation_token"]).toEqual(expect.any(String));
	});
});

describe("list_apps #given running apps #when the agent lists them #then each entry carries only what tells apps apart", () => {
	it("leaves out the always-true running flag and marks only the app in front", async () => {
		const computer = new FakeGuardedComputer();
		computer.listApps = async () => [
			{ name: "Finder", bundleId: "com.apple.finder", pid: 1234, isRunning: true, isFrontmost: true },
			{ name: "Other", bundleId: "com.example.other", pid: 5678, isRunning: true, isFrontmost: false },
		];
		const harness = await createHarness(computer);
		closeHarness = harness.close;

		const result = await harness.client.callTool({ name: "list_apps", arguments: {} });
		const texts = (result.content as { type: string; text?: string }[]).filter((item) => item.type === "text");

		expect(JSON.parse(texts.at(-1)?.text ?? "null")).toEqual([
			{ name: "Finder", bundleId: "com.apple.finder", pid: 1234, isFrontmost: true },
			{ name: "Other", bundleId: "com.example.other", pid: 5678 },
		]);
	});
});

describe("get_app_state #given a window on a Space no display shows that its app still exposes over accessibility #when it is observed #then the agent is told where it is and what works", () => {
	it("marks the window as on another Space and says how to act on it", async () => {
		const computer = new FakeGuardedComputer();
		computer.stateExtras = { windowOffscreen: "other-space" };
		const harness = await createHarness(computer);
		closeHarness = harness.close;

		const payload = jsonPayload(
			await harness.client.callTool({ name: "get_app_state", arguments: { profile: "full", app: "Finder" } }),
		);

		expect(payload["windowSpace"]).toBe("other");
		expect(typeof payload["windowOffscreenNote"]).toBe("string");
		expect(typeof payload["observation_token"]).toBe("string");
	});
});

import { afterEach, describe, expect, it } from "bun:test";
import { type TopLevelWindow, type UserPresence, layoutSpaces } from "@opencua/core";
import { createHarness, jsonPayload, jsonText } from "./protocol-client-harness.js";
import { FakeGuardedComputer } from "./protocol-test-harness.js";

let closeHarness: (() => Promise<void>) | undefined;

afterEach(async () => {
	if (closeHarness !== undefined) {
		await closeHarness();
		closeHarness = undefined;
	}
});

const AWAY: UserPresence = { present: false, idleSeconds: 900, thresholdSeconds: 60, away: "idle" };
const PRESENT: UserPresence = { present: true, reason: "input", idleSeconds: 2, thresholdSeconds: 60 };

function window(id: number, ownerPid: number, ownerName: string, spaceId: number, current: boolean): TopLevelWindow {
	return {
		id,
		ownerPid,
		ownerName,
		title: `${ownerName} ${id}`,
		bounds: { x: 0, y: 0, width: 800, height: 600 },
		space: { spaceIds: [spaceId], current, display: spaceId < 100 ? "29E51A0D" : "D56E0972" },
	};
}

const WINDOWS: readonly TopLevelWindow[] = [
	window(41936, 18480, "Code", 4, true),
	window(7285, 21113, "Slack", 5, false),
	window(42870, 25454, "Screen Sharing", 690, false),
];

async function setup(
	options: { readonly presence?: UserPresence; readonly delivery?: "background" | "attended" } = {},
	inventory: readonly TopLevelWindow[] = WINDOWS,
) {
	const shown: Array<readonly [number, number]> = [];
	const computer = new FakeGuardedComputer();
	computer.delivery = options.delivery ?? "background";
	const harness = await createHarness(computer, async () => inventory, undefined, {
		serverOptions: {
			toolset: "full",
			spaces: {
				layout: (windows) =>
					layoutSpaces(
						[
							{
								displayIdentifier: "29E51A0D",
								currentSpaceId: 4,
								spaces: [
									{ id: 4, type: 0 },
									{ id: 5, type: 0 },
								],
							},
							{
								displayIdentifier: "D56E0972",
								currentSpaceId: 684,
								spaces: [
									{ id: 684, type: 0 },
									{ id: 690, type: 4 },
								],
							},
						],
						windows.map(({ id, ownerName, space }) => ({ id, ownerName, spaceIds: space?.spaceIds ?? [] })),
						new Map([
							["29E51A0D", 3],
							["D56E0972", 2],
						]),
					),
				show: async (pid, windowId) => {
					shown.push([pid, windowId]);
					return true;
				},
				presence: () => options.presence ?? AWAY,
			},
		},
	});
	closeHarness = harness.close;
	return { harness, shown };
}

async function script(harness: Awaited<ReturnType<typeof setup>>["harness"], code: string, readOnly = false) {
	return await harness.client.callTool({
		name: "run_script",
		arguments: { code, ...(readOnly ? { read_only: true } : {}) },
	});
}

describe("list_windows #given displays with several Spaces #when listed #then every Space is named with its place, kind and windows", () => {
	it("lists each display's Spaces as Mission Control shows them", async () => {
		const { harness } = await setup();

		const payload = jsonPayload(await harness.client.callTool({ name: "list_windows", arguments: {} }));

		expect(payload["spaces"]).toEqual([
			{
				display_id: 3,
				display: "29E51A0D",
				spaces: [
					{ index: 1, name: "Desktop 1", kind: "desktop", id: 4, current: true, windows: [41936] },
					{ index: 2, name: "Desktop 2", kind: "desktop", id: 5, windows: [7285] },
				],
			},
			{
				display_id: 2,
				display: "D56E0972",
				spaces: [
					{ index: 1, name: "Desktop 3", kind: "desktop", id: 684, current: true, windows: [] },
					{ index: 2, name: "Screen Sharing", kind: "fullscreen", id: 690, windows: [42870] },
				],
			},
		]);
	});
});

describe("get_capabilities #given displays with several Spaces #when asked #then it says how many there are, which is shown, and what reaches another Space", () => {
	it("summarises the Spaces and states the background limits", async () => {
		const { harness } = await setup();

		const payload = jsonPayload(await harness.client.callTool({ name: "get_capabilities", arguments: {} }));

		expect(payload["spaces"]).toMatchObject({
			displays: [
				{ display_id: 3, spaces: 2, current: "Desktop 1" },
				{ display_id: 2, spaces: 2, current: "Desktop 3" },
			],
			other_space: { list: true, switch: "attended delivery, or background while the person is away" },
		});
	});
});

describe("apple.spaces() #given a window on another Space #when a script asks to show it #then the person is moved there only in attended delivery or while they are away", () => {
	it("answers the layout to a read-only script", async () => {
		const { harness } = await setup();

		const result = await script(harness, "return (await apple.spaces().layout()).map((d) => d.spaces.length);", true);

		expect(jsonPayload(result)).toMatchObject({ ok: true, value: [2, 2] });
	});

	it("switches while the person is away and says so", async () => {
		const { harness, shown } = await setup({ presence: AWAY });

		const result = await script(harness, "return await apple.spaces().show(42870);");

		expect(jsonPayload(result)).toMatchObject({
			ok: true,
			value: { shown: true, window_id: 42870, app: "Screen Sharing", space: "Screen Sharing", user_away: true },
		});
		expect(shown).toEqual([[25454, 42870]]);
	});

	it("refuses while the person is at the Mac, with nothing done", async () => {
		const { harness, shown } = await setup({ presence: PRESENT });

		const result = await script(harness, "return await apple.spaces().show(7285);");

		expect(result.isError).toBe(true);
		expect(jsonText(result)).toContain("USER_PRESENT_WOULD_RAISE");
		expect(shown).toEqual([]);
	});

	it("switches in attended delivery whether or not the person is at the Mac", async () => {
		const { harness, shown } = await setup({ presence: PRESENT, delivery: "attended" });

		const result = await script(harness, "return await apple.spaces().show(7285);");

		expect(jsonPayload(result)).toMatchObject({ ok: true, value: { shown: true, space: "Desktop 2" } });
		expect(shown).toEqual([[21113, 7285]]);
	});

	it("does not infer shown or switch when membership is missing, stale or conflicts with the layout", async () => {
		const { space: _missing, ...bare } = window(20, 90, "Code", 4, true);
		const { harness, shown } = await setup({}, [
			bare,
			window(21, 90, "Code", 5, true),
			window(22, 90, "Code", 99, false),
		]);
		for (const id of [20, 21, 22]) {
			const result = await script(harness, `return await apple.spaces().show(${id});`);
			expect(result.isError).toBe(true);
			expect(jsonPayload(result)).toMatchObject({ actionDispatched: false });
		}
		expect(shown).toEqual([]);
	});

	it("does nothing for a window already on the Space shown", async () => {
		const { harness, shown } = await setup({ presence: PRESENT });

		const result = await script(harness, "return await apple.spaces().show(41936);");

		expect(jsonPayload(result)).toMatchObject({ ok: true, value: { shown: true, already: true } });
		expect(shown).toEqual([]);
	});

	it("refuses in a read-only script and for a window that is not open", async () => {
		const { harness, shown } = await setup();

		expect((await script(harness, "return await apple.spaces().show(42870);", true)).isError).toBe(true);
		expect((await script(harness, "return await apple.spaces().show(1);")).isError).toBe(true);
		expect(shown).toEqual([]);
	});
});

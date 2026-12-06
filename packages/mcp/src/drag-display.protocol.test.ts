import { afterEach, describe, expect, it } from "bun:test";
import { createHarness, jsonPayload, observe } from "./protocol-client-harness.js";
import type { Effect } from "./protocol-test-harness.js";

let closeHarness: (() => Promise<void>) | undefined;

afterEach(async () => {
	if (closeHarness !== undefined) {
		await closeHarness();
		closeHarness = undefined;
	}
});

function inputEffects(effects: readonly Effect[]): readonly Effect[] {
	return effects.filter((effect) => effect.kind !== "close");
}

describe("drag #given a Finder item dragged onto a folder", () => {
	it("#when the whole read after the drag shows nothing moved #then the effect is no_change, not unverifiable", async () => {
		const harness = await createHarness();
		closeHarness = harness.close;
		harness.computer.postActionSummary = { added: 0, removed: 0, changed: 0 };
		const token = await observe(harness);

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "drag",
				arguments: { app: "Finder", observation_token: token, from_x: 10, from_y: 10, to_x: 200, to_y: 150 },
			}),
		);

		expect(harness.computer.stateOptions.at(-1)?.maxElements).toBeUndefined();
		expect(payload["effect"]).toBe("no_change");
	});
});

describe("drag #given a screenshot-local path #when dispatched #then every point and button reach core", () => {
	it("converts the endpoints and waypoints to global coordinates", async () => {
		const harness = await createHarness();
		closeHarness = harness.close;
		const token = await observe(harness);
		const waypoints = [
			{ x: 100, y: 50 },
			{ x: 200, y: 150 },
		];

		const result = await harness.client.callTool({
			name: "drag",
			arguments: {
				app: "Finder",
				observation_token: token,
				from_x: 0,
				from_y: 0,
				to_x: 250,
				to_y: 200,
				waypoints,
				mouse_button: "middle",
				duration_ms: 1_250,
			},
		});

		expect(result.isError).not.toBe(true);
		expect(inputEffects(harness.computer.effects)).toEqual([
			{
				kind: "drag",
				options: {
					from: { x: 300, y: 150 },
					waypoints: [
						{ x: 500, y: 250 },
						{ x: 700, y: 450 },
					],
					to: { x: 800, y: 550 },
					button: "middle",
					duration: 1_250,
				},
			},
		]);
	});

	it.each([30_001, -1, Number.POSITIVE_INFINITY, Number.NaN, 1.5])(
		"rejects invalid duration %s before dispatch",
		async (duration_ms) => {
			const harness = await createHarness();
			closeHarness = harness.close;
			const token = await observe(harness);

			const result = await harness.client.callTool({
				name: "drag",
				arguments: {
					app: "Finder",
					observation_token: token,
					from_x: 0,
					from_y: 0,
					to_x: 250,
					to_y: 200,
					duration_ms,
				},
			});

			expect(result.isError).toBe(true);
			expect(inputEffects(harness.computer.effects)).toEqual([]);
			expect(harness.computer.preflightExpected).toEqual([]);
		},
	);

	it("rejects an out-of-bounds waypoint before input preflight or dispatch", async () => {
		const harness = await createHarness();
		closeHarness = harness.close;
		const token = await observe(harness);

		const result = await harness.client.callTool({
			name: "drag",
			arguments: {
				app: "Finder",
				observation_token: token,
				from_x: 0,
				from_y: 0,
				to_x: 250,
				to_y: 200,
				waypoints: [{ x: 500, y: 10 }],
			},
		});

		expect(result.isError).toBe(true);
		expect(inputEffects(harness.computer.effects)).toEqual([]);
		expect(harness.computer.preflightExpected).toEqual([]);
	});
});

describe("run_steps drag #given a bounded waypoint list #when dispatched #then it uses the same drag contract", () => {
	it("dispatches converted waypoints and the selected mouse button", async () => {
		const harness = await createHarness();
		closeHarness = harness.close;
		const token = await observe(harness);
		const waypoints = [{ x: 100, y: 50 }];

		const result = await harness.client.callTool({
			name: "run_steps",
			arguments: {
				app: "Finder",
				observation_token: token,
				steps: [
					{
						type: "drag",
						from_x: 0,
						from_y: 0,
						to_x: 250,
						to_y: 200,
						waypoints,
						mouse_button: "right",
						duration_ms: 2_000,
					},
				],
			},
		});

		expect(result.isError).not.toBe(true);
		expect(inputEffects(harness.computer.effects)).toContainEqual({
			kind: "drag",
			options: {
				from: { x: 300, y: 150 },
				waypoints: [{ x: 500, y: 250 }],
				to: { x: 800, y: 550 },
				button: "right",
				duration: 2_000,
			},
		});
	});

	it("rejects an oversized duration in the batch before an earlier step dispatches", async () => {
		const harness = await createHarness();
		closeHarness = harness.close;
		const token = await observe(harness);

		const result = await harness.client.callTool({
			name: "run_steps",
			arguments: {
				app: "Finder",
				observation_token: token,
				steps: [
					{ type: "type_text", text: "must not dispatch" },
					{
						type: "drag",
						from_x: 0,
						from_y: 0,
						to_x: 250,
						to_y: 200,
						duration_ms: 30_001,
					},
				],
			},
		});

		expect(result.isError).toBe(true);
		expect(inputEffects(harness.computer.effects)).toEqual([]);
	});

	it("rejects malformed drag steps before an earlier valid step can dispatch", async () => {
		const harness = await createHarness();
		closeHarness = harness.close;
		const token = await observe(harness);

		const result = await harness.client.callTool({
			name: "run_steps",
			arguments: {
				app: "Finder",
				observation_token: token,
				steps: [
					{ type: "type_text", text: "must not dispatch" },
					{
						type: "drag",
						from_x: 0,
						from_y: 0,
						to_x: 250,
						to_y: 200,
						waypoints: Array.from({ length: 101 }, () => ({ x: 1, y: 1 })),
					},
				],
			},
		});

		expect(result.isError).toBe(true);
		expect(inputEffects(harness.computer.effects)).toEqual([]);
	});
});

describe("observation metadata #given display association in AppState #when serialized #then it rides with the window's image", () => {
	it("gives the primary display, inventory, and observed window display ids with an image, and leaves them off text", async () => {
		const harness = await createHarness();
		closeHarness = harness.close;
		const nativeState = harness.computer.getAppState;
		harness.computer.getAppState = async (...args) => ({
			...(await nativeState.apply(harness.computer, args)),
			display: { id: 7, isMain: true, x: 0, y: 0, width: 1920, height: 1080, scaleFactor: 2 },
			displays: [{ id: 7, isMain: true, x: 0, y: 0, width: 1920, height: 1080, scaleFactor: 2 }],
			windowDisplayId: 7,
			windowDisplayIds: [7],
		});

		const pictured = jsonPayload(
			await harness.client.callTool({
				name: "get_app_state",
				arguments: { app: "Finder", include_screenshot: true },
			}),
		);

		expect(pictured).toMatchObject({
			display: { id: 7, isMain: true, x: 0, y: 0 },
			displays: [{ id: 7, isMain: true, x: 0, y: 0 }],
			windowDisplayId: 7,
			windowDisplayIds: [7],
		});

		const text = jsonPayload(await harness.client.callTool({ name: "get_app_state", arguments: { app: "Finder" } }));
		const mutation = jsonPayload(
			await harness.client.callTool({
				name: "type_text",
				arguments: { app: "Finder", observation_token: String(text["observation_token"]), text: "metadata" },
			}),
		);

		for (const field of ["display", "displays", "windowDisplayId", "windowDisplayIds"]) {
			expect(text).not.toHaveProperty(field);
			expect(mutation).not.toHaveProperty(field);
		}
		expect(mutation["actionDispatched"]).toBe(true);
	});

	it("says a near tie between displays with the image, and the window's Space only when no display shows it", async () => {
		const harness = await createHarness();
		closeHarness = harness.close;
		const nativeState = harness.computer.getAppState;
		let space: { readonly ids: readonly number[]; readonly current: boolean } | undefined = {
			ids: [4],
			current: false,
		};
		harness.computer.getAppState = async (...args) => ({
			...(await nativeState.apply(harness.computer, args)),
			windowDisplayAmbiguous: true,
			...(space === undefined ? { spaceUnknown: true } : { space }),
		});
		const observed = async (image: boolean) =>
			jsonPayload(
				await harness.client.callTool({
					name: "get_app_state",
					arguments: { app: "Finder", ...(image ? { include_screenshot: true } : {}) },
				}),
			);

		const onAnotherSpace = await observed(false);
		expect(onAnotherSpace).toMatchObject({ space: { ids: [4], current: false } });
		expect(onAnotherSpace).not.toHaveProperty("windowDisplayAmbiguous");
		expect(await observed(true)).toMatchObject({ windowDisplayAmbiguous: true });

		space = { ids: [3], current: true };
		const onShownSpace = await observed(false);
		expect(onShownSpace).not.toHaveProperty("space");
		expect(onShownSpace).not.toHaveProperty("spaceUnknown");

		space = undefined;
		expect(await observed(false)).toMatchObject({ spaceUnknown: true });
	});
});

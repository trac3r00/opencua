import { afterEach, describe, expect, it } from "bun:test";
import { IPHONE_MIRRORING_BUNDLE_ID, type IphoneMirroringStatus } from "@opencua/core";
import { createHarness, jsonPayload } from "./protocol-client-harness.js";
import { FakeGuardedComputer } from "./protocol-test-harness.js";

process.env["OPENCUA_USER_IDLE_SECONDS"] = "0";

let closeHarness: (() => Promise<void>) | undefined;

afterEach(async () => {
	if (closeHarness !== undefined) {
		await closeHarness();
		closeHarness = undefined;
	}
});

describe("iPhone Mirroring MCP observation serialization and compaction", () => {
	it("serializes appInstructions and mirroring status, compacts unchanged repeats, and re-emits on state change", async () => {
		const computer = new FakeGuardedComputer();
		let mirroring: IphoneMirroringStatus = {
			state: "paused",
			connected: false,
			message: ["Connection Paused"],
			retryButton: { id: 1, label: "Resume" },
		};
		computer.listApps = async () => [
			{ name: "iPhone Mirroring", bundleId: IPHONE_MIRRORING_BUNDLE_ID, pid: 500, isRunning: true },
		];
		computer.getAppState = async () => ({
			app: "iPhone Mirroring",
			bundleId: IPHONE_MIRRORING_BUNDLE_ID,
			pid: 500,
			frontmost: false,
			axAvailable: true,
			windowId: 5001,
			windowTitle: "iPhone Mirroring",
			windowBounds: { x: 100, y: 100, width: 390, height: 844 },
			elements: mirroring.connected
				? []
				: [
						{
							id: 0,
							role: "AXStaticText",
							label: null,
							value: "Connection Paused",
							frame: { x: 40, y: 300, width: 300, height: 30 },
							actions: [],
							children: [],
						},
						{
							id: 1,
							role: "AXButton",
							label: "Resume",
							value: null,
							frame: { x: 120, y: 400, width: 150, height: 40 },
							actions: ["AXPress"],
							children: [],
						},
					],
			contentKind: mirroring.connected ? "image" : "ax",
			appInstructions: "Use View > Home Screen (Cmd+1).",
			mirroring,
			screenshotBase64: "",
			screenshotWidth: 390,
			screenshotHeight: 844,
			screenshotMimeType: "image/png",
			display: { id: 1, isMain: true, x: 0, y: 0, width: 1512, height: 982, scaleFactor: 2 },
		});

		const harness = await createHarness(computer, undefined, undefined, {
			serverOptions: { toolset: "standard", replies: "compact" },
		});
		closeHarness = harness.close;

		const first = jsonPayload(
			await harness.client.callTool({ name: "get_app_state", arguments: { app: "iPhone Mirroring" } }),
		);
		expect(first["appInstructions"]).toBe("Use View > Home Screen (Cmd+1).");
		expect(first["mirroring"]).toEqual({
			state: "paused",
			connected: false,
			message: ["Connection Paused"],
			retryButton: { id: 1, label: "Resume" },
		});

		const second = jsonPayload(
			await harness.client.callTool({ name: "get_app_state", arguments: { app: "iPhone Mirroring" } }),
		);
		expect(second["appInstructions"]).toBeUndefined();
		expect(second["mirroring"]).toBeUndefined();

		mirroring = { state: "connected", connected: true };
		const third = jsonPayload(
			await harness.client.callTool({ name: "get_app_state", arguments: { app: "iPhone Mirroring" } }),
		);
		expect(third["appInstructions"]).toBeUndefined();
		expect(third["mirroring"]).toEqual({ state: "connected", connected: true });
		expect(third["contentKind"]).toBe("image");
	});
});

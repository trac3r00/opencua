import { afterEach, describe, expect, it } from "bun:test";
import { createHarness, jsonPayload } from "./protocol-client-harness.js";
import { FakeGuardedComputer } from "./protocol-test-harness.js";

let closeHarness: (() => Promise<void>) | undefined;

afterEach(async () => {
	await closeHarness?.();
	closeHarness = undefined;
});

describe("get_app_state #given a window no display shows, read over accessibility #when it is observed #then the reply says where it is and why the image is missing", () => {
	it("marks a minimized window and explains the missing capture", async () => {
		const computer = new FakeGuardedComputer();
		computer.stateExtras = { windowOffscreen: "minimized", screenshotUnavailable: "window-minimized" };
		const harness = await createHarness(computer);
		closeHarness = harness.close;

		const payload = jsonPayload(
			await harness.client.callTool({ name: "get_app_state", arguments: { profile: "full", app: "Finder" } }),
		);

		expect(payload["windowOffscreen"]).toBe("minimized");
		expect(typeof payload["windowOffscreenNote"]).toBe("string");
		expect(typeof payload["screenshotNote"]).toBe("string");
		expect(payload["windowSpace"]).toBeUndefined();
		expect(typeof payload["observation_token"]).toBe("string");
	});

	it("marks a window on another Space whose tree was read", async () => {
		const computer = new FakeGuardedComputer();
		computer.stateExtras = { windowOffscreen: "other-space" };
		const harness = await createHarness(computer);
		closeHarness = harness.close;

		const payload = jsonPayload(
			await harness.client.callTool({ name: "get_app_state", arguments: { profile: "full", app: "Finder" } }),
		);

		expect(payload["windowOffscreen"]).toBe("other-space");
		expect(payload["windowSpace"]).toBe("other");
		expect(typeof payload["windowOffscreenNote"]).toBe("string");
		expect(payload["windowSpaceNote"]).toBeUndefined();
	});

	it("marks an off-display window of an unhidden app as offscreen without claiming the app is hidden", async () => {
		const computer = new FakeGuardedComputer();
		computer.stateExtras = { windowOffscreen: "offscreen" };
		const harness = await createHarness(computer);
		closeHarness = harness.close;

		const payload = jsonPayload(
			await harness.client.callTool({ name: "get_app_state", arguments: { profile: "full", app: "Finder" } }),
		);

		expect(payload["windowOffscreen"]).toBe("offscreen");
		expect(String(payload["windowOffscreenNote"])).toContain("off-display");
		expect(String(payload["windowOffscreenNote"])).not.toContain("because its app is hidden");
	});
});

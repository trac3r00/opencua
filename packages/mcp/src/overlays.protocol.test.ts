import { afterEach, describe, expect, it } from "bun:test";
import type { AXOverlay } from "@opencua/core";
import { createHarness, jsonPayload } from "./protocol-client-harness.js";
import { FakeGuardedComputer } from "./protocol-test-harness.js";

let closeHarness: (() => Promise<void>) | undefined;

afterEach(async () => {
	if (closeHarness !== undefined) {
		await closeHarness();
		closeHarness = undefined;
	}
});

const SAVE_SHEET: AXOverlay = {
	elementId: 7,
	role: "AXSheet",
	title: "Save",
	frame: { x: 40, y: 30, width: 420, height: 260 },
};

async function harnessWithOverlays(overlays: readonly AXOverlay[] | undefined) {
	const computer = new FakeGuardedComputer();
	if (overlays !== undefined) computer.stateExtras = { overlays };
	const harness = await createHarness(computer);
	closeHarness = harness.close;
	return harness;
}

describe("overlays #given a sheet over the window #when the agent observes the app #then it is told what blocks the content", () => {
	it("get_app_state lists the overlay by element index with a note", async () => {
		const harness = await harnessWithOverlays([SAVE_SHEET]);

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "get_app_state",
				arguments: { app: "Finder", include_screenshot: false },
			}),
		);

		expect(payload["overlays"]).toEqual([
			{ element_index: 7, role: "AXSheet", title: "Save", frame: { x: 40, y: 30, width: 420, height: 260 } },
		]);
		expect(typeof payload["overlayNote"]).toBe("string");
	});

	it("find_elements carries the same overlays beside its matches", async () => {
		const harness = await harnessWithOverlays([SAVE_SHEET]);

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "find_elements",
				arguments: { app: "Finder", query: { label: "Open" } },
			}),
		);

		expect(payload["overlays"]).toEqual([
			{ element_index: 7, role: "AXSheet", title: "Save", frame: { x: 40, y: 30, width: 420, height: 260 } },
		]);
		expect(typeof payload["overlayNote"]).toBe("string");
	});

	it("leaves the title out when the overlay has none", async () => {
		const harness = await harnessWithOverlays([{ ...SAVE_SHEET, role: "AXPopover", title: null }]);

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "get_app_state",
				arguments: { app: "Finder", include_screenshot: false },
			}),
		);

		expect(payload["overlays"]).toEqual([
			{ element_index: 7, role: "AXPopover", frame: { x: 40, y: 30, width: 420, height: 260 } },
		]);
	});
});

describe("overlays #given nothing covers the window #when the agent observes the app #then the replies carry no overlay fields", () => {
	it.each(["get_app_state", "find_elements"])("%s has neither overlays nor the note", async (name) => {
		const harness = await harnessWithOverlays(undefined);

		const payload = jsonPayload(
			await harness.client.callTool({
				name,
				arguments: { app: "Finder", ...(name === "find_elements" ? { query: { label: "Open" } } : {}) },
			}),
		);

		expect(payload["overlays"]).toBeUndefined();
		expect(payload["overlayNote"]).toBeUndefined();
	});
});

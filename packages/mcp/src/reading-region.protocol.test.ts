import { afterEach, describe, expect, it } from "bun:test";
import type { Rect } from "@opencua/core";
import { createHarness, observe } from "./protocol-client-harness.js";
import { FakeGuardedComputer } from "./protocol-test-harness.js";

let closeHarness: (() => Promise<void>) | undefined;

afterEach(async () => {
	if (closeHarness !== undefined) {
		await closeHarness();
		closeHarness = undefined;
	}
});

/** A computer that draws the reading region: it records each part of the window it was asked to outline. */
class ReadingComputer extends FakeGuardedComputer {
	readonly regions: { readonly pid: number; readonly frame: Rect }[] = [];

	showReadingRegion(pid: number, frame: Rect): void {
		this.regions.push({ pid, frame });
	}
}

// Element 9 ("Open") is at 10,20 sized 30 by 40 in a 500 by 400 image of a window 1000 by 800 at 300,150.
const OPEN_ON_SCREEN = { x: 320, y: 190, width: 60, height: 80 };

describe("#given an observed window #when the agent looks for or acts on one part of it #then that part is outlined on screen", () => {
	it("outlines the best find_elements match in global points", async () => {
		const computer = new ReadingComputer();
		const harness = await createHarness(computer);
		closeHarness = harness.close;

		await harness.client.callTool({
			name: "find_elements",
			arguments: { app: "Finder", query: { label: "Open", role: "button" } },
		});

		expect(computer.regions).toEqual([{ pid: 1234, frame: OPEN_ON_SCREEN }]);
	});

	it("outlines nothing for a find_elements miss", async () => {
		const computer = new ReadingComputer();
		const harness = await createHarness(computer);
		closeHarness = harness.close;

		await harness.client.callTool({
			name: "find_elements",
			arguments: { app: "Finder", query: { label: "No such control" } },
		});

		expect(computer.regions).toEqual([]);
	});

	it("outlines the element a click is about to land on", async () => {
		const computer = new ReadingComputer();
		const harness = await createHarness(computer);
		closeHarness = harness.close;
		const token = await observe(harness);

		await harness.client.callTool({
			name: "click",
			arguments: { app: "Finder", observation_token: token, element_index: "9" },
		});

		expect(computer.regions).toContainEqual({ pid: 1234, frame: OPEN_ON_SCREEN });
	});
});

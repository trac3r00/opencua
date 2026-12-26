import { afterEach, describe, expect, it } from "bun:test";
import type { Point, PreflightResult } from "@opencua/core";
import { createHarness, observe } from "./protocol-client-harness.js";
import { Deferred, FakeGuardedComputer } from "./protocol-test-harness.js";

let closeHarness: (() => Promise<void>) | undefined;

afterEach(async () => {
	if (closeHarness !== undefined) {
		await closeHarness();
		closeHarness = undefined;
	}
});

/** A computer that draws a cursor: it records where the cursor was sent ahead of a press. */
class CursorComputer extends FakeGuardedComputer {
	readonly aims: Point[] = [];

	aimPointer(_pid: number, position: Point): void {
		this.aims.push(position);
	}
}

describe("#given a click on an observed element #when its window checks are still running #then the drawn cursor is already on its way", () => {
	it("aims at the element's centre before the preflight answers, so the press does not wait for the glide after it", async () => {
		const computer = new CursorComputer();
		const harness = await createHarness(computer);
		closeHarness = harness.close;
		const token = await observe(harness);
		const entered = new Deferred<void>();
		const gate = new Deferred<PreflightResult>();
		computer.preflightEntered = entered;
		computer.preflightGate = gate;

		const clicked = harness.client.callTool({
			name: "click",
			arguments: { app: "Finder", observation_token: token, element_index: "9" },
		});
		await entered.promise;
		const aimedDuringPreflight = [...computer.aims];
		gate.resolve({ ok: true });
		const result = await clicked;

		// Element 9 is at 10,20 sized 30 by 40 in a 500 by 400 image of a window 1000 by 800 at 300,150.
		expect(aimedDuringPreflight).toEqual([{ x: 350, y: 230 }]);
		expect(result.isError).not.toBe(true);
		expect(computer.effects).toContainEqual({ kind: "performAction", pid: 1234, id: 9, action: "AXPress" });
	});

	it.each([
		{ allowed: true, target: { element_index: "9" } },
		{ allowed: false, target: { element_index: "9" } },
		{ allowed: true, target: { target: { label: "Open" } } },
		{ allowed: true, target: { element_index: "9" }, hands: true },
	])("starts the first batch glide during preflight: %j", async ({ allowed, target, hands }) => {
		const computer = new CursorComputer();
		computer.delivery = "background";
		const harness = await createHarness(computer);
		closeHarness = harness.close;
		const token = await observe(harness);
		const entered = new Deferred<void>();
		const gate = new Deferred<PreflightResult>();
		computer.preflightEntered = entered;
		computer.preflightGate = gate;
		const steps = [{ type: "click", ...target }];
		const clicked = harness.client.callTool({
			name: hands ? "run_hands" : "run_steps",
			arguments: { app: "Finder", observation_token: token, ...(hands ? { pointer: steps } : { steps }) },
		});
		await entered.promise;
		const aims = [...computer.aims];
		const early = [...computer.effects];
		gate.resolve(allowed ? { ok: true } : { ok: false, reason: "window-changed" });
		await clicked;
		expect(early).toEqual([]);
		expect(computer.effects).toEqual(allowed ? [{ kind: "performAction", pid: 1234, id: 9, action: "AXPress" }] : []);
		expect(aims).toEqual([{ x: 350, y: 230 }]);
	});

	it("aims nowhere for a click at coordinates, whose route decides whether a pointer is needed", async () => {
		const computer = new CursorComputer();
		const harness = await createHarness(computer);
		closeHarness = harness.close;
		const token = await observe(harness);

		await harness.client.callTool({
			name: "click",
			arguments: { app: "Finder", observation_token: token, x: 40, y: 30 },
		});

		expect(computer.aims).toEqual([]);
	});
});

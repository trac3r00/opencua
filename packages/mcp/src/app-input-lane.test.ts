import { describe, expect, it } from "bun:test";
import { InputInterrupted, type InputObservation, runInInputScope } from "@opencua/core";
import { AppInputLane } from "./app-input-lane.js";
import type { RunStepDriver } from "./guarded-session.js";
import { FakeGuardedComputer } from "./protocol-test-harness.js";
import { createRunStepDriver } from "./step-actions.js";

const PID = 41;
const bounds = { x: 0, y: 0, width: 600, height: 400 };
const observation: InputObservation = {
	generation: 1,
	pid: PID,
	windowId: 21,
	bundleId: "test.viewer",
	windowBounds: bounds,
	screenshotViewport: { bounds, width: 600, height: 400 },
	observedElementIds: new Set(),
};

describe("AppInputLane #given a step waiting for its app's turn #when its caller is stopped meanwhile", () => {
	it("#then the step is interrupted before it does anything, and the next caller's step still goes out", async () => {
		const sent: string[] = [];
		const holding = Promise.withResolvers<void>();
		const driver: RunStepDriver = {
			...createRunStepDriver(new FakeGuardedComputer()),
			dispatch: async (step) => {
				if (step.type !== "type_text") throw new Error(`unexpected step ${step.type}`);
				sent.push(step.text);
				if (step.text === "holder") await holding.promise;
				return { route: "accessibility", delivery: "background" };
			},
		};
		const lane = new AppInputLane<number>().driver(driver, PID);
		const cancel = new AbortController();
		const type = (text: string, signal?: AbortSignal) =>
			runInInputScope({ interruption: () => (signal?.aborted === true ? "cancelled" : undefined) }, () =>
				lane.dispatch({ type: "type_text", text }, PID, observation),
			);

		const holder = type("holder");
		const cancelled = type("cancelled", cancel.signal);
		const next = type("next");
		cancel.abort();
		holding.resolve();
		const [, interrupted] = await Promise.allSettled([holder, cancelled, next]);

		expect(interrupted).toMatchObject({ status: "rejected", reason: expect.any(InputInterrupted) });
		expect(sent).toEqual(["holder", "next"]);
	});
});

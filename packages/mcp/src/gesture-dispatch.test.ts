import { describe, expect, it } from "bun:test";
import {
	InputInterrupted,
	type InputObservation,
	type PinchOptions,
	ToolFailure,
	currentInputScope,
	runInInputScope,
} from "@opencua/core";
import { hover, pinch } from "./mutation-actions.js";
import { FakeGuardedComputer } from "./protocol-test-harness.js";
import { createRunStepDriver } from "./step-actions.js";

const bounds = { x: 100, y: 200, width: 600, height: 400 };
const observation: InputObservation = {
	generation: 1,
	pid: 41,
	windowId: 21,
	bundleId: "test.viewer",
	windowBounds: bounds,
	screenshotViewport: { bounds, width: 300, height: 200 },
	observedElementIds: new Set([7]),
};
const element = { element_index: "7", include_screenshot: false };
const point = { x: 5, y: 10, include_screenshot: false };

function fixture() {
	const zooms: PinchOptions[] = [];
	const computer = Object.assign(new FakeGuardedComputer(), {
		getInputObservation: () => observation,
		pinch: async (options: PinchOptions) => {
			zooms.push(options);
		},
	});
	computer.elementFrames.set(7, { x: 150, y: 210, width: 80, height: 40 });
	return { computer, zooms, driver: createRunStepDriver(computer) };
}

describe("gesture dispatch", () => {
	it("validates no-op scales before a batch prefix, even for deferred targets", async () => {
		const { computer, driver, zooms } = fixture();
		for (const scale of [1, 0.9999999, 1.0000001]) {
			for (const selector of [{}, { target: { label: "View" } }, { control: "View" }]) {
				expect(() => driver.validate({ type: "pinch", scale, ...selector }, observation)).toThrow(/scale/);
			}
			await expect(pinch(computer, 41, observation, { ...point, scale })).rejects.toMatchObject({
				code: "INVALID_ARGUMENT",
				delivery: "not_sent",
			});
		}
		expect(zooms).toEqual([]);
	});

	it("rejects disabled input or a missing driver before any prefix can run", () => {
		const { computer, driver } = fixture();
		computer.capabilities.supportsInput = false;
		expect(() => driver.validate({ type: "hover", x: 1, y: 1 }, observation)).toThrow(/not supported/);
		expect(() => driver.validate({ type: "pinch", scale: 2 }, observation)).toThrow(/not supported/);
		const missing = createRunStepDriver(new FakeGuardedComputer());
		expect(() => missing.validate({ type: "pinch", scale: 2 }, observation)).toThrow(/not supported/);
	});

	it.each(["hover", "pinch"])("rechecks the window after resolving the %s element", async (gesture) => {
		const { computer, driver, zooms } = fixture();
		computer.elementFrame = async () => {
			computer.preflightResult = { ok: false, reason: "window-bounds-changed" };
			return { x: 150, y: 210, width: 80, height: 40 };
		};
		const step = gesture === "hover" ? { type: "hover" as const } : { type: "pinch" as const, scale: 2 };
		await expect(driver.dispatch({ ...step, element_index: "7" }, 41, observation)).rejects.toMatchObject({
			delivery: "not_sent",
		});
		expect(computer.preflightOptions.at(-1)).toEqual({ requireSameBounds: true });
		expect(computer.effects).toEqual([]);
		expect(zooms).toEqual([]);
	});

	it("refuses off-window and covered controls without fallback", async () => {
		const { computer, zooms } = fixture();
		computer.elementFrames.set(7, { x: 690, y: 210, width: 20, height: 40 });
		await expect(hover(computer, 41, observation, element)).rejects.toMatchObject({ delivery: "not_sent" });
		computer.elementFrames.set(7, { x: 150, y: 210, width: 80, height: 40 });
		const covered = Object.assign(computer, {
			elementHitAt: async () => ({ hit: "covered" as const, role: "AXSheet" }),
		});
		await expect(pinch(covered, 41, observation, { ...element, scale: 2 })).rejects.toMatchObject({
			code: "TARGET_COVERED",
			delivery: "not_sent",
		});
		expect(computer.effects).toEqual([]);
		expect(zooms).toEqual([]);
	});

	it("refuses a replaced observation and a conflicting window scope", async () => {
		const { computer, zooms } = fixture();
		computer.getInputObservation = () => ({ ...observation, generation: 2, windowId: 22 });
		await expect(hover(computer, 41, observation, point)).rejects.toMatchObject({ delivery: "not_sent" });
		computer.getInputObservation = () => observation;
		await expect(
			runInInputScope({ target: { pid: 41, windowId: 22 } }, () => pinch(computer, 41, observation, { scale: 2 })),
		).rejects.toMatchObject({ delivery: "not_sent" });
		expect(computer.effects).toEqual([]);
		expect(zooms).toEqual([]);
	});

	it("does not retry a partial delivery as a stale named control", async () => {
		const { computer, driver } = fixture();
		computer.pinch = async () => {
			throw new ToolFailure("not the observed control", {
				code: "INTERRUPTED",
				delivery: "sent",
				retry: "unsafe",
				hint: "Verify first.",
			});
		};
		const failure = await driver
			.dispatch({ type: "pinch", scale: 2, element_index: "7" }, 41, observation)
			.catch((error: unknown) => error);
		expect(failure).toMatchObject({ delivery: "sent", retry: "unsafe" });
		expect(String(failure)).not.toContain("not the observed control");
	});

	it("preserves the original stop signal and delivery fields through step dispatch", async () => {
		const { computer, driver } = fixture();
		const stopped = Object.assign(new InputInterrupted("cancelled"), { delivery: "sent", retry: "unsafe" });
		computer.pinch = async () => {
			throw stopped;
		};
		await expect(driver.dispatch({ type: "pinch", scale: 2 }, 41, observation)).rejects.toBe(stopped);
	});

	it("keeps repeated mapped gestures bound without claiming an app effect", async () => {
		const { computer, driver } = fixture();
		const inputs: unknown[] = [];
		computer.pinch = async (options) => {
			inputs.push({ target: currentInputScope()?.target, options });
		};
		for (const scale of [1.2, 0.8, 1.2]) {
			expect(await driver.dispatch({ type: "hover", element_index: "7" }, 41, observation)).toEqual({
				route: "synthetic_events",
				delivery: "background",
			});
			expect(await pinch(computer, 41, observation, { ...point, scale })).toEqual({
				route: "synthetic_events",
				delivery: "background",
			});
			expect(inputs.at(-1)).toMatchObject({
				target: { pid: 41, windowId: 21 },
				options: { scale, position: { x: 110, y: 220 } },
			});
		}
		expect(computer.effects).toHaveLength(3);
		expect(inputs).toHaveLength(3);
	});
});

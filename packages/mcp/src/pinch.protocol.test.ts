import { describe, expect, it } from "bun:test";
import type { ComputerInterface, InputObservation, PinchOptions } from "@opencua/core";
import { pinch, validatePinch } from "./mutation-actions.js";
import { pinchSchema } from "./tool-schemas.js";

const BASE_OBSERVATION: InputObservation = {
	generation: 1,
	pid: 42,
	bundleId: "com.apple.Preview",
	windowId: 100,
	windowBounds: { x: 100, y: 100, width: 800, height: 600 },
	screenshotViewport: {
		width: 800,
		height: 600,
		bounds: { x: 100, y: 100, width: 800, height: 600 },
	},
	observedElementIds: new Set([0, 1, 2]),
};

function stubComputer(overrides: Partial<ComputerInterface> = {}): ComputerInterface {
	const noop = async () => undefined;
	return {
		capabilities: {
			supportsScreenshot: true,
			supportsInput: true,
			supportsAccessibility: true,
			supportsClipboard: true,
		},
		delivery: "background",
		screenshot: async () => ({ data: Buffer.alloc(0), mimeType: "image/png", width: 800, height: 600 }),
		setTarget: () => undefined,
		move: noop,
		click: noop,
		rightClick: noop,
		middleClick: noop,
		doubleClick: noop,
		type: noop,
		key: noop,
		scroll: noop,
		drag: noop,
		getCursorPosition: async () => ({ x: 0, y: 0 }),
		getScreenSize: async () => ({ width: 1440, height: 900 }),
		getAppState: async () => {
			throw new Error("unused");
		},
		assertObservationCurrent: () => undefined,
		getScreenshotViewport: async () => undefined,
		listApps: async () => [],
		setValue: noop,
		selectText: async () => undefined,
		performAction: noop,
		pressAtPosition: async () => true,
		typeIntoFocused: async () => true,
		close: noop,
		...overrides,
	};
}

describe("pinch MCP action and schema", () => {
	it("#given valid and invalid pinch inputs #when parsed with pinchSchema #then valid scales pass and invalid scales/durations fail", () => {
		expect(pinchSchema.safeParse({ app: "Preview", observation_token: "tok", scale: 1.5 }).success).toBe(true);
		expect(
			pinchSchema.safeParse({
				app: "Preview",
				observation_token: "tok",
				scale: 0.5,
				x: 200,
				y: 200,
				duration_ms: 200,
			}).success,
		).toBe(true);
		expect(pinchSchema.safeParse({ app: "Preview", observation_token: "tok", scale: 0 }).success).toBe(false);
		expect(pinchSchema.safeParse({ app: "Preview", observation_token: "tok", scale: -0.5 }).success).toBe(false);
		expect(pinchSchema.safeParse({ app: "Preview", observation_token: "tok", scale: 12 }).success).toBe(false);
		expect(
			pinchSchema.safeParse({ app: "Preview", observation_token: "tok", scale: 1.5, duration_ms: -1 }).success,
		).toBe(false);
	});

	it("#given partial coordinates #when validatePinch runs #then refuses before sending", () => {
		expect(() => validatePinch({ scale: 1.5, x: 200, include_screenshot: false }, BASE_OBSERVATION)).toThrow(
			/both x and y/,
		);
		expect(() =>
			validatePinch({ scale: 1.5, x: 9999, y: 200, include_screenshot: false }, BASE_OBSERVATION),
		).toThrow();
	});

	it("#given a computer implementing pinch #when pinch action runs #then forwards mapped screen coordinates and scale", async () => {
		const calls: PinchOptions[] = [];
		const fakeComputer = stubComputer({
			pinch: async (opts: PinchOptions) => {
				calls.push(opts);
			},
			elementFrame: async () => ({ x: 300, y: 300, width: 100, height: 100 }),
		});

		const res = await pinch(fakeComputer, 42, BASE_OBSERVATION, {
			scale: 1.8,
			x: 400,
			y: 300,
			duration_ms: 150,
			include_screenshot: false,
		});
		expect(res).toEqual({ route: "synthetic_events", delivery: "background" });
		expect(calls).toEqual([{ scale: 1.8, position: { x: 500, y: 400 }, duration: 150 }]);

		const elRes = await pinch(fakeComputer, 42, BASE_OBSERVATION, {
			scale: 0.6,
			element_index: "1",
			include_screenshot: false,
		});
		expect(elRes).toEqual({ route: "synthetic_events", delivery: "background" });
		expect(calls[1]).toEqual({ scale: 0.6, position: { x: 350, y: 350 } });
	});

	it("#given a computer without pinch support #when pinch action runs #then throws UNSUPPORTED_OPERATION", async () => {
		const fakeComputer = stubComputer();
		await expect(
			pinch(fakeComputer, 42, BASE_OBSERVATION, { scale: 1.5, include_screenshot: false }),
		).rejects.toThrow(/not supported/);
	});
});

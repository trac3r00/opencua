import { describe, expect, it } from "bun:test";

import { type PointerTarget, createDeliberateSwitchDetector } from "./person-switch.js";

const FINDER = 5742;
const BRAVE = 5828;

function devices(): {
	readonly state: {
		now: number;
		buttonDown: boolean;
		switchKeyDown: boolean;
		pointer: { x: number; y: number };
		under: PointerTarget | undefined;
	};
	readonly detector: ReturnType<typeof createDeliberateSwitchDetector>;
} {
	const state: {
		now: number;
		buttonDown: boolean;
		switchKeyDown: boolean;
		pointer: { x: number; y: number };
		under: PointerTarget | undefined;
	} = { now: 10_000, buttonDown: false, switchKeyDown: false, pointer: { x: 900, y: 500 }, under: undefined };
	const detector = createDeliberateSwitchDetector(
		{
			mouseButtonDown: () => state.buttonDown,
			switchKeyDown: () => state.switchKeyDown,
			pointer: () => state.pointer,
			targetAt: () => state.under,
		},
		() => state.now,
	);
	return { state, detector };
}

describe("#given the person's devices sampled on every tick #when an app came forward #then what shows the person at it is named", () => {
	it("nothing: no button, no switch key, the pointer at rest over neither the Dock nor that app", () => {
		const { state, detector } = devices();
		state.under = { kind: "app", pid: BRAVE };
		state.now += 50;
		detector.sample();
		state.now += 50;

		expect(detector.signal(FINDER, state.now - 350)).toBeUndefined();
	});

	it.each([
		["a mouse button", "buttonDown", "mouse_button"],
		["a switch key", "switchKeyDown", "switch_key"],
	] as const)("%s seen down 200 ms before, up again since", (_what, held, signal) => {
		const { state, detector } = devices();
		state[held] = true;
		state.now += 50;
		detector.sample();
		state[held] = false;
		state.now += 200;

		expect(detector.signal(FINDER, state.now - 350)).toBe(signal);
	});

	it("a mouse button seen down longer ago than the caller asks about does not count", () => {
		const { state, detector } = devices();
		state.buttonDown = true;
		state.now += 50;
		detector.sample();
		state.buttonDown = false;
		state.now += 2_000;

		expect(detector.signal(FINDER, state.now - 350)).toBeUndefined();
	});

	it("a mouse button still down when the detector is made counts: it has not been released yet", () => {
		const state = { now: 10_000 };
		const detector = createDeliberateSwitchDetector(
			{
				mouseButtonDown: () => state.now === 10_000,
				switchKeyDown: () => false,
				pointer: () => ({ x: 0, y: 0 }),
				targetAt: () => undefined,
			},
			() => state.now,
		);
		state.now += 100;

		expect(detector.signal(FINDER)).toBe("mouse_button");
	});

	it("the pointer two points from where it rested has moved; a hand lying on the mouse has not", () => {
		const still = devices();
		still.state.now += 50;
		still.state.pointer = { x: 901, y: 500.5 };
		expect(still.detector.signal(FINDER, still.state.now - 350)).toBeUndefined();

		const moved = devices();
		moved.state.now += 50;
		moved.state.pointer = { x: 902, y: 500 };
		expect(moved.detector.signal(FINDER, moved.state.now - 350)).toBe("pointer_moved");
	});

	it("a pointer creeping a point per tick has moved once it is two points from where it rested", () => {
		const { state, detector } = devices();
		state.now += 50;
		state.pointer = { x: 901, y: 500 };
		detector.sample();
		state.now += 50;
		state.pointer = { x: 902, y: 500 };

		expect(detector.signal(FINDER, state.now - 350)).toBe("pointer_moved");
	});

	it("the pointer at rest on the Dock", () => {
		const { state, detector } = devices();
		state.under = { kind: "dock" };
		state.now += 5_000;

		expect(detector.signal(FINDER, state.now - 350)).toBe("pointer_on_dock");
	});

	it("the pointer at rest on a window of that app, and of no other", () => {
		const { state, detector } = devices();
		state.under = { kind: "app", pid: FINDER };
		state.now += 5_000;

		expect(detector.signal(FINDER, state.now - 350)).toBe("pointer_on_app");
		expect(detector.signal(BRAVE, state.now - 350)).toBeUndefined();
		expect(detector.signal(undefined, state.now - 350)).toBeUndefined();
	});
});

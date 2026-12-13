import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { vi } from "@opencua/test-support";
import type { PointerTarget } from "./person-switch.js";

const skyLightMock = vi.hoisted(() => {
	const previousPsn = Buffer.alloc(8, 1);
	const targetPsn = Buffer.alloc(8, 2);
	const otherPsn = Buffer.alloc(8, 3);
	const state: { front: Buffer | null } = { front: previousPsn };
	return {
		focusGuardFor: vi.fn(),
		frontProcessSerialNumber: vi.fn(() => state.front),
		otherPsn,
		previousPsn,
		processSerialNumbersMatch: (left: Buffer, right: Buffer) => left.equals(right),
		restoreFrontProcessNoWindows: vi.fn(() => true),
		state,
		targetPsn,
	};
});

vi.mock("./macos-ffi/event-flags.js", () => ({ readHidKeyDown: () => false }));
vi.mock("./macos-physical-intent.js", () => ({
	hidPhysicalInputProbe: {},
	secondsSinceKeyDown: () => 10,
	TYPING_PAUSE_SECONDS: 0.8,
}));
vi.mock("./macos-ffi/skylight.js", () => ({
	focusGuardFor: skyLightMock.focusGuardFor,
	frontProcessSerialNumber: skyLightMock.frontProcessSerialNumber,
	processSerialNumbersMatch: skyLightMock.processSerialNumbersMatch,
	restoreFrontProcessNoWindows: skyLightMock.restoreFrontProcessNoWindows,
	windowAtScreenPoint: () => undefined,
}));

const TARGET_PID = 4242;
const PERSON_PID = 5828;

/** A person's physical devices as they are at each read; nothing here has a clock that could run late. */
const person = (() => {
	const state: {
		buttonDown: boolean;
		switchKeyDown: boolean;
		pointer: { x: number; y: number };
		under: PointerTarget | undefined;
	} = { buttonDown: false, switchKeyDown: false, pointer: { x: 900, y: 500 }, under: undefined };
	return {
		probe: {
			mouseButtonDown: () => state.buttonDown,
			switchKeyDown: () => state.switchKeyDown,
			pointer: () => state.pointer,
			targetAt: () => state.under,
		},
		reset: () => {
			state.buttonDown = false;
			state.switchKeyDown = false;
			state.pointer = { x: 900, y: 500 };
			state.under = undefined;
		},
		state,
	};
})();

const guard = { previousPsn: skyLightMock.previousPsn, targetPsn: skyLightMock.targetPsn, targetPid: TARGET_PID };
const watching = { physicalInput: person.probe, nowMilliseconds: () => Date.now() };

describe("#given a background input that may make the target take the front", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.clearAllMocks();
		skyLightMock.state.front = skyLightMock.previousPsn;
		person.reset();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("#when the target takes the front #then the person's app is restored within one poll interval", async () => {
		// given
		const { watchForFocusSteal } = await import("./macos-focus-watch.js");
		watchForFocusSteal(guard, watching);
		await vi.advanceTimersByTimeAsync(120);
		expect(skyLightMock.restoreFrontProcessNoWindows).not.toHaveBeenCalled();

		// when
		skyLightMock.state.front = skyLightMock.targetPsn;
		await vi.advanceTimersByTimeAsync(10);

		// then
		expect(skyLightMock.restoreFrontProcessNoWindows).toHaveBeenCalledWith(guard);
	});

	it("#when the person switches to a third app #then the watcher stops and never restores", async () => {
		// given
		const { watchForFocusSteal } = await import("./macos-focus-watch.js");
		watchForFocusSteal(guard, watching);

		// when
		skyLightMock.state.front = skyLightMock.otherPsn;
		await vi.advanceTimersByTimeAsync(20);
		skyLightMock.state.front = skyLightMock.targetPsn;
		await vi.advanceTimersByTimeAsync(1000);

		// then
		expect(skyLightMock.restoreFrontProcessNoWindows).not.toHaveBeenCalled();
	});

	it("#when the polling window ends #then polling stops but the late check still restores a slow activation", async () => {
		// given
		const { watchForFocusSteal } = await import("./macos-focus-watch.js");
		watchForFocusSteal(guard, watching);
		await vi.advanceTimersByTimeAsync(400);
		const callsAfterWindow = skyLightMock.frontProcessSerialNumber.mock.calls.length;

		// when
		await vi.advanceTimersByTimeAsync(300);
		const callsWhileIdle = skyLightMock.frontProcessSerialNumber.mock.calls.length;
		skyLightMock.state.front = skyLightMock.targetPsn;
		await vi.advanceTimersByTimeAsync(200);

		// then
		expect(callsWhileIdle).toBe(callsAfterWindow);
		expect(skyLightMock.restoreFrontProcessNoWindows).toHaveBeenCalledTimes(1);
	});

	it("#when the person clicks into the target just before it takes the front #then it is not restored and the watcher stops", async () => {
		// given
		const { watchForFocusSteal } = await import("./macos-focus-watch.js");
		watchForFocusSteal(guard, watching);
		await vi.advanceTimersByTimeAsync(60);

		// when
		person.state.buttonDown = true;
		await vi.advanceTimersByTimeAsync(10);
		person.state.buttonDown = false;
		skyLightMock.state.front = skyLightMock.targetPsn;
		await vi.advanceTimersByTimeAsync(10);
		const callsWhenStopped = skyLightMock.frontProcessSerialNumber.mock.calls.length;
		skyLightMock.state.front = skyLightMock.previousPsn;
		await vi.advanceTimersByTimeAsync(20);
		skyLightMock.state.front = skyLightMock.targetPsn;
		await vi.advanceTimersByTimeAsync(1000);

		// then
		expect(skyLightMock.restoreFrontProcessNoWindows).not.toHaveBeenCalled();
		expect(skyLightMock.frontProcessSerialNumber.mock.calls.length).toBe(callsWhenStopped);
	});

	it("#when the person Command-Tabs to the target after the poll window #then it is not restored", async () => {
		// given
		const { watchForFocusSteal } = await import("./macos-focus-watch.js");
		watchForFocusSteal(guard, watching);
		await vi.advanceTimersByTimeAsync(400);

		// when
		person.state.switchKeyDown = true;
		await vi.advanceTimersByTimeAsync(100);
		person.state.switchKeyDown = false;
		skyLightMock.state.front = skyLightMock.targetPsn;
		await vi.advanceTimersByTimeAsync(1000);

		// then
		expect(skyLightMock.restoreFrontProcessNoWindows).not.toHaveBeenCalled();
	});

	it("#when the person pressed and released the mouse before the watch started #then the target taking the front is still restored", async () => {
		// given
		person.state.buttonDown = true;
		await vi.advanceTimersByTimeAsync(50);
		person.state.buttonDown = false;
		const { watchForFocusSteal } = await import("./macos-focus-watch.js");
		watchForFocusSteal(guard, watching);
		await vi.advanceTimersByTimeAsync(30);

		// when
		skyLightMock.state.front = skyLightMock.targetPsn;
		await vi.advanceTimersByTimeAsync(10);

		// then
		expect(skyLightMock.restoreFrontProcessNoWindows).toHaveBeenCalledWith(guard);
	});

	it("#when the person taps the target's Dock icon and no poll saw the press #then the pointer on the Dock keeps it in front", async () => {
		// given: bench now4-opencua-t2-r2, where the HID mouse-down clock still read 1.42 s at this point
		const { watchForFocusSteal } = await import("./macos-focus-watch.js");
		person.state.under = { kind: "dock" };
		watchForFocusSteal(guard, watching);
		await vi.advanceTimersByTimeAsync(200);

		// when
		skyLightMock.state.front = skyLightMock.targetPsn;
		await vi.advanceTimersByTimeAsync(1000);

		// then
		expect(skyLightMock.restoreFrontProcessNoWindows).not.toHaveBeenCalled();
	});

	it.each([
		["a window of the target", TARGET_PID, false],
		["a window of their own app", PERSON_PID, true],
	])(
		"#when the pointer rests on %s as the target takes the front #then restored is %p",
		async (_where, pid, restored) => {
			// given
			const { watchForFocusSteal } = await import("./macos-focus-watch.js");
			person.state.under = { kind: "app", pid };
			watchForFocusSteal(guard, watching);
			await vi.advanceTimersByTimeAsync(200);

			// when
			skyLightMock.state.front = skyLightMock.targetPsn;
			await vi.advanceTimersByTimeAsync(10);

			// then
			expect(skyLightMock.restoreFrontProcessNoWindows.mock.calls.length > 0).toBe(restored);
		},
	);

	it("#when the pointer moves as the target takes the front #then it is not restored", async () => {
		// given
		const { watchForFocusSteal } = await import("./macos-focus-watch.js");
		watchForFocusSteal(guard, watching);
		await vi.advanceTimersByTimeAsync(200);

		// when
		person.state.pointer = { x: 930, y: 520 };
		skyLightMock.state.front = skyLightMock.targetPsn;
		await vi.advanceTimersByTimeAsync(1000);

		// then
		expect(skyLightMock.restoreFrontProcessNoWindows).not.toHaveBeenCalled();
	});
});

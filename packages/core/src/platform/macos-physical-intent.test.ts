import { beforeEach, describe, expect, it, mock } from "bun:test";

const COMMAND = 0x00100000;
const CONTROL = 0x00040000;
const SHIFT = 0x00020000;
const RETURN = 36;
const KEYPAD_ENTER = 76;
const LETTER_A = 0;

const DOCK_WINDOW = { id: 28, ownerPid: 647, layer: 20 };
const FINDER_WINDOW = { id: 53897, ownerPid: 5742, layer: 0 };

const mac: {
	flags: number;
	keysDown: Set<number>;
	windowAtPoint: number | undefined;
	windows: readonly { readonly id: number; readonly ownerPid: number; readonly layer: number }[] | undefined;
} = { flags: 0, keysDown: new Set(), windowAtPoint: undefined, windows: [DOCK_WINDOW, FINDER_WINDOW] };

mock.module("./macos-ffi/event-flags.js", () => ({
	K_CG_EVENT_KEY_DOWN: 10,
	readHidKeyDown: (keyCode: number) => mac.keysDown.has(keyCode),
	readHidModifierFlags: () => mac.flags,
	readHidMouseButtonDown: () => false,
	readPointerLocation: () => ({ x: 384.125, y: 1409.355 }),
	readSecondsSinceHidEvent: () => Number.POSITIVE_INFINITY,
}));
mock.module("./macos-ffi/skylight.js", () => ({ windowAtScreenPoint: () => mac.windowAtPoint }));
mock.module("./macos-ffi/window-list.js", () => ({ listWindows: () => mac.windows }));

const { hidPhysicalInputProbe } = await import("./macos-physical-intent.js");

beforeEach(() => {
	mac.flags = 0;
	mac.keysDown = new Set();
	mac.windowAtPoint = undefined;
	mac.windows = [DOCK_WINDOW, FINDER_WINDOW];
});

describe("#given the physical keyboard #when a key is down #then only the keys a person switches apps with count", () => {
	it.each([
		["Command", COMMAND, [], true],
		["Control", CONTROL, [], true],
		["Return", 0, [RETURN], true],
		["the keypad's Enter", 0, [KEYPAD_ENTER], true],
		["Shift and a letter, as in typing", SHIFT, [LETTER_A], false],
		["nothing", 0, [], false],
	] as const)("%s", (_name, flags, keys, expected) => {
		mac.flags = flags;
		mac.keysDown = new Set(keys);

		expect(hidPhysicalInputProbe.switchKeyDown()).toBe(expected);
	});
});

describe("#given the window the WindowServer hands a click at a point to #when it is asked what lies there", () => {
	const point = { x: 384.125, y: 1409.355 };

	it("#when that window is at the Dock's level #then it is the Dock", () => {
		mac.windowAtPoint = DOCK_WINDOW.id;

		expect(hidPhysicalInputProbe.targetAt(point)).toEqual({ kind: "dock" });
	});

	it("#when it is an app's window #then it is that app", () => {
		mac.windowAtPoint = FINDER_WINDOW.id;

		expect(hidPhysicalInputProbe.targetAt(point)).toEqual({ kind: "app", pid: FINDER_WINDOW.ownerPid });
	});

	it("#when no window takes a click there, the window is not listed, or the listing fails #then nothing is named", () => {
		expect(hidPhysicalInputProbe.targetAt(point)).toBeUndefined();

		mac.windowAtPoint = 31700;
		expect(hidPhysicalInputProbe.targetAt(point)).toBeUndefined();

		mac.windowAtPoint = FINDER_WINDOW.id;
		mac.windows = undefined;
		expect(hidPhysicalInputProbe.targetAt(point)).toBeUndefined();
	});
});

import { describe, expect, it, mock } from "bun:test";
import {
	K_CG_EVENT_GESTURE_HID_TYPE,
	K_CG_EVENT_GESTURE_PHASE,
	K_CG_EVENT_GESTURE_ZOOM_VALUE,
	K_CG_GESTURE_TYPE_MAGNIFY,
	gesturePhaseCode,
} from "./coregraphics-types.js";

const intFields: Array<{ field: number; value: number }> = [];
const doubleFields: Array<{ field: number; value: number }> = [];
const locations: Array<{ x: number; y: number }> = [];
const flagsSet: number[] = [];
const postedPids: number[] = [];
let released = 0;
let hidPosted = 0;

const fakeEvent = { fake: "cg-gesture-event" };

mock.module("./window-list.js", () => ({ listWindows: () => [] }));
mock.module("./corefoundation.js", () => ({
	cfRelease: () => {
		released += 1;
	},
	cfRetain: (v: unknown) => v,
}));

mock.module("./coregraphics-bindings.js", () => ({
	createCursorEvent: () => fakeEvent,
	createGestureEvent: () => fakeEvent,
	createKeyboardEvent: () => fakeEvent,
	createMouseEvent: () => fakeEvent,
	createScrollEvent: () => fakeEvent,
	getLocation: () => ({ x: 0, y: 0 }),
	postToHidEventTap: () => {
		hidPosted += 1;
	},
	setDoubleValueField: (_ev: unknown, field: number, value: number) => {
		doubleFields.push({ field, value });
	},
	setEventType: () => undefined,
	setFlags: (_ev: unknown, flags: number) => {
		flagsSet.push(flags);
	},
	setIntegerValueField: (_ev: unknown, field: number, value: number) => {
		intFields.push({ field, value });
	},
	setLocation: (_ev: unknown, pos: { x: number; y: number }) => {
		locations.push(pos);
	},
	setUnicodeString: () => undefined,
	stampEvent: () => undefined,
	warpCursorPosition: () => undefined,
}));

mock.module("./skylight.js", () => ({
	postAuthenticatedSkyLightEventToPid: () => true,
	postBackgroundEventRecordToWindowOwner: () => true,
	postCoreGraphicsEventToWindowOwner: () => true,
	postSkyLightEventToPid: (pid: number) => {
		postedPids.push(pid);
		return true;
	},
	setSkyLightIntegerField: () => undefined,
	setSkyLightWindowLocation: () => undefined,
}));

const { postPinchEvent } = await import("./coregraphics.js");

describe("postPinchEvent", () => {
	it("#given a background target pid and window #when posting pinch phases #then stamps magnify fields, routes to targetPid, never posts to HID, and releases event", () => {
		intFields.length = 0;
		doubleFields.length = 0;
		locations.length = 0;
		flagsSet.length = 0;
		postedPids.length = 0;
		released = 0;
		hidPosted = 0;

		const targetWindow = {
			id: 77,
			pid: 4321,
			layer: 0,
			bounds: { x: 100, y: 200, width: 800, height: 600 },
		};

		postPinchEvent({
			magnification: 0.25,
			phase: "begin",
			position: { x: 400, y: 450 },
			targetPid: 4321,
			targetWindow,
			flags: 0x00100000,
		});
		postPinchEvent({
			magnification: 0.25,
			phase: "end",
			position: { x: 400, y: 450 },
			targetPid: 4321,
			targetWindow,
		});

		expect(hidPosted).toBe(0);
		expect(postedPids).toEqual([4321, 4321]);
		expect(released).toBe(2);
		expect(doubleFields).toEqual([
			{ field: K_CG_EVENT_GESTURE_ZOOM_VALUE, value: 0.25 },
			{ field: K_CG_EVENT_GESTURE_ZOOM_VALUE, value: 0.25 },
		]);
		expect(intFields).toContainEqual({ field: K_CG_EVENT_GESTURE_HID_TYPE, value: K_CG_GESTURE_TYPE_MAGNIFY });
		expect(intFields).toContainEqual({ field: K_CG_EVENT_GESTURE_PHASE, value: gesturePhaseCode("begin") });
		expect(intFields).toContainEqual({ field: K_CG_EVENT_GESTURE_PHASE, value: gesturePhaseCode("end") });
		expect(locations).toEqual([
			{ x: 400, y: 450 },
			{ x: 400, y: 450 },
		]);
		expect(flagsSet).toEqual([0x00100000]);
	});
});

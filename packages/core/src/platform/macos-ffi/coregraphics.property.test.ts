import { expect, it, mock } from "bun:test";
import { exhaustive, forAll, gen } from "@opencua/test-support";
import type { KeyboardEventOptions, MouseEventOptions } from "./coregraphics-types.js";

const state = {
	created: [] as object[],
	released: [] as object[],
	calls: [] as string[],
	keyEvents: [] as { event: object; keyDown: boolean }[],
	unicode: [] as { event: object; text: string }[],
	throwOn: "",
	auth: true,
	cg: true,
	owned: false,
	sent: false,
	surfaceKeys: [] as { pid: number; kind: string; keyCode: number; flags: number; text?: string }[],
};

function reset(): void {
	state.created.length = 0;
	state.released.length = 0;
	state.calls.length = 0;
	state.keyEvents.length = 0;
	state.unicode.length = 0;
	state.throwOn = "";
	state.auth = true;
	state.cg = true;
	state.owned = false;
	state.sent = false;
	state.surfaceKeys.length = 0;
}

function step(name: string): void {
	state.calls.push(name);
	if (state.throwOn === name) throw new Error(`injected ${name} failure`);
}

function make(): object {
	const event = { id: state.created.length };
	state.created.push(event);
	return event;
}

mock.module("./coregraphics-bindings.js", () => ({
	createCursorEvent: () => make(),
	createGestureEvent: () => make(),
	createKeyboardEvent: (_keyCode: number, keyDown: boolean) => {
		const event = make();
		state.keyEvents.push({ event, keyDown });
		return event;
	},
	createMouseEvent: () => make(),
	createScrollEvent: () => make(),
	getLocation: () => {
		step("getLocation");
		return { x: 0, y: 0 };
	},
	postToHidEventTap: () => step("postToHidEventTap"),
	setEventType: () => step("setEventType"),
	setDoubleValueField: () => step("setDoubleValueField"),
	setFlags: () => step("setFlags"),
	setIntegerValueField: () => step("setIntegerValueField"),
	setLocation: () => step("setLocation"),
	setUnicodeString: (event: object, text: string) => {
		step("setUnicodeString");
		state.unicode.push({ event, text });
	},
	stampEvent: () => step("stampEvent"),
	warpCursorPosition: () => undefined,
}));
mock.module("./window-list.js", () => ({ listWindows: () => [] }));
mock.module("./corefoundation.js", () => ({
	cfRelease: (event: object) => {
		state.released.push(event);
	},
}));
mock.module("./appkit.js", () => ({
	createNSEventBackedMouseEvent: () => make(),
}));
mock.module("./skylight.js", () => ({
	postAuthenticatedSkyLightEventToPid: () => {
		step("auth");
		return state.auth;
	},
	postCoreGraphicsEventToWindowOwner: () => {
		step("cg");
		return state.cg;
	},
	postBackgroundEventRecordToWindowOwner: () => {
		step("postBackgroundEventRecordToWindowOwner");
		return true;
	},
	postSkyLightEventToPid: () => step("postSkyLightEventToPid"),
	setSkyLightIntegerField: () => step("setSkyLightIntegerField"),
	setSkyLightWindowLocation: () => step("setSkyLightWindowLocation"),
}));
mock.module("../owned-surfaces.js", () => ({
	isOwnedSurfacePid: () => state.owned,
	nameSurfaceCursor: () => undefined,
	sendSurfaceKey: (pid: number, event: { kind: string; keyCode: number; flags: number; text?: string }) => {
		state.surfaceKeys.push({ pid, ...event });
		return state.sent;
	},
	sendSurfacePointer: () => {
		state.calls.push("sendSurfacePointer");
		return state.sent;
	},
	surfaceCursorFor: () => ({ tag: 1, name: "agent" }),
	surfaceCursorUserData: () => 1,
}));
mock.module("../../computer/cursor-scope.js", () => ({
	currentCursorIdentity: () => undefined,
	currentCursorOwner: () => undefined,
	currentCursorPurpose: () => undefined,
	inContextClick: () => false,
}));

const mod = await import("./coregraphics.js");

const windowA = { id: 7, bounds: { x: 10, y: 20, width: 300, height: 200 } };
const windowLayer21 = { id: 8, bounds: { x: 0, y: 0, width: 100, height: 100 }, layer: 21 };

const flagBits = [1 << 17, 1 << 18, 1 << 19, 1 << 20];
const flagsGen = gen.map(gen.int(0, 15), (mask) =>
	flagBits.reduce((acc, bit, i) => ((mask >> i) & 1 ? acc | bit : acc), 0),
);

it("#given a targeted keyboard event and any delivery outcomes #when postKeyboardEvent runs #then CG fires only if SkyLight failed and it throws only if both failed (fix ba780e5)", () => {
	const run = forAll(
		gen.record({
			keyCode: gen.int(0, 127),
			keyDown: gen.bool(),
			flags: flagsGen,
			text: gen.oneOf<string | undefined>(gen.constant(undefined), gen.string({ max: 3 })),
			pid: gen.int(1, 99999),
			id: gen.int(1, 1000000),
			bx: gen.float(-1e6, 1e6),
			by: gen.float(-1e6, 1e6),
			auth: gen.bool(),
			cg: gen.bool(),
		}),
		(v) => {
			reset();
			state.auth = v.auth;
			state.cg = v.cg;
			const options: KeyboardEventOptions = {
				keyCode: v.keyCode,
				keyDown: v.keyDown,
				flags: v.flags,
				text: v.text,
				targetPid: v.pid,
				targetWindow: { id: v.id, bounds: { x: v.bx, y: v.by, width: 10, height: 10 } },
			};
			let threw = false;
			try {
				mod.postKeyboardEvent(options);
			} catch {
				threw = true;
			}
			expect(state.calls.includes("cg")).toBe(!v.auth);
			expect(threw).toBe(!v.auth && !v.cg);
		},
	);
	expect(run.cases).toBe(200);
});

it("#given an owned surface with its socket #when keys and text are posted to it #then they go to the socket whole and no event is posted to the process (issue #71)", () => {
	reset();
	state.owned = true;
	state.sent = true;

	mod.postKeyboardEvent({
		keyCode: 36,
		keyDown: true,
		flags: 0,
		text: undefined,
		targetPid: 4242,
		targetWindow: windowA,
	});
	mod.postKeyboardEvent({
		keyCode: 56,
		keyDown: true,
		flags: 1 << 17,
		text: undefined,
		targetPid: 4242,
		targetWindow: windowA,
		flagsChanged: true,
	});
	mod.postUnicodeText("한", 4242, windowA);

	expect(state.surfaceKeys).toEqual([
		{ pid: 4242, kind: "down", keyCode: 36, flags: 0 },
		{ pid: 4242, kind: "flags", keyCode: 56, flags: 1 << 17 },
		{ pid: 4242, kind: "down", keyCode: 0, flags: 0, text: "한" },
		{ pid: 4242, kind: "up", keyCode: 0, flags: 0 },
	]);
	expect(state.created).toEqual([]);
	expect(state.calls).toEqual([]);
});

it("#given an owned surface that has no socket, or an app that is no surface #when a key is posted #then it is posted to the process as before", () => {
	for (const owned of [true, false]) {
		reset();
		state.owned = owned;
		state.sent = false;

		mod.postKeyboardEvent({
			keyCode: 36,
			keyDown: true,
			flags: 0,
			text: undefined,
			targetPid: 4242,
			targetWindow: windowA,
		});

		expect(state.calls).toContain("auth");
		expect(state.surfaceKeys.length).toBe(owned ? 1 : 0);
	}
});

it("#given any unicode text #when postUnicodeText runs #then each code point is one keyDown with that text and one keyUp without text (fix 9ad7ca3)", () => {
	const run = forAll(
		gen.record({
			text: gen.string({ chars: "abcXYZ019 \n\té한😀\u0301👨‍👩‍👧🇫🇷" }),
			targeted: gen.bool(),
			pid: gen.int(1, 99999),
		}),
		(v) => {
			reset();
			if (v.targeted) mod.postUnicodeText(v.text, v.pid, windowA);
			else mod.postUnicodeText(v.text, undefined);
			const points = Array.from(v.text);
			expect(state.keyEvents.length).toBe(points.length * 2);
			const textOf = (event: object): string | undefined => state.unicode.find((u) => u.event === event)?.text;
			let joined = "";
			points.forEach((point, i) => {
				const down = state.keyEvents[2 * i];
				const up = state.keyEvents[2 * i + 1];
				expect(down?.keyDown).toBe(true);
				expect(up?.keyDown).toBe(false);
				expect(down === undefined ? undefined : textOf(down.event)).toBe(point);
				expect(up === undefined ? "missing" : textOf(up.event)).toBeUndefined();
			});
			for (const u of state.unicode) joined += u.text;
			expect(joined).toBe(v.text);
		},
	);
	expect(run.cases).toBe(200);
});

const operations = [
	"mouse-untargeted",
	"mouse-targeted",
	"mouse-layer21",
	"key-untargeted",
	"key-targeted",
	"key-nowindow",
	"scroll-untargeted",
	"scroll-targeted",
	"cursor",
] as const;
const throwers = [
	"",
	"setLocation",
	"stampEvent",
	"setIntegerValueField",
	"setFlags",
	"setEventType",
	"setUnicodeString",
	"postToHidEventTap",
	"postSkyLightEventToPid",
	"postBackgroundEventRecordToWindowOwner",
	"auth",
	"setSkyLightWindowLocation",
	"getLocation",
] as const;

function runOperation(op: (typeof operations)[number]): void {
	switch (op) {
		case "mouse-untargeted":
			mod.postMouseEvent({
				kind: "down",
				position: { x: 1, y: 2 },
				button: "right",
				clickState: 1,
				targetPid: undefined,
				flags: 1 << 17,
			});
			return;
		case "mouse-targeted":
			mod.postMouseEvent({
				kind: "down",
				position: { x: 1, y: 2 },
				button: "right",
				clickState: 1,
				targetPid: 42,
				targetWindow: windowA,
			});
			return;
		case "mouse-layer21":
			mod.postMouseEvent({
				kind: "down",
				position: { x: 1, y: 2 },
				button: "right",
				clickState: 1,
				targetPid: 42,
				targetWindow: windowLayer21,
			});
			return;
		case "key-untargeted":
			mod.postKeyboardEvent({
				keyCode: 1,
				keyDown: true,
				flags: 0,
				text: "x",
				targetPid: undefined,
				flagsChanged: true,
			});
			return;
		case "key-targeted":
			mod.postKeyboardEvent({
				keyCode: 1,
				keyDown: true,
				flags: 0,
				text: "x",
				targetPid: 42,
				targetWindow: windowA,
				flagsChanged: true,
			});
			return;
		case "key-nowindow":
			mod.postKeyboardEvent({ keyCode: 1, keyDown: true, flags: 0, text: "x", targetPid: 42 });
			return;
		case "scroll-untargeted":
			mod.postScrollEvent({ deltaX: 1, deltaY: 2, flags: 1, position: { x: 3, y: 4 }, targetPid: undefined });
			return;
		case "scroll-targeted":
			mod.postScrollEvent({
				deltaX: 1,
				deltaY: 2,
				flags: 1,
				position: { x: 3, y: 4 },
				targetPid: 42,
				targetWindow: windowA,
			});
			return;
		case "cursor":
			mod.getCurrentCursorPosition();
			return;
	}
}

it.failing(
	"#given every event-creating entry point and each binding failing in turn #when the call runs #then every created event is released exactly once (invariant inv-657)",
	() => {
		const run = exhaustive([operations, throwers], (op, thrower) => {
			reset();
			state.throwOn = thrower;
			try {
				runOperation(op);
			} catch {
				state.calls.push("caught");
			}
			expect(state.released.length).toBe(state.created.length);
			for (const event of state.created) {
				expect(state.released.filter((r) => r === event).length).toBe(1);
			}
		});
		expect(run.cases).toBe(operations.length * throwers.length);
	},
);

const buttons: readonly MouseEventOptions["button"][] = ["left", "right"];
const kinds: readonly MouseEventOptions["kind"][] = ["down", "move"];

it("#given mouse events with owned or foreign pids and any socket outcome #when postMouseEvent runs #then the event goes through the socket or the CGEvent path but never both (invariant inv-662)", () => {
	const run = forAll(
		gen.record({
			owned: gen.bool(),
			sent: gen.bool(),
			button: gen.pick(buttons),
			kind: gen.pick(kinds),
			flags: gen.pick<number | undefined>([undefined, 0, 1 << 20]),
			targeted: gen.bool(0.8),
		}),
		(v) => {
			reset();
			state.owned = v.owned;
			state.sent = v.sent;
			const options: MouseEventOptions = {
				kind: v.kind,
				position: { x: 50, y: 60 },
				button: v.button,
				clickState: 1,
				targetPid: v.targeted ? 42 : undefined,
				targetWindow: windowA,
				...(v.flags === undefined ? {} : { flags: v.flags }),
			};
			mod.postMouseEvent(options);
			const viaSurface = state.calls.includes("sendSurfacePointer") && v.sent;
			expect(state.created.length === 0).toBe(viaSurface);
		},
	);
	expect(run.cases).toBe(200);
});

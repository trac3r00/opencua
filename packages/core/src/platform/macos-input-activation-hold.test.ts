import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { vi } from "@opencua/test-support";

const WINDOW = { id: 99, bounds: { x: 10, y: 20, width: 300, height: 200 } };
const MAIN_DISPLAY = { x: 0, y: 0, width: 1920, height: 1080 };
const EVENT_LATENCY_MILLISECONDS = 300;

const log = vi.hoisted(() => ({
	events: [] as string[],
	latency: 0,
	failOn: undefined as string | undefined,
}));

/** Every posted event is logged and advances fake time by the current latency, as a slow app would. */
function posted(event: string): void {
	log.events.push(event);
	if (log.failOn === event) {
		throw new Error("post failed");
	}
	if (log.latency > 0) {
		vi.advanceTimersByTime(log.latency);
	}
}

const skyLightMock = vi.hoisted(() => ({
	personPsn: Buffer.alloc(8, 1),
	targetPsn: Buffer.alloc(8, 2),
}));

vi.mock("get-windows", () => ({
	openWindows: () => Promise.resolve([{ id: WINDOW.id, owner: { processId: 1234 }, bounds: WINDOW.bounds }]),
}));
vi.mock("node:timers/promises", () => ({ setTimeout: () => Promise.resolve() }));
vi.mock("./macos-ffi/lock-screen.js", () => ({ isScreenLocked: () => false }));
vi.mock("./macos-ffi/skylight.js", () => ({
	focusGuardFor: () => ({ previousPsn: skyLightMock.personPsn, targetPsn: skyLightMock.targetPsn }),
	frontProcessSerialNumber: () => skyLightMock.personPsn,
	setProcessAppActive: (_psn: Buffer, windowId: number, active: boolean) => {
		log.events.push(`active:${String(active)}:${windowId}`);
		return true;
	},
}));
vi.mock("./macos-ffi/coregraphics.js", () => ({
	K_CG_EVENT_FLAG_MASK_ALTERNATE: 0x00080000,
	K_CG_EVENT_FLAG_MASK_COMMAND: 0x00100000,
	K_CG_EVENT_FLAG_MASK_CONTROL: 0x00040000,
	K_CG_EVENT_FLAG_MASK_SHIFT: 0x00020000,
	getCurrentCursorPosition: () => ({ x: 1, y: 2 }),
	postKeyboardEvent: (call: { readonly keyCode: number; readonly keyDown: boolean }) => {
		posted(`key:${String(call.keyCode)}:${call.keyDown ? "down" : "up"}`);
	},
	postMouseEvent: (call: { readonly kind: string; readonly position: { readonly x: number } }) => {
		posted(`mouse:${call.kind}:${String(call.position.x)}`);
	},
	postScrollEvent: () => undefined,
	postUnicodeText: (text: string) => {
		posted(`text:${text}`);
	},
	warpCursorPosition: () => undefined,
}));

const input = await import("./macos-input.js");
const { setOpenWindowsSourceForTesting } = await import("./macos-open-windows.js");
setOpenWindowsSourceForTesting(() => undefined);

const ACTIVE = `active:true:${String(WINDOW.id)}`;
const RELEASED = `active:false:${String(WINDOW.id)}`;
const PANEL_SERVICE_PID = 4321;
const savedEnvironment = {
	delay: process.env["OPENCUA_TYPE_CHARACTER_DELAY_MS"],
	rhythm: process.env["OPENCUA_TYPE_RHYTHM"],
};

function backgroundController(
	locked = false,
	sleep = { acquire: vi.fn(), release: vi.fn() },
	delivery: "background" | "attended" = "background",
) {
	return new input.MacOSInputController(
		1234,
		{ set: vi.fn(), highlight: vi.fn(), setMode: vi.fn(), hide: vi.fn(), close: vi.fn() },
		() => locked,
		sleep,
		delivery,
		true,
	);
}

/** A window command whose body stays inside until `finish` is called, as a long invoke_menu does. */
async function parkedWindowCommand(controller: ReturnType<typeof backgroundController>) {
	let finish = (): void => undefined;
	const held = new Promise<void>((resolve) => {
		finish = resolve;
	});
	let entered = (): void => undefined;
	const inside = new Promise<void>((resolve) => {
		entered = resolve;
	});
	const command = controller.withWindowCommand(
		1234,
		WINDOW,
		() => true,
		async () => {
			entered();
			await held;
		},
	);
	await inside;
	return { command, finish };
}

beforeEach(() => {
	log.events.length = 0;
	log.latency = 0;
	log.failOn = undefined;
	process.env["OPENCUA_TYPE_CHARACTER_DELAY_MS"] = "0";
	// Activation holding is under test here, not the typing rhythm: keystrokes go back to back.
	process.env["OPENCUA_TYPE_RHYTHM"] = "constant";
	input.setOnscreenWindowIdsSourceForTesting(() => [WINDOW.id]);
	input.setScreenLayoutSourceForTesting(() => ({ displays: [MAIN_DISPLAY], windows: [WINDOW.bounds] }));
	input.setFocusStealWatcherForTesting(() => undefined);
	input.setKeyboardPidResolverForTesting((pid) => pid);
	input.setKeyboardWindowFocuserForTesting(async () => undefined);
	vi.useFakeTimers();
});

afterEach(() => {
	vi.useRealTimers();
	for (const [name, value] of [
		["OPENCUA_TYPE_CHARACTER_DELAY_MS", savedEnvironment.delay],
		["OPENCUA_TYPE_RHYTHM", savedEnvironment.rhythm],
	] as const) {
		if (value === undefined) {
			Reflect.deleteProperty(process.env, name);
		} else {
			process.env[name] = value;
		}
	}
});

describe("#given a task driving a background app #when the agent thinks between calls #then the app is told it is active only while each call's input goes out", () => {
	it("#when calls come with gaps between them #then each call tells the app it is active and tells it otherwise when it ends", async () => {
		const controller = backgroundController();
		try {
			await controller.click({ x: 50, y: 70 });
			vi.advanceTimersByTime(15_000);
			controller.touchTask();
			await controller.click({ x: 60, y: 80 });

			expect(log.events.filter((event) => event.startsWith("active:"))).toEqual([
				ACTIVE,
				RELEASED,
				ACTIVE,
				RELEASED,
			]);
			expect(controller.holdsActivation(1234)).toBe(false);
		} finally {
			controller.close();
		}
	});

	it("#when the task ends #then nothing is left to release, and idle sleep is allowed again", async () => {
		const sleep = { acquire: vi.fn(), release: vi.fn() };
		const controller = backgroundController(false, sleep);
		try {
			await controller.click({ x: 50, y: 70 });
			expect(sleep.acquire).toHaveBeenCalled();
			expect(sleep.release).not.toHaveBeenCalled();

			controller.endTask();

			expect(log.events.filter((event) => event === RELEASED)).toEqual([RELEASED]);
			expect(sleep.release).toHaveBeenCalledTimes(1);
		} finally {
			controller.close();
		}
	});

	it("#when no call comes for a whole hold #then the task ends by itself and idle sleep is allowed again", async () => {
		const sleep = { acquire: vi.fn(), release: vi.fn() };
		const controller = backgroundController(false, sleep);
		try {
			await controller.click({ x: 50, y: 70 });
			vi.advanceTimersByTime(input.BACKGROUND_ACTIVATION_IDLE_MILLISECONDS);
			expect(sleep.release).toHaveBeenCalledTimes(1);
			expect(log.events.at(-1)).toBe(RELEASED);
		} finally {
			controller.close();
		}
	});
});

describe("#given the border and cursor a task draws on the window it drives #when the agent stops calling #then they go after the mark hold, long before the task's hold", () => {
	function markedController(sleep = { acquire: vi.fn(), release: vi.fn() }) {
		const overlay = {
			set: vi.fn(),
			highlight: vi.fn(),
			setMode: vi.fn(),
			frame: vi.fn(),
			hide: vi.fn(),
			close: vi.fn(),
		};
		const controller = new input.MacOSInputController(1234, overlay, () => false, sleep, "background", true);
		return { controller, overlay, sleep };
	}

	it("#when no call follows for the mark hold #then the window's marks are hidden while the display stays held", async () => {
		const { controller, overlay, sleep } = markedController();
		try {
			await controller.click({ x: 50, y: 70 });
			expect(overlay.frame).toHaveBeenCalled();
			expect(input.MARK_IDLE_MILLISECONDS).toBeLessThan(input.BACKGROUND_ACTIVATION_IDLE_MILLISECONDS);

			vi.advanceTimersByTime(input.MARK_IDLE_MILLISECONDS - 1);
			expect(overlay.hide).not.toHaveBeenCalled();
			vi.advanceTimersByTime(1);

			expect(overlay.hide).toHaveBeenCalledWith(1234);
			expect(controller.holdsMark(1234)).toBe(false);
			expect(sleep.release).not.toHaveBeenCalled();
		} finally {
			controller.close();
		}
	});

	it("#when calls keep coming inside the mark hold #then the marks stay up, with no blink between calls", async () => {
		const { controller, overlay } = markedController();
		try {
			await controller.click({ x: 50, y: 70 });
			vi.advanceTimersByTime(input.MARK_IDLE_MILLISECONDS - 1_000);
			await controller.click({ x: 60, y: 80 });
			vi.advanceTimersByTime(input.MARK_IDLE_MILLISECONDS - 1_000);

			expect(overlay.hide).not.toHaveBeenCalled();
			expect(controller.holdsMark(1234)).toBe(true);
		} finally {
			controller.close();
		}
	});

	it("#when the agent only observes between actions #then each observation keeps the marks up", async () => {
		const { controller, overlay } = markedController();
		try {
			await controller.click({ x: 50, y: 70 });
			vi.advanceTimersByTime(input.MARK_IDLE_MILLISECONDS - 1_000);
			controller.touchTask();
			vi.advanceTimersByTime(input.MARK_IDLE_MILLISECONDS - 1_000);

			expect(overlay.hide).not.toHaveBeenCalled();
			vi.advanceTimersByTime(1_000);
			expect(overlay.hide).toHaveBeenCalledWith(1234);
		} finally {
			controller.close();
		}
	});

	it("#when the next call comes after the marks went #then the window is marked again", async () => {
		const { controller, overlay } = markedController();
		try {
			await controller.click({ x: 50, y: 70 });
			vi.advanceTimersByTime(input.MARK_IDLE_MILLISECONDS);
			const framedBefore = overlay.frame.mock.calls.length;

			await controller.click({ x: 60, y: 80 });

			expect(overlay.frame.mock.calls.length).toBeGreaterThan(framedBefore);
			expect(controller.holdsMark(1234)).toBe(true);
		} finally {
			controller.close();
		}
	});
});

describe("#given the session locked", () => {
	it("#when background input would go to the target app #then it is refused: macOS drops it behind the lock screen", async () => {
		const controller = backgroundController(true);
		try {
			await expect(controller.click({ x: 50, y: 70 })).rejects.toThrow("locked");
			expect(log.events.filter((event) => event.startsWith("mouse:"))).toEqual([]);
		} finally {
			controller.close();
		}
	});

	it("#when attended input would go through the HID tap #then it is refused: the lock screen would receive it", async () => {
		const controller = backgroundController(true, { acquire: vi.fn(), release: vi.fn() }, "attended");
		try {
			await expect(controller.click({ x: 50, y: 70 })).rejects.toThrow("locked");
			expect(log.events.filter((event) => event.startsWith("mouse:"))).toEqual([]);
		} finally {
			controller.close();
		}
	});
});

describe("#given a background app the controller tells it is active", () => {
	it("#when one type_text outlasts the task's hold #then the app stays active until its last character and is released right after it", async () => {
		const controller = backgroundController();
		try {
			log.latency = EVENT_LATENCY_MILLISECONDS;

			await controller.typeText("abcdefghijkl");
			log.latency = 0;

			expect(log.events).toEqual([ACTIVE, ..."abcdefghijkl".split("").map((c) => `text:${c}`), RELEASED]);
		} finally {
			controller.close();
		}
	});

	it("#when a short call on the same app ends while a window command is still running #then the app stays active until both have finished", async () => {
		const controller = backgroundController();
		try {
			const { command, finish } = await parkedWindowCommand(controller);

			await controller.pressKey("Return");
			vi.advanceTimersByTime(input.BACKGROUND_ACTIVATION_IDLE_MILLISECONDS * 2);
			expect(log.events).not.toContain(RELEASED);

			finish();
			await command;
			expect(log.events.filter((event) => event === RELEASED)).toEqual([RELEASED]);
			expect(log.events.at(-1)).toBe(RELEASED);
		} finally {
			controller.close();
		}
	});

	it("#when an overlapping call fails part-way #then its hold is dropped: the other call keeps the app active and the app is released when that one ends", async () => {
		const controller = backgroundController();
		try {
			const { command, finish } = await parkedWindowCommand(controller);
			log.failOn = "text:c";

			await expect(controller.typeText("abcdef")).rejects.toThrow("post failed");
			vi.advanceTimersByTime(input.BACKGROUND_ACTIVATION_IDLE_MILLISECONDS * 2);
			expect(log.events).not.toContain(RELEASED);

			finish();
			await command;
			expect(log.events.at(-1)).toBe(RELEASED);
		} finally {
			controller.close();
		}
	});
});

describe("#given an app behind the person's #when background input needs it told active #then it is told so only while that input goes out", () => {
	it("#when a key is pressed #then the app is told active before the key and inactive right after it, with no idle wait", async () => {
		const controller = backgroundController();
		try {
			await controller.pressKey("Return");

			expect(log.events).toEqual([ACTIVE, "key:36:down", "key:36:up", RELEASED]);
			expect(controller.holdsActivation(1234)).toBe(false);
		} finally {
			controller.close();
		}
	});

	it("#when a click is posted #then the app is told inactive as soon as the click is out", async () => {
		const controller = backgroundController();
		try {
			await controller.click({ x: 50, y: 70 });

			expect(log.events.filter((event) => event.startsWith("active:"))).toEqual([ACTIVE, RELEASED]);
			expect(log.events.at(0)).toBe(ACTIVE);
			expect(log.events.at(-1)).toBe(RELEASED);
		} finally {
			controller.close();
		}
	});

	it("#when a window command is pressed (File > Save…) #then the app is told inactive right after the press, before anything else runs, and no primer click is posted", async () => {
		const controller = backgroundController();
		try {
			await controller.withWindowCommand(
				1234,
				WINDOW,
				() => true,
				async () => {
					log.events.push("press");
				},
			);
			log.events.push("after");

			expect(log.events).toEqual([ACTIVE, "press", RELEASED, "after"]);
			expect(controller.holdsActivation(1234)).toBe(false);
		} finally {
			controller.close();
		}
	});

	it("#when a window command fails #then the app is still told inactive", async () => {
		const controller = backgroundController();
		try {
			await expect(
				controller.withWindowCommand(
					1234,
					WINDOW,
					() => true,
					async () => {
						throw new Error("press failed");
					},
				),
			).rejects.toThrow("press failed");

			expect(log.events).toEqual([ACTIVE, RELEASED]);
		} finally {
			controller.close();
		}
	});

	it("#when a keyboard target is aimed at for work that posts no key #then the app is told inactive when that work ends", async () => {
		const controller = backgroundController();
		try {
			await controller.withKeyboardTarget(async () => {
				log.events.push("work");
			}, "⌘A");

			expect(log.events).toEqual([ACTIVE, "work", RELEASED]);
		} finally {
			controller.close();
		}
	});

	it("#when an accessibility press runs as an input call #then the app is told nothing", async () => {
		const controller = backgroundController();
		try {
			await controller.inInputCall(1234, async () => {
				log.events.push("press");
			});

			expect(log.events).toEqual(["press"]);
		} finally {
			controller.close();
		}
	});
});

describe("#given a menu the session opened through accessibility, which exists only while its app is active", () => {
	it("#when the command that opened it ends #then the app stays told active, and the next call on the app ends that", async () => {
		const controller = backgroundController();
		try {
			await controller.withWindowCommand(
				1234,
				WINDOW,
				() => true,
				async () => {
					log.events.push("menu-shown");
				},
				"menu",
			);
			expect(log.events).toEqual([ACTIVE, "menu-shown"]);
			expect(controller.holdsActivation(1234)).toBe(true);

			await controller.inInputCall(1234, async () => {
				log.events.push("pick");
			});

			expect(log.events).toEqual([ACTIVE, "menu-shown", "pick", RELEASED]);
			expect(controller.holdsActivation(1234)).toBe(false);
		} finally {
			controller.close();
		}
	});

	it("#when no call follows #then the app is released once the task's hold runs out", async () => {
		const controller = backgroundController();
		try {
			await controller.withWindowCommand(
				1234,
				WINDOW,
				() => true,
				async () => undefined,
				"menu",
			);
			vi.advanceTimersByTime(input.BACKGROUND_ACTIVATION_IDLE_MILLISECONDS - 1);
			expect(log.events).not.toContain(RELEASED);
			vi.advanceTimersByTime(1);
			expect(log.events.at(-1)).toBe(RELEASED);
		} finally {
			controller.close();
		}
	});
});

describe("#given a window command whose inline name editor opens a moment after it runs (Finder's File > Rename, New Folder)", () => {
	afterEach(() => {
		input.setNameEditorOpenSourceForTesting(undefined);
	});

	it("#when the command returns before the editor is open #then the app stays told active for it", async () => {
		const controller = backgroundController();
		try {
			input.setNameEditorOpenSourceForTesting(() => false);

			await controller.withWindowCommand(
				1234,
				WINDOW,
				() => true,
				async () => undefined,
				"editor",
			);

			expect(controller.holdsActivation(1234)).toBe(true);
			expect(log.events).not.toContain(RELEASED);
		} finally {
			controller.close();
		}
	});

	it("#when the next call types the name into the open editor #then the app stays told active, and the call that closes the editor releases it", async () => {
		const controller = backgroundController();
		try {
			let editorOpen = false;
			input.setNameEditorOpenSourceForTesting(() => editorOpen);
			await controller.withWindowCommand(
				1234,
				WINDOW,
				() => true,
				async () => undefined,
				"editor",
			);
			editorOpen = true;

			await controller.typeText("Notes");
			expect(controller.holdsActivation(1234)).toBe(true);

			editorOpen = false;
			await controller.pressKey("Return");
			expect(controller.holdsActivation(1234)).toBe(false);
			expect(log.events.at(-1)).toBe(RELEASED);
		} finally {
			controller.close();
		}
	});
});

describe("#given keys that go to a Save or Open panel, whose service process takes them (Go to Folder, Return)", () => {
	it("#when the app is still told active from a menu the session opened #then it is told inactive before the keys and never told active for them", async () => {
		const controller = backgroundController();
		try {
			await controller.withWindowCommand(
				1234,
				WINDOW,
				() => true,
				async () => undefined,
				"menu",
			);
			log.events.length = 0;
			input.setKeyboardPidResolverForTesting(() => PANEL_SERVICE_PID);

			await controller.pressKey("g", { modifiers: ["cmd", "shift"] });

			expect(log.events.filter((event) => !event.startsWith("key:5"))).toEqual([RELEASED]);
			expect(log.events.at(0)).toBe(RELEASED);
			expect(controller.holdsActivation(1234)).toBe(false);
		} finally {
			controller.close();
		}
	});

	it("#when the app is not told active #then the keys tell it nothing", async () => {
		const controller = backgroundController();
		try {
			input.setKeyboardPidResolverForTesting(() => PANEL_SERVICE_PID);

			await controller.typeText("\n");

			expect(log.events).toEqual(["text:\n"]);
		} finally {
			controller.close();
		}
	});
});

describe("#given an app told active for a menu #when an action that closes its window needs no active app", () => {
	it("#when the activation is released for it #then the app is told inactive at once", async () => {
		const controller = backgroundController();
		try {
			await controller.withWindowCommand(
				1234,
				WINDOW,
				() => true,
				async () => undefined,
				"menu",
			);
			log.events.length = 0;

			controller.releaseActivationOf(1234);

			expect(log.events).toEqual([RELEASED]);
			expect(controller.holdsActivation(1234)).toBe(false);
		} finally {
			controller.close();
		}
	});
});

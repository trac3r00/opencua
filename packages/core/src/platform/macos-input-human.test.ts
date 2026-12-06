import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { vi } from "@opencua/test-support";

const WINDOW = { id: 99, bounds: { x: 10, y: 20, width: 300, height: 200 } };
const MAIN_DISPLAY = { x: 0, y: 0, width: 1920, height: 1080 };

const log = vi.hoisted(() => ({ events: [] as string[], latency: 0, failOn: undefined as string | undefined }));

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

/** An overlay whose glide is logged in the same stream as posted events, so order is observable. */
function overlay() {
	return {
		set: vi.fn((point: { x: number; y: number }) => log.events.push(`set:${point.x},${point.y}`)),
		glide: vi.fn(async (point: { x: number; y: number }) => {
			log.events.push(`glide:${point.x},${point.y}`);
		}),
		highlight: vi.fn(),
		frame: vi.fn((rect: { x: number; y: number; width: number; height: number }, pid: number, windowId?: number) =>
			log.events.push(`frame:${pid}:${rect.x},${rect.y},${rect.width},${rect.height}:${String(windowId)}`),
		),
		setMode: vi.fn((mode: string) => log.events.push(`mode:${mode}`)),
		setKeyboardMode: vi.fn((intent: string) => log.events.push(`keyboard:${intent}`)),
		hide: vi.fn(),
		close: vi.fn(),
	};
}

function controllerWith(drawn: ReturnType<typeof overlay>) {
	return new input.MacOSInputController(
		1234,
		drawn,
		() => false,
		{ acquire: vi.fn(), release: vi.fn() },
		"background",
		true,
	);
}

beforeEach(() => {
	log.events.length = 0;
	process.env["OPENCUA_TYPE_CHARACTER_DELAY_MS"] = "0";
	process.env["OPENCUA_TYPE_RHYTHM"] = "constant";
	input.setOnscreenWindowIdsSourceForTesting(() => [WINDOW.id]);
	input.setScreenLayoutSourceForTesting(() => ({ displays: [MAIN_DISPLAY], windows: [WINDOW.bounds] }));
	input.setFocusStealWatcherForTesting(() => undefined);
	input.setKeyboardPidResolverForTesting((pid) => pid);
	input.setKeyboardWindowFocuserForTesting(async () => undefined);
	input.setCaretFrameSourceForTesting(() => ({ x: 120, y: 80, width: 1, height: 16 }));
});

afterEach(() => {
	input.setCaretFrameSourceForTesting(undefined);
	input.setFocusedFrameSourceForTesting(undefined);
	Reflect.deleteProperty(process.env, "OPENCUA_TYPE_CHARACTER_DELAY_MS");
	Reflect.deleteProperty(process.env, "OPENCUA_TYPE_RHYTHM");
});

describe("#given background delivery with the drawn cursor #when the agent acts #then the cursor arrives first, as a hand does", () => {
	it("#when clicking #then the glide to the point finishes before the button goes down", async () => {
		const drawn = overlay();
		const controller = controllerWith(drawn);
		await controller.click({ x: 50, y: 70 });

		const glide = log.events.indexOf("glide:50,70");
		// The activation primer goes to an offscreen point first; the press under test is the one at the target.
		const down = log.events.indexOf("mouse:down:50");
		expect(glide).toBeGreaterThanOrEqual(0);
		expect(down).toBeGreaterThan(glide);
		controller.close();
	});

	it("#when acting on a window #then that window is marked, by its id and bounds, before the press", async () => {
		const drawn = overlay();
		const controller = controllerWith(drawn);
		await controller.click({ x: 50, y: 70 });

		const frame = log.events.indexOf("frame:1234:10,20,300,200:99");
		expect(frame).toBeGreaterThanOrEqual(0);
		expect(frame).toBeLessThan(log.events.indexOf("mouse:down:50"));
		controller.close();
	});

	it("#when typing #then the cursor glides to the caret line before the first character", async () => {
		const drawn = overlay();
		const controller = controllerWith(drawn);
		await controller.click({ x: 50, y: 70 });
		log.events.length = 0;

		await controller.typeText("hi");

		const glide = log.events.indexOf("glide:120,88");
		expect(glide).toBeGreaterThanOrEqual(0);
		expect(log.events.indexOf("text:h")).toBeGreaterThan(glide);
		controller.close();
	});
});

describe("#given background delivery with the drawn cursor #when the keyboard acts #then the keyboard cue shows where the keys go", () => {
	it("#when pressing a chord after a click elsewhere #then the cue turns to the keyboard and goes to the caret, not back to the click", async () => {
		const drawn = overlay();
		const controller = controllerWith(drawn);
		await controller.click({ x: 50, y: 70 });
		log.events.length = 0;

		await controller.pressKey("s", { modifiers: ["cmd"] });

		const keyboard = log.events.indexOf("keyboard:⌘S");
		const atCaret = log.events.indexOf("set:120,88");
		expect(keyboard).toBeGreaterThanOrEqual(0);
		expect(atCaret).toBeGreaterThan(keyboard);
		expect(log.events.indexOf("key:1:down")).toBeGreaterThan(atCaret);
		expect(log.events).not.toContain("set:50,70");
		expect(log.events).not.toContain("mode:pointer");
		expect(log.events).not.toContain("mode:click");
		expect(log.events).toContain("frame:1234:10,20,300,200:99");
		controller.close();
	});

	it("#when no pointer action came before #then the cue never appears at the person's pointer", async () => {
		const drawn = overlay();
		const controller = controllerWith(drawn);

		await controller.pressKey("tab");
		await controller.typeText("a");

		expect(log.events.filter((event) => event.startsWith("keyboard:"))).toEqual(["keyboard:Tab", "keyboard:Typing"]);
		expect(log.events).not.toContain("set:1,2");
		expect(drawn.glide.mock.calls.every(([point]) => point.x !== 1 || point.y !== 2)).toBe(true);
		// The cue is not drawn yet, so it appears at the caret: its glide starts where it ends.
		expect(drawn.glide).toHaveBeenCalledWith({ x: 120, y: 88 }, { x: 120, y: 88 }, 1234);
		controller.close();
	});

	it("#when the app reports no caret #then the cue goes to the middle of the focused element", async () => {
		input.setCaretFrameSourceForTesting(() => undefined);
		input.setFocusedFrameSourceForTesting(() => ({ x: 40, y: 60, width: 100, height: 20 }));
		const drawn = overlay();
		const controller = controllerWith(drawn);

		await controller.pressKey("return");

		expect(log.events).toContain("set:90,70");
		controller.close();
	});

	it("#when the app reports neither caret nor focused element #then the cue goes to the middle of the window the keys go to", async () => {
		input.setCaretFrameSourceForTesting(() => undefined);
		input.setFocusedFrameSourceForTesting(() => undefined);
		const drawn = overlay();
		const controller = controllerWith(drawn);

		await controller.pressKey("return");

		expect(log.events).toContain("set:160,120");
		controller.close();
	});

	it("#when the caret the app reports lies in another window #then the cue stays in the window the keys go to", async () => {
		input.setCaretFrameSourceForTesting(() => ({ x: 900, y: 500, width: 1, height: 16 }));
		input.setFocusedFrameSourceForTesting(() => ({ x: 880, y: 480, width: 200, height: 60 }));
		const drawn = overlay();
		const controller = controllerWith(drawn);

		await controller.pressKey("return");

		expect(log.events).toContain("set:160,120");
		expect(log.events).not.toContain("set:900,508");
		controller.close();
	});

	it("#when the focus lookup fails #then the keys still go out and the cue shows on the window", async () => {
		input.setCaretFrameSourceForTesting(() => {
			throw new Error("the app did not answer");
		});
		const drawn = overlay();
		const controller = controllerWith(drawn);

		await controller.pressKey("return");

		expect(log.events).toContain("set:160,120");
		expect(log.events).toContain("key:36:down");
		controller.close();
	});
});

describe("#given a keyboard action came before #when the pointer acts again #then the drawn cursor is a pointer before it moves", () => {
	it("#when clicking after typing under attended delivery #then pointer mode is set before the move goes out", async () => {
		const drawn = overlay();
		const controller = new input.MacOSInputController(undefined, drawn, () => false, undefined, "attended");
		await controller.typeText("a");
		log.events.length = 0;

		await controller.click({ x: 50, y: 70 });

		const pointer = log.events.indexOf("mode:pointer");
		expect(pointer).toBeGreaterThanOrEqual(0);
		expect(log.events.indexOf("mouse:move:50")).toBeGreaterThan(pointer);
		expect(log.events.some((event) => event.startsWith("keyboard:"))).toBe(false);
		controller.close();
	});

	it("#when moving the pointer after typing under background delivery #then pointer mode is set before it is tracked", async () => {
		const drawn = { ...overlay(), track: vi.fn((point: { x: number }) => log.events.push(`track:${point.x}`)) };
		const controller = controllerWith(drawn);
		await controller.typeText("a");
		log.events.length = 0;

		await controller.move({ x: 60, y: 80 });

		const pointer = log.events.indexOf("mode:pointer");
		expect(pointer).toBeGreaterThanOrEqual(0);
		expect(log.events.findIndex((event) => event.startsWith("track:"))).toBeGreaterThan(pointer);
		controller.close();
	});
});

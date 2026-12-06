import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { vi } from "@opencua/test-support";
import type { UserPresence } from "./user-presence.js";

const APP = 1234;
const WINDOW = { id: 99, bounds: { x: 10, y: 20, width: 300, height: 200 } };
const OTHER_WINDOW = 77;
const INSIDE = { x: 50, y: 60 };
const MAIN_DISPLAY = { x: 0, y: 0, width: 1920, height: 1080 };

const PRESENT: UserPresence = { present: true, reason: "input", idleSeconds: 2, thresholdSeconds: 60 };
const WATCHING: UserPresence = {
	present: true,
	reason: "media",
	watching: "IINA keeps the display awake (IINA is playing video)",
	idleSeconds: 300,
	thresholdSeconds: 60,
};
const AWAY: UserPresence = { present: false, idleSeconds: 300, thresholdSeconds: 60, away: "idle" };

const mac = vi.hoisted(() => ({
	/** Every call of a primitive that changes the front process, the person's key focus or the window order. */
	frontChanges: [] as string[],
	/** The process each posted event was addressed to; undefined is the session-wide HID tap. */
	postedTo: [] as (number | undefined)[],
	presence: undefined as UserPresence | undefined,
	webContent: false,
	focusedWindow: 99 as number | undefined,
}));

vi.mock("get-windows", () => ({
	openWindows: () => Promise.resolve([{ id: WINDOW.id, owner: { processId: APP }, bounds: WINDOW.bounds }]),
}));
vi.mock("node:timers/promises", () => ({ setTimeout: () => Promise.resolve() }));
vi.mock("./macos-ffi/lock-screen.js", () => ({ isScreenLocked: () => false }));
vi.mock("./macos-ffi/skylight.js", () => ({
	// The driven app sits behind the person's front app, the case background delivery exists for.
	focusGuardFor: () => ({ previousPsn: Buffer.alloc(8, 1), targetPsn: Buffer.alloc(8, 2) }),
	frontProcessSerialNumber: () => Buffer.alloc(8, 1),
	// Tells one process it is active: no front-process change, so it is not recorded as one.
	setProcessAppActive: () => true,
	windowAtScreenPoint: () => undefined,
	beginFocusWithoutRaise: () => {
		mac.frontChanges.push("beginFocusWithoutRaise");
		return null;
	},
	restoreFrontProcessNoWindows: () => {
		mac.frontChanges.push("restoreFrontProcessNoWindows");
		return true;
	},
	setFrontProcessOfWindowNoWindows: () => {
		mac.frontChanges.push("setFrontProcessOfWindowNoWindows");
		return true;
	},
}));
vi.mock("./macos-ffi/workspace.js", () => ({
	activateApplication: () => {
		mac.frontChanges.push("activateApplication");
		return true;
	},
	applicationIsHidden: () => false,
}));
vi.mock("./macos-ffi/accessibility.js", () => ({
	raiseWindowInApp: () => {
		mac.frontChanges.push("raiseWindowInApp");
		return true;
	},
	focusWindowInApp: (_pid: number, windowId: number) => {
		mac.focusedWindow = windowId;
		return true;
	},
	focusedCaretFrame: () => undefined,
	focusedElementInWebArea: () => mac.webContent,
	focusedWindowIdForPid: () => mac.focusedWindow,
	focusedWindowIdsForObservationPid: () => ({ focusedWindowId: mac.focusedWindow, sheetOwnerWindowId: undefined }),
	focusedWindowIsModal: () => false,
	focusedWindowShowsFilePanel: () => false,
	panelWindowsForPid: () => [],
	windowIdsAtScreenPoint: () => undefined,
	windowTitlesForPid: () => new Map(),
}));
vi.mock("./macos-ffi/window-text-field.js", () => ({ selectedListItemNames: () => undefined }));
vi.mock("./macos-ffi/coregraphics.js", () => ({
	K_CG_EVENT_FLAG_MASK_ALTERNATE: 0x00080000,
	K_CG_EVENT_FLAG_MASK_COMMAND: 0x00100000,
	K_CG_EVENT_FLAG_MASK_CONTROL: 0x00040000,
	K_CG_EVENT_FLAG_MASK_SHIFT: 0x00020000,
	getCurrentCursorPosition: () => ({ x: 1, y: 2 }),
	postKeyboardEvent: (call: { readonly targetPid?: number }) => {
		mac.postedTo.push(call.targetPid);
	},
	postMouseEvent: (call: { readonly targetPid?: number }) => {
		mac.postedTo.push(call.targetPid);
	},
	postScrollEvent: (call: { readonly targetPid?: number }) => {
		mac.postedTo.push(call.targetPid);
	},
	postUnicodeText: (_text: string, targetPid: number | undefined) => {
		mac.postedTo.push(targetPid);
	},
	warpCursorPosition: () => {
		mac.frontChanges.push("warpCursorPosition");
	},
}));

const input = await import("./macos-input.js");
const { openArguments } = await import("./macos-open-app.js");
const { setOpenWindowsSourceForTesting } = await import("./macos-open-windows.js");
const { setUserPresenceSourceForTesting } = await import("./user-presence.js");
setOpenWindowsSourceForTesting(() => undefined);

type Controller = InstanceType<typeof input.MacOSInputController>;

/**
 * Every way input reaches an app: the pointer gestures, the wheel, text, keys, a window command for each thing it can
 * show, and an accessibility press. Each tool of the server ends in one of these.
 */
const PATHS: Readonly<Record<string, (controller: Controller) => Promise<unknown>>> = {
	"move the pointer": (controller) => controller.move(INSIDE),
	click: (controller) => controller.click(INSIDE),
	"command-click": (controller) => controller.click(INSIDE, "left", ["cmd"]),
	"right click": (controller) => controller.click(INSIDE, "right"),
	"middle click": (controller) => controller.click(INSIDE, "middle"),
	"double click": (controller) => controller.doubleClick(INSIDE),
	drag: (controller) => controller.drag({ from: INSIDE, to: { x: 120, y: 90 }, duration: 0 }),
	scroll: (controller) => controller.scroll({ direction: "down", amount: 3, position: INSIDE }),
	"scroll with a modifier": (controller) =>
		controller.scroll({ direction: "down", amount: 3, position: INSIDE, modifiers: ["cmd"] }),
	"type text": (controller) => controller.typeText("notes"),
	"press a key": (controller) => controller.pressKey("Return"),
	"press a chord": (controller) => controller.pressKey("a", { modifiers: ["cmd"] }),
	"keys for a window that is not its app's key window": (controller) => {
		mac.focusedWindow = OTHER_WINDOW;
		return controller.pressKey("a");
	},
	"keys for web content": (controller) => {
		mac.webContent = true;
		return controller.pressKey("Return");
	},
	"a window command that shows nothing": (controller) => command(controller, "command"),
	"a window command that opens a window": (controller) => command(controller, "window"),
	"a window command that opens a menu": (controller) => command(controller, "menu"),
	"a window command that opens an inline editor": (controller) => command(controller, "editor"),
	"an accessibility press": (controller) => controller.inInputCall(APP, async () => undefined),
};

function command(controller: Controller, shows: "command" | "window" | "menu" | "editor"): Promise<void> {
	return controller.withWindowCommand(
		APP,
		WINDOW,
		() => true,
		async () => undefined,
		shows,
	);
}

function backgroundController(): Controller {
	return new input.MacOSInputController(
		APP,
		{ set: vi.fn(), highlight: vi.fn(), setMode: vi.fn(), hide: vi.fn(), close: vi.fn() },
		() => false,
		{ acquire: vi.fn(), release: vi.fn() },
		"background",
		true,
	);
}

const savedEnvironment = {
	delay: process.env["OPENCUA_TYPE_CHARACTER_DELAY_MS"],
	rhythm: process.env["OPENCUA_TYPE_RHYTHM"],
};

beforeEach(() => {
	mac.frontChanges.length = 0;
	mac.postedTo.length = 0;
	mac.presence = undefined;
	mac.webContent = false;
	mac.focusedWindow = WINDOW.id;
	process.env["OPENCUA_TYPE_CHARACTER_DELAY_MS"] = "0";
	process.env["OPENCUA_TYPE_RHYTHM"] = "constant";
	setUserPresenceSourceForTesting(() => {
		if (mac.presence === undefined) {
			throw new Error("the test did not say whether the person is at the Mac");
		}
		return mac.presence;
	});
	input.setNameEditorOpenSourceForTesting(() => false);
	input.setOnscreenWindowIdsSourceForTesting(() => [WINDOW.id]);
	input.setScreenLayoutSourceForTesting(() => ({ displays: [MAIN_DISPLAY], windows: [WINDOW.bounds] }));
	input.setFocusStealWatcherForTesting(() => undefined);
	input.setKeyboardPidResolverForTesting((pid) => pid);
	input.setKeyboardWindowFocuserForTesting(async () => undefined);
});

afterEach(() => {
	setUserPresenceSourceForTesting(undefined);
	input.setNameEditorOpenSourceForTesting(undefined);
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

/** Whether a path ran or was refused with nothing sent: the two outcomes background delivery allows. */
async function outcomeOf(run: (controller: Controller) => Promise<unknown>): Promise<"sent" | "refused"> {
	const controller = backgroundController();
	try {
		await run(controller);
		return "sent";
	} catch (error) {
		if (typeof error === "object" && error !== null && "code" in error && error.code === "USER_PRESENT_WOULD_RAISE") {
			return "refused";
		}
		throw error;
	} finally {
		controller.close();
	}
}

const REFUSED_WHILE_PRESENT: ReadonlySet<string> = new Set([
	"right click",
	"a window command that opens a window",
	"a window command that opens a menu",
	"a window command that opens an inline editor",
]);

describe("#given background delivery to an app behind the person's front app #when any input path runs", () => {
	for (const [state, presence] of [
		["the person typing at the Mac", PRESENT],
		["the person watching a video without input", WATCHING],
		["the person away", AWAY],
	] as const) {
		for (const [name, run] of Object.entries(PATHS)) {
			it(`#given ${state} #when ${name} is sent #then no app is activated, no front process is set, no window is raised and nothing goes through the HID tap`, async () => {
				mac.presence = presence;

				const outcome = await outcomeOf(run);

				expect(mac.frontChanges).toEqual([]);
				expect(mac.postedTo.filter((pid) => pid !== APP)).toEqual([]);
				const mustRefuse = presence.present && REFUSED_WHILE_PRESENT.has(name);
				expect(outcome).toBe(mustRefuse ? "refused" : "sent");
				if (mustRefuse) expect(mac.postedTo).toEqual([]);
			});
		}
	}
});

describe("#given an app opened in the background #when its launch arguments are built", () => {
	it("#then open is told not to bring it forward (-g), for a launch, a reopen and a document alike", () => {
		for (const args of [
			openArguments("TextEdit", true),
			openArguments("com.apple.TextEdit", true),
			openArguments("TextEdit", true, "/tmp/notes.txt"),
		]) {
			expect(args[0]).toBe("-g");
		}
	});
});

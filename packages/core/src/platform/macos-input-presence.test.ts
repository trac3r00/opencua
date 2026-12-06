import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "@opencua/test-support";
import type { UserPresence } from "./user-presence.js";

const WINDOW = { id: 99, bounds: { x: 10, y: 20, width: 300, height: 200 } };
const OTHER_WINDOW = 77;
const MAIN_DISPLAY = { x: 0, y: 0, width: 1920, height: 1080 };

const PRESENT: UserPresence = { present: true, idleSeconds: 2, thresholdSeconds: 60 };
const AWAY: UserPresence = { present: false, idleSeconds: 300, thresholdSeconds: 60, away: "idle" };

const mac = vi.hoisted(() => ({
	events: [] as string[],
	presence: undefined as UserPresence | undefined,
	behindPerson: true,
	webContent: false,
	focusedWindow: 99 as number | undefined,
	editorOpen: false,
	/** The selected item's name in the window, as accessibility reads it. */
	selectedName: undefined as string | undefined,
}));

vi.mock("get-windows", () => ({
	openWindows: () => Promise.resolve([{ id: WINDOW.id, owner: { processId: 1234 }, bounds: WINDOW.bounds }]),
}));
vi.mock("node:timers/promises", () => ({ setTimeout: () => Promise.resolve() }));
vi.mock("./macos-ffi/lock-screen.js", () => ({ isScreenLocked: () => false }));
vi.mock("./macos-ffi/skylight.js", () => ({
	focusGuardFor: () => (mac.behindPerson ? { previousPsn: Buffer.alloc(8, 1), targetPsn: Buffer.alloc(8, 2) } : null),
	frontProcessSerialNumber: () => Buffer.alloc(8, 1),
	setProcessAppActive: (_psn: Buffer, windowId: number, active: boolean) => {
		mac.events.push(`active:${String(active)}:${windowId}`);
		return true;
	},
}));
vi.mock("./macos-ffi/accessibility.js", () => ({
	focusWindowInApp: (_pid: number, windowId: number) => {
		mac.events.push(`ax-focus:${windowId}`);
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
	raiseWindowInApp: () => true,
	windowIdsAtScreenPoint: () => undefined,
	windowTitlesForPid: () => new Map(),
}));
vi.mock("./macos-ffi/window-text-field.js", () => ({
	selectedListItemNames: () => (mac.selectedName === undefined ? undefined : [mac.selectedName]),
}));
vi.mock("./macos-ffi/coregraphics.js", () => ({
	K_CG_EVENT_FLAG_MASK_ALTERNATE: 0x00080000,
	K_CG_EVENT_FLAG_MASK_COMMAND: 0x00100000,
	K_CG_EVENT_FLAG_MASK_CONTROL: 0x00040000,
	K_CG_EVENT_FLAG_MASK_SHIFT: 0x00020000,
	getCurrentCursorPosition: () => ({ x: 1, y: 2 }),
	postKeyboardEvent: (call: { readonly keyCode: number; readonly keyDown: boolean }) => {
		mac.events.push(`key:${String(call.keyCode)}:${call.keyDown ? "down" : "up"}`);
	},
	postMouseEvent: (call: {
		readonly kind: string;
		readonly button: string;
		readonly position: { readonly x: number; readonly y: number };
	}) => {
		// The primer click that absorbs an activation goes to a point inside no display: only the gesture's own events
		// are recorded.
		const onDisplay =
			call.position.x >= 0 && call.position.x < 1920 && call.position.y >= 0 && call.position.y < 1080;
		if (onDisplay && call.kind !== "move") mac.events.push(`mouse:${call.button}:${call.kind}`);
	},
	postScrollEvent: () => undefined,
	postUnicodeText: (text: string) => {
		mac.events.push(`text:${text}`);
	},
	warpCursorPosition: () => undefined,
}));

const input = await import("./macos-input.js");
const { AppTurns, appTurnQueuePath } = await import("./app-turn.js");
const { setOpenWindowsSourceForTesting } = await import("./macos-open-windows.js");
const { setUserPresenceSourceForTesting } = await import("./user-presence.js");
setOpenWindowsSourceForTesting(() => undefined);

const ACTIVE = `active:true:${String(WINDOW.id)}`;
const RELEASED = `active:false:${String(WINDOW.id)}`;
const savedEnvironment = {
	delay: process.env["OPENCUA_TYPE_CHARACTER_DELAY_MS"],
	rhythm: process.env["OPENCUA_TYPE_RHYTHM"],
};

function controllerFor(delivery: "background" | "attended" = "background") {
	return new input.MacOSInputController(
		1234,
		{ set: vi.fn(), highlight: vi.fn(), setMode: vi.fn(), hide: vi.fn(), close: vi.fn() },
		() => false,
		{ acquire: vi.fn(), release: vi.fn() },
		delivery,
		true,
	);
}

function command(
	controller: ReturnType<typeof controllerFor>,
	shows: "command" | "window" | "menu" | "editor",
): Promise<void> {
	return controller.withWindowCommand(
		1234,
		WINDOW,
		() => true,
		async () => {
			mac.events.push("press");
		},
		shows,
	);
}

beforeEach(() => {
	mac.events.length = 0;
	mac.presence = undefined;
	mac.behindPerson = true;
	mac.webContent = false;
	mac.focusedWindow = WINDOW.id;
	mac.editorOpen = false;
	mac.selectedName = undefined;
	process.env["OPENCUA_TYPE_CHARACTER_DELAY_MS"] = "0";
	process.env["OPENCUA_TYPE_RHYTHM"] = "constant";
	setUserPresenceSourceForTesting(() => {
		if (mac.presence === undefined) {
			throw new Error("the test did not say whether the person is at the Mac");
		}
		return mac.presence;
	});
	input.setNameEditorOpenSourceForTesting(() => mac.editorOpen);
	input.setOnscreenWindowIdsSourceForTesting(() => [WINDOW.id]);
	input.setScreenLayoutSourceForTesting(() => ({ displays: [MAIN_DISPLAY], windows: [WINDOW.bounds] }));
	input.setFocusStealWatcherForTesting(() => undefined);
	input.setKeyboardPidResolverForTesting((pid) => pid);
	input.setKeyboardWindowFocuserForTesting(async () => undefined);
});

afterEach(() => {
	vi.useRealTimers();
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

describe("#given the person at the Mac and the driven app behind their front app", () => {
	it("#when a command would keep an inline name editor open (Finder's File > Rename) #then it is refused before anything is sent", async () => {
		mac.presence = PRESENT;
		const controller = controllerFor();
		try {
			const failure = await command(controller, "editor").catch((error: unknown) => error);

			expect(failure).toMatchObject({ code: "USER_PRESENT_WOULD_RAISE", delivery: "not_sent", retry: "safe" });
			expect(mac.events).toEqual([]);
			expect(controller.holdsActivation(1234)).toBe(false);
		} finally {
			controller.close();
		}
	});

	it("#when a command opens a window in its press (Get Info) or shows a menu #then it is refused the same way", async () => {
		mac.presence = PRESENT;
		const controller = controllerFor();
		try {
			for (const shows of ["window", "menu"] as const) {
				await expect(command(controller, shows)).rejects.toMatchObject({ code: "USER_PRESENT_WOULD_RAISE" });
			}
			expect(mac.events).toEqual([]);
		} finally {
			controller.close();
		}
	});

	it("#when a command shows nothing over their app (File > Save of a saved document) #then it runs as before", async () => {
		mac.presence = PRESENT;
		const controller = controllerFor();
		try {
			await command(controller, "command");

			expect(mac.events).toEqual([ACTIVE, "press", RELEASED]);
		} finally {
			controller.close();
		}
	});

	it("#when the driven app is their own front app, or delivery is attended #then nothing comes up over another app and nothing is refused", async () => {
		mac.presence = PRESENT;
		mac.behindPerson = false;
		const background = controllerFor();
		const attended = controllerFor("attended");
		try {
			await command(background, "editor");
			mac.behindPerson = true;
			await command(attended, "editor");

			expect(mac.events).toEqual(["press", "press"]);
		} finally {
			background.close();
			attended.close();
		}
	});

	it("#when a right click would open a context menu, which shows only over their front app #then it is refused before anything is sent", async () => {
		mac.presence = PRESENT;
		const controller = controllerFor();
		try {
			const failure = await controller.click({ x: 50, y: 60 }, "right").catch((error: unknown) => error);

			expect(failure).toMatchObject({
				code: "USER_PRESENT_WOULD_RAISE",
				delivery: "not_sent",
				retry: "safe",
				evidence: { shows: "menu" },
			});
			expect(mac.events).toEqual([]);
			expect(controller.holdsActivation(1234)).toBe(false);
		} finally {
			controller.close();
		}
	});

	it("#when they give no input but a video plays (present for the media) #then the right click is refused the same way, naming what shows them there", async () => {
		mac.presence = {
			present: true,
			reason: "media",
			watching: "IINA keeps the display awake (IINA is playing video)",
			idleSeconds: 300,
			thresholdSeconds: 60,
		};
		const controller = controllerFor();
		try {
			await expect(controller.click({ x: 50, y: 60 }, "right")).rejects.toMatchObject({
				code: "USER_PRESENT_WOULD_RAISE",
				evidence: { reason: "media", shows: "menu" },
			});
			expect(mac.events).toEqual([]);
		} finally {
			controller.close();
		}
	});

	it("#when a plain left click goes to the app #then it is sent as before, with the app told active only for the click", async () => {
		mac.presence = PRESENT;
		const controller = controllerFor();
		try {
			await controller.click({ x: 50, y: 60 });

			expect(mac.events).toEqual([ACTIVE, "mouse:left:down", "mouse:left:up", RELEASED]);
		} finally {
			controller.close();
		}
	});

	it("#when keys go to a native window #then they are posted without telling the app it is active", async () => {
		mac.presence = PRESENT;
		const controller = controllerFor();
		try {
			await controller.pressKey("Return");

			expect(mac.events).toEqual(["key:36:down", "key:36:up"]);
			expect(controller.takeUserAway(1234)).toBe(false);
		} finally {
			controller.close();
		}
	});

	it("#when keys go to web content, which drops them otherwise #then the app is told it is active for them", async () => {
		mac.presence = PRESENT;
		mac.webContent = true;
		const controller = controllerFor();
		try {
			await controller.pressKey("Return");

			expect(mac.events).toEqual([ACTIVE, "key:36:down", "key:36:up", RELEASED]);
			expect(controller.takeUserAway(1234)).toBe(false);
		} finally {
			controller.close();
		}
	});

	it("#when the window the keys are for is not its app's key window #then accessibility makes it key and the app is told nothing", async () => {
		mac.presence = PRESENT;
		mac.focusedWindow = OTHER_WINDOW;
		const controller = controllerFor();
		try {
			await controller.pressKey("a");

			expect(mac.events).toEqual([`ax-focus:${String(WINDOW.id)}`, "key:0:down", "key:0:up"]);
		} finally {
			controller.close();
		}
	});
});

describe("#given a command that opens a sheet or panel (File > Save…) #when asked whether its app must be told nothing", () => {
	it("#given the person at the Mac and the app behind theirs #then yes: told active, the app would order the sheet over their app", () => {
		mac.presence = PRESENT;
		const controller = controllerFor();
		try {
			expect(controller.panelStaysBehind(1234, WINDOW)).toBe(true);
			expect(mac.events).toEqual([]);
		} finally {
			controller.close();
		}
	});

	it("#given the person away, the app in front of them, or attended delivery #then no: nothing of theirs is covered", () => {
		mac.presence = AWAY;
		const background = controllerFor();
		const attended = controllerFor("attended");
		try {
			expect(background.panelStaysBehind(1234, WINDOW)).toBe(false);
			mac.presence = PRESENT;
			expect(attended.panelStaysBehind(1234, WINDOW)).toBe(false);
			mac.behindPerson = false;
			expect(background.panelStaysBehind(1234, WINDOW)).toBe(false);
		} finally {
			background.close();
			attended.close();
		}
	});
});

describe("#given the person away from the Mac", () => {
	it("#when a command keeps an inline name editor open #then it runs with the app told active, keeps that for the editor, and says the person was away", async () => {
		mac.presence = AWAY;
		mac.editorOpen = true;
		const controller = controllerFor();
		try {
			await command(controller, "editor");

			expect(mac.events).toEqual([ACTIVE, "press"]);
			expect(controller.holdsActivation(1234)).toBe(true);
			expect(controller.takeUserAway(1234)).toBe(true);
			expect(controller.takeUserAway(1234)).toBe(false);
		} finally {
			controller.close();
		}
	});

	it("#when a right click opens a context menu #then it is sent, and the reply learns the person was away", async () => {
		mac.presence = AWAY;
		const controller = controllerFor();
		try {
			await controller.click({ x: 50, y: 60 }, "right");

			expect(mac.events).toEqual([ACTIVE, "mouse:right:down", "mouse:right:up", RELEASED]);
			expect(controller.takeUserAway(1234)).toBe(true);
		} finally {
			controller.close();
		}
	});

	it("#when keys go to a native window #then the app is told active for them, as before, and the reply learns the person was away", async () => {
		mac.presence = AWAY;
		const controller = controllerFor();
		try {
			await controller.pressKey("Return");

			expect(mac.events).toEqual([ACTIVE, "key:36:down", "key:36:up", RELEASED]);
			expect(controller.takeUserAway(1234)).toBe(true);
		} finally {
			controller.close();
		}
	});
});

describe("#given the person comes back while the app is kept told active for an editor it opened while they were away", () => {
	it("#when the step that types into the editor ends #then the app is told inactive at once, though the editor is still open", async () => {
		vi.useFakeTimers();
		mac.presence = AWAY;
		mac.editorOpen = true;
		const controller = controllerFor();
		try {
			await command(controller, "editor");
			mac.presence = PRESENT;

			await controller.typeText("Notes");

			expect(mac.events.at(-1)).toBe(RELEASED);
			expect(controller.holdsActivation(1234)).toBe(false);
		} finally {
			controller.close();
		}
	});

	it("#when no step runs before they are back #then the app is told inactive as soon as their input is seen", async () => {
		vi.useFakeTimers();
		mac.presence = AWAY;
		mac.editorOpen = true;
		const controller = controllerFor();
		try {
			await command(controller, "editor");
			mac.presence = PRESENT;

			vi.advanceTimersByTime(input.USER_PRESENCE_WATCH_MILLISECONDS);

			expect(mac.events).toEqual([ACTIVE, "press", RELEASED]);
			expect(controller.holdsActivation(1234)).toBe(false);
		} finally {
			controller.close();
		}
	});

	it("#when the next keys of the batch would have gone into the closed editor #then they are refused with nothing sent", async () => {
		vi.useFakeTimers();
		mac.presence = AWAY;
		mac.editorOpen = true;
		const controller = controllerFor();
		try {
			await command(controller, "editor");
			mac.presence = PRESENT;
			vi.advanceTimersByTime(input.USER_PRESENCE_WATCH_MILLISECONDS);
			mac.editorOpen = false;
			mac.events.length = 0;

			await expect(controller.typeText("Notes")).rejects.toMatchObject({
				code: "USER_PRESENT_WOULD_RAISE",
				delivery: "not_sent",
				retry: "safe",
			});
			expect(mac.events).toEqual([]);
		} finally {
			controller.close();
		}
	});

	it("#when the editor had the new name typed when it closed (the app commits it on closing) #then the refusal reports the name the item now has, not the old one", async () => {
		vi.useFakeTimers();
		mac.presence = AWAY;
		mac.editorOpen = true;
		const controller = controllerFor();
		try {
			await command(controller, "editor");
			mac.presence = PRESENT;
			vi.advanceTimersByTime(input.USER_PRESENCE_WATCH_MILLISECONDS);
			mac.editorOpen = false;
			mac.selectedName = "Roster 2026.txt";

			const refusal: unknown = await controller.pressKey("Return").catch((error: unknown) => error);

			expect(refusal).toMatchObject({
				code: "USER_PRESENT_WOULD_RAISE",
				delivery: "not_sent",
				evidence: { committed_name: "Roster 2026.txt" },
			});
		} finally {
			controller.close();
		}
	});
});

describe("#given the person away and another agent's process driving the same app", () => {
	const OTHER_AGENT = 4_000_001;
	let stateDir = "";
	const identify = (pid: number) => (pid === process.pid || pid === OTHER_AGENT ? `started-${pid}` : undefined);
	const queuedPids = (): number[] => {
		const path = appTurnQueuePath(stateDir, 1234);
		return existsSync(path)
			? JSON.parse(readFileSync(path, "utf8")).queue.map((ticket: { readonly pid: number }) => ticket.pid)
			: [];
	};

	beforeEach(() => {
		stateDir = mkdtempSync(join(tmpdir(), "opencua-presence-turns-"));
		input.setAppTurnsForTesting({ stateDir: () => stateDir, identify });
	});

	afterEach(() => {
		input.setAppTurnsForTesting(undefined);
		rmSync(stateDir, { recursive: true, force: true });
	});

	it("#when this agent's command leaves an inline name editor open #then the other agent's input waits until the app is told inactive, and runs then", async () => {
		mac.presence = AWAY;
		mac.editorOpen = true;
		const controller = controllerFor();
		const order: string[] = [];
		try {
			const turns = controller.keepAppTurns();
			await turns.turn(1234, () => command(controller, "editor"));
			await turns.release();
			const otherAgent = new AppTurns({ stateDir: () => stateDir, identify, ownerPid: OTHER_AGENT }).keeper();
			const waiting = otherAgent.turn(1234, async () => {
				order.push("other agent's input");
			});
			expect(queuedPids()).toEqual([process.pid, OTHER_AGENT]);

			order.push("app told inactive");
			controller.releaseActivationOf(1234);
			await waiting;
			await otherAgent.release();

			expect(order).toEqual(["app told inactive", "other agent's input"]);
			expect(queuedPids()).toEqual([]);
		} finally {
			controller.close();
		}
	});
});

describe("#given keys of one batch sent before and after the person comes back", () => {
	it("#when each call goes out #then it reads whether the person is there at that moment, not when the batch was observed", async () => {
		mac.presence = AWAY;
		const controller = controllerFor();
		try {
			await controller.pressKey("a");
			mac.presence = PRESENT;
			await controller.pressKey("b");

			expect(mac.events).toEqual([ACTIVE, "key:0:down", "key:0:up", RELEASED, "key:11:down", "key:11:up"]);
		} finally {
			controller.close();
		}
	});
});

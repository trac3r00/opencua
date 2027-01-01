import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { vi } from "@opencua/test-support";
import type { AXUIElementRef } from "./macos-ffi/accessibility.js";
import type { MenuAccessibility } from "./macos-menu.js";
import type { UserPresence } from "./user-presence.js";

const PID = 4242;
/** The untitled document the session observed (now3-opencua-t1-r1: TextEdit window 53160). */
const DOCUMENT = { id: 53160, bounds: { x: 338, y: 133, width: 603, height: 505 } };

const PRESENT: UserPresence = { present: true, reason: "input", idleSeconds: 0.7, thresholdSeconds: 60 };
const AWAY: UserPresence = { present: false, idleSeconds: 300, thresholdSeconds: 60, away: "idle" };

interface ShownItem {
	title: string;
	enabled: boolean;
}

const mac = vi.hoisted(() => ({
	/** What reached the app, in order: each time it was told it is active or not, and each menu item pressed. */
	events: [] as string[],
	presence: undefined as UserPresence | undefined,
	behindPerson: true,
	toldActive: false,
	/** File > Save as the app's menu shows it while the app is told nothing, and once it is told it is active. */
	untold: { title: "Save…", enabled: false } as ShownItem,
	told: { title: "Save…", enabled: true } as ShownItem,
}));

/**
 * The app's menu bar, read through the calls the menu code makes: File holds one item, Cmd-S. An app re-validates its
 * menu when it is told it is active, so the item reads as `mac.told` from then on and as `mac.untold` before.
 */
function menuAccessibility(): MenuAccessibility {
	const application = { role: "AXApplication" };
	const item = { role: "AXMenuItem" };
	const file = { role: "AXMenuBarItem", children: [{ role: "AXMenu", children: [item] }] };
	const bar = { role: "AXMenuBar", children: [file] };
	const shown = (): ShownItem => (mac.toldActive ? mac.told : mac.untold);
	const reference = (value: object): AXUIElementRef => value;
	return {
		createApplication: () => reference(application),
		elementAttribute: (element, attribute) =>
			element === application && attribute === "AXMenuBar" ? reference(bar) : null,
		copyChildren: (element) => ((element as { readonly children?: readonly object[] }).children ?? []).map(reference),
		stringAttribute: (element, attribute) => {
			if (attribute === "AXRole") return (element as { readonly role: string }).role;
			if (attribute === "AXTitle") return element === file ? "File" : element === item ? shown().title : null;
			return element === item && attribute === "AXMenuItemCmdChar" ? "S" : null;
		},
		booleanAttribute: (element, attribute) => {
			if (attribute === "AXFrontmost") return mac.toldActive;
			return attribute === "AXEnabled" ? element !== item || shown().enabled : null;
		},
		numberAttribute: (element, attribute) => (element === item && attribute === "AXMenuItemCmdModifiers" ? 0 : null),
		actionNames: () => ["AXPress"],
		windows: () => [],
		windowId: () => undefined,
		makeMain: () => true,
		perform: (element, action) => {
			mac.events.push(`${element === item ? shown().title : "another element"}:${action}`);
		},
		release: () => undefined,
		delay: async () => undefined,
	};
}

vi.mock("get-windows", () => ({
	openWindows: () => Promise.resolve([{ id: DOCUMENT.id, owner: { processId: PID }, bounds: DOCUMENT.bounds }]),
}));
vi.mock("node:timers/promises", () => ({ setTimeout: () => Promise.resolve() }));
vi.mock("./macos-ffi/lock-screen.js", () => ({ isScreenLocked: () => false }));
vi.mock("./macos-ffi/skylight.js", () => ({
	focusGuardFor: () => (mac.behindPerson ? { previousPsn: Buffer.alloc(8, 1), targetPsn: Buffer.alloc(8, 2) } : null),
	frontProcessSerialNumber: () => Buffer.alloc(8, 1),
	setProcessAppActive: (_psn: Buffer, windowId: number, active: boolean) => {
		mac.events.push(`active:${String(active)}:${windowId}`);
		mac.toldActive = active;
		return true;
	},
}));
vi.mock("./macos-ffi/accessibility.js", () => ({
	focusWindowInApp: () => true,
	focusedCaretFrame: () => undefined,
	focusedElementInWebArea: () => false,
	focusedWindowIdForPid: () => DOCUMENT.id,
	focusedWindowIdsForObservationPid: () => ({ focusedWindowId: DOCUMENT.id, sheetOwnerWindowId: undefined }),
	focusedWindowIsModal: () => false,
	focusedWindowShowsFilePanel: () => false,
	panelWindowsForPid: () => [],
	releaseAccessibilitySnapshot: () => undefined,
	windowTitlesForPid: () => new Map(),
}));
vi.mock("./macos-ffi/window-text-field.js", () => ({
	selectedListItemNames: () => undefined,
	windowFocusIsListSelection: () => false,
}));
vi.mock("./macos-ffi/file-panel-service.js", () => ({
	filePanelServicePid: () => undefined,
	filePanelServiceWindowOrder: () => "none",
}));
vi.mock("./macos-ffi/pasteboard.js", () => ({ pasteboardChangeCount: () => 1 }));
vi.mock("./macos-ffi/ax-observer.js", () => ({
	createAxEventWaiter: () => null,
	watchAxEvents: () => null,
	waitForAxQuiet: () => ({ quiet: true, events: 0, elapsedMs: 0 }),
}));
vi.mock("./keyboard-fence.js", () => ({
	awaitKeyboardFence: async () => ({ waited: false, events: 0, elapsedMs: 0 }),
	PendingWrites: class {
		note(): void {}
		async settle(): Promise<void> {}
		clear(): void {}
	},
}));
vi.mock("./macos-frontmost.js", () => ({ frontmostPid: () => (mac.behindPerson ? 1 : PID) }));

// The menu code runs as shipped, on the fake menu bar instead of the app's.
const menu = { ...(await import("./macos-menu.js")) };
const shownMenu = menuAccessibility();
const onFakeMenu: Partial<typeof menu> = {
	invokeMenu: (pid, path, _accessibility, options) => menu.invokeMenu(pid, path, shownMenu, options),
	invokeWindowMenu: (pid, path, runner, _accessibility, options) =>
		menu.invokeWindowMenu(pid, path, runner, shownMenu, options),
	findMenuKeyEquivalent: (pid, key, modifiers) => menu.findMenuKeyEquivalent(pid, key, modifiers, shownMenu),
	waitForKeyEquivalentEnabled: (pid, key, modifiers) =>
		menu.waitForKeyEquivalentEnabled(pid, key, modifiers, shownMenu),
	pressMenuItem: (pid, path) => menu.pressMenuItem(pid, path, shownMenu),
	ensureMainWindow: (pid, windowId, mayChange) => menu.ensureMainWindow(pid, windowId, mayChange, shownMenu),
	menuCommandIsWindowIndependent: (pid, path) => menu.menuCommandIsWindowIndependent(pid, path, shownMenu),
	menuCommandClosesWindow: (pid, path) => menu.menuCommandClosesWindow(pid, path, shownMenu),
	windowCommandShows: (pid, path, bundleId) => menu.windowCommandShows(pid, path, bundleId, shownMenu),
	closeWindowByButton: (pid, windowId) => menu.closeWindowByButton(pid, windowId, shownMenu),
};
vi.mock("./macos-menu.js", () => ({ ...menu, ...onFakeMenu }));

const input = await import("./macos-input.js");
const { MacOSHostComputer } = await import("./macos.js");
const { setProcessStartTimeForTesting } = await import("./macos-ffi/process-info.js");
const { setOpenWindowsSourceForTesting } = await import("./macos-open-windows.js");
const { AWAY_SETTLE_SECONDS, UserPresenceReader, setUserPresenceSourceForTesting } = await import("./user-presence.js");
setOpenWindowsSourceForTesting(() => undefined);

const TOLD_ACTIVE = `active:true:${String(DOCUMENT.id)}`;
const TOLD_INACTIVE = `active:false:${String(DOCUMENT.id)}`;

/** A background session that observed the untitled document, as the bench run had before it asked for Save…. */
function sessionOnDocument(): InstanceType<typeof MacOSHostComputer> {
	const computer = new MacOSHostComputer({
		defaultTargetPid: PID,
		delivery: "background",
		overlay: { set: vi.fn(), highlight: vi.fn(), setMode: vi.fn(), hide: vi.fn(), close: vi.fn() },
		displaySleep: { acquire: vi.fn(), release: vi.fn() },
	});
	Reflect.get(computer, "inputObservations").set(PID, {
		pid: PID,
		processStart: "100.1",
		windowId: DOCUMENT.id,
		windowBounds: DOCUMENT.bounds,
		bundleId: "com.apple.TextEdit",
	});
	return computer;
}

async function refusalOf(action: Promise<unknown>): Promise<unknown> {
	return await action.then(
		() => undefined,
		(error: unknown) => error,
	);
}

beforeEach(() => {
	setProcessStartTimeForTesting(() => "100.1");
	mac.events.length = 0;
	mac.presence = undefined;
	mac.behindPerson = true;
	mac.toldActive = false;
	mac.untold = { title: "Save…", enabled: false };
	mac.told = { title: "Save…", enabled: true };
	setUserPresenceSourceForTesting(() => {
		if (mac.presence === undefined) {
			throw new Error("the test did not say whether the person is at the Mac");
		}
		return mac.presence;
	});
	input.setNameEditorOpenSourceForTesting(() => false);
	input.setOnscreenWindowIdsSourceForTesting(() => [DOCUMENT.id]);
	input.setFocusStealWatcherForTesting(() => undefined);
	input.setKeyboardWindowFocuserForTesting(async () => undefined);
});

afterEach(() => {
	vi.restoreAllMocks();
	setUserPresenceSourceForTesting(undefined);
	input.setNameEditorOpenSourceForTesting(undefined);
});

describe("#given File > Save… on an untitled document of an app behind the person's front app (now3-opencua-t1-r1)", () => {
	it("#given the person at the Mac and an app that enables Save… only once told it is active (TextEdit) #when invoke_menu asks for it #then it is refused before anything reaches the app", async () => {
		mac.presence = PRESENT;
		const computer = sessionOnDocument();
		try {
			const failure = await refusalOf(computer.invokeMenu(PID, ["File", "Save…"]));

			expect(failure).toMatchObject({
				code: "USER_PRESENT_WOULD_RAISE",
				delivery: "not_sent",
				retry: "safe",
				evidence: { shows: "window" },
			});
			expect(mac.events).toEqual([]);
			expect(computer.takeUserAway(PID)).toBe(false);
		} finally {
			await computer.close();
		}
	});

	it("#given the person at the Mac and an item that reads enabled with the app told nothing #when invoke_menu asks for it #then it is pressed with no activation claim, so its sheet opens behind their app", async () => {
		mac.presence = PRESENT;
		mac.untold = { title: "Save…", enabled: true };
		const computer = sessionOnDocument();
		try {
			const result = await computer.invokeMenu(PID, ["File", "Save…"]);

			expect(result).toMatchObject({ resolvedPath: ["File", "Save…"], action: "AXPress" });
			expect(mac.events).toEqual(["Save…:AXPress"]);
		} finally {
			await computer.close();
		}
	});

	it("#given the person away #when invoke_menu asks for it #then the app is told it is active for the press, as before, and the reply learns they were away", async () => {
		mac.presence = AWAY;
		const computer = sessionOnDocument();
		try {
			await computer.invokeMenu(PID, ["File", "Save…"]);

			expect(mac.events).toEqual([TOLD_ACTIVE, "Save…:AXPress", TOLD_INACTIVE]);
			expect(computer.takeUserAway(PID)).toBe(true);
		} finally {
			await computer.close();
		}
	});

	it("#given a call refused at 59 s of idle and a 60 s threshold (now4-opencua-t7-r2) #when it is retried 2 s later #then it is refused again with nothing sent, and runs once away has held", async () => {
		const clock = { now: 1_800_000_000_000, lastInputAt: 1_800_000_000_000 - 59_000 };
		const reader = new UserPresenceReader(
			{
				secondsSinceHidInput: () => (clock.now - clock.lastInputAt) / 1000,
				screenLocked: () => false,
				screenSaverRunning: () => false,
				watching: () => undefined,
				now: () => clock.now,
				ownInput: { posting: () => undefined, note: () => undefined, read: () => ({ posts: [], readings: [] }) },
			},
			() => 60,
		);
		setUserPresenceSourceForTesting(() => reader.read());
		const computer = sessionOnDocument();
		try {
			const first = await refusalOf(computer.invokeMenu(PID, ["File", "Save…"]));
			clock.now += 2_000;
			const retried = await refusalOf(computer.invokeMenu(PID, ["File", "Save…"]));

			expect(first).toMatchObject({ code: "USER_PRESENT_WOULD_RAISE", evidence: { reason: "input", idle_s: 59 } });
			expect(retried).toMatchObject({
				code: "USER_PRESENT_WOULD_RAISE",
				delivery: "not_sent",
				evidence: { reason: "settling", idle_s: 61, settles_in_s: AWAY_SETTLE_SECONDS - 1 },
			});
			expect(mac.events).toEqual([]);
			expect(computer.takeUserAway(PID)).toBe(false);

			clock.now += (AWAY_SETTLE_SECONDS - 1) * 1000;
			await computer.invokeMenu(PID, ["File", "Save…"]);

			expect(mac.events).toEqual([TOLD_ACTIVE, "Save…:AXPress", TOLD_INACTIVE]);
			expect(computer.takeUserAway(PID)).toBe(true);
		} finally {
			await computer.close();
		}
	});

	it("#given the person at the Mac #when Cmd-S is pressed instead #then the chord is refused the same way, with no key and no claim", async () => {
		mac.presence = PRESENT;
		vi.spyOn(input.MacOSInputController.prototype, "withKeyboardTarget").mockImplementation(
			async (work) => await work(),
		);
		const keys = vi.spyOn(input.MacOSInputController.prototype, "pressKey").mockResolvedValue();
		const computer = sessionOnDocument();
		try {
			const failure = await refusalOf(computer.key("s", { modifiers: ["cmd"] }));

			expect(failure).toMatchObject({ code: "USER_PRESENT_WOULD_RAISE", delivery: "not_sent" });
			expect(mac.events).toEqual([]);
			expect(keys).not.toHaveBeenCalled();
		} finally {
			await computer.close();
		}
	});

	it("#given the person away #when Cmd-S is pressed #then its menu item is pressed with the app told it is active", async () => {
		mac.presence = AWAY;
		vi.spyOn(input.MacOSInputController.prototype, "withKeyboardTarget").mockImplementation(
			async (work) => await work(),
		);
		const computer = sessionOnDocument();
		try {
			await computer.key("s", { modifiers: ["cmd"] });

			expect(mac.events).toEqual([TOLD_ACTIVE, "Save…:AXPress", TOLD_INACTIVE]);
		} finally {
			await computer.close();
		}
	});

	it("#given the driven app is the person's own front app #when invoke_menu asks for it #then it is pressed there and nothing is told: the sheet is theirs to see", async () => {
		mac.presence = PRESENT;
		mac.behindPerson = false;
		mac.untold = { title: "Save…", enabled: true };
		const computer = sessionOnDocument();
		try {
			await computer.invokeMenu(PID, ["File", "Save…"]);

			expect(mac.events).toEqual(["Save…:AXPress"]);
		} finally {
			await computer.close();
		}
	});
});

describe("#given a menu that still shows Save without its ellipsis, last validated for another document, while the bound one was never saved", () => {
	beforeEach(() => {
		mac.untold = { title: "Save", enabled: false };
	});

	it("#given the person at the Mac #when the app, told it is active, retitles the item Save… #then nothing is pressed and the app is told it is not active again", async () => {
		mac.presence = PRESENT;
		const computer = sessionOnDocument();
		try {
			const failure = await refusalOf(computer.invokeMenu(PID, ["File", "Save"]));

			expect(failure).toMatchObject({ code: "USER_PRESENT_WOULD_RAISE", delivery: "not_sent" });
			expect(mac.events).toEqual([TOLD_ACTIVE, TOLD_INACTIVE]);
		} finally {
			await computer.close();
		}
	});

	it("#given the person at the Mac #when Cmd-S finds the item retitled Save… #then nothing is pressed either", async () => {
		mac.presence = PRESENT;
		vi.spyOn(input.MacOSInputController.prototype, "withKeyboardTarget").mockImplementation(
			async (work) => await work(),
		);
		const computer = sessionOnDocument();
		try {
			const failure = await refusalOf(computer.key("s", { modifiers: ["cmd"] }));

			expect(failure).toMatchObject({ code: "USER_PRESENT_WOULD_RAISE", delivery: "not_sent" });
			expect(mac.events).toEqual([TOLD_ACTIVE, TOLD_INACTIVE]);
		} finally {
			await computer.close();
		}
	});

	it("#given the person at the Mac #when the item stays Save (a saved document: no sheet) #then it is pressed with the app told it is active, as before", async () => {
		mac.presence = PRESENT;
		mac.told = { title: "Save", enabled: true };
		const computer = sessionOnDocument();
		try {
			await computer.invokeMenu(PID, ["File", "Save"]);

			expect(mac.events).toEqual([TOLD_ACTIVE, "Save:AXPress", TOLD_INACTIVE]);
		} finally {
			await computer.close();
		}
	});
});

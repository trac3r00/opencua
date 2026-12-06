import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { vi } from "@opencua/test-support";

const PID = 1234;
const A_TXT = { id: 71, bounds: { x: 100, y: 100, width: 600, height: 400 } };
const B_TXT = { id: 72, bounds: { x: 140, y: 130, width: 600, height: 400 } };
const SAVE_SHEET_OF_A = 76;
const GO_TO_SHEET_ON_SAVE_OF_A = 77;
const OPEN_PANEL = 80;
const OTHER_OPENCUA_PROCESS = 777;

interface Focus {
	focusedWindowId: number | undefined;
	sheetOwnerWindowId: number | undefined;
	sheetRootWindowId?: number;
	dialog?: { readonly role: string; readonly title?: string };
}

/** The app as AppKit keeps it: a window made key hands its keys to the sheet attached to it. */
const app = vi.hoisted(() => ({
	sheets: new Map<number, number>(),
	focus: { focusedWindowId: undefined, sheetOwnerWindowId: undefined } as Focus,
	makeKey(windowId: number): void {
		const sheet = app.sheets.get(windowId);
		app.focus =
			sheet === undefined
				? { focusedWindowId: windowId, sheetOwnerWindowId: undefined }
				: { focusedWindowId: sheet, sheetOwnerWindowId: windowId, dialog: { role: "AXSheet", title: "Save" } };
	},
}));

const accessibilityMock = vi.hoisted(() => ({
	focusedElementInWebArea: vi.fn(() => false),
	focusedWindowIdForPid: vi.fn(() => app.focus.focusedWindowId),
	focusedWindowIdsForObservationPid: vi.fn(() => app.focus),
	focusedWindowIsModal: vi.fn(() => app.focus.dialog !== undefined),
	focusedWindowShowsFilePanel: vi.fn(() => false),
	focusWindowInApp: vi.fn<(pid: number, windowId: number) => boolean>(() => false),
	raiseWindowInApp: vi.fn(() => true),
	windowTitlesForPid: vi.fn(
		() =>
			new Map([
				[A_TXT.id, "a.txt"],
				[B_TXT.id, "b.txt"],
			]),
	),
}));
const coreGraphicsMock = vi.hoisted(() => ({
	getCurrentCursorPosition: vi.fn(() => ({ x: 1, y: 2 })),
	postKeyboardEvent: vi.fn(),
	postMouseEvent: vi.fn(),
	postScrollEvent: vi.fn(),
	postUnicodeText: vi.fn(),
	warpCursorPosition: vi.fn(),
}));
const skyLightMock = vi.hoisted(() => ({
	focusGuardFor: vi.fn<() => { readonly previousPsn: Buffer; readonly targetPsn: Buffer } | null>(),
	setProcessAppActive: vi.fn<(psn: Buffer, windowId: number, active: boolean) => boolean>(),
}));

vi.mock("./macos-ffi/accessibility.js", () => accessibilityMock);
vi.mock("./macos-ffi/file-panel-service.js", () => ({
	filePanelServicePid: () => undefined,
	filePanelServiceShowsWindow: () => false,
}));
vi.mock("./macos-ffi/lock-screen.js", () => ({ isScreenLocked: () => false }));
vi.mock("./macos-ffi/skylight.js", () => ({
	focusGuardFor: skyLightMock.focusGuardFor,
	frontProcessSerialNumber: () => null,
	setProcessAppActive: skyLightMock.setProcessAppActive,
}));
vi.mock("./macos-ffi/coregraphics.js", () => ({
	K_CG_EVENT_FLAG_MASK_ALTERNATE: 0x00080000,
	K_CG_EVENT_FLAG_MASK_COMMAND: 0x00100000,
	K_CG_EVENT_FLAG_MASK_CONTROL: 0x00040000,
	K_CG_EVENT_FLAG_MASK_SHIFT: 0x00020000,
	...coreGraphicsMock,
}));

const { runInInputScope } = await import("../computer/input-scope.js");
const { appTurnQueuePath } = await import("./app-turn.js");
const {
	keyFocusElsewhere,
	MacOSInputController,
	setAppTurnsForTesting,
	setFocusStealWatcherForTesting,
	setKeyboardPidResolverForTesting,
	setOnscreenWindowIdsSourceForTesting,
	setWindowSessionOwnerForTesting,
} = await import("./macos-input.js");
const { setOpenWindowsSourceForTesting } = await import("./macos-open-windows.js");

setFocusStealWatcherForTesting(() => undefined);
setKeyboardPidResolverForTesting((pid) => pid);
setOpenWindowsSourceForTesting(() =>
	[A_TXT, B_TXT].map((window) => ({
		id: window.id,
		owner: { processId: PID, name: "TextEdit" },
		title: "",
		bounds: window.bounds,
		layer: 0,
	})),
);

const PERSON_IN_FRONT = { previousPsn: Buffer.from("person"), targetPsn: Buffer.from("app") };

const boundTo = <T>(window: { readonly id: number }, work: () => Promise<T>): Promise<T> =>
	runInInputScope({ target: { pid: PID, windowId: window.id } }, work);

function backgroundController(backgroundActivation = true) {
	return new MacOSInputController(PID, undefined, () => false, undefined, "background", backgroundActivation);
}

const namedKey = (window: { readonly id: number }): number =>
	skyLightMock.setProcessAppActive.mock.calls.filter(([, windowId, active]) => windowId === window.id && active)
		.length;

beforeEach(() => {
	vi.clearAllMocks();
	app.sheets = new Map([[A_TXT.id, SAVE_SHEET_OF_A]]);
	app.makeKey(A_TXT.id);
	setOnscreenWindowIdsSourceForTesting(() => [SAVE_SHEET_OF_A, A_TXT.id, B_TXT.id]);
	skyLightMock.focusGuardFor.mockReturnValue(PERSON_IN_FRONT);
	skyLightMock.setProcessAppActive.mockImplementation((_psn, windowId, active) => {
		if (active) app.makeKey(windowId);
		return true;
	});
	setWindowSessionOwnerForTesting((pid, windowId) => (pid === PID && windowId === A_TXT.id ? "agent-a" : undefined));
});

afterEach(() => {
	setWindowSessionOwnerForTesting(undefined);
});

describe("#given another session's Save sheet on a.txt holds the app's focus, behind the person's app, while this session is bound to b.txt", () => {
	it("#when keys are pressed for b.txt #then b.txt is named key at once, without a raise, and the keys go to it", async () => {
		const controller = backgroundController();
		try {
			await boundTo(B_TXT, () => controller.pressKey("Return"));

			expect(skyLightMock.setProcessAppActive).toHaveBeenCalledWith(
				PERSON_IN_FRONT.targetPsn,
				SAVE_SHEET_OF_A,
				false,
			);
			expect(namedKey(B_TXT)).toBe(1);
			expect(coreGraphicsMock.postKeyboardEvent).toHaveBeenCalledWith(
				expect.objectContaining({ targetPid: PID, targetWindow: B_TXT }),
			);
			expect(accessibilityMock.raiseWindowInApp).not.toHaveBeenCalled();
		} finally {
			controller.close();
		}
	});

	it("#when File > Save runs for b.txt #then it runs once b.txt is the key window", async () => {
		const controller = backgroundController();
		const save = vi.fn(async () => app.focus.focusedWindowId);
		try {
			await expect(boundTo(B_TXT, () => controller.withWindowCommand(PID, B_TXT, () => false, save))).resolves.toBe(
				B_TXT.id,
			);
			expect(accessibilityMock.raiseWindowInApp).not.toHaveBeenCalled();
		} finally {
			controller.close();
		}
	});

	it("#when the other session then presses keys for a.txt #then a.txt is made key again and its sheet takes them", async () => {
		const controller = backgroundController();
		try {
			await boundTo(B_TXT, () => controller.pressKey("x"));
			coreGraphicsMock.postKeyboardEvent.mockClear();

			await boundTo(A_TXT, () => controller.pressKey("Return"));

			// Named once to make it key and once for the activation hold; a window that never follows is named ten times.
			expect(namedKey(A_TXT)).toBeGreaterThanOrEqual(1);
			expect(namedKey(A_TXT)).toBeLessThanOrEqual(2);
			expect(app.focus).toMatchObject({ focusedWindowId: SAVE_SHEET_OF_A, sheetOwnerWindowId: A_TXT.id });
			expect(coreGraphicsMock.postKeyboardEvent).toHaveBeenCalledWith(
				expect.objectContaining({ targetPid: PID, targetWindow: A_TXT, keyDown: true }),
			);
		} finally {
			controller.close();
		}
	});

	it("#when Go to Folder is open on a.txt's own Save sheet #then keys for a.txt go to it at once, with no refusal and no switch", async () => {
		app.focus = {
			focusedWindowId: GO_TO_SHEET_ON_SAVE_OF_A,
			sheetOwnerWindowId: SAVE_SHEET_OF_A,
			sheetRootWindowId: A_TXT.id,
			dialog: { role: "AXSheet", title: "Go to Folder" },
		};
		expect(keyFocusElsewhere(PID, A_TXT.id)).toBeUndefined();
		expect(keyFocusElsewhere(PID, B_TXT.id)).toMatchObject({ windowId: A_TXT.id });
		const controller = backgroundController();
		try {
			await boundTo(A_TXT, () => controller.pressKey("Return"));

			// At most the activation hold's one naming; switching key windows would name it again.
			expect(namedKey(A_TXT)).toBeLessThanOrEqual(1);
			expect(coreGraphicsMock.postKeyboardEvent).toHaveBeenCalledWith(
				expect.objectContaining({ targetPid: PID, targetWindow: A_TXT, keyDown: true }),
			);
		} finally {
			controller.close();
		}
	});

	it("#when Go to Folder is open on a.txt's Save sheet and the call observed that Save sheet #then its keys go to Go to Folder, with no refusal and no switch", async () => {
		const saveSheet = { id: SAVE_SHEET_OF_A, bounds: { x: 120, y: 120, width: 560, height: 300 } };
		setOpenWindowsSourceForTesting(() =>
			[A_TXT, B_TXT, saveSheet].map((window) => ({
				id: window.id,
				owner: { processId: PID, name: "TextEdit" },
				title: "",
				bounds: window.bounds,
				layer: 0,
			})),
		);
		app.focus = {
			focusedWindowId: GO_TO_SHEET_ON_SAVE_OF_A,
			sheetOwnerWindowId: SAVE_SHEET_OF_A,
			sheetRootWindowId: A_TXT.id,
			dialog: { role: "AXSheet", title: "Go to Folder" },
		};
		const controller = backgroundController();
		try {
			expect(keyFocusElsewhere(PID, SAVE_SHEET_OF_A)).toBeUndefined();

			await boundTo(saveSheet, () => controller.pressKey("Return"));

			expect(namedKey(saveSheet)).toBeLessThanOrEqual(1);
			expect(app.focus.focusedWindowId).toBe(GO_TO_SHEET_ON_SAVE_OF_A);
			expect(coreGraphicsMock.postKeyboardEvent).toHaveBeenCalledWith(
				expect.objectContaining({ targetPid: PID, targetWindow: saveSheet, keyDown: true }),
			);
		} finally {
			controller.close();
			setOpenWindowsSourceForTesting(() =>
				[A_TXT, B_TXT].map((window) => ({
					id: window.id,
					owner: { processId: PID, name: "TextEdit" },
					title: "",
					bounds: window.bounds,
					layer: 0,
				})),
			);
		}
	});

	it("#when the app cannot be told it is active (background activation off) #then AXMain and AXFocused on b.txt make it key", async () => {
		accessibilityMock.focusWindowInApp.mockImplementation((_pid, windowId) => {
			app.makeKey(windowId);
			return true;
		});
		const controller = backgroundController(false);
		try {
			await boundTo(B_TXT, () => controller.pressKey("Return"));

			expect(accessibilityMock.focusWindowInApp).toHaveBeenCalledWith(PID, B_TXT.id);
			expect(skyLightMock.setProcessAppActive).not.toHaveBeenCalled();
			expect(coreGraphicsMock.postKeyboardEvent).toHaveBeenCalledWith(
				expect.objectContaining({ targetPid: PID, targetWindow: B_TXT }),
			);
			expect(accessibilityMock.raiseWindowInApp).not.toHaveBeenCalled();
		} finally {
			controller.close();
		}
	});
});

describe("#given the same Save sheet while the app is the person's own front app", () => {
	it("#when keys are pressed for b.txt #then they are refused at once, naming the window and session holding the focus, and its key window is left alone", async () => {
		skyLightMock.focusGuardFor.mockReturnValue(null);
		const controller = backgroundController();
		try {
			const refusal = await boundTo(B_TXT, () => controller.pressKey("Return")).catch((error: unknown) => error);

			expect(refusal).toMatchObject({
				code: "KEY_FOCUS_NOT_OWNED",
				delivery: "not_sent",
				retry: "safe",
				evidence: { focus_window_id: A_TXT.id, focus_session: "agent-a" },
			});
			const message = (refusal as Error).message;
			expect(message).toContain("not the verified focused window");
			expect(message).toContain('window 71 ("a.txt")');
			expect(message).toContain('"agent-a"');
			expect(skyLightMock.setProcessAppActive).not.toHaveBeenCalled();
			expect(accessibilityMock.focusWindowInApp).not.toHaveBeenCalled();
			expect(coreGraphicsMock.postKeyboardEvent).not.toHaveBeenCalled();
		} finally {
			controller.close();
		}
	});
});

describe("#given an app-modal Open panel holds the app's focus behind the person's app", () => {
	it("#when keys are pressed for b.txt #then they are refused at once naming the dialog, and no window is named key over it", async () => {
		app.focus = {
			focusedWindowId: OPEN_PANEL,
			sheetOwnerWindowId: undefined,
			dialog: { role: "AXDialog", title: "Open" },
		};
		const controller = backgroundController();
		try {
			const refusal = await boundTo(B_TXT, () => controller.pressKey("Return")).catch((error: unknown) => error);

			expect(refusal).toMatchObject({
				code: "KEY_FOCUS_NOT_OWNED",
				delivery: "not_sent",
				evidence: { focus_window_id: OPEN_PANEL },
			});
			expect((refusal as Error).message).toContain(`window ${OPEN_PANEL}`);
			expect((refusal as Error).message).toContain('"Open"');
			expect(namedKey(B_TXT)).toBe(0);
			expect(accessibilityMock.focusWindowInApp).not.toHaveBeenCalled();
			expect(coreGraphicsMock.postKeyboardEvent).not.toHaveBeenCalled();
		} finally {
			controller.close();
		}
	});
});

describe("#given the input turns a controller keeps for apps behind the person's", () => {
	let stateDir = "";
	const clock = { time: 90_000 };

	beforeEach(() => {
		stateDir = mkdtempSync(join(tmpdir(), "opencua-focus-turn-"));
		clock.time = 90_000;
		setAppTurnsForTesting({
			stateDir: () => stateDir,
			waitMs: 1_000,
			clock: {
				now: () => clock.time,
				sleep: async (milliseconds) => {
					clock.time += milliseconds;
				},
			},
			identify: (pid) =>
				pid === process.pid ? "this-process" : pid === OTHER_OPENCUA_PROCESS ? "started-777" : undefined,
		});
	});

	afterEach(() => {
		setAppTurnsForTesting(undefined);
		rmSync(stateDir, { recursive: true, force: true });
	});

	it("#when the app's turn is free #then the action runs in it and the turn is free again afterwards", async () => {
		const controller = backgroundController();
		const turns = controller.keepAppTurns();
		const queueAtPost: boolean[] = [];
		coreGraphicsMock.postKeyboardEvent.mockImplementation(() => {
			queueAtPost.push(existsSync(appTurnQueuePath(stateDir, PID)));
		});
		try {
			await turns.turn(PID, () => boundTo(B_TXT, () => controller.pressKey("Return")));
			await turns.release();

			expect(queueAtPost).toEqual([true, true]);
			expect(existsSync(appTurnQueuePath(stateDir, PID))).toBe(false);
		} finally {
			controller.close();
		}
	});

	it("#when another opencua session keeps the turn past the wait #then the action is refused unsent, naming that session, how long it has held the turn and the window holding the focus", async () => {
		const path = appTurnQueuePath(stateDir, PID);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(
			path,
			JSON.stringify({
				queue: [
					{
						id: "their-batch",
						pid: OTHER_OPENCUA_PROCESS,
						startedAt: "started-777",
						session: "agent-a",
						queuedAt: clock.time - 9_000,
						grantedAt: clock.time - 9_000,
					},
				],
			}),
		);
		const controller = backgroundController();
		const turns = controller.keepAppTurns();
		const work = vi.fn(async () => "never");
		try {
			const refusal = await turns.turn(PID, work).catch((error: unknown) => error);

			expect(refusal).toMatchObject({
				code: "APP_TURN_BUSY",
				delivery: "not_sent",
				retry: "safe",
				holder: { pid: OTHER_OPENCUA_PROCESS, session: "agent-a", heldMs: 10_000 },
			});
			expect((refusal as Error).message).toContain('window 71 ("a.txt")');
			expect(work).not.toHaveBeenCalled();
			expect(coreGraphicsMock.postKeyboardEvent).not.toHaveBeenCalled();
		} finally {
			await turns.release();
			controller.close();
		}
	});

	it("#when delivery is attended #then input takes no app turn: it already goes one at a time through the front app", async () => {
		const controller = new MacOSInputController(PID, undefined, () => false, undefined, "attended");
		try {
			await expect(controller.keepAppTurns().turn(PID, async () => "ran")).resolves.toBe("ran");
			expect(existsSync(dirname(appTurnQueuePath(stateDir, PID)))).toBe(false);
		} finally {
			controller.close();
		}
	});
});

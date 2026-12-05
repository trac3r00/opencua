import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi } from "@opencua/test-support";

const FINDER = 1234;
const PANEL_SERVICE = 5678;
const RETURN_KEY_CODE = 36;
const ALPHA = { id: 71, bounds: { x: 100, y: 100, width: 600, height: 400 } };
const BETA = { id: 72, bounds: { x: 140, y: 130, width: 600, height: 400 } };
/** A row's name field of either window: the two overlap, so it lies inside both frames. */
const EDITOR = { id: 90, bounds: { x: 300, y: 260, width: 74, height: 23 } };
const SAVE_SHEET_OF_BETA = { id: 80, bounds: { x: 200, y: 160, width: 480, height: 300 } };
const SERVICE_PANEL_OF_BETA = { id: 81, bounds: SAVE_SHEET_OF_BETA.bounds };
const OPEN_PANEL = 85;
const SERVICE_PANEL_OF_ALPHA = { id: 83, bounds: { x: 120, y: 120, width: 480, height: 300 } };

interface Focus {
	readonly focusedWindowId: number | undefined;
	readonly sheetOwnerWindowId: number | undefined;
	readonly focusedElementWindowId?: number;
	readonly dialog?: { readonly role: string; readonly title?: string };
}

/**
 * Finder as it behaved live: one key window for the whole app; a name edited in place is a text field in an untitled
 * window stacked directly above the window it edits in, while the app names no focused window; making another window
 * key ends that edit, and a window made key hands its keys to the sheet attached to it. `order` is front to back.
 */
const app = vi.hoisted(() => ({
	focus: { focusedWindowId: undefined, sheetOwnerWindowId: undefined } as Focus,
	order: [] as number[],
	editorHost: undefined as number | undefined,
	sheets: new Map<number, Focus>(),
	followsBeingNamedKey: true,
	showsPanel: false,
	serviceFocus: undefined as number | undefined,
	panels: [] as { windowId: number; title?: string; appModal: boolean }[],
	makeKey(windowId: number): void {
		app.closeEditor();
		app.focus = app.sheets.get(windowId) ?? { focusedWindowId: windowId, sheetOwnerWindowId: undefined };
		app.order = [windowId, ...app.order.filter((id) => id !== windowId)];
	},
	openEditor(hostId: number): void {
		app.closeEditor();
		app.editorHost = hostId;
		app.order.splice(app.order.indexOf(hostId), 0, 90);
		app.focus = { focusedWindowId: undefined, sheetOwnerWindowId: undefined, focusedElementWindowId: 90 };
	},
	closeEditor(): void {
		app.editorHost = undefined;
		app.order = app.order.filter((id) => id !== 90);
	},
}));

/** Every key and character posted, with what held the app's keys at that moment. */
const posted = vi.hoisted(() => [] as { readonly pid: number | undefined; readonly into: string }[]);
const holdingKeys = (): string =>
	app.focus.focusedWindowId === undefined
		? app.editorHost === undefined
			? "nothing"
			: `editor of ${app.editorHost}`
		: `window ${app.focus.focusedWindowId}`;

const accessibilityMock = vi.hoisted(() => ({
	focusedCaretFrame: vi.fn(() => undefined),
	focusedElementInWebArea: vi.fn(() => false),
	focusedWindowIdForPid: vi.fn((pid: number) => (pid === 5678 ? app.serviceFocus : app.focus.focusedWindowId)),
	focusedWindowIdsForObservationPid: vi.fn(() => app.focus),
	focusedWindowIsModal: vi.fn(() => app.focus.dialog !== undefined),
	focusedWindowShowsFilePanel: vi.fn(() => app.showsPanel),
	focusWindowInApp: vi.fn<(pid: number, windowId: number) => boolean>(() => false),
	panelWindowsForPid: vi.fn(() => app.panels),
	raiseWindowInApp: vi.fn(() => true),
	windowTitlesForPid: vi.fn(
		() =>
			new Map([
				[71, "alpha"],
				[72, "beta"],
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
const panelService = vi.hoisted(() => ({ pid: undefined as number | undefined }));
const listedWindows = vi.hoisted(() => ({ all: [] as { id: number; bounds: unknown; ownerPid?: number }[] }));

vi.mock("./macos-ffi/accessibility.js", () => accessibilityMock);
vi.mock("./macos-ffi/file-panel-service.js", () => ({
	filePanelServicePid: () => panelService.pid,
	filePanelServiceWindowOrder: () => (panelService.pid === undefined ? "none" : "front"),
}));
vi.mock("./macos-ffi/window-list.js", () => ({
	listWindows: () => listedWindows.all,
	listOnscreenWindows: () => [],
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
const {
	MacOSInputController,
	describePanelInTheWay,
	setAppTurnsForTesting,
	setFocusStealWatcherForTesting,
	setOnscreenWindowIdsSourceForTesting,
	setWindowSessionOwnerForTesting,
} = await import("./macos-input.js");
const { setOpenWindowsSourceForTesting } = await import("./macos-open-windows.js");

setFocusStealWatcherForTesting(() => undefined);
setOnscreenWindowIdsSourceForTesting(() => app.order);
setOpenWindowsSourceForTesting(() =>
	[ALPHA, BETA, EDITOR]
		.filter((window) => app.order.includes(window.id))
		.map((window) => ({
			id: window.id,
			owner: { processId: FINDER, name: "Finder" },
			title: "",
			bounds: window.bounds,
			layer: 0,
		})),
);

const PERSON_IN_FRONT = { previousPsn: Buffer.from("person"), targetPsn: Buffer.from("finder") };

const boundTo = <T>(window: { readonly id: number }, work: () => Promise<T>): Promise<T> =>
	runInInputScope({ target: { pid: FINDER, windowId: window.id } }, work);

const namedKey = (window: { readonly id: number }): number =>
	skyLightMock.setProcessAppActive.mock.calls.filter(([, windowId, active]) => windowId === window.id && active)
		.length;

let stateDir = "";
let controller: InstanceType<typeof MacOSInputController>;

/** One action of this session on beta: it takes the app's input turn, acts, and lets the turn go. */
async function act<T>(work: () => Promise<T>): Promise<T> {
	const turns = controller.keepAppTurns();
	try {
		return await turns.turn(FINDER, () => boundTo(BETA, work));
	} finally {
		await turns.release();
	}
}

const refusalOf = async (work: () => Promise<unknown>): Promise<string> => {
	const refusal = await act(work).catch((error: unknown) => error);
	expect(refusal).toBeInstanceOf(Error);
	return (refusal as Error).message;
};

beforeEach(() => {
	vi.clearAllMocks();
	posted.length = 0;
	app.followsBeingNamedKey = true;
	app.sheets = new Map();
	app.showsPanel = false;
	app.serviceFocus = undefined;
	app.panels = [];
	app.editorHost = undefined;
	app.order = [ALPHA.id, BETA.id];
	app.focus = { focusedWindowId: ALPHA.id, sheetOwnerWindowId: undefined };
	panelService.pid = undefined;
	listedWindows.all = [];
	accessibilityMock.focusWindowInApp.mockImplementation(() => false);
	skyLightMock.focusGuardFor.mockReturnValue(PERSON_IN_FRONT);
	skyLightMock.setProcessAppActive.mockImplementation((_psn, windowId, active) => {
		if (active && app.followsBeingNamedKey) app.makeKey(windowId);
		return true;
	});
	coreGraphicsMock.postUnicodeText.mockImplementation((_text: string, pid: number | undefined) => {
		posted.push({ pid, into: holdingKeys() });
	});
	coreGraphicsMock.postKeyboardEvent.mockImplementation(
		(event: { readonly keyCode: number; readonly keyDown: boolean; readonly targetPid: number | undefined }) => {
			if (!event.keyDown) return;
			posted.push({ pid: event.targetPid, into: holdingKeys() });
			// Return on a selected row starts editing its name; Return in the editor commits and closes it.
			if (event.keyCode !== RETURN_KEY_CODE) return;
			if (app.editorHost !== undefined) {
				app.makeKey(app.editorHost);
			} else if (app.focus.focusedWindowId !== undefined) {
				app.openEditor(app.focus.focusedWindowId);
			}
		},
	);
	setWindowSessionOwnerForTesting((pid, windowId) =>
		pid === FINDER && (windowId === ALPHA.id || windowId === OPEN_PANEL) ? "agent-a" : undefined,
	);
	stateDir = mkdtempSync(join(tmpdir(), "opencua-key-ownership-"));
	setAppTurnsForTesting({ stateDir: () => stateDir });
	controller = new MacOSInputController(FINDER, undefined, () => false, undefined, "background", true);
});

afterEach(() => {
	controller.close();
	setAppTurnsForTesting(undefined);
	setWindowSessionOwnerForTesting(undefined);
	rmSync(stateDir, { recursive: true, force: true });
});

describe("#given another session's rename editor is open in alpha, which overlaps this session's window beta", () => {
	beforeEach(() => {
		app.openEditor(ALPHA.id);
	});

	it("#when this session types a name and presses Return for beta #then no key goes into alpha's editor: beta is made key first", async () => {
		await act(() => controller.typeText("Itinerary"));
		await act(() => controller.pressKey("Return"));

		expect(posted.length).toBe(10);
		expect(posted.filter((key) => key.into !== `window ${BETA.id}`)).toEqual([]);
		expect(namedKey(BETA)).toBeGreaterThanOrEqual(1);
	});

	it("#when the app does not make beta key #then the keys are refused unsent, naming alpha and the session it belongs to", async () => {
		app.followsBeingNamedKey = false;

		const message = await refusalOf(() => controller.typeText("Itinerary"));

		expect(message).toContain(`window ${ALPHA.id} ("alpha")`);
		expect(message).toContain('"agent-a"');
		expect(posted).toEqual([]);
	});

	it("#when text is written to the app's focused element instead of typed #then beta does not hold the keys, so nothing may be written there", async () => {
		await expect(act(() => controller.holdsKeysFor(FINDER, BETA.id))).resolves.toBe(false);
	});
});

describe("#given this session's own window beta is key", () => {
	beforeEach(() => {
		app.makeKey(BETA.id);
	});

	it("#when one batch presses Return, types a name and presses Return #then every key goes to beta or the editor that Return opened in it, and beta is never named key over that editor", async () => {
		await act(async () => {
			await controller.pressKey("Return");
			skyLightMock.setProcessAppActive.mockClear();
			await controller.typeText("Notes");
			await controller.pressKey("Return");
		});

		expect(posted.map((key) => key.into)).toEqual([
			`window ${BETA.id}`,
			...Array.from({ length: 6 }, () => `editor of ${BETA.id}`),
		]);
		expect(namedKey(BETA)).toBe(0);
	});

	it("#when Return opens the editor in one call and the name is typed in the next #then the editor is still this session's and takes the name", async () => {
		await act(() => controller.pressKey("Return"));
		skyLightMock.setProcessAppActive.mockClear();

		await act(() => controller.typeText("Notes"));

		expect(posted.slice(1).map((key) => key.into)).toEqual(Array.from({ length: 5 }, () => `editor of ${BETA.id}`));
		expect(namedKey(BETA)).toBe(0);
	});

	it("#when the editor opens a moment after the turn that asked for it ended, as File > New Folder's does #then it is still this session's and takes the name", async () => {
		await act(() =>
			controller.withWindowCommand(
				FINDER,
				BETA,
				() => false,
				async () => undefined,
			),
		);
		app.openEditor(BETA.id);
		skyLightMock.setProcessAppActive.mockClear();

		await act(() => controller.typeText("Notes"));

		expect(posted.map((key) => key.into)).toEqual(Array.from({ length: 5 }, () => `editor of ${BETA.id}`));
		expect(namedKey(BETA)).toBe(0);
	});

	it("#when another session's input ends the editor between this session's calls #then the next keys are refused once, and a retry reaches beta", async () => {
		await act(() => controller.pressKey("Return"));
		app.makeKey(ALPHA.id);
		posted.length = 0;

		const message = await refusalOf(() => controller.typeText("Notes"));

		expect(message).toContain("is no longer open");
		expect(posted).toEqual([]);

		await act(() => controller.pressKey("Down"));
		expect(posted).toEqual([{ pid: FINDER, into: `window ${BETA.id}` }]);
	});

	it("#when the app moves its keys to alpha while a long text is typed #then the rest of the text is not sent", async () => {
		coreGraphicsMock.postUnicodeText.mockImplementation((_text: string, pid: number | undefined) => {
			posted.push({ pid, into: holdingKeys() });
			if (posted.length === 3) {
				app.followsBeingNamedKey = false;
				app.makeKey(ALPHA.id);
			}
		});

		const message = await refusalOf(() => controller.typeText("a".repeat(40)));

		expect(message).toContain("keyboard input stopped");
		expect(posted.length).toBeLessThanOrEqual(8);
		expect(posted.filter((key) => key.into !== `window ${BETA.id}`).length).toBeLessThanOrEqual(5);
	});
});

describe("#given an editor is already open in this session's window beta that this session did not open", () => {
	beforeEach(() => {
		app.makeKey(BETA.id);
		app.openEditor(BETA.id);
	});

	it("#when this session presses keys for beta #then they are refused unsent, and beta is not named key, which would end that edit", async () => {
		const message = await refusalOf(() => controller.typeText("Notes"));

		expect(message).toContain("this session did not open");
		expect(posted).toEqual([]);
		expect(namedKey(BETA)).toBe(0);
		expect(app.editorHost).toBe(BETA.id);
	});
});

describe("#given the app's Save panels are drawn by one service process, whose key window takes the keys posted to it", () => {
	const openSaveSheetOnBeta = (): void => {
		app.sheets.set(BETA.id, {
			focusedWindowId: SAVE_SHEET_OF_BETA.id,
			sheetOwnerWindowId: BETA.id,
			dialog: { role: "AXSheet", title: "save" },
		});
		app.makeKey(BETA.id);
		app.showsPanel = true;
	};

	beforeEach(() => {
		panelService.pid = PANEL_SERVICE;
		listedWindows.all = [
			{ ...BETA, ownerPid: FINDER },
			{ ...SAVE_SHEET_OF_BETA, ownerPid: FINDER },
			{ ...SERVICE_PANEL_OF_BETA, ownerPid: PANEL_SERVICE },
			{ ...SERVICE_PANEL_OF_ALPHA, ownerPid: PANEL_SERVICE },
		];
	});

	it("#when beta's own Save sheet has the app's focus and the service's key window is that sheet's panel #then the keys go to the service", async () => {
		openSaveSheetOnBeta();
		app.serviceFocus = SERVICE_PANEL_OF_BETA.id;

		await act(() => controller.pressKey("Return"));

		expect(posted.map((key) => key.pid)).toEqual([PANEL_SERVICE]);
	});

	it("#when the service's key window stays another session's panel #then the keys are refused unsent", async () => {
		openSaveSheetOnBeta();
		app.serviceFocus = SERVICE_PANEL_OF_ALPHA.id;

		const message = await refusalOf(() => controller.pressKey("Return"));

		expect(message).toContain("another panel");
		expect(posted).toEqual([]);
	});

	it("#when the service names no key window #then the keys are refused unsent: nothing proves they would reach beta's sheet", async () => {
		openSaveSheetOnBeta();
		app.serviceFocus = undefined;

		const message = await refusalOf(() => controller.pressKey("Return"));

		expect(message).toContain("nothing was sent");
		expect(posted).toEqual([]);
	});

	it("#when the service names no key window, which it does only once its app has been active #then the app is told it is active for beta's sheet and at once told otherwise, and only then do the keys go to the service", async () => {
		openSaveSheetOnBeta();
		app.serviceFocus = undefined;
		const order: string[] = [];
		skyLightMock.setProcessAppActive.mockImplementation((_psn, windowId, active) => {
			order.push(`${active ? "active" : "inactive"}:${windowId}`);
			if (active && windowId === SAVE_SHEET_OF_BETA.id) app.serviceFocus = SERVICE_PANEL_OF_BETA.id;
			else if (active) app.makeKey(windowId);
			return true;
		});
		coreGraphicsMock.postKeyboardEvent.mockImplementation(
			(event: { readonly keyDown: boolean; readonly targetPid: number | undefined }) => {
				if (event.keyDown) order.push(`key:${event.targetPid}`);
			},
		);

		await act(() => controller.pressKey("Return"));

		const claim = order.indexOf(`active:${SAVE_SHEET_OF_BETA.id}`);
		expect(claim).toBeGreaterThanOrEqual(0);
		expect(order[claim + 1]).toBe(`inactive:${SAVE_SHEET_OF_BETA.id}`);
		expect(order.filter((entry) => entry.startsWith("key:"))).toEqual([`key:${PANEL_SERVICE}`]);
		expect(order.indexOf(`key:${PANEL_SERVICE}`)).toBeGreaterThan(claim + 1);
	});

	it("#when telling the app it is not active before the keys moves the service's key window to alpha's panel #then the keys are refused unsent", async () => {
		app.sheets.set(BETA.id, {
			focusedWindowId: SAVE_SHEET_OF_BETA.id,
			sheetOwnerWindowId: BETA.id,
			dialog: { role: "AXSheet", title: "save" },
		});
		app.showsPanel = true;
		app.serviceFocus = SERVICE_PANEL_OF_BETA.id;
		skyLightMock.setProcessAppActive.mockImplementation((_psn, windowId, active) => {
			if (active) app.makeKey(windowId);
			else if (windowId === BETA.id) app.serviceFocus = SERVICE_PANEL_OF_ALPHA.id;
			return true;
		});

		const message = await refusalOf(() => controller.pressKey("Return"));

		expect(message).toContain("another panel");
		expect(posted).toEqual([]);
	});

	it("#when another sheet of the app lies at the very place of beta's sheet #then the keys are refused unsent, since either could take them", async () => {
		openSaveSheetOnBeta();
		app.serviceFocus = SERVICE_PANEL_OF_BETA.id;
		listedWindows.all.push({ id: 86, bounds: SAVE_SHEET_OF_BETA.bounds, ownerPid: FINDER });

		const message = await refusalOf(() => controller.pressKey("Return"));

		expect(message).toContain("window 86");
		expect(posted).toEqual([]);
	});

	it("#when the service's key window moves to alpha's panel while a name is typed #then the rest of the text is not sent", async () => {
		openSaveSheetOnBeta();
		app.serviceFocus = SERVICE_PANEL_OF_BETA.id;
		coreGraphicsMock.postUnicodeText.mockImplementation((_text: string, pid: number | undefined) => {
			posted.push({ pid, into: holdingKeys() });
			if (posted.length === 3) app.serviceFocus = SERVICE_PANEL_OF_ALPHA.id;
		});

		const message = await refusalOf(() => controller.typeText("a".repeat(40)));

		expect(message).toContain("keyboard input stopped");
		expect(posted.length).toBeLessThanOrEqual(8);
	});

	it("#when beta itself has the focus and the panel in front is another session's #then the keys go to the app, not into that panel", async () => {
		app.makeKey(BETA.id);
		app.serviceFocus = SERVICE_PANEL_OF_ALPHA.id;

		await act(() => controller.pressKey("Down"));

		expect(posted).toEqual([{ pid: FINDER, into: `window ${BETA.id}` }]);
	});
});

describe("#given another session's Open panel, a window of its own, has the app's focus", () => {
	const focusOpenPanel = (appModal: boolean): void => {
		app.focus = {
			focusedWindowId: OPEN_PANEL,
			sheetOwnerWindowId: undefined,
			dialog: { role: "AXWindow", title: "Open", ...(appModal ? { appModal: true as const } : {}) },
		};
		app.panels = [{ windowId: OPEN_PANEL, title: "Open", appModal }];
	};

	it("#when the panel is not modal, as two Open panels side by side are not #then beta is made key and takes the keys", async () => {
		focusOpenPanel(false);

		await act(() => controller.pressKey("Down"));

		expect(posted).toEqual([{ pid: FINDER, into: `window ${BETA.id}` }]);
	});

	it("#when the panel is modal for the whole app #then the keys are refused saying so, and no window is named key over it", async () => {
		focusOpenPanel(true);

		const message = await refusalOf(() => controller.pressKey("Down"));

		expect(message).toContain("modal for the whole app");
		expect(message).toContain(`window ${OPEN_PANEL}`);
		expect(posted).toEqual([]);
		expect(namedKey(BETA)).toBe(0);
	});

	it("#when a window command of beta reads disabled #then the panel in the way is named with its session, and whether it is modal", () => {
		focusOpenPanel(true);
		expect(describePanelInTheWay(FINDER, BETA.id)).toContain(`window ${OPEN_PANEL} ("Open") is open in this app`);
		expect(describePanelInTheWay(FINDER, BETA.id)).toContain('another session ("agent-a")');
		expect(describePanelInTheWay(FINDER, BETA.id)).toContain("modal for the whole app");

		focusOpenPanel(false);
		expect(describePanelInTheWay(FINDER, BETA.id)).not.toContain("modal for the whole app");
		expect(describePanelInTheWay(FINDER, OPEN_PANEL)).toBeUndefined();
	});
});

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { vi } from "@opencua/test-support";
import { IPHONE_MIRRORING_BUNDLE_ID } from "./iphone-mirroring.js";

const coreGraphicsMock = vi.hoisted(() => ({
	getCurrentCursorPosition: vi.fn(() => ({ x: 1, y: 2 })),
	postKeyboardEvent: vi.fn(),
	postMouseEvent: vi.fn(),
	postScrollEvent: vi.fn(),
	postUnicodeText: vi.fn(),
	warpCursorPosition: vi.fn(),
}));

vi.mock("./macos-ffi/lock-screen.js", () => ({ isScreenLocked: () => false }));
vi.mock("./user-presence.js", () => ({ readUserPresence: () => ({ present: false, thresholdSeconds: 0 }) }));
vi.mock("./window-minimized.js", () => ({ windowMinimizedState: () => false }));
vi.mock("koffi", () => {
	throw new Error("The mirroring keyboard fixture must not load native bindings");
});

const FAKE_MIRROR_PID = 777;
const FAKE_OTHER_PID = 888;
const FAKE_WINDOW_ID = 909;

vi.mock("./macos-ffi/workspace.js", () => ({
	activateApplication: vi.fn(() => true),
	applicationIsHidden: () => false,
	runningBundleId: (pid: number) => (pid === FAKE_MIRROR_PID ? IPHONE_MIRRORING_BUNDLE_ID : "com.apple.TextEdit"),
}));

vi.mock("./macos-ffi/skylight.js", () => ({
	focusGuardFor: () => null,
}));

vi.mock("./macos-ffi/accessibility.js", () => ({
	raiseWindowInApp: vi.fn(() => true),
	focusedWindowIdForPid: (pid: number) =>
		pid === FAKE_MIRROR_PID ? FAKE_WINDOW_ID : pid === FAKE_OTHER_PID ? FAKE_WINDOW_ID + 1 : undefined,
	focusedCaretFrame: () => undefined,
	focusedElementFrame: () => undefined,
	focusedWindowIsModal: () => false,
	focusedWindowShowsFilePanel: () => false,
	panelWindowsForPid: () => [],
}));
vi.mock("./macos-ffi/file-panel-service.js", () => ({ filePanelServicePid: () => undefined }));
vi.mock("./macos-ffi/process-info.js", () => ({
	processStartTime: () => undefined,
	parentProcessId: () => undefined,
	listProcessIds: () => [],
	parseProcessArguments: () => undefined,
	processArguments: () => undefined,
	processExecutablePath: () => undefined,
	responsibleProcess: () => undefined,
}));
vi.mock("./macos-ffi/display-list.js", () => ({ onlineDisplayBounds: () => [] }));
vi.mock("./macos-ffi/pasteboard.js", () => ({ dragPasteboardChangeCount: () => 0 }));
vi.mock("./macos-ffi/window-text-field.js", () => ({ selectedListItemNames: () => [] }));
vi.mock("./macos-ffi/power.js", () => ({ NOOP_DISPLAY_SLEEP: { acquire() {}, release() {} } }));
vi.mock("./macos-focus-watch.js", () => ({ startFocusStealWatch: () => undefined }));

const FAKE_WINDOWS = [
	{
		id: FAKE_WINDOW_ID,
		ownerPid: FAKE_MIRROR_PID,
		ownerName: "iPhone Mirroring",
		title: "iPhone Mirroring",
		bounds: { x: 100, y: 100, width: 390, height: 844 },
		layer: 0,
		alpha: 1,
		onScreen: true,
	},
	{
		id: FAKE_WINDOW_ID + 1,
		ownerPid: FAKE_OTHER_PID,
		ownerName: "TextEdit",
		title: "Untitled",
		bounds: { x: 500, y: 100, width: 500, height: 400 },
		layer: 0,
		alpha: 1,
		onScreen: true,
	},
];

vi.mock("./macos-ffi/window-list.js", () => ({
	listWindows: () => FAKE_WINDOWS,
	listOnscreenWindows: () => FAKE_WINDOWS,
}));

vi.mock("./macos-ffi/coregraphics.js", () => ({
	K_CG_EVENT_FLAG_MASK_ALTERNATE: 0x00080000,
	K_CG_EVENT_FLAG_MASK_COMMAND: 0x00100000,
	K_CG_EVENT_FLAG_MASK_CONTROL: 0x00040000,
	K_CG_EVENT_FLAG_MASK_SHIFT: 0x00020000,
	getCurrentCursorPosition: coreGraphicsMock.getCurrentCursorPosition,
	postKeyboardEvent: coreGraphicsMock.postKeyboardEvent,
	postMouseEvent: coreGraphicsMock.postMouseEvent,
	postScrollEvent: coreGraphicsMock.postScrollEvent,
	postUnicodeText: coreGraphicsMock.postUnicodeText,
	warpCursorPosition: coreGraphicsMock.warpCursorPosition,
}));

describe("MacOSInputController for iPhone Mirroring", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.stubEnv("OPENCUA_TYPE_DELAY_MS", "0");
		vi.stubEnv("OPENCUA_TYPING_RHYTHM", "uniform");
	});

	afterEach(async () => {
		vi.unstubAllEnvs();
		const { setPidBundleIdResolverForTesting } = await import("./macos-input.js");
		setPidBundleIdResolverForTesting(undefined);
	});

	it("posts physical HID keycodes with Shift down/up for ASCII and Unicode fallback for non-ASCII", async () => {
		const { MacOSInputController, setPidBundleIdResolverForTesting } = await import("./macos-input.js");
		setPidBundleIdResolverForTesting((pid) =>
			pid === FAKE_MIRROR_PID ? IPHONE_MIRRORING_BUNDLE_ID : "com.apple.TextEdit",
		);
		const controller = new MacOSInputController(undefined, undefined, undefined, undefined, "attended");
		controller.setTarget(FAKE_MIRROR_PID);

		await controller.typeText("Ab한");

		const keyEvents = coreGraphicsMock.postKeyboardEvent.mock.calls.map((call) => call[0]);
		expect(keyEvents.map((event) => [event.keyCode, event.keyDown, event.flags])).toEqual([
			[56, true, 0x00020000],
			[0, true, 0x00020000],
			[0, false, 0x00020000],
			[56, false, 0],
			[11, true, 0],
			[11, false, 0],
		]);
		expect(coreGraphicsMock.postUnicodeText).toHaveBeenCalledTimes(1);
		expect(coreGraphicsMock.postUnicodeText.mock.calls[0]?.[0]).toBe("한");
	});

	it("holds and releases physical modifier keycodes in reverse order for pressKey on iPhone Mirroring", async () => {
		const { MacOSInputController, setPidBundleIdResolverForTesting } = await import("./macos-input.js");
		setPidBundleIdResolverForTesting((pid) =>
			pid === FAKE_MIRROR_PID ? IPHONE_MIRRORING_BUNDLE_ID : "com.apple.TextEdit",
		);
		const controller = new MacOSInputController(undefined, undefined, undefined, undefined, "attended");
		controller.setTarget(FAKE_MIRROR_PID);

		await controller.pressKey("1", { modifiers: ["cmd", "shift"] });

		const keyEvents = coreGraphicsMock.postKeyboardEvent.mock.calls.map((call) => call[0]);
		expect(keyEvents.map((event) => [event.keyCode, event.keyDown])).toEqual([
			[55, true],
			[56, true],
			[18, true],
			[18, false],
			[56, false],
			[55, false],
		]);
	});

	it("keeps existing single-key press behavior for non-mirroring apps", async () => {
		const { MacOSInputController, setPidBundleIdResolverForTesting } = await import("./macos-input.js");
		setPidBundleIdResolverForTesting((pid) => (pid === FAKE_OTHER_PID ? "com.apple.TextEdit" : undefined));
		const controller = new MacOSInputController(undefined, undefined, undefined, undefined, "attended");
		controller.setTarget(FAKE_OTHER_PID);

		await controller.pressKey("1", { modifiers: ["cmd"] });

		const keyEvents = coreGraphicsMock.postKeyboardEvent.mock.calls.map((call) => call[0]);
		expect(keyEvents.map((event) => [event.keyCode, event.keyDown])).toEqual([
			[18, true],
			[18, false],
		]);
	});
});

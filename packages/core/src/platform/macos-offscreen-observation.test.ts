import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { vi } from "@opencua/test-support";

const PID = 1234;
const MINIMIZED_ID = 30;
const OFFSPACE_ID = 20;

const fixture = vi.hoisted(() => ({
	currentWindows: [] as {
		id: number;
		owner: { processId: number; name: string };
		title: string;
		bounds: { x: number; y: number; width: number; height: number };
	}[],
	allSpaceWindows: [
		{
			id: 20,
			owner: { processId: 1234, name: "Fixture App" },
			title: "Other Space",
			bounds: { x: 500, y: 40, width: 800, height: 600 },
		},
		{
			id: 30,
			owner: { processId: 1234, name: "Fixture App" },
			title: "Minimized",
			bounds: { x: 100, y: 80, width: 640, height: 480 },
		},
	],
	openWindowsForTargeting: vi.fn(async (_sources?: unknown, options?: { readonly includeOffscreen?: boolean }) =>
		options?.includeOffscreen === true ? fixture.allSpaceWindows : fixture.currentWindows,
	),
	minimizedById: new Map<number, boolean | undefined>(),
	focusedWindowId: undefined as number | undefined,
	extractAccessibilityTree: vi.fn((_pid: number, _options?: { readonly windowId?: number }) => ({
		axAvailable: true,
		truncated: false,
		walkKey: "offscreen-fixture",
		elements: [
			{
				id: 0,
				role: "AXWindow",
				label: "Note window",
				value: null,
				frame: { x: 100, y: 80, width: 640, height: 480 },
				actions: [],
				children: [1],
			},
			{
				id: 1,
				role: "AXTextArea",
				label: "Body",
				value: "groceries",
				frame: { x: 110, y: 120, width: 600, height: 400 },
				actions: [],
				children: [],
			},
		],
	})),
	captureWindowImage: vi.fn((..._args: unknown[]) => ({ data: fakePng(800, 600), width: 800, height: 600 })),
	recognizeTextInImage: vi.fn((..._args: unknown[]) => [
		{ text: "pixels", confidence: 0.9, box: { x: 0, y: 0, width: 10, height: 10 } },
	]),
	raiseWindowInApp: vi.fn(() => true),
}));

vi.mock("./macos-open-windows.js", () => ({
	openWindowsForTargeting: fixture.openWindowsForTargeting,
}));
vi.mock("./macos-window-target-fallback.js", () => ({
	selectSystemEventsTargetWindow: vi.fn(async () => undefined),
}));
vi.mock("./macos-ffi/accessibility.js", () => ({
	focusedCaretFrame: () => undefined,
	currentObservationKey: vi.fn(() => "0:offscreen-test"),
	accessibilitySnapshotPids: vi.fn<() => readonly number[]>(() => []),
	releaseSnapshotsForExitedPids: vi.fn<() => number>(() => 0),
	elementFrameByIndex: vi.fn(),
	extractAccessibilityTree: fixture.extractAccessibilityTree,
	focusedElementFrame: vi.fn(),
	focusedWindowIdForPid: vi.fn(() => fixture.focusedWindowId),
	focusedWindowIdsForObservationPid: vi.fn(() => ({
		focusedWindowId: fixture.focusedWindowId,
		sheetOwnerWindowId: undefined,
	})),
	focusedWindowIsModal: vi.fn(() => false),
	focusedWindowShowsFilePanel: vi.fn(() => false),
	isWebElementByIndex: vi.fn(() => false),
	performActionByIndex: vi.fn(),
	pressElementAtScreenPoint: vi.fn(),
	raiseWindowInApp: fixture.raiseWindowInApp,
	rebaselineObservedElement: vi.fn(),
	releaseAccessibilitySnapshot: vi.fn(),
	relocatedElementFrame: vi.fn(),
	scrollToVisibleByIndex: vi.fn(() => false),
	selectAllInFocusedTextElement: vi.fn(() => false),
	selectTextByIndex: vi.fn(),
	setValueByIndex: vi.fn(),
	typeIntoFocusedAXElement: vi.fn(() => false),
	windowMinimizedForPid: vi.fn((_pid: number, windowId: number) => fixture.minimizedById.get(windowId)),
	windowTitlesForPid: vi.fn(() => new Map()),
}));
vi.mock("./macos-ffi/screenshot.js", () => ({
	captureDisplayImage: vi.fn(() => ({ data: fakePng(1440, 900), width: 1440, height: 900 })),
	captureDisplayRegionImage: vi.fn(),
	captureWindowImage: fixture.captureWindowImage,
	captureWindowImageAsync: async (...args: unknown[]) => fixture.captureWindowImage(...args),
	getMainDisplayId: vi.fn(() => 1),
	getMainDisplayLogicalSize: vi.fn(() => ({ width: 1440, height: 900 })),
	getMainDisplayNativePixelSize: vi.fn(() => ({ width: 2880, height: 1800 })),
	screenCaptureAllowed: vi.fn(() => true),
}));
const actualVision = { ...(await import("./macos-ffi/vision.js")) };
vi.mock("./macos-ffi/vision.js", () => ({
	...actualVision,
	recognizeTextInImage: fixture.recognizeTextInImage,
}));
vi.mock("./macos-ffi/lock-screen.js", () => ({ isScreenLocked: () => false }));
vi.mock("./macos-ffi/cursor-overlay.js", () => ({
	NOOP_POINTER_OVERLAY: {
		state: async () => null,
		set: () => undefined,
		track: () => undefined,
		highlight: () => undefined,
		setMode: () => undefined,
		setScrollMode: () => undefined,
		keyPress: () => undefined,
		hide: () => undefined,
		close: () => undefined,
	},
	createCursorOverlay: vi.fn(),
}));

const { AppApprovalStore } = await import("../permission/app-approval.js");
const { setRunningApplicationLookupForTesting } = await import("./app-list.js");
const { NOOP_POINTER_OVERLAY } = await import("./macos-ffi/cursor-overlay.js");
const { setOnscreenWindowIdsSourceForTesting } = await import("./macos-input.js");
const { MacOSHostComputer } = await import("./macos.js");
const { setSystemPromptWindowSourceForTesting } = await import("./system-prompts.js");
const { setWindowPlacementSourcesForTesting } = await import("./window-minimized.js");

const BUNDLE_ID = "com.example.fixture";
const app = {
	name: "Fixture App",
	bundleId: BUNDLE_ID,
	pid: PID,
	isActive: false,
	path: "/Applications/Fixture App.app",
};

function fakePng(width: number, height: number): Buffer {
	const data = Buffer.alloc(24);
	data.write("\u0089PNG\r\n\u001a\n", 0, "latin1");
	data.writeUInt32BE(width, 16);
	data.writeUInt32BE(height, 20);
	return data;
}

function backgroundComputer(): InstanceType<typeof MacOSHostComputer> {
	return new MacOSHostComputer({
		appApproval: new AppApprovalStore([BUNDLE_ID]),
		delivery: "background",
		overlay: NOOP_POINTER_OVERLAY,
	});
}

function currentSpaceListings(): number {
	return fixture.openWindowsForTargeting.mock.calls.filter((call) => call[1]?.includeOffscreen !== true).length;
}

function walkedWindowIds(): (number | undefined)[] {
	return fixture.extractAccessibilityTree.mock.calls.map((call) => call[1]?.windowId);
}

beforeEach(() => {
	fixture.openWindowsForTargeting.mockClear();
	fixture.extractAccessibilityTree.mockClear();
	fixture.captureWindowImage.mockClear();
	fixture.recognizeTextInImage.mockClear();
	fixture.raiseWindowInApp.mockClear();
	fixture.currentWindows = [];
	fixture.focusedWindowId = undefined;
	fixture.minimizedById = new Map([
		[MINIMIZED_ID, true],
		[OFFSPACE_ID, false],
	]);
	setWindowPlacementSourcesForTesting({
		placement: (windowId) => ({ onShownSpace: windowId !== OFFSPACE_ID }),
	});
	setRunningApplicationLookupForTesting({
		getRunningApplications: () => [app],
		findRunningApplication: () => app,
	});
	setSystemPromptWindowSourceForTesting(() => []);
	setOnscreenWindowIdsSourceForTesting(() => []);
});

afterEach(() => {
	setWindowPlacementSourcesForTesting();
	setRunningApplicationLookupForTesting(undefined);
	setSystemPromptWindowSourceForTesting(undefined);
});

describe("#given an app whose only window is minimized #when the background host observes it #then that window's tree is read in place at once", () => {
	beforeEach(() => {
		fixture.allSpaceWindows = fixture.allSpaceWindows.filter((window) => window.id === MINIMIZED_ID);
	});
	afterEach(() => {
		fixture.allSpaceWindows = [
			{
				id: OFFSPACE_ID,
				owner: { processId: PID, name: "Fixture App" },
				title: "Other Space",
				bounds: { x: 500, y: 40, width: 800, height: 600 },
			},
			{
				id: MINIMIZED_ID,
				owner: { processId: PID, name: "Fixture App" },
				title: "Minimized",
				bounds: { x: 100, y: 80, width: 640, height: 480 },
			},
		];
	});

	it("resolves the minimized window without polling, walks it by id and skips the capture", async () => {
		const computer = backgroundComputer();
		try {
			const state = await computer.getAppState(PID, { settleMs: 0, requireWindow: true });

			expect(state.windowId).toBe(MINIMIZED_ID);
			expect(state.windowOffscreen).toBe("minimized");
			expect(state.screenshotUnavailable).toBe("window-minimized");
			expect(state.elements.map((element) => element.label)).toEqual(["Note window", "Body"]);
			expect(walkedWindowIds()).toEqual([MINIMIZED_ID]);
			expect(fixture.captureWindowImage).not.toHaveBeenCalled();
			expect(fixture.raiseWindowInApp).not.toHaveBeenCalled();
			expect(currentSpaceListings()).toBe(1);
		} finally {
			await computer.close();
		}
	});

	it("observes an explicitly requested minimized window but refuses input to it", async () => {
		const computer = backgroundComputer();
		try {
			const state = await computer.getAppState(PID, {
				settleMs: 0,
				requireWindow: true,
				windowId: MINIMIZED_ID,
			});
			const observation = computer.getInputObservation(PID);

			expect(state.windowId).toBe(MINIMIZED_ID);
			expect(state.windowOffscreen).toBe("minimized");
			expect(observation?.windowId).toBe(MINIMIZED_ID);
			expect(observation === undefined ? undefined : (await computer.preflightInput(observation)).ok).toBe(false);
		} finally {
			await computer.close();
		}
	});
});

describe("#given a window on another Space #when the background host observes it", () => {
	it("#then walks that window by id when accessibility exposes it, without OCR", async () => {
		const computer = backgroundComputer();
		try {
			const state = await computer.getAppState(PID, { settleMs: 0, requireWindow: true, windowId: OFFSPACE_ID });

			expect(state.windowId).toBe(OFFSPACE_ID);
			expect(state.windowOffscreen).toBe("other-space");
			expect(state.windowOnHiddenSpace).toBeUndefined();
			expect(walkedWindowIds()).toEqual([OFFSPACE_ID]);
			expect(state.elements.length).toBe(2);
			expect(fixture.recognizeTextInImage).not.toHaveBeenCalled();
			expect(fixture.captureWindowImage).toHaveBeenCalledWith(OFFSPACE_ID, 800, 600, "jpeg", 72);
			expect(fixture.raiseWindowInApp).not.toHaveBeenCalled();
		} finally {
			await computer.close();
		}
	});

	it("#then picks it without a window id, before any wait for a new window", async () => {
		const computer = backgroundComputer();
		try {
			fixture.minimizedById.delete(MINIMIZED_ID);
			const state = await computer.getAppState(PID, { settleMs: 0, requireWindow: true });

			expect(state.windowId).toBe(OFFSPACE_ID);
			expect(walkedWindowIds()).toEqual([OFFSPACE_ID]);
			expect(currentSpaceListings()).toBe(1);
		} finally {
			await computer.close();
		}
	});

	it("#then reads the app root and the window's pixels when accessibility hides the window", async () => {
		const computer = backgroundComputer();
		try {
			fixture.minimizedById.delete(OFFSPACE_ID);
			const state = await computer.getAppState(PID, { settleMs: 0, requireWindow: true, windowId: OFFSPACE_ID });

			expect(state.windowId).toBe(OFFSPACE_ID);
			expect(state.windowOnHiddenSpace).toBe(true);
			expect(state.windowOffscreen).toBe("other-space");
			expect(walkedWindowIds()).toEqual([undefined]);
			expect(state.ocrText?.map((entry) => entry.text)).toEqual(["pixels"]);
		} finally {
			await computer.close();
		}
	});
});

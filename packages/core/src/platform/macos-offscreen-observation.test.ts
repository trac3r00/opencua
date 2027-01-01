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
	axWindowWithoutMinimized: undefined as number | undefined,
	/** What the next walk answers instead of the fixture tree: an AX timeout, or a window the app does not expose. */
	walkAnswer: undefined as "timeout" | "unresolved" | undefined,
	extractAccessibilityTree: vi.fn((_pid: number, _options?: { readonly windowId?: number }) => {
		if (fixture.walkAnswer === "timeout") {
			throw new Error("AXUIElementCopyAttributeValue failed with AXError -25204");
		}
		if (fixture.walkAnswer === "unresolved") {
			return {
				axAvailable: false,
				axUnavailable: "app-not-accessible" as const,
				truncated: false,
				walkKey: "unavailable",
				elements: [],
				windowUnresolved: true as const,
			};
		}
		return fixture.walkedTree();
	}),
	coverImageRegions: vi.fn((..._args: unknown[]) => fakePng(800, 600)),
	bodyLabel: "Body",
	walkedTree: () => ({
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
				actions: [] as string[],
				children: [1],
			},
			{
				id: 1,
				role: "AXTextArea",
				label: fixture.bodyLabel,
				value: "groceries",
				frame: { x: 110, y: 120, width: 600, height: 400 },
				actions: [] as string[],
				children: [],
			},
		],
	}),
	captureWindowImage: vi.fn((..._args: unknown[]) => ({ data: fakePng(800, 600), width: 800, height: 600 })),
	recognizeTextInImage: vi.fn((..._args: unknown[]) => [
		{ text: "pixels", confidence: 0.9, box: { x: 0, y: 0, width: 10, height: 10 } },
	]),
	raiseWindowInApp: vi.fn(() => true),
	performActionByIndex: vi.fn((_pid: number, _id: number, _action: string) => {}),
}));

vi.mock("./macos-open-windows.js", () => ({
	openWindowsForTargeting: fixture.openWindowsForTargeting,
	observedWindowForPid: (pid: number, id: number) =>
		fixture.allSpaceWindows.find((window) => window.owner.processId === pid && window.id === id),
}));
vi.mock("./macos-window-target-fallback.js", () => ({
	selectAccessibilityTargetWindow: vi.fn(async () => undefined),
}));
vi.mock("./macos-ffi/accessibility.js", () => ({
	focusedCaretFrame: () => undefined,
	currentObservationKey: vi.fn(() => "0:offscreen-test"),
	accessibilitySnapshotPids: vi.fn<() => readonly number[]>(() => []),
	releaseSnapshotsForExitedPids: vi.fn<() => number>(() => 0),
	elementFrameByIndex: vi.fn(),
	// The off-thread reader answers what the test set up for the walk.
	get readAccessibilityTree() {
		return this.extractAccessibilityTree;
	},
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
	isAccessibilityWindow: (pid: number, id: number) => pid === PID && fixture.axWindowWithoutMinimized === id,
	performActionByIndex: fixture.performActionByIndex,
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
	setWindowMinimized: (pid: number, id: number, value: boolean) => {
		if (pid !== PID || id !== MINIMIZED_ID) throw new Error("unexpected window");
		fixture.minimizedById.set(id, value);
	},
	windowTitlesForPid: vi.fn(() => new Map()),
}));
vi.mock("./macos-ffi/screenshot.js", () => ({
	captureDisplayImage: vi.fn(() => ({ data: fakePng(1440, 900), width: 1440, height: 900 })),
	captureDisplayRegionImage: vi.fn(),
	coverImageRegions: fixture.coverImageRegions,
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
vi.mock("./text-reader.js", () => ({
	TextReader: class {
		read = async (): Promise<readonly unknown[]> => [];
		close(): void {}
	},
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
const { setAppHiddenSourceForTesting, setFocusStealWatcherForTesting, setOnscreenWindowIdsSourceForTesting } =
	await import("./macos-input.js");
const { MacOSHostComputer } = await import("./macos.js");
const { setProcessStartTimeForTesting } = await import("./macos-ffi/process-info.js");
const { setSystemPromptWindowSourceForTesting } = await import("./system-prompts.js");
const { setUserPresenceSourceForTesting } = await import("./user-presence.js");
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
	setProcessStartTimeForTesting(() => "100.1");
	fixture.openWindowsForTargeting.mockClear();
	fixture.extractAccessibilityTree.mockClear();
	fixture.captureWindowImage.mockClear();
	fixture.recognizeTextInImage.mockClear();
	fixture.raiseWindowInApp.mockClear();
	fixture.currentWindows = [];
	fixture.focusedWindowId = undefined;
	fixture.axWindowWithoutMinimized = undefined;
	fixture.walkAnswer = undefined;
	fixture.minimizedById = new Map([
		[MINIMIZED_ID, true],
		[OFFSPACE_ID, false],
	]);
	setWindowPlacementSourcesForTesting({
		placement: (windowId) => ({ spaceIds: [1], onShownSpace: windowId !== OFFSPACE_ID }),
	});
	setRunningApplicationLookupForTesting({
		getRunningApplications: () => [app],
		findRunningApplication: () => app,
	});
	setSystemPromptWindowSourceForTesting(() => []);
	setOnscreenWindowIdsSourceForTesting(() => []);
	setAppHiddenSourceForTesting(() => false);
});

afterEach(() => {
	setWindowPlacementSourcesForTesting();
	setRunningApplicationLookupForTesting(undefined);
	setSystemPromptWindowSourceForTesting(undefined);
});

describe("#given a window read by its pixels alone #when it shows a secret field", () => {
	afterEach(() => {
		fixture.bodyLabel = "Body";
	});

	it("#then its text is recognized in the image with that field covered", async () => {
		const computer = backgroundComputer();
		const plain = fakePng(800, 600);
		const covered = Buffer.concat([plain, Buffer.from("covered")]);
		fixture.coverImageRegions.mockReturnValue(covered);
		try {
			for (const [label, image] of [
				["Body", plain],
				["API key", covered],
			] as const) {
				fixture.bodyLabel = label;
				fixture.recognizeTextInImage.mockClear();
				await computer.getAppState(PID, { settleMs: 0, includeScreenshot: false, windowId: OFFSPACE_ID });
				expect(await computer.recognizeWindowText(PID)).toMatchObject({ entries: [{ text: "pixels" }] });
				expect(fixture.recognizeTextInImage.mock.calls.map((call) => call[0])).toEqual([image]);
			}
			expect(fixture.coverImageRegions.mock.calls.map((call) => call[1])).toEqual([
				[{ x: -390, y: 80, width: 600, height: 400 }],
			]);
		} finally {
			await computer.close();
		}
	});
});

describe("#given a window accessibility reads only in part #when its text is also recognized from pixels", () => {
	const plain = fakePng(800, 600);
	const covered = Buffer.concat([plain, Buffer.from("covered")]);
	const walked = fixture.walkedTree;
	beforeEach(() => {
		fixture.bodyLabel = "API key";
		fixture.walkedTree = () => ({ ...walked(), windowContentUnavailable: true });
		fixture.coverImageRegions.mockReset().mockReturnValue(covered);
	});
	afterEach(() => {
		fixture.bodyLabel = "Body";
		fixture.walkedTree = walked;
		fixture.coverImageRegions.mockReset().mockReturnValue(plain);
	});

	it.each([true, false])(
		"#then a field only the first read shows stays covered (image asked for: %p)",
		async (asked) => {
			const computer = backgroundComputer();
			const options = { settleMs: 0, includeScreenshot: asked, windowId: OFFSPACE_ID };
			const whole = fixture.walkedTree;
			const onlyOnce = (): void => {
				let walks = 0;
				fixture.walkedTree = () => {
					walks += 1;
					const tree = whole();
					return walks === 1 ? tree : { ...tree, elements: tree.elements.slice(0, 1) };
				};
			};
			try {
				onlyOnce();
				await computer.getAppState(PID, options);
				expect(fixture.recognizeTextInImage.mock.calls.map((call) => call[0])).toEqual([covered]);
				fixture.recognizeTextInImage.mockClear();
				fixture.coverImageRegions.mockImplementation(() => {
					throw new Error("no context");
				});
				onlyOnce();
				expect((await computer.getAppState(PID, options)).ocrText).toBeUndefined();
				expect(fixture.recognizeTextInImage).not.toHaveBeenCalled();
			} finally {
				await computer.close();
			}
		},
	);

	it.each([true, false])("#then a secret field is covered first (image asked for: %p)", async (includeScreenshot) => {
		const computer = backgroundComputer();
		const options = { settleMs: 0, includeScreenshot, windowId: OFFSPACE_ID };
		try {
			const state = await computer.getAppState(PID, options);
			expect(fixture.recognizeTextInImage.mock.calls.map((call) => call[0])).toEqual([covered]);
			expect(state.ocrText).toMatchObject([{ text: "pixels" }]);
			fixture.recognizeTextInImage.mockClear();
			fixture.coverImageRegions.mockImplementation(() => {
				throw new Error("no context");
			});
			expect((await computer.getAppState(PID, options)).ocrText).toBeUndefined();
			expect(fixture.recognizeTextInImage).not.toHaveBeenCalled();
		} finally {
			await computer.close();
		}
	});
});

describe("background discovery across WindowServer listings", () => {
	function coveredDocument() {
		setOnscreenWindowIdsSourceForTesting(() => [91, OFFSPACE_ID]);
		fixture.openWindowsForTargeting.mockImplementation((_sources, options) =>
			Promise.resolve(
				options?.includeOffscreen
					? fixture.allSpaceWindows.map((window) => ({ ...window, onScreen: window.id === OFFSPACE_ID }))
					: [],
			),
		);
	}

	afterEach(() => {
		fixture.openWindowsForTargeting.mockImplementation(async (_sources, options) =>
			options?.includeOffscreen === true ? fixture.allSpaceWindows : fixture.currentWindows,
		);
	});

	it("prefers the still-drawn document over a minimized sibling when the first listing misses both", async () => {
		const computer = backgroundComputer();
		coveredDocument();
		try {
			const state = await computer.getAppState(PID, { settleMs: 0, requireWindow: true });
			expect(state.windowId).toBe(OFFSPACE_ID);
			expect(walkedWindowIds()).toEqual([OFFSPACE_ID]);
			expect(state.windowOffscreen).toBeUndefined();
		} finally {
			await computer.close();
		}
	});

	it("reads the exact hidden AX window without AXMinimized but does not authorize pointer input", async () => {
		const computer = backgroundComputer();
		fixture.minimizedById.clear();
		fixture.axWindowWithoutMinimized = MINIMIZED_ID;
		setAppHiddenSourceForTesting(() => true);
		try {
			const state = await computer.getAppState(PID, {
				settleMs: 0,
				windowId: MINIMIZED_ID,
				includeScreenshot: false,
			});
			expect(state.windowId).toBe(MINIMIZED_ID);
			expect(state.windowOffscreen).toBe("hidden");
			expect(walkedWindowIds()).toEqual([MINIMIZED_ID]);
			const observation = computer.getInputObservation(PID);
			if (!observation) throw new Error("missing observation");
			expect((await computer.preflightInput(observation)).ok).toBe(false);
			expect(fixture.raiseWindowInApp).not.toHaveBeenCalled();
		} finally {
			await computer.close();
		}
	});

	it("binds a covered window missing from the first listing when its id is still drawn", async () => {
		const computer = backgroundComputer();
		coveredDocument();
		try {
			const state = await computer.getAppState(PID, { settleMs: 0, requireWindow: true, windowId: OFFSPACE_ID });
			expect(state.windowId).toBe(OFFSPACE_ID);
			expect(state.windowOffscreen).toBeUndefined();
			expect(walkedWindowIds()).toEqual([OFFSPACE_ID]);
			const observation = computer.getInputObservation(PID);
			if (!observation) throw new Error("missing observation");
			expect(await computer.preflightInput(observation)).toEqual({ ok: true });
			fixture.openWindowsForTargeting
				.mockResolvedValueOnce([])
				.mockResolvedValueOnce(fixture.allSpaceWindows.map((window) => ({ ...window, onScreen: false })));
			expect((await computer.preflightInput(observation)).ok).toBe(false);
			expect(fixture.raiseWindowInApp).not.toHaveBeenCalled();
		} finally {
			await computer.close();
		}
	});

	it("reads a reachable hidden document instead of a stale focused helper, but never substitutes an explicit id", async () => {
		const computer = backgroundComputer();
		fixture.focusedWindowId = OFFSPACE_ID;
		fixture.minimizedById.delete(OFFSPACE_ID);
		setWindowPlacementSourcesForTesting({ placement: () => ({ spaceIds: [1], onShownSpace: true }) });
		setAppHiddenSourceForTesting(() => true);
		try {
			const options = { settleMs: 0, requireWindow: true };
			expect(await computer.getAppState(PID, options)).toMatchObject({
				windowId: MINIMIZED_ID,
				windowOffscreen: "minimized",
			});
			await expect(computer.getAppState(PID, { ...options, windowId: OFFSPACE_ID })).rejects.toMatchObject({
				code: "WINDOW_NOT_ACCESSIBLE",
			});
			expect(walkedWindowIds()).toEqual([MINIMIZED_ID]);
			expect(fixture.raiseWindowInApp).not.toHaveBeenCalled();
		} finally {
			await computer.close();
		}
	});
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

	it("finds a minimized document appearing after the initial empty inventory", async () => {
		const computer = backgroundComputer();
		fixture.openWindowsForTargeting.mockResolvedValueOnce([]).mockResolvedValueOnce([]);
		try {
			const state = await computer.getAppState(PID, { settleMs: 0, requireWindow: true });
			expect(state.windowId).toBe(MINIMIZED_ID);
			expect(walkedWindowIds()).toEqual([MINIMIZED_ID]);
			expect(computer.getInputObservation(PID)?.minimized).toBe(true);
			expect(fixture.captureWindowImage).not.toHaveBeenCalled();
			expect(fixture.raiseWindowInApp).not.toHaveBeenCalled();
		} finally {
			await computer.close();
		}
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

	it("admits only the observed minimized button while the same window stays minimized", async () => {
		const computer = backgroundComputer();
		const tree = fixture.walkedTree();
		fixture.extractAccessibilityTree.mockReturnValueOnce({
			...tree,
			elements: tree.elements.map((item) =>
				item.id === 1 ? { ...item, role: "AXButton", actions: ["AXPress"] } : item,
			),
		});
		try {
			await computer.getAppState(PID, { settleMs: 0, windowId: MINIMIZED_ID });
			const observation = computer.getInputObservation(PID);
			if (!observation) throw new Error("missing minimized observation");
			expect((await computer.preflightInput(observation, { minimizedPress: 0 })).ok).toBe(false);
			expect((await computer.preflightInput(observation, { minimizedPress: 1 })).ok).toBe(true);
			const order: string[] = [];
			setFocusStealWatcherForTesting((window) => order.push(`guard:${window.id}`));
			fixture.performActionByIndex.mockImplementationOnce((pid, id, action) => {
				order.push(`${action}:${pid}:${id}`);
			});
			await computer.performAction(PID, 1, "AXPress");
			expect(order).toEqual([`guard:${MINIMIZED_ID}`, `AXPress:${PID}:1`]);
			fixture.minimizedById.set(MINIMIZED_ID, false);
			expect((await computer.preflightInput(observation, { minimizedPress: 1 })).ok).toBe(false);
			expect(fixture.raiseWindowInApp).not.toHaveBeenCalled();
		} finally {
			setFocusStealWatcherForTesting(() => {});
			await computer.close();
		}
	});

	it("permits only explicit restoration of the observed minimized window and rechecks user presence", async () => {
		const computer = backgroundComputer();
		try {
			await computer.getAppState(PID, { settleMs: 0, requireWindow: true, windowId: MINIMIZED_ID });
			const observation = computer.getInputObservation(PID);
			if (!observation) throw new Error("missing minimized window observation");
			expect(observation.minimized).toBe(true);
			expect((await computer.preflightInput(observation)).ok).toBe(false);
			expect(await computer.preflightInput(observation, { restoreMinimized: true })).toEqual({ ok: true });
			setUserPresenceSourceForTesting(() => ({ present: true, thresholdSeconds: 300 }));
			await expect(computer.changeWindowState(observation, "restore")).rejects.toThrow(/person/);
			expect(fixture.minimizedById.get(MINIMIZED_ID)).toBe(true);
			setUserPresenceSourceForTesting(() => ({ present: false, away: "idle", thresholdSeconds: 300 }));
			expect(await computer.changeWindowState(observation, "restore")).toMatchObject({
				verified: true,
				minimized: false,
			});
			expect((await computer.preflightInput(observation, { restoreMinimized: true })).ok).toBe(false);
			fixture.currentWindows = [...fixture.allSpaceWindows];
			setOnscreenWindowIdsSourceForTesting(() => [MINIMIZED_ID]);
			expect((await computer.preflightInput(observation, { requireSameBounds: false })).ok).toBe(false);
			expect(fixture.raiseWindowInApp).not.toHaveBeenCalled();
		} finally {
			setUserPresenceSourceForTesting(undefined);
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

	it("#then refuses it as out of reach on another Space when accessibility hides it, and walks nothing in its place", async () => {
		const computer = backgroundComputer();
		try {
			fixture.minimizedById.delete(OFFSPACE_ID);

			await expect(
				computer.getAppState(PID, { settleMs: 0, requireWindow: true, windowId: OFFSPACE_ID }),
			).rejects.toMatchObject({
				code: "WINDOW_NOT_ACCESSIBLE",
				delivery: "not_sent",
				evidence: { window_id: OFFSPACE_ID, reason: "other-space" },
			});
			expect(walkedWindowIds()).toEqual([]);
			expect(computer.getInputObservation(PID)).toBeUndefined();
		} finally {
			await computer.close();
		}
	});

	it("#then names the Space, not a busy app, when the app does not answer for that window in time", async () => {
		const computer = backgroundComputer();
		try {
			fixture.walkAnswer = "timeout";

			await expect(
				computer.getAppState(PID, { settleMs: 0, requireWindow: true, windowId: OFFSPACE_ID }),
			).rejects.toMatchObject({
				code: "WINDOW_NOT_ACCESSIBLE",
				evidence: { window_id: OFFSPACE_ID, reason: "other-space" },
			});
		} finally {
			await computer.close();
		}
	});
});

describe("#given an app observed app-level (app_only), bound to none of its windows", () => {
	it("#when the app has windows #then the read says it is app-level, not that the app has no window", async () => {
		const computer = backgroundComputer();
		try {
			const state = await computer.getAppState(PID, { settleMs: 0, appOnly: true });

			expect(state.windowless).toBeUndefined();
			expect(state.appOnly).toBe(true);
			expect(computer.getInputObservation(PID)?.windowless).toBe(true);
		} finally {
			await computer.close();
		}
	});

	it("#when the app has no window at all #then the read says it is windowless", async () => {
		const computer = backgroundComputer();
		const listed = fixture.allSpaceWindows;
		try {
			fixture.allSpaceWindows = [];

			const state = await computer.getAppState(PID, { settleMs: 0, appOnly: true });

			expect(state.windowless).toBe(true);
			expect(state.appOnly).toBeUndefined();
		} finally {
			fixture.allSpaceWindows = listed;
			await computer.close();
		}
	});
});

describe("#given a window that reads as on no shown Space only for a moment (just opened, or its listing late)", () => {
	/** The first listing of the shown Space misses the window (its Space read says hidden); every later one lists it. */
	const placedLate = (): void => {
		const [late] = fixture.allSpaceWindows.filter((window) => window.id === OFFSPACE_ID);
		if (late === undefined) throw new Error("fixture lost the window");
		fixture.openWindowsForTargeting.mockImplementation(async (_sources, options) => {
			if (options?.includeOffscreen === true) return fixture.allSpaceWindows;
			return currentSpaceListings() > 1 ? [late] : [];
		});
	};

	afterEach(() => {
		fixture.openWindowsForTargeting.mockImplementation(async (_sources, options) =>
			options?.includeOffscreen === true ? fixture.allSpaceWindows : fixture.currentWindows,
		);
	});

	it("#when accessibility hides it on that first read #then it is read again and walked, not refused as on another Space", async () => {
		const computer = backgroundComputer();
		try {
			fixture.minimizedById.delete(OFFSPACE_ID);
			placedLate();

			const state = await computer.getAppState(PID, { settleMs: 0, requireWindow: true, windowId: OFFSPACE_ID });

			expect(state.windowId).toBe(OFFSPACE_ID);
			expect(state.windowOffscreen).not.toBe("other-space");
			expect(walkedWindowIds()).toEqual([OFFSPACE_ID]);
		} finally {
			await computer.close();
		}
	});

	it("#when the app does not answer in time #then the timeout is reported as it is, not as another Space", async () => {
		const computer = backgroundComputer();
		try {
			fixture.walkAnswer = "timeout";
			placedLate();

			const refusal = await computer
				.getAppState(PID, { settleMs: 0, requireWindow: true, windowId: OFFSPACE_ID })
				.catch((error: unknown) => error);

			expect(refusal).toBeInstanceOf(Error);
			expect((refusal as Error).message).toContain("-25204");
			expect(refusal).not.toMatchObject({ code: "WINDOW_NOT_ACCESSIBLE" });
		} finally {
			await computer.close();
		}
	});
});

describe("#given an app the person hid, whose windows accessibility cannot reach", () => {
	it("#when it is observed #then the read is refused at once as app-hidden, with nothing walked or captured", async () => {
		const computer = backgroundComputer();
		try {
			fixture.minimizedById = new Map();
			setWindowPlacementSourcesForTesting({ placement: () => ({ spaceIds: [1], onShownSpace: true }) });
			setAppHiddenSourceForTesting(() => true);

			await expect(computer.getAppState(PID, { settleMs: 300, requireWindow: true })).rejects.toMatchObject({
				code: "WINDOW_NOT_ACCESSIBLE",
				delivery: "not_sent",
				retry: "never",
				evidence: { reason: "app-hidden" },
			});
			expect(walkedWindowIds()).toEqual([]);
			expect(fixture.captureWindowImage).not.toHaveBeenCalled();
			expect(fixture.raiseWindowInApp).not.toHaveBeenCalled();
		} finally {
			await computer.close();
		}
	});
});

describe("#given an app with two windows no display shows, only the second reachable over accessibility", () => {
	it("#when it is observed without a window id #then the reachable window is read, not the first listed", async () => {
		const computer = backgroundComputer();
		try {
			fixture.minimizedById = new Map([[MINIMIZED_ID, false]]);
			setWindowPlacementSourcesForTesting({ placement: () => ({ spaceIds: [1], onShownSpace: true }) });

			const state = await computer.getAppState(PID, { settleMs: 0, requireWindow: true });

			expect(state.windowId).toBe(MINIMIZED_ID);
			expect(walkedWindowIds()).toEqual([MINIMIZED_ID]);
		} finally {
			await computer.close();
		}
	});
});

describe("#given a window on the shown Space that its app does not expose over accessibility", () => {
	it("#when it is observed by id #then the read is refused as not-in-ax instead of answering with another window's content", async () => {
		const computer = backgroundComputer();
		try {
			fixture.walkAnswer = "unresolved";

			await expect(
				computer.getAppState(PID, { settleMs: 0, requireWindow: true, windowId: MINIMIZED_ID }),
			).rejects.toMatchObject({
				code: "WINDOW_NOT_ACCESSIBLE",
				retry: "safe",
				evidence: { window_id: MINIMIZED_ID, reason: "not-in-ax" },
			});
			expect(walkedWindowIds()).toEqual([MINIMIZED_ID]);
		} finally {
			await computer.close();
		}
	});

	it("#when observed without a window id and the only auto-selected window is not in AX #then it degrades cleanly to a windowless menu-bar read instead of throwing not-in-ax", async () => {
		const computer = backgroundComputer();
		const prevCurrent = [...fixture.currentWindows];
		const prevAll = [...fixture.allSpaceWindows];
		const prevWalk = fixture.extractAccessibilityTree.getMockImplementation();
		try {
			fixture.currentWindows = [
				{
					id: MINIMIZED_ID,
					title: "Helper Surface",
					owner: { processId: PID, name: "Finder" },
					bounds: { x: 1111, y: 678, width: 64, height: 64 },
				},
			];
			fixture.allSpaceWindows = [...fixture.currentWindows];
			fixture.extractAccessibilityTree.mockImplementation(
				(_pid: number, options?: { readonly windowId?: number }) => {
					if (options?.windowId !== undefined) {
						return {
							axAvailable: false,
							axUnavailable: "app-not-accessible" as const,
							truncated: false,
							walkKey: "unavailable",
							elements: [],
							windowUnresolved: true as const,
						};
					}
					return fixture.walkedTree();
				},
			);

			const state = await computer.getAppState(PID, { settleMs: 0, requireWindow: true });

			expect(state.windowless).toBe(true);
			expect(state.windowId).toBeUndefined();
		} finally {
			fixture.currentWindows = prevCurrent;
			fixture.allSpaceWindows = prevAll;
			if (prevWalk !== undefined) fixture.extractAccessibilityTree.mockImplementation(prevWalk);
			await computer.close();
		}
	});
});

describe("#given an off-display window whose app is NOT hidden (e.g. Reminders positioned off-screen)", () => {
	it("#when it is observed in background #then windowOffscreen is reported as offscreen rather than hidden", async () => {
		const computer = backgroundComputer();
		try {
			fixture.minimizedById = new Map([[MINIMIZED_ID, false]]);
			setWindowPlacementSourcesForTesting({ placement: () => ({ spaceIds: [1], onShownSpace: true }) });
			setAppHiddenSourceForTesting(() => false);

			const state = await computer.getAppState(PID, { settleMs: 0, requireWindow: true, windowId: MINIMIZED_ID });

			expect(state.windowId).toBe(MINIMIZED_ID);
			expect(state.windowOffscreen).toBe("offscreen");
		} finally {
			await computer.close();
		}
	});
});

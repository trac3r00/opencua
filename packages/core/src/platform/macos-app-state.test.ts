import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { vi } from "@opencua/test-support";

type ExecFileCallback = (error: Error | null, stdout: string | Buffer, stderr: string) => void;
type ExecFileMock = (
	file: string,
	args: readonly string[],
	options: { readonly encoding?: BufferEncoding; readonly timeout?: number },
	callback: ExecFileCallback,
) => void;

const childProcessMock = vi.hoisted(() => ({ execFile: vi.fn<ExecFileMock>() }));
vi.mock("node:child_process", () => ({ execFile: childProcessMock.execFile }));

type TestWindow = {
	id: number;
	title?: string;
	owner: { processId: number };
	bounds: { x: number; y: number; width: number; height: number };
};
const windowMock = vi.hoisted(() => ({
	openWindows: vi.fn<() => Promise<readonly TestWindow[]>>(() => Promise.resolve([])),
}));
vi.mock("get-windows", () => ({ openWindows: windowMock.openWindows }));
const windowListMock = vi.hoisted(() => ({
	listWindows: vi.fn(() => [
		{
			id: 99,
			ownerPid: 1234,
			layer: 0,
			ownerName: "Finder",
			title: "Documents",
			bounds: { x: 300, y: 150, width: 2560, height: 1600 },
		},
	]),
	listOnscreenWindows: vi.fn(() => []),
}));
vi.mock("./macos-ffi/window-list.js", () => windowListMock);

const accessibilityMock = vi.hoisted(() => ({
	extractAccessibilityTree: vi.fn(),
	// The off-thread reader answers what the test set up for the walk, and counts its own calls.
	readAccessibilityTree: vi.fn((...args: unknown[]): unknown => accessibilityMock.extractAccessibilityTree(...args)),
	focusedWindowIdsForObservationPid: vi.fn<
		() => {
			readonly focusedWindowId: number | undefined;
			readonly sheetOwnerWindowId: number | undefined;
			readonly dialog?: { readonly role: string; readonly title?: string };
		}
	>(() => ({ focusedWindowId: undefined, sheetOwnerWindowId: undefined })),
	focusedWindowShowsFilePanel: vi.fn((_pid: number, _servicePid?: number) => false),
	releaseAccessibilitySnapshot: vi.fn(),
	accessibilitySnapshotPids: vi.fn<() => readonly number[]>(() => []),
	releaseSnapshotsForExitedPids: vi.fn<() => number>(() => 0),
	currentObservationKey: vi.fn(() => "0:test"),
	performActionByIndex: vi.fn(),
	pressElementAtScreenPoint: vi.fn(),
	setValueByIndex: vi.fn(),
	elementFrameByIndex: vi.fn(),
	isWebElementByIndex: vi.fn(),
	filePanelRowByIndex: vi.fn(),
	filePanelDefaultButtonByIndex: vi.fn(),
	goToFolderPathFieldByIndex: vi.fn(),
	rowTextFieldByIndex: vi.fn(),
	focusWebAreaOfElement: vi.fn(),
	scrollToVisibleByIndex: vi.fn(),
	relocatedElementFrame: vi.fn(),
	rebaselineObservedElement: vi.fn(),
	typeIntoFocusedAXElement: vi.fn(),
	windowTitlesForPid: vi.fn<() => ReadonlyMap<number, string>>(() => new Map()),
	windowMinimizedForPid: vi.fn<(pid: number, windowId: number) => boolean | undefined>(() => false),
}));

const screenshotMock = vi.hoisted(() => ({
	assertWindowCaptureNotMasked: vi.fn(),
	captureDisplayImage: vi.fn(),
	getMainDisplayId: vi.fn(() => 1),
	captureWindowImage: vi.fn(),
	captureWindowImageAsync: async (...args: unknown[]): Promise<unknown> => screenshotMock.captureWindowImage(...args),
	getMainDisplayLogicalSize: vi.fn(),
	getMainDisplayNativePixelSize: vi.fn(),
	screenCaptureAllowed: vi.fn(() => true),
	coverImageRegions: vi.fn(),
}));
vi.mock("./macos-ffi/screenshot.js", () => screenshotMock);
vi.mock("./macos-ffi/accessibility.js", () => accessibilityMock);
vi.mock("./macos-ffi/lock-screen.js", () => ({ isScreenLocked: () => false }));
const webContentMock = vi.hoisted(() => ({ hostsWebPages: vi.fn(() => false) }));
vi.mock("./macos-ffi/web-content.js", () => webContentMock);
const textReaderMock = vi.hoisted(() => ({ read: vi.fn(async (): Promise<readonly unknown[] | undefined> => []) }));
vi.mock("./text-reader.js", () => ({
	TextReader: class {
		read = textReaderMock.read;
		close(): void {}
	},
}));
const hitTestMock = vi.hoisted(() => ({ elementHitAtPoint: vi.fn() }));
vi.mock("./macos-ffi/ax-hit-test.js", () => hitTestMock);
interface FakeWatch {
	drain(ms: number): number;
	lastEventAt(): number;
	release(): void;
}
const axEventsMock = vi.hoisted(() => ({ watch: vi.fn<(pid: number) => FakeWatch | null>(() => null) }));
vi.mock("./macos-ffi/ax-observer.js", () => ({
	createAxEventWaiter: () => null,
	isAxObserverAvailable: () => false,
	watchAxEvents: axEventsMock.watch,
	waitForAxQuiet: () => ({ quiet: true, events: 0, elapsedMs: 0 }),
}));
const selectTextMock = vi.hoisted(() => ({
	selectTextByIndex: vi.fn(),
	selectAllInFocusedTextElement: vi.fn(),
	replaceSelectionInFocusedTextElement: vi.fn(),
	selectedTextOfFocusedElement: vi.fn(),
	createCFRangeValue: vi.fn(),
}));
vi.mock("./macos-ffi/select-text.js", () => selectTextMock);

const { runInInputScope } = await import("../computer/input-scope.js");
const { MacOSInputController, setOnscreenWindowIdsSourceForTesting } = await import("./macos-input.js");
const { observedWindowForPid, setOpenWindowsSourceForTesting } = await import("./macos-open-windows.js");
const { AppApprovalStore } = await import("../permission/app-approval.js");
const { setRunningApplicationLookupForTesting } = await import("./app-list.js");
const displayList = await import("./macos-ffi/display-list.js");
const { MacOSHostComputer, OBSERVATION_FRAME_GRACE_MILLISECONDS } = await import("./macos.js");
const { setSystemPromptWindowSourceForTesting } = await import("./system-prompts.js");
const { setWindowPlacementSourcesForTesting } = await import("./window-minimized.js");
// The in-process WindowServer listings, current-Space and all-Spaces, are pinned away so the get-windows fixtures
// above stay authoritative; background observation then keeps that proven current-Space inventory.
setOpenWindowsSourceForTesting(
	() => undefined,
	() => undefined,
);

import type { AccessibilityTreeOptions } from "./macos-ffi/accessibility.js";

// The live window server would leak this Mac's real dialogs into the fixtures; pin an empty screen.
setSystemPromptWindowSourceForTesting(() => []);

/** Forces the AppleScript application-list fallback so the execFile fixtures stay authoritative. */
const unavailableNativeLookup = {
	getRunningApplications: (): never => {
		throw new Error("native application lookup is unavailable in this test");
	},
	findRunningApplication: (): never => {
		throw new Error("native application lookup is unavailable in this test");
	},
};

const TARGET_PID = 1234;
const WINDOW_BOUNDS = { x: 300, y: 150, width: 2560, height: 1600 };

function fakePng(width: number, height: number): Buffer {
	const data = globalThis.Buffer.alloc(24);
	data.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	data.writeUInt32BE(width, 16);
	data.writeUInt32BE(height, 20);
	return data;
}

beforeEach(() => {
	setOpenWindowsSourceForTesting(
		() => undefined,
		() => undefined,
	);
	vi.spyOn(displayList, "onlineDisplayInfo").mockReturnValue([
		{ id: 2, x: 0, y: 0, width: 2560, height: 1440, scaleFactor: 1, isMain: true },
	]);
	setRunningApplicationLookupForTesting(unavailableNativeLookup);
	childProcessMock.execFile.mockReset();
	windowMock.openWindows.mockReset();
	setOnscreenWindowIdsSourceForTesting(() => [42, 99]);
	accessibilityMock.extractAccessibilityTree.mockReset();
	accessibilityMock.focusedWindowIdsForObservationPid
		.mockReset()
		.mockReturnValue({ focusedWindowId: undefined, sheetOwnerWindowId: undefined });
	accessibilityMock.performActionByIndex.mockReset();
	accessibilityMock.releaseAccessibilitySnapshot.mockReset();
	screenshotMock.captureDisplayImage.mockReset();
	screenshotMock.getMainDisplayLogicalSize.mockReset();
	screenshotMock.getMainDisplayNativePixelSize.mockReset();
	screenshotMock.getMainDisplayLogicalSize.mockReturnValue({ width: 1920, height: 1080 });
	screenshotMock.getMainDisplayNativePixelSize.mockReturnValue({ width: 3840, height: 2160 });
	screenshotMock.captureDisplayImage.mockReturnValue({ data: fakePng(1920, 1080), width: 1920, height: 1080 });

	windowMock.openWindows.mockResolvedValue([{ id: 99, owner: { processId: TARGET_PID }, bounds: WINDOW_BOUNDS }]);
	// Mirrors the real contract: element ids belong to one exact walk, so the key reflects
	// the window scope, menu-bar choice and element budget the caller asked for.
	accessibilityMock.extractAccessibilityTree.mockImplementation(
		(_pid: number, options?: AccessibilityTreeOptions) => ({
			axAvailable: true,
			truncated: false,
			walkKey: JSON.stringify([
				options?.windowId ?? null,
				options?.includeMenuBar === true,
				options?.maxElements ?? 2000,
			]),
			elements: [
				{
					id: 5,
					role: "AXButton",
					label: "Open",
					value: null,
					frame: { x: 800, y: 550, width: 200, height: 160 },
					actions: ["AXPress"],
					children: [],
				},
			],
		}),
	);
	// First execFile call: getRunningMacOSApps (osascript JXA). Second: window screenshot (sh).
	childProcessMock.execFile.mockImplementationOnce((_file, _args, _options, callback) => {
		callback(
			null,
			JSON.stringify([{ name: "Finder", bundleId: "com.apple.finder", pid: TARGET_PID, isActive: true }]),
			"",
		);
	});
	childProcessMock.execFile.mockImplementationOnce((_file, _args, _options, callback) => {
		// The sips step would resize to 1280x800; mirror that in the returned png header.
		callback(null, fakePng(2560, 1600), "");
	});
});

describe("#given one observation #when the driver resolves its target window and its inventory #then it enumerates the window list once", () => {
	it("resolves an already observed target once and still detects its exit on the next read", async () => {
		accessibilityMock.accessibilitySnapshotPids.mockReturnValue([TARGET_PID]);
		const computer = new MacOSHostComputer({ delivery: "background" });
		const options = { settleMs: 0, includeScreenshot: false, probe: true };
		try {
			childProcessMock.execFile.mockReset().mockImplementationOnce((_file, _args, _options, callback) => {
				const app = { name: "Finder", bundleId: "com.apple.finder", pid: TARGET_PID, isActive: false };
				callback(null, JSON.stringify([app]), "");
			});
			childProcessMock.execFile.mockImplementation((_file, _args, _options, callback) => callback(null, "[]", ""));
			expect((await computer.getAppState(TARGET_PID, options)).pid).toBe(TARGET_PID);
			expect(childProcessMock.execFile).toHaveBeenCalledTimes(1);
			await expect(computer.getAppState(TARGET_PID, options)).rejects.toMatchObject({ code: "APP_NOT_RUNNING" });
			expect(accessibilityMock.releaseSnapshotsForExitedPids).toHaveBeenLastCalledWith([]);
		} finally {
			accessibilityMock.accessibilitySnapshotPids.mockReturnValue([]);
			await computer.close();
		}
	});

	it.each([
		{ allowed: true, fallback: false },
		{ allowed: false, fallback: true },
	])("does not capture pixels for AX-only queries or when recording is denied: %j", async ({ allowed, fallback }) => {
		accessibilityMock.extractAccessibilityTree.mockReturnValue({
			axAvailable: true,
			windowContentUnavailable: true,
			truncated: false,
			walkKey: "unavailable-window",
			elements: [],
		});
		screenshotMock.screenCaptureAllowed.mockReturnValue(allowed);
		const calls = screenshotMock.captureWindowImage.mock.calls.length;
		try {
			const options = { settleMs: 0, includeScreenshot: false, allowOcrFallback: fallback, probe: true };
			const state = await new MacOSHostComputer({ delivery: "background" }).getAppState(TARGET_PID, options);
			expect(state.windowContentUnavailable).toBe(true);
			expect(state.ocrText).toBeUndefined();
			expect(screenshotMock.captureWindowImage.mock.calls.length).toBe(calls);
			expect(screenshotMock.captureDisplayImage).not.toHaveBeenCalled();
		} finally {
			screenshotMock.screenCaptureAllowed.mockReturnValue(true);
		}
	});

	it("uses the matched accessibility title when WindowServer does not expose one", async () => {
		accessibilityMock.extractAccessibilityTree.mockReturnValue({
			axAvailable: true,
			truncated: false,
			walkKey: "scoped-window-99",
			windowTitle: "Private folder",
			elements: [],
		});
		const computer = new MacOSHostComputer();

		const state = await computer.getAppState(TARGET_PID, { settleMs: 0, includeScreenshot: false });

		expect(state.windowTitle).toBe("Private folder");
	});

	it("carries the walk's overlays with frames in the same space as the element frames", async () => {
		const frame = { x: 800, y: 550, width: 200, height: 160 };
		accessibilityMock.extractAccessibilityTree.mockReturnValue({
			axAvailable: true,
			truncated: false,
			walkKey: "scoped-window-99",
			elements: [{ id: 0, role: "AXSheet", label: "Save", value: null, frame, actions: [], children: [] }],
			overlays: [{ elementId: 0, role: "AXSheet", title: "Save", frame }],
		});
		const computer = new MacOSHostComputer();

		const state = await computer.getAppState(TARGET_PID, { settleMs: 0, includeScreenshot: false });

		const sheet = state.elements[0];
		if (sheet === undefined) throw new Error("the sheet element was not kept");
		expect(sheet.frame).not.toEqual(frame);
		expect(state.overlays).toEqual([{ elementId: 0, role: "AXSheet", title: "Save", frame: sheet.frame }]);
	});

	describe("an image of a window that shows a secret", () => {
		const element = (id: number, role: string, label: string | null, value: string | null, y: number) => ({
			id,
			role,
			label,
			value,
			frame: { x: WINDOW_BOUNDS.x + 100, y: WINDOW_BOUNDS.y + y, width: 200, height: 40 },
			actions: [],
			children: [],
		});
		const field = element(1, "AXTextField", "API key", "abc123", 80);
		const button = element(2, "AXButton", "Open", null, 200);
		const covered = globalThis.Buffer.concat([fakePng(2560, 1600), globalThis.Buffer.from("covered")]);
		const area = { x: 100, y: 80, width: 200, height: 40 };

		beforeEach(() => {
			const app = { name: "Finder", bundleId: "com.apple.finder", pid: TARGET_PID, isActive: false };
			childProcessMock.execFile.mockReset().mockImplementation((_file, _args, _options, callback) => {
				callback(null, JSON.stringify([app]), "");
			});
			screenshotMock.captureWindowImage
				.mockReset()
				.mockReturnValue({ data: fakePng(2560, 1600), width: 2560, height: 1600 });
			screenshotMock.coverImageRegions.mockReset().mockReturnValue(covered);
		});
		afterEach(() => {
			screenshotMock.captureWindowImage.mockReset();
		});
		const walks = (whole: readonly unknown[], truncated = false): void => {
			accessibilityMock.extractAccessibilityTree.mockImplementation(
				(_pid: number, options: AccessibilityTreeOptions) => ({
					axAvailable: true,
					truncated: truncated && options.signatureOnly !== true,
					walkKey: "scoped-window-99",
					elements:
						options.subtreeOf !== undefined || (truncated && options.signatureOnly !== true) ? [button] : whole,
				}),
			);
		};
		const read = async (options: { includeAccessibilityTree?: boolean; subtreeOf?: number }) => {
			const computer = new MacOSHostComputer({ delivery: "background" });
			try {
				return await computer.getAppState(TARGET_PID, { settleMs: 0, windowId: 99, ...options });
			} finally {
				await computer.close();
			}
		};

		it.each([
			{ read: "whole", options: {}, truncated: false },
			{ read: "cut short", options: {}, truncated: true },
			{ read: "of the image alone", options: { includeAccessibilityTree: false }, truncated: false },
			{ read: "of another part", options: { subtreeOf: 2 }, truncated: false },
		])("covers the secret field in a read $read", async ({ options, truncated }) => {
			walks([field, button], truncated);
			const state = await read(options);
			expect(screenshotMock.coverImageRegions.mock.calls.map((call) => call[1])).toEqual([[area]]);
			expect(state.screenshotBase64).toBe(covered.toString("base64"));
			expect([state.screenshotWidth, state.screenshotHeight]).toEqual([2560, 1600]);
		});

		it("covers a secret on a page that reaches accessibility only after the first walk asked for it", async () => {
			const window = element(0, "AXWindow", "Form", null, 0);
			const page = { ...element(3, "AXWebArea", "Form", null, 0), children: [1] };
			webContentMock.hostsWebPages.mockReturnValue(true);
			for (const late of [1, 3]) {
				screenshotMock.coverImageRegions.mockClear();
				let walked = 0;
				accessibilityMock.extractAccessibilityTree.mockImplementation(() => {
					walked += 1;
					return {
						axAvailable: true,
						truncated: false,
						walkKey: "scoped-window-99",
						elements: walked > late ? [window, page, field] : [window],
					};
				});
				const state = await read({});
				expect(screenshotMock.coverImageRegions.mock.calls.map((call) => call[1])).toEqual([[area]]);
				expect(state.screenshotBase64).toBe(covered.toString("base64"));
			}
			webContentMock.hostsWebPages.mockReturnValue(false);
		});

		it("leaves the image as captured when no field is secret or the secret one is empty", async () => {
			for (const label of ["City", "API key"]) {
				walks([{ ...field, label, value: label === "City" ? "Seoul" : "" }, button]);
				expect((await read({})).screenshotBase64).toBe(fakePng(2560, 1600).toString("base64"));
			}
			expect(screenshotMock.coverImageRegions).not.toHaveBeenCalled();
		});

		it("covers a secret the first read showed when the read made for a late page misses it", async () => {
			const page = { ...element(3, "AXWebArea", "Form", null, 0), children: [2] };
			webContentMock.hostsWebPages.mockReturnValue(true);
			let walked = 0;
			accessibilityMock.extractAccessibilityTree.mockImplementation(() => {
				walked += 1;
				const elements = walked === 1 ? [field, button] : [page, button];
				return { axAvailable: true, truncated: false, walkKey: "scoped-window-99", elements };
			});
			const state = await read({ includeAccessibilityTree: false });
			webContentMock.hostsWebPages.mockReturnValue(false);
			expect(walked).toBe(2);
			expect(state.screenshotBase64).toBe(covered.toString("base64"));
		});

		it("covers a secret that only a read on the way to the page showed", async () => {
			const window = element(0, "AXWindow", "Form", null, 0);
			const page = { ...element(3, "AXWebArea", "Form", null, 0), children: [2] };
			const shown = [[window], [window, field], [page, button]];
			webContentMock.hostsWebPages.mockReturnValue(true);
			let walked = 0;
			accessibilityMock.extractAccessibilityTree.mockImplementation(() => {
				const elements = shown[Math.min(walked, shown.length - 1)] ?? [];
				walked += 1;
				return { axAvailable: true, truncated: false, walkKey: "scoped-window-99", elements };
			});
			const state = await read({});
			webContentMock.hostsWebPages.mockReturnValue(false);
			expect(walked).toBe(3);
			expect(state.screenshotBase64).toBe(covered.toString("base64"));
		});

		it("gives no image of a page that never reached accessibility while it shows the name of a secret", async () => {
			const line = (text: string, y: number) => ({
				text,
				confidence: 1,
				box: { x: 100, y, width: 200, height: 40 },
			});
			const computer = new MacOSHostComputer({ delivery: "background" });
			const look = async (seen: readonly unknown[] | undefined, elements: readonly unknown[] = [button]) => {
				walks(elements);
				textReaderMock.read.mockResolvedValue(seen);
				const state = await computer.getAppState(TARGET_PID, { settleMs: 0, windowId: 99 });
				return [state.screenshotBase64 === "" ? "none" : "given", state.screenshotUnavailable];
			};
			webContentMock.hostsWebPages.mockReturnValue(true);
			try {
				expect(await look([line("Password abc123", 400), line("Open", 200)])).toEqual([
					"none",
					"credentials-not-covered",
				]);
				expect(computer.getInputObservation(TARGET_PID)?.mayShowSecrets).toBe(true);
				expect(await look([line("Password abc123", 400)])).toEqual(["none", "credentials-not-covered"]);
				expect(await look(undefined)).toEqual(["none", "credentials-not-covered"]);
				const city = { ...field, label: "City", value: "Seoul" };
				expect(await look(undefined, [city, button])).toEqual(["given", undefined]);
				expect(await look([line("Welcome", 400)])).toEqual(["given", undefined]);
				expect(await look([])).toEqual(["given", undefined]);
				expect(await look([line("Open", 200)])).toEqual(["given", undefined]);
				expect(await look([line("Password abc123", 400)])).toEqual(["none", "credentials-not-covered"]);
				const page = { ...element(3, "AXWebArea", "Form", null, 0), children: [1] };
				expect(await look([line("API key abc123", 80)], [page, field, button])).toEqual(["given", undefined]);
				expect(screenshotMock.coverImageRegions).toHaveBeenCalledTimes(1);
			} finally {
				webContentMock.hostsWebPages.mockReturnValue(false);
				textReaderMock.read.mockResolvedValue([]);
				await computer.close();
			}
		});

		it("checks by its text the image of a window too large to be read whole", async () => {
			const line = { text: "Password abc123", confidence: 1, box: { x: 100, y: 400, width: 200, height: 40 } };
			accessibilityMock.extractAccessibilityTree.mockImplementation(() => ({
				axAvailable: true,
				truncated: true,
				walkKey: "scoped-window-99",
				elements: [button],
			}));
			const given: boolean[] = [];
			try {
				for (const seen of [[line], []]) {
					textReaderMock.read.mockResolvedValue(seen);
					given.push((await read({})).screenshotBase64 !== "");
				}
				expect(given).toEqual([false, true]);
			} finally {
				textReaderMock.read.mockResolvedValue([]);
			}
		});

		it("checks by its text the image of a window accessibility did not reach, whatever else was read", async () => {
			const line = { text: "Password abc123", confidence: 1, box: { x: 100, y: 400, width: 200, height: 40 } };
			const whole = { axAvailable: true, truncated: false, walkKey: "scoped-window-99", elements: [button] };
			textReaderMock.read.mockResolvedValue([line]);
			try {
				for (const [name, answer] of [
					["read", () => whole],
					[
						"fails",
						() => {
							throw new Error("AXUIElementCopyAttributeValue failed with AXError -25204");
						},
					],
					["unavailable", () => ({ ...whole, axAvailable: false, elements: [] })],
					["unresolved", () => ({ ...whole, windowUnresolved: true, elements: [] })],
					["without content", () => ({ ...whole, windowContentUnavailable: true })],
				] as const) {
					accessibilityMock.extractAccessibilityTree.mockImplementation(
						(_pid: number, options: AccessibilityTreeOptions) =>
							options.subtreeOf === undefined ? answer() : whole,
					);
					const given: boolean[] = [];
					for (const options of [{ subtreeOf: 2 }, { includeAccessibilityTree: false }]) {
						given.push((await read(options)).screenshotBase64 !== "");
					}
					expect([name, given]).toEqual([name, [name === "read", name === "read"]]);
				}
			} finally {
				textReaderMock.read.mockResolvedValue([]);
			}
		});

		it("checks a window again when it goes from a page accessibility told of to one it does not", async () => {
			const line = { text: "Password abc123", confidence: 1, box: { x: 100, y: 400, width: 200, height: 40 } };
			const page = { ...element(3, "AXWebArea", "Welcome", null, 0), children: [2] };
			const empty = { ...page, children: [] };
			const computer = new MacOSHostComputer({ delivery: "background" });
			textReaderMock.read.mockResolvedValue([line]);
			webContentMock.hostsWebPages.mockReturnValue(true);
			try {
				const given: boolean[] = [];
				for (const elements of [[page, button], [empty], [button], [page, button]]) {
					walks(elements);
					const state = await computer.getAppState(TARGET_PID, { settleMs: 0, windowId: 99 });
					given.push(state.screenshotBase64 !== "");
				}
				expect(given).toEqual([true, false, false, true]);
			} finally {
				textReaderMock.read.mockResolvedValue([]);
				webContentMock.hostsWebPages.mockReturnValue(false);
				await computer.close();
			}
		});

		it("judges two images taken at once each by its own reads", async () => {
			const line = { text: "Password abc123", confidence: 1, box: { x: 100, y: 400, width: 200, height: 40 } };
			const page = { ...element(3, "AXWebArea", "Welcome", null, 0), children: [2] };
			const observer = new AsyncLocalStorage<"early" | "late">();
			let earlyReads = 0;
			accessibilityMock.extractAccessibilityTree.mockImplementation(() => {
				const isLate = observer.getStore() === "late";
				if (!isLate) earlyReads += 1;
				const elements = isLate ? [page, button] : [button];
				return { axAvailable: true, truncated: false, walkKey: "scoped-window-99", elements };
			});
			const computer = new MacOSHostComputer({ delivery: "background" });
			textReaderMock.read.mockResolvedValue([line]);
			webContentMock.hostsWebPages.mockReturnValue(true);
			const look = async () =>
				(await computer.getAppState(TARGET_PID, { settleMs: 0, windowId: 99, includeAccessibilityTree: false }))
					.screenshotBase64 !== "";
			try {
				let isEarlyDone = false;
				const early = observer.run("early", look).finally(() => {
					isEarlyDone = true;
				});
				while (earlyReads === 0) await new Promise((resolve) => setTimeout(resolve, 5));
				const late: boolean[] = [];
				while (!isEarlyDone) {
					late.push(await observer.run("late", look));
					await new Promise((resolve) => setTimeout(resolve, 5));
				}
				expect(await early).toBe(false);
				expect(late.length).toBeGreaterThan(1);
				expect(late).not.toContain(false);
			} finally {
				textReaderMock.read.mockResolvedValue([]);
				webContentMock.hostsWebPages.mockReturnValue(false);
				await computer.close();
			}
		});

		it("goes on checking the images of a window without its page after accessibility failed to answer once", async () => {
			const line = { text: "Password abc123", confidence: 1, box: { x: 100, y: 400, width: 200, height: 40 } };
			textReaderMock.read.mockResolvedValue([line]);
			webContentMock.hostsWebPages.mockReturnValue(true);
			try {
				for (const failing of [0, 1]) {
					const computer = new MacOSHostComputer({ delivery: "background" });
					const images: boolean[] = [];
					for (const turn of [0, 1, 2]) {
						walks([button]);
						if (turn === failing) {
							accessibilityMock.extractAccessibilityTree.mockImplementation(() => {
								throw new Error("AXUIElementCopyAttributeValue failed with AXError -25204");
							});
						}
						const options = { settleMs: 0, windowId: 99, includeAccessibilityTree: false };
						images.push((await computer.getAppState(TARGET_PID, options)).screenshotBase64 !== "");
					}
					expect([failing, images]).toEqual([failing, [false, false, false]]);
					await computer.close();
				}
			} finally {
				textReaderMock.read.mockResolvedValue([]);
				webContentMock.hostsWebPages.mockReturnValue(false);
			}
		});

		it("lets a warm frame stand in only for a window whose image was checked and whose last read was whole", async () => {
			const computer = new MacOSHostComputer({ delivery: "background" });
			const look = async (
				elements: readonly unknown[],
				options: { includeScreenshot?: boolean; subtreeOf?: number },
			) => {
				walks(elements);
				await computer.getAppState(TARGET_PID, { settleMs: 0, windowId: 99, ...options });
				return computer.getInputObservation(TARGET_PID)?.mayShowSecrets === true;
			};
			try {
				expect(await look([button], { includeScreenshot: false })).toBe(true);
				expect(await look([button], {})).toBe(false);
				expect(await look([button], { includeScreenshot: false })).toBe(false);
				expect(await look([field, button], { includeScreenshot: false })).toBe(true);
				expect(await look([field, button], { includeScreenshot: false, subtreeOf: 2 })).toBe(true);
				expect(await look([field, button], { subtreeOf: 2 })).toBe(true);
				const partial = { settleMs: 0, windowId: 99, includeScreenshot: false, allowOcrFallback: false };
				accessibilityMock.extractAccessibilityTree.mockImplementation(() => ({
					axAvailable: true,
					truncated: false,
					windowContentUnavailable: true,
					walkKey: "scoped-window-99",
					elements: [button],
				}));
				await computer.getAppState(TARGET_PID, partial);
				expect(computer.getInputObservation(TARGET_PID)?.mayShowSecrets).toBe(true);
			} finally {
				await computer.close();
			}
		});

		it("reads the window beside an image without touching the ids of the read that was asked for", async () => {
			walks([field, button]);
			await read({ subtreeOf: 2 });
			const asked = accessibilityMock.extractAccessibilityTree.mock.calls.map((call) => call[1]);
			expect(asked.filter((options) => options.signatureOnly !== true)).toHaveLength(1);
			expect(asked.length).toBeGreaterThan(1);
		});

		it("gives no image, but still the elements, when the secret cannot be covered", async () => {
			walks([field, button]);
			screenshotMock.coverImageRegions.mockImplementation(() => {
				throw new Error("no context");
			});
			const state = await read({});
			expect(state.screenshotBase64).toBe("");
			expect(state.screenshotUnavailable).toBe("credentials-not-covered");
			expect(state.elements.map(({ id }) => id)).toEqual([1, 2]);
		});
	});

	it("asks for AXValue evidence only on the requested observation of the same window", async () => {
		const app = { name: "Finder", bundleId: "com.apple.finder", pid: TARGET_PID, isActive: false };
		childProcessMock.execFile.mockReset().mockImplementation((_file, _args, _options, callback) => {
			callback(null, JSON.stringify([app]), "");
		});
		accessibilityMock.extractAccessibilityTree.mockImplementation(
			(_pid: number, options: AccessibilityTreeOptions) => ({
				axAvailable: true,
				truncated: false,
				walkKey: "scoped-window-99",
				elements: [
					{
						id: 0,
						role: "AXTextField",
						label: "Name",
						value: "",
						frame: WINDOW_BOUNDS,
						actions: [],
						children: [],
						...(options.probeValueSettable === true ? { valueSettable: false } : {}),
					},
				],
			}),
		);
		const computer = new MacOSHostComputer({ delivery: "background" });
		const options = { settleMs: 0, includeScreenshot: false, windowId: 99 };
		try {
			const first = await computer.getAppState(TARGET_PID, options);
			const probed = await computer.getAppState(TARGET_PID, { ...options, probeValueSettable: true });
			const last = await computer.getAppState(TARGET_PID, options);

			expect(first.elements[0]).not.toHaveProperty("valueSettable");
			expect(probed.elements[0]).toMatchObject({ role: "AXTextField", valueSettable: false });
			expect(last.elements[0]).not.toHaveProperty("valueSettable");
		} finally {
			await computer.close();
		}
	});

	it("keeps the text inside a credential field marked when only that part is read, again and again", async () => {
		const app = { name: "Finder", bundleId: "com.apple.finder", pid: TARGET_PID, isActive: false };
		childProcessMock.execFile.mockReset().mockImplementation((_file, _args, _options, callback) => {
			callback(null, JSON.stringify([app]), "");
		});
		const node = (id: number, role: string, label: string | null, children: number[] = []) => ({
			id,
			role,
			label,
			value: null,
			frame: WINDOW_BOUNDS,
			actions: [],
			children,
		});
		const text = "abc123";
		accessibilityMock.extractAccessibilityTree.mockImplementation(
			(_pid: number, options: AccessibilityTreeOptions) => ({
				axAvailable: true,
				truncated: false,
				walkKey: `scoped-${options.subtreeOf ?? "window"}`,
				elements:
					options.subtreeOf === undefined
						? [node(0, "AXTextField", "Access token", [1]), node(1, "AXStaticText", text)]
						: [node(0, "AXStaticText", text)],
			}),
		);
		const computer = new MacOSHostComputer({ delivery: "background", stableElementIds: true });
		const options = { settleMs: 0, includeScreenshot: false, windowId: 99 };
		try {
			const whole = await computer.getAppState(TARGET_PID, options);
			const inner = whole.elements.find((element) => element.role === "AXStaticText");
			if (inner === undefined) throw new Error("the nested text was not read");
			expect(inner.secure).toBe(true);
			for (let read = 0; read < 2; read += 1) {
				const part = await computer.getAppState(TARGET_PID, { ...options, subtreeOf: inner.id });
				expect(part.elements).toMatchObject([{ role: "AXStaticText", secure: true }]);
			}
		} finally {
			await computer.close();
		}
	});

	it.each([true, false])(
		"reads the same part again when the app changes during the first walk (ids that last: %p)",
		async (stableElementIds) => {
			const app = { name: "Finder", bundleId: "com.apple.finder", pid: TARGET_PID, isActive: false };
			childProcessMock.execFile.mockReset().mockImplementation((_file, _args, _options, callback) => {
				callback(null, JSON.stringify([app]), "");
			});
			const { x, y } = WINDOW_BOUNDS;
			type Node = readonly [role: string, value: string | null, left: number, children: readonly number[]];
			const form: readonly Node[] = [
				["AXStaticText", "API Key", 0, []],
				["AXButton", null, 200, []],
				["AXGroup", null, 70, [3]],
				["AXTextField", "abc123", 70, [4]],
				["AXStaticText", "abc123", 74, []],
			];
			let numberedByLastWalk = form.map((_, index) => index);
			accessibilityMock.extractAccessibilityTree.mockImplementation(
				(_pid: number, options: AccessibilityTreeOptions) => {
					const from = options.subtreeOf === undefined ? 0 : numberedByLastWalk[options.subtreeOf];
					if (from === undefined) throw new Error("no such element in the last walk");
					numberedByLastWalk = form.map((_, index) => index).filter((index) => index >= from);
					return {
						axAvailable: true,
						truncated: false,
						walkKey: `scoped-${options.subtreeAskedAs ?? options.subtreeOf ?? "window"}`,
						elements: numberedByLastWalk.map((index, id) => {
							const [role, value, left, children] = form[index] ?? (["AXGroup", null, 0, []] as const);
							return {
								id,
								role,
								label: null,
								value,
								frame: { x: x + left, y: y + 20, width: 60, height: 20 },
								actions: [],
								children: children.map((child) => numberedByLastWalk.indexOf(child)),
							};
						}),
					};
				},
			);
			const computer = new MacOSHostComputer({ delivery: "background", stableElementIds });
			const options = { includeScreenshot: false, windowId: 99 };
			try {
				const whole = await computer.getAppState(TARGET_PID, { ...options, settleMs: 0 });
				const group = whole.elements.find((element) => element.role === "AXGroup");
				if (group === undefined) throw new Error("the group was not read");
				const changeDuringNextRead = (): number[] => {
					const events = [0, 1];
					axEventsMock.watch.mockImplementationOnce(() => ({
						drain: () => events.shift() ?? 0,
						lastEventAt: () => Date.now(),
						release: () => undefined,
					}));
					return events;
				};
				const events = changeDuringNextRead();
				const part = await computer.getAppState(TARGET_PID, { ...options, settleMs: 100, subtreeOf: group.id });
				expect(events).toEqual([]);
				expect(part.elements).toMatchObject([
					{ role: "AXGroup" },
					{ role: "AXTextField", secure: true },
					{ role: "AXStaticText", secure: true },
				]);
				const field = part.elements[1];
				if (field === undefined) throw new Error("the field was not read");
				changeDuringNextRead();
				const inner = await computer.getAppState(TARGET_PID, { ...options, settleMs: 100, subtreeOf: field.id });
				expect(inner.elements).toMatchObject([{ role: "AXTextField", secure: true }, { secure: true }]);
				expect(inner.axChanges).toBeUndefined();
			} finally {
				await computer.close();
			}
		},
	);

	it("goes by a probe's own caption in the read of a part chosen from it, when ids are positions", async () => {
		const app = { name: "Finder", bundleId: "com.apple.finder", pid: TARGET_PID, isActive: false };
		childProcessMock.execFile.mockReset().mockImplementation((_file, _args, _options, callback) => {
			callback(null, JSON.stringify([app]), "");
		});
		const { x, y } = WINDOW_BOUNDS;
		const node = (id: number, role: string, value: string | null, left: number, children: number[] = []) => ({
			id,
			role,
			label: null,
			value,
			frame: { x: x + left, y: y + 20, width: 60, height: 20 },
			actions: [],
			children,
		});
		let form: readonly [string, string] = ["API Key", "abc123"];
		accessibilityMock.extractAccessibilityTree.mockImplementation(
			(_pid: number, options: AccessibilityTreeOptions) => ({
				axAvailable: true,
				truncated: false,
				walkKey: `scoped-${options.subtreeOf ?? "window"}`,
				elements:
					options.subtreeOf === undefined
						? [
								node(0, "AXStaticText", form[0], 0),
								node(1, "AXGroup", null, 70, [2]),
								node(2, "AXTextField", form[1], 70),
							]
						: [node(0, "AXGroup", null, 70, [1]), node(1, "AXTextField", form[1], 70)],
			}),
		);
		const computer = new MacOSHostComputer({ delivery: "background" });
		const options = { settleMs: 0, includeScreenshot: false, windowId: 99 };
		try {
			await computer.getAppState(TARGET_PID, options);
			form = ["City", "Seoul"];
			await computer.getAppState(TARGET_PID, { ...options, probe: true });
			const part = await computer.getAppState(TARGET_PID, { ...options, subtreeOf: 1 });
			expect(part.elements[1]).toMatchObject({ role: "AXTextField", value: "Seoul" });
			expect(part.elements[1]).not.toHaveProperty("secure");
		} finally {
			await computer.close();
		}
	});

	it.each([true, false])(
		"keeps a field hidden when it is read again without the caption beside it (ids that last: %p)",
		async (stableElementIds) => {
			const app = { name: "Finder", bundleId: "com.apple.finder", pid: TARGET_PID, isActive: false };
			childProcessMock.execFile.mockReset().mockImplementation((_file, _args, _options, callback) => {
				callback(null, JSON.stringify([app]), "");
			});
			const { x, y } = WINDOW_BOUNDS;
			const node = (id: number, role: string, value: string | null, left: number, children: number[] = []) => ({
				id,
				role,
				label: null,
				value,
				frame: { x: x + left, y: y + 20, width: 60, height: 20 },
				actions: [],
				children,
			});
			let filled = false;
			accessibilityMock.extractAccessibilityTree.mockImplementation(
				(_pid: number, options: AccessibilityTreeOptions) => ({
					axAvailable: true,
					truncated: false,
					walkKey: `scoped-${options.subtreeOf ?? "window"}`,
					elements:
						options.subtreeOf === undefined
							? [
									node(0, "AXStaticText", "API Key", 0),
									node(1, "AXGroup", null, 70, [2]),
									node(2, "AXTextField", "abc123", 70),
								]
							: [
									node(0, "AXGroup", null, 70, [1]),
									node(1, "AXTextField", "abc123", 70, filled ? [2] : []),
									...(filled ? [node(2, "AXStaticText", "abc123", 74)] : []),
								],
				}),
			);
			const computer = new MacOSHostComputer({ delivery: "background", stableElementIds });
			const options = { settleMs: 0, includeScreenshot: false, windowId: 99 };
			try {
				const whole = await computer.getAppState(TARGET_PID, options);
				const group = whole.elements.find((element) => element.role === "AXGroup");
				if (group === undefined) throw new Error("the group was not read");
				let chosen = group.id;
				for (let read = 0; read < 3; read += 1) {
					const probe = read === 0;
					const part = await computer.getAppState(TARGET_PID, { ...options, subtreeOf: chosen, probe });
					chosen = part.elements[0]?.id ?? chosen;
					expect(part.elements).toMatchObject([{ role: "AXGroup" }, { role: "AXTextField", secure: true }]);
					expect(part.elements[0]).not.toHaveProperty("secure");
				}
				filled = true;
				const typed = await computer.getAppState(TARGET_PID, { ...options, subtreeOf: chosen });
				expect(typed.elements).toHaveLength(3);
				expect(typed.elements[2]).toMatchObject({ role: "AXStaticText", secure: true });
				expect(typed.axChanges?.added).toMatchObject([{ role: "AXStaticText", secure: true }]);
			} finally {
				await computer.close();
			}
		},
	);

	it("#given a read without an image #when it observes #then the tree is read off this thread", async () => {
		const computer = new MacOSHostComputer();
		accessibilityMock.readAccessibilityTree.mockClear();

		await computer.getAppState(TARGET_PID, { settleMs: 0, includeScreenshot: false });

		expect(accessibilityMock.readAccessibilityTree.mock.calls.length).toBe(1);
	});

	it("#given a read with an image #when it observes #then the tree is walked on this thread beside the capture", async () => {
		const computer = new MacOSHostComputer();
		accessibilityMock.readAccessibilityTree.mockClear();

		await computer.getAppState(TARGET_PID, { settleMs: 0 });

		expect(accessibilityMock.readAccessibilityTree.mock.calls.length).toBe(0);
		expect(accessibilityMock.extractAccessibilityTree.mock.calls.length).toBe(1);
	});

	it("calls the window enumeration once per observation instead of once per consumer", async () => {
		windowMock.openWindows.mockClear();
		windowMock.openWindows.mockResolvedValue([
			{ id: 99, title: "Documents", owner: { processId: TARGET_PID }, bounds: WINDOW_BOUNDS },
			{
				id: 101,
				title: "Left display",
				owner: { processId: TARGET_PID },
				bounds: { x: -1800, y: 100, width: 1200, height: 700 },
			},
		]);
		const computer = new MacOSHostComputer();

		const state = await computer.getAppState(TARGET_PID, { settleMs: 0 });

		expect(state.windowId).toBe(99);
		expect(windowMock.openWindows.mock.calls.length).toBe(1);
	});

	it("#given a window on another Space #when it is observed in the background #then every Space is listed once, for that app alone", async () => {
		const asked: (number | undefined)[] = [];
		setOpenWindowsSourceForTesting(
			() => [],
			(ownerPid) => {
				asked.push(ownerPid);
				return [
					{ id: 77, title: "Parked", owner: { processId: TARGET_PID }, bounds: WINDOW_BOUNDS },
					{ id: 78, title: "Another app", owner: { processId: 4321 }, bounds: WINDOW_BOUNDS },
				];
			},
		);
		const computer = new MacOSHostComputer();

		const state = await computer.getAppState(TARGET_PID, {
			settleMs: 0,
			includeScreenshot: false,
			requireWindow: true,
			windowId: 77,
		});

		expect(state.windowId).toBe(77);
		expect(state.windowTitle).toBe("Parked");
		expect(asked).toEqual([TARGET_PID]);
	});

	it("associates a global-bounds window with its display without changing its bounds", async () => {
		const displayList = await import("./macos-ffi/display-list.js");
		const display = vi.spyOn(displayList, "onlineDisplayInfo");
		display.mockReturnValue([
			{ id: 1, isMain: true, x: 0, y: 0, width: 2500, height: 1080, scaleFactor: 2 },
			{ id: 2, x: 1500, y: -500, width: 2560, height: 2000, scaleFactor: 1 },
			{ id: 3, x: -1920, y: 0, width: 1920, height: 1080, scaleFactor: 1 },
		]);
		windowMock.openWindows.mockResolvedValue([
			{ id: 99, title: "Documents", owner: { processId: TARGET_PID }, bounds: WINDOW_BOUNDS },
			{
				id: 101,
				title: "Left display",
				owner: { processId: TARGET_PID },
				bounds: { x: -1800, y: 100, width: 1200, height: 700 },
			},
		]);
		const originalLogical = screenshotMock.getMainDisplayLogicalSize.getMockImplementation();
		const originalNative = screenshotMock.getMainDisplayNativePixelSize.getMockImplementation();
		screenshotMock.getMainDisplayLogicalSize.mockReturnValue({ width: 1920, height: 1080 });
		screenshotMock.getMainDisplayNativePixelSize.mockReturnValue({ width: 3840, height: 2160 });
		try {
			const state = await new MacOSHostComputer({ delivery: "background" }).getAppState(TARGET_PID, {
				settleMs: 0,
				includeScreenshot: false,
			});

			expect(state.display).toEqual({
				id: 1,
				isMain: true,
				x: 0,
				y: 0,
				width: 2500,
				height: 1080,
				scaleFactor: 2,
			});
			expect(state.displays).toHaveLength(3);
			expect(state.windowDisplayId).toBe(1);
			expect(state.windowDisplayIds).toEqual([1, 2]);
			expect(state.windowBounds).toEqual(WINDOW_BOUNDS);
			expect(state.display.id).toBe(1);
			expect(state.displays?.map((entry) => [entry.id, entry.x, entry.y])).toEqual([
				[1, 0, 0],
				[2, 1500, -500],
				[3, -1920, 0],
			]);
			const candidates = state.windowCandidates?.map((window) => ({
				id: window.id,
				displayId: window.displayId,
				displayIds: window.displayIds,
				bounds: window.bounds,
			}));
			expect(candidates).toContainEqual({
				id: 101,
				displayId: 3,
				displayIds: [3],
				bounds: { x: -1800, y: 100, width: 1200, height: 700 },
			});
		} finally {
			display.mockRestore();
			windowMock.openWindows.mockResolvedValue([
				{ id: 99, title: "Documents", owner: { processId: TARGET_PID }, bounds: WINDOW_BOUNDS },
			]);
			if (originalLogical !== undefined) {
				screenshotMock.getMainDisplayLogicalSize.mockImplementation(originalLogical);
			}
			if (originalNative !== undefined) {
				screenshotMock.getMainDisplayNativePixelSize.mockImplementation(originalNative);
			}
		}
	});
});

describe("#given a main and a secondary display #when the observed window is on one of them #then the observation names that window's display and Space", () => {
	const MAIN = { id: 1, isMain: true, x: 0, y: 0, width: 1728, height: 1117, scaleFactor: 2 };
	const SECONDARY = { id: 2, isMain: false, x: 1728, y: 0, width: 2560, height: 1440, scaleFactor: 1 };

	async function observeWindowAt(bounds: { x: number; y: number; width: number; height: number }) {
		vi.spyOn(displayList, "onlineDisplayInfo").mockReturnValue([MAIN, SECONDARY]);
		windowMock.openWindows.mockResolvedValue([
			{ id: 99, title: "Documents", owner: { processId: TARGET_PID }, bounds },
		]);
		return await new MacOSHostComputer({ delivery: "background" }).getAppState(TARGET_PID, {
			settleMs: 0,
			includeScreenshot: false,
		});
	}

	afterEach(() => setWindowPlacementSourcesForTesting());

	it("describes the secondary display a window sits on, not the main one", async () => {
		const state = await observeWindowAt({ x: 2000, y: 100, width: 1200, height: 800 });

		expect(state.display).toEqual(SECONDARY);
		expect(state.windowDisplayAmbiguous).toBeUndefined();
	});

	it("flags a window split about evenly across both displays as ambiguous", async () => {
		const state = await observeWindowAt({ x: 1228, y: 100, width: 1000, height: 800 });

		expect(state.windowDisplayIds).toEqual([1, 2]);
		expect(state.windowDisplayAmbiguous).toBe(true);
	});

	it("says which Spaces the window is on and whether a display shows one of them", async () => {
		setWindowPlacementSourcesForTesting({ placement: () => ({ spaceIds: [6, 9], onShownSpace: true }) });

		const state = await observeWindowAt({ x: 2000, y: 100, width: 1200, height: 800 });

		expect(state.space).toEqual({ ids: [6, 9], current: true });
		expect(state.spaceUnknown).toBeUndefined();
	});

	it("says the Space is unknown when the WindowServer cannot place the window", async () => {
		setWindowPlacementSourcesForTesting({ placement: () => undefined });

		const state = await observeWindowAt({ x: 2000, y: 100, width: 1200, height: 800 });

		expect(state.space).toBeUndefined();
		expect(state.spaceUnknown).toBe(true);
	});
});

describe("#given an injected overlay #when observing in background #then the drawn marker shows what is being read", () => {
	it("highlights the observed window while retaining the observed window and elements", async () => {
		const overlay = {
			set: vi.fn(),
			track: vi.fn(),
			highlight: vi.fn(),
			setMode: vi.fn(),
			hide: vi.fn(),
			close: vi.fn(),
		};
		const computer = new MacOSHostComputer({ delivery: "background", overlay });
		try {
			const state = await computer.getAppState(TARGET_PID, { settleMs: 0, includeScreenshot: false });

			expect(state.windowId).toBe(99);
			expect(state.elements).not.toHaveLength(0);
			// Background cues are on by default: observing highlights the read region on the drawn marker.
			expect(overlay.highlight).toHaveBeenCalled();
		} finally {
			await computer.close();
		}
	});
});

describe("#given an owned surface, whose page reaches accessibility only after it was first asked for (issue #71)", () => {
	const titleBar = {
		id: 1,
		role: "AXButton",
		label: "Close",
		value: null,
		frame: WINDOW_BOUNDS,
		actions: ["AXPress"],
		children: [],
	};
	const page = [
		{ id: 2, role: "AXWebArea", label: "page", value: null, frame: WINDOW_BOUNDS, actions: [], children: [3] },
		{ id: 3, role: "AXTextField", label: "probe field", value: "", frame: WINDOW_BOUNDS, actions: [], children: [] },
	];
	const walks = (pageFromWalk: number): void => {
		let walk = 0;
		accessibilityMock.extractAccessibilityTree.mockImplementation(() => {
			walk += 1;
			return {
				axAvailable: true,
				truncated: false,
				walkKey: "surface-window",
				elements: walk >= pageFromWalk ? [titleBar, ...page] : [titleBar],
			};
		});
	};

	it("#when the first walk shows the window alone #then the window is walked again and the read answers with the page", async () => {
		const ownedSurfaces = await import("./owned-surfaces.js");
		const owned = vi.spyOn(ownedSurfaces, "isOwnedSurfacePid").mockImplementation((pid) => pid === TARGET_PID);
		walks(3);
		const computer = new MacOSHostComputer();
		try {
			const state = await computer.getAppState(TARGET_PID, { settleMs: 0, includeScreenshot: false });

			expect(state.elements.map((element) => [element.role, element.label])).toEqual([
				["AXButton", "Close"],
				["AXWebArea", "page"],
				["AXTextField", "probe field"],
			]);
			expect(accessibilityMock.extractAccessibilityTree).toHaveBeenCalledTimes(3);
		} finally {
			owned.mockRestore();
			await computer.close();
		}
	});

	it("#when the same tree is another app's #then it is walked once: a window without a web page is the whole answer", async () => {
		walks(3);
		const computer = new MacOSHostComputer();
		try {
			const state = await computer.getAppState(TARGET_PID, { settleMs: 0, includeScreenshot: false });

			expect(state.elements.map((element) => element.role)).toEqual(["AXButton"]);
			expect(accessibilityMock.extractAccessibilityTree).toHaveBeenCalledTimes(1);
		} finally {
			await computer.close();
		}
	});
});

describe("#given window claims #when a session reads a window #then only the session holding it marks it", () => {
	const framingOverlay = () => ({
		set: vi.fn(),
		track: vi.fn(),
		highlight: vi.fn(),
		frame: vi.fn(),
		setMode: vi.fn(),
		hide: vi.fn(),
		close: vi.fn(),
	});

	it("#when the window is free or this session's own #then its border is drawn", async () => {
		const overlay = framingOverlay();
		const computer = new MacOSHostComputer({
			delivery: "background",
			overlay,
			windowClaims: { holderOf: () => undefined },
		});
		try {
			await computer.getAppState(TARGET_PID, { settleMs: 0, includeScreenshot: false });

			expect(overlay.frame).toHaveBeenCalledWith(WINDOW_BOUNDS, TARGET_PID, 99);
		} finally {
			await computer.close();
		}
	});

	it("#when another session holds the window #then the read is whole and nothing of this session's is drawn on it", async () => {
		const overlay = framingOverlay();
		const asked: number[] = [];
		const computer = new MacOSHostComputer({
			delivery: "background",
			overlay,
			windowClaims: {
				holderOf: (windowId) => {
					asked.push(windowId);
					return { pid: 4242, session: "other-agent", heldMs: 1_000, idleMs: 0, via: "acted" };
				},
			},
		});
		try {
			const state = await computer.getAppState(TARGET_PID, { settleMs: 0, includeScreenshot: false });

			expect(state.windowId).toBe(99);
			expect(state.elements).not.toHaveLength(0);
			expect(asked).toEqual([99]);
			expect(overlay.frame).not.toHaveBeenCalled();
			expect(overlay.highlight).not.toHaveBeenCalled();
		} finally {
			await computer.close();
		}
	});
});

describe("#given a window border an observation drew #when no action follows #then the border goes after a short grace", () => {
	const framingOverlay = () => ({
		set: vi.fn(),
		track: vi.fn(),
		highlight: vi.fn(),
		frame: vi.fn(),
		region: vi.fn(),
		setMode: vi.fn(),
		hide: vi.fn(),
		close: vi.fn(),
	});
	beforeEach(() => {
		// Every read looks the app up again; no read here captures pixels.
		childProcessMock.execFile.mockReset().mockImplementation((_file, _args, _options, callback) => {
			callback(
				null,
				JSON.stringify([{ name: "Finder", bundleId: "com.apple.finder", pid: TARGET_PID, isActive: true }]),
				"",
			);
		});
	});
	const ROOT = {
		id: 0,
		role: "AXSplitGroup",
		label: "Sidebar",
		value: null,
		frame: { x: 300, y: 180, width: 640, height: 1570 },
		actions: [],
		children: [],
	};

	async function observe(computer: InstanceType<typeof MacOSHostComputer>, subtreeOf?: number): Promise<void> {
		const read = computer.getAppState(TARGET_PID, {
			settleMs: 0,
			includeScreenshot: false,
			...(subtreeOf === undefined ? {} : { subtreeOf }),
		});
		await vi.advanceTimersByTimeAsync(200);
		await read;
	}

	it("#when a read-only capture ends #then its border is taken down within the grace, not the 120 s task hold", async () => {
		vi.useFakeTimers();
		const overlay = framingOverlay();
		const computer = new MacOSHostComputer({ delivery: "background", overlay });
		try {
			await observe(computer);
			expect(overlay.frame).toHaveBeenCalledWith(WINDOW_BOUNDS, TARGET_PID, 99);
			expect(overlay.hide).not.toHaveBeenCalled();

			await vi.advanceTimersByTimeAsync(OBSERVATION_FRAME_GRACE_MILLISECONDS);

			expect(overlay.hide).toHaveBeenCalledWith(TARGET_PID);
		} finally {
			vi.useRealTimers();
			await computer.close();
		}
	});

	it("#when reads follow each other within the grace #then the border stays up between them", async () => {
		vi.useFakeTimers();
		const overlay = framingOverlay();
		const computer = new MacOSHostComputer({ delivery: "background", overlay });
		try {
			await observe(computer);
			await vi.advanceTimersByTimeAsync(OBSERVATION_FRAME_GRACE_MILLISECONDS - 1_000);
			await observe(computer);
			await vi.advanceTimersByTimeAsync(OBSERVATION_FRAME_GRACE_MILLISECONDS - 1_000);

			expect(overlay.hide).not.toHaveBeenCalled();
		} finally {
			vi.useRealTimers();
			await computer.close();
		}
	});

	it("#when input of the task marked the window #then the border stays for the task's hold", async () => {
		vi.useFakeTimers();
		const holds = vi.spyOn(MacOSInputController.prototype, "holdsMark").mockReturnValue(true);
		const overlay = framingOverlay();
		const computer = new MacOSHostComputer({ delivery: "background", overlay });
		try {
			await observe(computer);
			await vi.advanceTimersByTimeAsync(OBSERVATION_FRAME_GRACE_MILLISECONDS * 2);

			expect(overlay.hide).not.toHaveBeenCalled();
		} finally {
			holds.mockRestore();
			vi.useRealTimers();
			await computer.close();
		}
	});

	it("#when the task ends before the grace #then the border goes at once and no late hide follows", async () => {
		vi.useFakeTimers();
		const overlay = framingOverlay();
		const computer = new MacOSHostComputer({ delivery: "background", overlay });
		try {
			await observe(computer);
			computer.endTask();
			expect(overlay.hide).toHaveBeenCalledTimes(1);

			await vi.advanceTimersByTimeAsync(OBSERVATION_FRAME_GRACE_MILLISECONDS * 2);

			expect(overlay.hide).toHaveBeenCalledTimes(1);
		} finally {
			vi.useRealTimers();
			await computer.close();
		}
	});

	it("#when one pane is read #then that pane is outlined inside the border and goes with it", async () => {
		vi.useFakeTimers();
		const overlay = framingOverlay();
		const computer = new MacOSHostComputer({ delivery: "background", overlay });
		try {
			await observe(computer);
			expect(overlay.region).not.toHaveBeenCalled();
			accessibilityMock.extractAccessibilityTree.mockReturnValue({
				axAvailable: true,
				truncated: false,
				walkKey: "subtree",
				elements: [ROOT],
			});

			await observe(computer, 5);

			expect(overlay.region).toHaveBeenCalledWith(ROOT.frame, TARGET_PID);
			await vi.advanceTimersByTimeAsync(OBSERVATION_FRAME_GRACE_MILLISECONDS);
			expect(overlay.hide).toHaveBeenCalledWith(TARGET_PID);
		} finally {
			vi.useRealTimers();
			await computer.close();
		}
	});

	it("#when this session marks no border on the window #then no region is drawn on it", () => {
		const overlay = framingOverlay();
		const computer = new MacOSHostComputer({ delivery: "background", overlay });

		computer.showReadingRegion(TARGET_PID, { x: 400, y: 200, width: 50, height: 50 });

		expect(overlay.region).not.toHaveBeenCalled();
	});

	it("#when a region reaches past the window #then only the part inside the window is outlined", async () => {
		vi.useFakeTimers();
		const overlay = framingOverlay();
		const computer = new MacOSHostComputer({ delivery: "background", overlay });
		try {
			await observe(computer);

			computer.showReadingRegion(TARGET_PID, { x: 200, y: 100, width: 300, height: 200 });

			expect(overlay.region).toHaveBeenCalledWith({ x: 300, y: 150, width: 200, height: 150 }, TARGET_PID);
		} finally {
			vi.useRealTimers();
			await computer.close();
		}
	});
});

describe("#given background cues disabled #when observing #then nothing is drawn", () => {
	it("#when background cues are disabled #then observing draws nothing", async () => {
		const previous = process.env["OPENCUA_CURSOR_BACKGROUND_CUES"];
		process.env["OPENCUA_CURSOR_BACKGROUND_CUES"] = "off";
		try {
			const overlay2 = {
				set: vi.fn(),
				track: vi.fn(),
				highlight: vi.fn(),
				setMode: vi.fn(),
				hide: vi.fn(),
				close: vi.fn(),
			};
			const computer2 = new MacOSHostComputer({ delivery: "background", overlay: overlay2 });
			try {
				await computer2.getAppState(TARGET_PID, { settleMs: 0, includeScreenshot: false });
				expect(overlay2.highlight).not.toHaveBeenCalled();
				expect(overlay2.setMode).not.toHaveBeenCalled();
				expect(overlay2.set).not.toHaveBeenCalled();
			} finally {
				await computer2.close();
			}
		} finally {
			if (previous === undefined) {
				Reflect.deleteProperty(process.env, "OPENCUA_CURSOR_BACKGROUND_CUES");
			} else {
				process.env["OPENCUA_CURSOR_BACKGROUND_CUES"] = previous;
			}
		}
	});
});

describe("#given OPENCUA_CURSOR #when the host decides whether to draw the agent cursor #then only an explicit off disables it", () => {
	it.each([
		[undefined, true],
		["on", true],
		["off", false],
		["0", false],
		["FALSE", false],
		["no", false],
	])("OPENCUA_CURSOR=%s -> %s", async (value, enabled) => {
		const { agentCursorEnabled } = await import("./macos.js");
		expect(agentCursorEnabled(value === undefined ? {} : { OPENCUA_CURSOR: value })).toBe(enabled);
	});
});

describe("#given the session locked #when background get_app_state is asked for #then it reads the elements and takes no image", () => {
	it("goes on to the app's windows and says the image is missing because the Mac is locked", async () => {
		windowMock.openWindows.mockClear();
		const computer = new MacOSHostComputer({ isLocked: () => true });

		const outcome = await computer.getAppState(TARGET_PID, { settleMs: 0 }).then(
			(state) => state.screenshotUnavailable,
			(error: unknown) => String(error),
		);

		expect(outcome).toBe("screen-locked");
		expect(windowMock.openWindows).toHaveBeenCalled();
	});
});

describe("#given default host options #when the host is constructed #then input delivery stays in background", () => {
	it("uses background delivery unless attended is asked for", () => {
		expect(new MacOSHostComputer().delivery).toBe("background");
	});
});

describe("#given a window that appears just after the first look #when a window is required #then the observation waits for it", () => {
	it("observes the window once the window server lists it", async () => {
		windowMock.openWindows.mockReset();
		windowMock.openWindows
			.mockResolvedValueOnce([])
			.mockResolvedValue([{ id: 99, title: "Documents", owner: { processId: TARGET_PID }, bounds: WINDOW_BOUNDS }]);
		const computer = new MacOSHostComputer({ delivery: "background" });

		const state = await computer.getAppState(TARGET_PID, { settleMs: 0, requireWindow: true });

		expect(state.windowId).toBe(99);
	});
});

describe("#given a window capture that fails transiently twice #when get_app_state runs #then it degrades to an accessibility-only state", () => {
	it("returns the elements and the reason instead of failing the observation", async () => {
		screenshotMock.captureWindowImage.mockImplementation(() => {
			throw new Error("Native ScreenCaptureKit window capture failed for window 99");
		});
		const computer = new MacOSHostComputer();
		try {
			const state = await computer.getAppState(TARGET_PID, { settleMs: 0, requireWindow: true });

			expect(state.screenshotUnavailable).toBe("window-capture-failed");
			expect(state.elements.map((element) => element.id)).toEqual([5]);
			expect(computer.getInputObservation(TARGET_PID)).toBeDefined();
		} finally {
			screenshotMock.captureWindowImage.mockReset();
			await computer.close();
		}
	});
});

describe("#given no Screen Recording permission #when get_app_state is asked for an image #then it observes without capturing", () => {
	it("returns the elements and the reason, and never starts a capture that would raise the permission prompt", async () => {
		screenshotMock.screenCaptureAllowed.mockReturnValue(false);
		const capturesBefore = screenshotMock.captureWindowImage.mock.calls.length;
		const subprocessesBefore = childProcessMock.execFile.mock.calls.length;
		try {
			const computer = new MacOSHostComputer();

			const state = await computer.getAppState(TARGET_PID, { settleMs: 0 });

			expect(state.screenshotUnavailable).toBe("screen-recording-permission");
			expect(state.screenshotBase64).toBe("");
			expect(state.elements.map((element) => element.id)).toEqual([5]);
			// Neither the in-process capture nor the screencapture fallback ran; only the app lookup did.
			expect(screenshotMock.captureWindowImage.mock.calls.length).toBe(capturesBefore);
			expect(childProcessMock.execFile.mock.calls.length - subprocessesBefore).toBe(1);
		} finally {
			screenshotMock.screenCaptureAllowed.mockReturnValue(true);
		}
	});
});

describe("#given a macOS permission prompt over the screen #when get_app_state observes an app #then the observation names it", () => {
	it("reports the prompt that the app's own tree cannot show", async () => {
		setSystemPromptWindowSourceForTesting(() => [
			{
				id: 17196,
				ownerPid: 1752,
				layer: 0,
				ownerName: "universalAccessAuthWarn",
				title: "Screen Recording",
				bounds: { x: 700, y: 300, width: 520, height: 220 },
			},
		]);
		try {
			const computer = new MacOSHostComputer();

			const state = await computer.getAppState(TARGET_PID, { settleMs: 0, includeScreenshot: false });

			expect(state.systemPrompts?.map((prompt) => [prompt.owner, prompt.kind])).toEqual([
				["universalAccessAuthWarn", "permission"],
			]);
		} finally {
			setSystemPromptWindowSourceForTesting(() => []);
		}
	});
});

describe("#given a target window #when get_app_state captures it #then the screenshot is sized to the window aspect", () => {
	it("captures the window at full fidelity up to the 2560 long-edge cap, not the full screen", async () => {
		const computer = new MacOSHostComputer({ delivery: "background" });

		const state = await computer.getAppState(TARGET_PID, { settleMs: 0 });

		// WINDOW_BOUNDS is 2560x1600, which fits the raised 2560 cap uncapped.
		expect(state.screenshotWidth).toBe(2560);
		expect(state.screenshotHeight).toBe(1600);
		expect(state.windowBounds).toEqual(WINDOW_BOUNDS);
	});
});

describe("#given an observed hidden window without an AX root #when its native title is listed #then the observation reports that exact title", () => {
	it("uses the matched WindowServer title when accessibility has no root", async () => {
		windowMock.openWindows.mockResolvedValue([
			{ id: 42, title: "Other window", owner: { processId: TARGET_PID }, bounds: WINDOW_BOUNDS },
		]);
		const hiddenWindows = () => [
			{
				id: 99,
				title: "Untitled",
				owner: { processId: TARGET_PID },
				bounds: WINDOW_BOUNDS,
			},
		];
		setOpenWindowsSourceForTesting(hiddenWindows, hiddenWindows);
		accessibilityMock.extractAccessibilityTree.mockReturnValue({
			axAvailable: false,
			truncated: false,
			walkKey: "hidden-window-99",
			elements: [],
		});
		const computer = new MacOSHostComputer();

		const state = await computer.getAppState(TARGET_PID, {
			settleMs: 0,
			includeScreenshot: false,
			windowId: 99,
		});

		expect(state.windowId).toBe(99);
		expect(state.windowTitle).toBe("Untitled");
		expect(state.axAvailable).toBe(false);
		expect(state.elements).toEqual([]);
		expect(observedWindowForPid(TARGET_PID, 99)?.title).toBe("Untitled");
		setOpenWindowsSourceForTesting(
			() => undefined,
			() => undefined,
		);
	});
});

describe("#given this process lacks Accessibility trust #when an app is observed #then the state says why it holds no elements", () => {
	it("carries the walk's accessibility-permission reason", async () => {
		accessibilityMock.extractAccessibilityTree.mockReturnValue({
			axAvailable: false,
			axUnavailable: "accessibility-permission",
			truncated: false,
			walkKey: "untrusted",
			elements: [],
		});

		const state = await new MacOSHostComputer().getAppState(TARGET_PID, { settleMs: 0, includeScreenshot: false });

		expect(state.axAvailable).toBe(false);
		expect(state.axUnavailable).toBe("accessibility-permission");
	});
});

describe("#given an app with several windows #when the observation resolves a target #then it names the window and lists the alternatives", () => {
	it("scopes to the app's focused window and reports every candidate", async () => {
		windowMock.openWindows.mockResolvedValue([
			{ id: 99, title: "Documents", owner: { processId: TARGET_PID }, bounds: WINDOW_BOUNDS },
			{
				id: 42,
				title: "Downloads",
				owner: { processId: TARGET_PID },
				bounds: { x: 0, y: 0, width: 400, height: 300 },
			},
		]);
		accessibilityMock.focusedWindowIdsForObservationPid.mockReturnValue({
			focusedWindowId: 42,
			sheetOwnerWindowId: undefined,
		});
		const computer = new MacOSHostComputer({ delivery: "background" });

		const state = await computer.getAppState(TARGET_PID, { settleMs: 0 });

		expect(state.windowId).toBe(42);
		expect(state.windowTitle).toBe("Downloads");
		expect(state.windowCandidates?.map((candidate) => candidate.id)).toEqual([99, 42]);
		expect(accessibilityMock.focusedWindowIdsForObservationPid).toHaveBeenCalledWith(TARGET_PID);
	});

	it("uses the focused sheet's listed AXWindow owner for default observation", async () => {
		windowMock.openWindows.mockResolvedValue([
			{
				id: 99,
				title: "Presentation",
				owner: { processId: TARGET_PID },
				bounds: WINDOW_BOUNDS,
			},
			{
				id: 42,
				title: "Save",
				owner: { processId: TARGET_PID },
				bounds: { x: 1333, y: 721, width: 370, height: 182 },
			},
		]);
		accessibilityMock.focusedWindowIdsForObservationPid.mockReturnValue({
			focusedWindowId: 42,
			sheetOwnerWindowId: 99,
		});
		screenshotMock.captureWindowImage.mockClear();
		const computer = new MacOSHostComputer({ delivery: "background" });

		const state = await computer.getAppState(TARGET_PID, { settleMs: 0 });

		expect(state.windowId).toBe(99);
		expect(state.windowBounds).toEqual(WINDOW_BOUNDS);
		expect(accessibilityMock.extractAccessibilityTree).toHaveBeenCalledWith(TARGET_PID, {
			windowId: 99,
			helperWindowHost: expect.any(Function),
		});
		expect(screenshotMock.captureWindowImage.mock.calls[0]?.[0]).toBe(99);
	});

	it("names every candidate by the title the app reports when the WindowServer withholds titles", async () => {
		windowMock.openWindows.mockResolvedValue([
			{ id: 99, owner: { processId: TARGET_PID }, bounds: WINDOW_BOUNDS },
			{ id: 42, owner: { processId: TARGET_PID }, bounds: { x: 0, y: 0, width: 400, height: 300 } },
		]);
		accessibilityMock.focusedWindowIdsForObservationPid.mockReturnValue({
			focusedWindowId: 42,
			sheetOwnerWindowId: undefined,
		});
		accessibilityMock.windowTitlesForPid.mockReturnValueOnce(
			new Map([
				[99, "a.txt"],
				[42, "b.txt"],
			]),
		);
		const computer = new MacOSHostComputer({ delivery: "background" });

		const state = await computer.getAppState(TARGET_PID, { settleMs: 0 });

		expect(state.windowCandidates?.map((candidate) => [candidate.id, candidate.title])).toEqual([
			[99, "a.txt"],
			[42, "b.txt"],
		]);
		expect(state.windowTitle).toBe("b.txt");
	});

	it("honors an explicitly requested window id over the focused window", async () => {
		windowMock.openWindows.mockResolvedValue([
			{ id: 99, owner: { processId: TARGET_PID }, bounds: WINDOW_BOUNDS },
			{ id: 42, owner: { processId: TARGET_PID }, bounds: { x: 1333, y: 721, width: 370, height: 182 } },
		]);
		accessibilityMock.focusedWindowIdsForObservationPid.mockReturnValue({
			focusedWindowId: 42,
			sheetOwnerWindowId: 99,
		});
		screenshotMock.captureWindowImage.mockClear();
		const computer = new MacOSHostComputer({ delivery: "background" });

		const state = await computer.getAppState(TARGET_PID, { settleMs: 0, windowId: 42 });

		expect(state.windowId).toBe(42);
		expect(state.focusedDialog).toBeUndefined();
		expect(accessibilityMock.extractAccessibilityTree).toHaveBeenCalledWith(TARGET_PID, {
			windowId: 42,
			helperWindowHost: expect.any(Function),
		});
		expect(screenshotMock.captureWindowImage.mock.calls[0]?.[0]).toBe(42);
	});

	it("reports the focused sheet over the observed window as its focused dialog, owner included", async () => {
		windowMock.openWindows.mockResolvedValue([
			{ id: 99, title: "Presentation", owner: { processId: TARGET_PID }, bounds: WINDOW_BOUNDS },
			{
				id: 42,
				title: "Save",
				owner: { processId: TARGET_PID },
				bounds: { x: 1333, y: 721, width: 370, height: 182 },
			},
		]);
		accessibilityMock.focusedWindowIdsForObservationPid.mockReturnValue({
			focusedWindowId: 42,
			sheetOwnerWindowId: 99,
			dialog: { role: "AXSheet", title: "Save" },
		});
		const computer = new MacOSHostComputer({ delivery: "background" });

		const state = await computer.getAppState(TARGET_PID, { settleMs: 0, windowId: 99 });

		expect(state.windowId).toBe(99);
		expect(state.focusedDialog).toEqual({ windowId: 42, role: "AXSheet", title: "Save", ownerWindowId: 99 });
	});

	it("#given a standalone Open panel AppKit reports as a plain main window #when the document is observed #then the panel is its focused dialog", async () => {
		windowMock.openWindows.mockResolvedValue([
			{ id: 99, title: "notes.txt", owner: { processId: TARGET_PID }, bounds: WINDOW_BOUNDS },
			{
				id: 80,
				title: "Open",
				owner: { processId: TARGET_PID },
				bounds: { x: 200, y: 100, width: 800, height: 500 },
			},
		]);
		accessibilityMock.focusedWindowIdsForObservationPid.mockReturnValue({
			focusedWindowId: 80,
			sheetOwnerWindowId: undefined,
		});
		accessibilityMock.focusedWindowShowsFilePanel.mockReturnValue(true);
		const computer = new MacOSHostComputer({ delivery: "background" });

		const state = await computer.getAppState(TARGET_PID, { settleMs: 0, windowId: 99 });

		expect(state.focusedDialog).toEqual({ windowId: 80, role: "AXWindow", title: "Open" });
		accessibilityMock.focusedWindowShowsFilePanel.mockReturnValue(false);
	});

	it("#given an observation and a cheaper outcome read capped at fewer elements #when neither hit its cap #then the outcome is diffed against the observation", async () => {
		const read = (maxElements: number, labels: readonly string[]) => ({
			axAvailable: true,
			truncated: false,
			walkKey: JSON.stringify([99, maxElements]),
			walkScopeKey: JSON.stringify([99]),
			elements: labels.map((label, id) => ({
				id,
				role: "AXStaticText",
				label,
				value: null,
				frame: { x: 0, y: id * 20, width: 100, height: 18 },
				actions: [],
				children: [],
			})),
		});
		accessibilityMock.extractAccessibilityTree
			.mockReturnValueOnce(read(2000, ["notes.txt"]))
			.mockReturnValueOnce(read(250, ["notes.txt", "untitled folder"]));
		childProcessMock.execFile.mockReset().mockImplementation((_file, _args, _options, callback) => {
			callback(
				null,
				JSON.stringify([{ name: "Finder", bundleId: "com.apple.finder", pid: TARGET_PID, isActive: true }]),
				"",
			);
		});
		const computer = new MacOSHostComputer({ delivery: "background" });

		await computer.getAppState(TARGET_PID, { settleMs: 0, includeScreenshot: false });
		const outcome = await computer.getAppState(TARGET_PID, {
			settleMs: 0,
			includeScreenshot: false,
			diffOnly: true,
			maxElements: 250,
		});

		expect(outcome.axChangeSummary).toEqual({ added: 1, removed: 0, changed: 0 });
	});

	it("reports no candidates when the app has a single window", async () => {
		const computer = new MacOSHostComputer({ delivery: "background" });

		const state = await computer.getAppState(TARGET_PID, { settleMs: 0 });

		expect(state.windowId).toBe(99);
		expect(state.windowCandidates).toBeUndefined();
	});
});

describe("#given two get_app_state calls #when the second runs #then it reports an AX change summary", () => {
	it("omits the summary on the first call and includes it on the second", async () => {
		childProcessMock.execFile.mockReset();
		for (let call = 0; call < 2; call += 1) {
			childProcessMock.execFile.mockImplementationOnce((_file, _args, _options, callback) => {
				callback(
					null,
					JSON.stringify([{ name: "Finder", bundleId: "com.apple.finder", pid: TARGET_PID, isActive: true }]),
					"",
				);
			});
			childProcessMock.execFile.mockImplementationOnce((_file, _args, _options, callback) => {
				callback(null, fakePng(2560, 1600), "");
			});
		}
		const computer = new MacOSHostComputer({ delivery: "background" });

		const first = await computer.getAppState(TARGET_PID, { settleMs: 0 });
		const second = await computer.getAppState(TARGET_PID, { settleMs: 0 });

		expect(first.axChangeSummary).toBeUndefined();
		expect(second.axChangeSummary).toEqual({ added: 0, removed: 0, changed: 0 });
	});

	it("omits the diff when the previous walk used a different scope", async () => {
		childProcessMock.execFile.mockReset();
		for (let call = 0; call < 2; call += 1) {
			childProcessMock.execFile.mockImplementationOnce((_file, _args, _options, callback) => {
				callback(
					null,
					JSON.stringify([{ name: "Finder", bundleId: "com.apple.finder", pid: TARGET_PID, isActive: true }]),
					"",
				);
			});
			childProcessMock.execFile.mockImplementationOnce((_file, _args, _options, callback) => {
				callback(null, fakePng(2560, 1600), "");
			});
		}
		const computer = new MacOSHostComputer({ delivery: "background" });

		await computer.getAppState(TARGET_PID, { settleMs: 0, includeMenuBar: true });
		const afterScopeChange = await computer.getAppState(TARGET_PID, { settleMs: 0 });

		expect(afterScopeChange.axChangeSummary).toBeUndefined();
		expect(afterScopeChange.axChanges).toBeUndefined();
	});

	it("exposes the element-level diff on the second call", async () => {
		childProcessMock.execFile.mockReset();
		for (let call = 0; call < 2; call += 1) {
			childProcessMock.execFile.mockImplementationOnce((_file, _args, _options, callback) => {
				callback(
					null,
					JSON.stringify([{ name: "Finder", bundleId: "com.apple.finder", pid: TARGET_PID, isActive: true }]),
					"",
				);
			});
			childProcessMock.execFile.mockImplementationOnce((_file, _args, _options, callback) => {
				callback(null, fakePng(2560, 1600), "");
			});
		}
		const baseElement = {
			id: 5,
			role: "AXButton",
			label: "Open",
			value: null,
			frame: { x: 800, y: 550, width: 200, height: 160 },
			actions: ["AXPress"],
			children: [],
		};
		accessibilityMock.extractAccessibilityTree
			.mockReturnValueOnce({ axAvailable: true, elements: [baseElement] })
			.mockReturnValue({
				axAvailable: true,
				elements: [
					baseElement,
					{ ...baseElement, id: 6, label: "New", frame: { x: 100, y: 100, width: 50, height: 50 } },
				],
			});
		const computer = new MacOSHostComputer();

		const first = await computer.getAppState(TARGET_PID, { settleMs: 0 });
		const second = await computer.getAppState(TARGET_PID, { settleMs: 0 });

		expect(first.axChanges).toBeUndefined();
		expect(second.axChanges?.added.map((element) => element.label)).toEqual(["New"]);
		expect(second.axChanges?.removed).toEqual([]);
		expect(second.axChanges?.changed).toEqual([]);
	});
});

describe("#given a server that keeps element ids across reads #when a window's tree changes between reads #then each id stays with its element", () => {
	const button = (id: number, label: string, y: number) => ({
		id,
		role: "AXButton",
		label,
		value: null,
		frame: { x: 800, y, width: 200, height: 40 },
		actions: ["AXPress"],
		children: [],
	});
	/** One walk per read, each numbering its elements by their position in it, as the accessibility layer does. */
	function walks(...reads: readonly (readonly string[])[]): void {
		childProcessMock.execFile.mockReset();
		accessibilityMock.extractAccessibilityTree.mockReset();
		for (const labels of reads) {
			childProcessMock.execFile.mockImplementationOnce((_file, _args, _options, callback) => {
				callback(
					null,
					JSON.stringify([{ name: "Finder", bundleId: "com.apple.finder", pid: TARGET_PID, isActive: true }]),
					"",
				);
			});
			childProcessMock.execFile.mockImplementationOnce((_file, _args, _options, callback) => {
				callback(null, fakePng(2560, 1600), "");
			});
			accessibilityMock.extractAccessibilityTree.mockReturnValueOnce({
				axAvailable: true,
				truncated: false,
				walkKey: "window-99",
				elements: labels.map((label, index) => button(index, label, 200 + index * 50)),
			});
		}
	}
	const ids = (state: { readonly elements: readonly { readonly id: number; readonly label: string | null }[] }) =>
		Object.fromEntries(state.elements.map((element) => [element.label, element.id]));

	it("keeps the ids of the elements a newcomer pushed down the walk, and lists the newcomer alone as changed", async () => {
		walks(["Save", "Cancel"], ["Replace", "Save", "Cancel"]);
		const computer = new MacOSHostComputer({ stableElementIds: true });

		const first = await computer.getAppState(TARGET_PID, { settleMs: 0 });
		const second = await computer.getAppState(TARGET_PID, { settleMs: 0 });

		expect(ids(first)).toEqual({ Save: 0, Cancel: 1 });
		expect(ids(second)).toEqual({ Replace: 2, Save: 0, Cancel: 1 });
		// Save and Cancel each moved 50 points down: they are the same elements, not ones removed and added.
		expect(second.axChanges?.added.map((element) => element.label)).toEqual(["Replace"]);
		expect(second.axChangeSummary).toEqual({ added: 1, removed: 0, changed: 0 });
		expect([...(computer.getInputObservation(TARGET_PID)?.observedElementIds ?? [])].sort()).toEqual([0, 1, 2]);
	});

	it("sends an action to where the element is in the latest walk", async () => {
		walks(["Save", "Cancel"], ["Replace", "Save", "Cancel"]);
		const computer = new MacOSHostComputer({ stableElementIds: true });
		await computer.getAppState(TARGET_PID, { settleMs: 0 });
		await computer.getAppState(TARGET_PID, { settleMs: 0 });

		await computer.performAction(TARGET_PID, 1, "AXPress");

		expect(accessibilityMock.performActionByIndex).toHaveBeenCalledWith(TARGET_PID, 2, "AXPress", {
			offThread: true,
		});
		await computer.close();
	});

	it("refuses an id whose element is gone or changed its label, with nothing sent", async () => {
		walks(["Play", "Cancel"], ["Pause"]);
		const computer = new MacOSHostComputer({ stableElementIds: true });
		await computer.getAppState(TARGET_PID, { settleMs: 0 });
		const second = await computer.getAppState(TARGET_PID, { settleMs: 0 });

		expect(ids(second)).toEqual({ Pause: 2 });
		for (const stale of [0, 1]) {
			await expect(computer.performAction(TARGET_PID, stale, "AXPress")).rejects.toThrow(
				`element ${stale} is not part of the current observation`,
			);
		}
		expect(accessibilityMock.performActionByIndex).not.toHaveBeenCalled();
		await computer.close();
	});

	it("names the id the caller used when the accessibility layer refuses the element as changed since", async () => {
		walks(["Save", "Cancel"], ["Replace", "Save", "Cancel"]);
		accessibilityMock.performActionByIndex.mockImplementation((_pid: number, index: number) => {
			throw new Error(`element ${index} is now AXButton "Other", not the observed control; observe the app again`);
		});
		const computer = new MacOSHostComputer({ stableElementIds: true });
		await computer.getAppState(TARGET_PID, { settleMs: 0 });
		await computer.getAppState(TARGET_PID, { settleMs: 0 });

		await expect(computer.performAction(TARGET_PID, 1, "AXPress")).rejects.toThrow(
			'element 1 is now AXButton "Other", not the observed control',
		);
		await computer.close();
	});

	it("reaches the element in the latest walk from every call that names one", async () => {
		walks(["Save", "Cancel"], ["Replace", "Save", "Cancel"]);
		const computer = new MacOSHostComputer({ stableElementIds: true });
		await computer.getAppState(TARGET_PID, { settleMs: 0 });
		await computer.getAppState(TARGET_PID, { settleMs: 0 });
		const frame = { x: 1, y: 2, width: 3, height: 4 };
		accessibilityMock.relocatedElementFrame.mockReturnValue(frame);
		accessibilityMock.scrollToVisibleByIndex.mockReturnValue(true);
		accessibilityMock.setValueByIndex.mockReturnValue({ beganEdit: true });
		const cancel = 1;

		await computer.isWebElement(TARGET_PID, cancel);
		await computer.filePanelRow(TARGET_PID, cancel);
		await computer.filePanelDefaultButton(TARGET_PID, cancel);
		await computer.goToFolderPathField(TARGET_PID, cancel);
		await computer.rowTextField(TARGET_PID, cancel);
		await computer.focusWebPage(TARGET_PID, cancel);
		await computer.elementFrame(TARGET_PID, cancel);
		await computer.elementHitAt(TARGET_PID, cancel, { x: 5, y: 6 });
		await computer.selectText(TARGET_PID, cancel, { selection: "text", text: "a" });
		await computer.scrollElementIntoView(TARGET_PID, cancel);
		await computer.setValue(TARGET_PID, cancel, "typed");

		const inLatestWalk = 2;
		for (const native of [
			accessibilityMock.isWebElementByIndex,
			accessibilityMock.filePanelRowByIndex,
			accessibilityMock.filePanelDefaultButtonByIndex,
			accessibilityMock.goToFolderPathFieldByIndex,
			accessibilityMock.rowTextFieldByIndex,
			accessibilityMock.focusWebAreaOfElement,
			accessibilityMock.elementFrameByIndex,
			accessibilityMock.scrollToVisibleByIndex,
			accessibilityMock.relocatedElementFrame,
			accessibilityMock.rebaselineObservedElement,
		]) {
			expect(native.mock.calls.map((call) => call.slice(0, 2))).toContainEqual([TARGET_PID, inLatestWalk]);
			expect(native.mock.calls.map((call) => call[1])).not.toContain(cancel);
		}
		expect(hitTestMock.elementHitAtPoint).toHaveBeenCalledWith(TARGET_PID, inLatestWalk, { x: 5, y: 6 });
		expect(selectTextMock.selectTextByIndex).toHaveBeenCalledWith(TARGET_PID, inLatestWalk, {
			selection: "text",
			text: "a",
		});
		expect(accessibilityMock.setValueByIndex).toHaveBeenCalledWith(TARGET_PID, inLatestWalk, "typed");
		// The edit a write began is told by the id the caller holds.
		expect(computer.takeBegunEdit(TARGET_PID)).toBe(cancel);
		await computer.close();
	});

	it("walks a subtree from where its root is in the latest walk, and numbers it as the window was", async () => {
		walks(["Save"], ["Replace", "Save"], []);
		const holder = (id: number, role: string, label: string, children: number[]) => ({
			...button(id, label, 100),
			role,
			actions: [],
			children,
		});
		// Format holds Bold inside the window: positions 2 and 3, then 3 and 4 once Replace comes first.
		accessibilityMock.extractAccessibilityTree.mockReset();
		accessibilityMock.extractAccessibilityTree
			.mockReturnValueOnce({
				axAvailable: true,
				walkKey: "w",
				elements: [
					holder(0, "AXWindow", "Doc", [1, 2]),
					button(1, "Save", 200),
					holder(2, "AXGroup", "Format", [3]),
					button(3, "Bold", 320),
				],
			})
			.mockReturnValueOnce({
				axAvailable: true,
				walkKey: "w",
				elements: [
					holder(0, "AXWindow", "Doc", [1, 2, 3]),
					button(1, "Replace", 200),
					button(2, "Save", 250),
					holder(3, "AXGroup", "Format", [4]),
					button(4, "Bold", 320),
				],
			})
			.mockReturnValueOnce({
				axAvailable: true,
				walkKey: "subtree",
				elements: [holder(0, "AXGroup", "Format", [1, 2]), button(1, "Italic", 310), button(2, "Bold", 320)],
			});
		const computer = new MacOSHostComputer({ stableElementIds: true });
		const first = await computer.getAppState(TARGET_PID, { settleMs: 0 });
		await computer.getAppState(TARGET_PID, { settleMs: 0 });

		const subtree = await computer.getAppState(TARGET_PID, {
			settleMs: 0,
			includeScreenshot: false,
			subtreeOf: ids(first)["Format"] ?? -1,
		});

		expect(accessibilityMock.extractAccessibilityTree.mock.calls.at(-1)?.[1]).toMatchObject({ subtreeOf: 3 });
		expect(ids(first)).toEqual({ Doc: 0, Save: 1, Format: 2, Bold: 3 });
		expect(ids(subtree)).toEqual({ Format: 2, Italic: 5, Bold: 3 });
	});

	it("names an overlay by the id its element was given", async () => {
		walks(["Save"], ["Replace", "Save"]);
		const overlay = { role: "AXSheet", title: "Save", frame: { x: 800, y: 550, width: 200, height: 160 } };
		accessibilityMock.extractAccessibilityTree.mockReset();
		accessibilityMock.extractAccessibilityTree
			.mockReturnValueOnce({ axAvailable: true, walkKey: "w", elements: [button(0, "Save", 200)] })
			.mockReturnValueOnce({
				axAvailable: true,
				walkKey: "w",
				elements: [button(0, "Replace", 200), button(1, "Save", 250)],
				overlays: [{ ...overlay, elementId: 1 }],
			});
		const computer = new MacOSHostComputer({ stableElementIds: true });
		await computer.getAppState(TARGET_PID, { settleMs: 0 });

		const second = await computer.getAppState(TARGET_PID, { settleMs: 0 });

		expect(second.overlays?.map((entry) => entry.elementId)).toEqual([0]);
	});

	it("numbers elements by their position in each walk when ids are not kept, as a one-shot command needs", async () => {
		walks(["Save", "Cancel"], ["Replace", "Save", "Cancel"]);
		const computer = new MacOSHostComputer();
		await computer.getAppState(TARGET_PID, { settleMs: 0 });

		const second = await computer.getAppState(TARGET_PID, { settleMs: 0 });
		await computer.performAction(TARGET_PID, 1, "AXPress");

		expect(ids(second)).toEqual({ Replace: 0, Save: 1, Cancel: 2 });
		expect(accessibilityMock.performActionByIndex).toHaveBeenCalledWith(TARGET_PID, 1, "AXPress", {
			offThread: true,
		});
		await computer.close();
	});
});

describe("#given diff_only mode #when a prior snapshot exists #then the full tree is omitted and only the diff returned", () => {
	it("returns the full tree on the first call and only axChanges on the second", async () => {
		childProcessMock.execFile.mockReset();
		for (let call = 0; call < 2; call += 1) {
			childProcessMock.execFile.mockImplementationOnce((_file, _args, _options, callback) => {
				callback(
					null,
					JSON.stringify([{ name: "Finder", bundleId: "com.apple.finder", pid: TARGET_PID, isActive: true }]),
					"",
				);
			});
			childProcessMock.execFile.mockImplementationOnce((_file, _args, _options, callback) => {
				callback(null, fakePng(2560, 1600), "");
			});
		}
		const computer = new MacOSHostComputer();

		const first = await computer.getAppState(TARGET_PID, { settleMs: 0, diffOnly: true });
		const second = await computer.getAppState(TARGET_PID, { settleMs: 0, diffOnly: true });

		// First call: no prior snapshot, so the full tree is always returned.
		expect(first.elements.length).toBeGreaterThan(0);
		// Second call: diff_only omits the full tree and returns only the diff.
		expect(second.elements).toEqual([]);
		expect(second.axChanges).toBeDefined();
		expect(second.axChangeSummary).toBeDefined();
		expect(second.contentKind).toBeDefined();
	});
});

describe("#given an app-approval store #when an app is not approved #then get_app_state is refused until approved", () => {
	it("refuses an unapproved app and proceeds once approved for the session", async () => {
		const appsJson = JSON.stringify([
			{ name: "Finder", bundleId: "com.apple.finder", pid: TARGET_PID, isActive: true },
		]);
		childProcessMock.execFile.mockReset();
		childProcessMock.execFile.mockImplementationOnce((_file, _args, _options, callback) =>
			callback(null, appsJson, ""),
		);
		childProcessMock.execFile.mockImplementationOnce((_file, _args, _options, callback) =>
			callback(null, appsJson, ""),
		);
		childProcessMock.execFile.mockImplementationOnce((_file, _args, _options, callback) =>
			callback(null, fakePng(2560, 1600), ""),
		);
		const approval = new AppApprovalStore([]);
		const computer = new MacOSHostComputer({ appApproval: approval });

		await expect(computer.getAppState(TARGET_PID, { settleMs: 0 })).rejects.toThrow(/needs your approval/);

		approval.approveForSession("com.apple.finder");
		const state = await computer.getAppState(TARGET_PID, { settleMs: 0 });
		expect(state.app).toBe("Finder");
	});
});

describe("#given a call helper #when only FaceTime is approved #then helper approval is still required", () => {
	it("keeps helper identity and refuses main-app approval inheritance", async () => {
		const helper = {
			name: "FaceTimeNotificationExtension",
			bundleId: "com.apple.FaceTime.FaceTimeNotificationExtension",
			pid: TARGET_PID,
			isActive: false,
			path: "/System/Library/ExtensionKit/Extensions/FaceTimeNotificationExtension.appex",
		};
		setRunningApplicationLookupForTesting({
			getRunningApplications: () => [helper],
			findRunningApplication: () => helper,
		});
		const approval = new AppApprovalStore(["com.apple.FaceTime"]);
		const computer = new MacOSHostComputer({ appApproval: approval });

		await expect(computer.getAppState(TARGET_PID, { settleMs: 0, includeScreenshot: false })).rejects.toThrow(
			/needs your approval/,
		);

		approval.approveForSession(helper.bundleId);
		const state = await computer.getAppState(TARGET_PID, { settleMs: 0, includeScreenshot: false });
		expect(state.bundleId).toBe(helper.bundleId);
		expect(state.pid).toBe(TARGET_PID);
		expect(state.windowId).toBe(99);
	});
});

describe("#given a URL blocklist #when a browser is on a blocked URL #then get_app_state is refused", () => {
	it("refuses Safari on a blocklisted URL", async () => {
		childProcessMock.execFile.mockReset();
		childProcessMock.execFile.mockImplementationOnce((_file, _args, _options, callback) =>
			callback(
				null,
				JSON.stringify([{ name: "Safari", bundleId: "com.apple.Safari", pid: TARGET_PID, isActive: true }]),
				"",
			),
		);
		childProcessMock.execFile.mockImplementationOnce((_file, _args, _options, callback) =>
			callback(null, "https://banking.example.com/login\n", ""),
		);
		const computer = new MacOSHostComputer({ urlBlocklist: ["*banking*"] });

		await expect(computer.getAppState(TARGET_PID, { settleMs: 0 })).rejects.toThrow(
			/not allowed on the current browser URL/,
		);
	});
});

describe("#given a fresh app session #when get_app_state runs #then it highlights the window once", () => {
	it("fires the capture-start highlight on the first windowed call only", async () => {
		const overlay = { set: vi.fn(), highlight: vi.fn(), setMode: vi.fn(), hide: vi.fn(), close: vi.fn() };
		const appsJson = JSON.stringify([
			{ name: "Finder", bundleId: "com.apple.finder", pid: TARGET_PID, isActive: true },
		]);
		childProcessMock.execFile.mockReset();
		for (let call = 0; call < 2; call += 1) {
			childProcessMock.execFile.mockImplementationOnce((_file, _args, _options, callback) =>
				callback(null, appsJson, ""),
			);
			childProcessMock.execFile.mockImplementationOnce((_file, _args, _options, callback) =>
				callback(null, fakePng(2560, 1600), ""),
			);
		}
		const computer = new MacOSHostComputer({ overlay, delivery: "background" });

		await computer.getAppState(TARGET_PID, { settleMs: 0 });
		await computer.getAppState(TARGET_PID, { settleMs: 0 });

		expect(overlay.highlight).toHaveBeenCalledTimes(1);
		expect(overlay.highlight).toHaveBeenCalledWith(WINDOW_BOUNDS, TARGET_PID);
	});
});

describe("#given a noisy accessibility tree #when get_app_state runs #then non-descriptive nodes are pruned", () => {
	it("drops AXUnknown noise while keeping descriptive elements", async () => {
		accessibilityMock.extractAccessibilityTree.mockReturnValue({
			axAvailable: true,
			elements: [
				{
					id: 5,
					role: "AXButton",
					label: "Open",
					value: null,
					frame: { x: 800, y: 550, width: 200, height: 160 },
					actions: ["AXPress"],
					children: [],
				},
				{
					id: 6,
					role: "AXUnknown",
					label: null,
					value: null,
					frame: { x: 0, y: 0, width: 0, height: 0 },
					actions: [],
					children: [],
				},
			],
		});
		const computer = new MacOSHostComputer({ delivery: "background" });

		const state = await computer.getAppState(TARGET_PID, { settleMs: 0 });

		expect(state.elements.map((element) => element.id)).toEqual([5]);
		await computer.performAction(TARGET_PID, state.elements[0]?.id ?? -1, "AXPress");
		expect(accessibilityMock.performActionByIndex).toHaveBeenCalledWith(TARGET_PID, 5, "AXPress", {
			offThread: true,
		});
	});
});

describe("#given a known app #when get_app_state runs #then it includes the app-specific instruction playbook", () => {
	it("attaches Clock instructions for com.apple.clock", async () => {
		childProcessMock.execFile.mockReset();
		childProcessMock.execFile.mockImplementationOnce((_file, _args, _options, callback) => {
			callback(
				null,
				JSON.stringify([{ name: "Clock", bundleId: "com.apple.clock", pid: TARGET_PID, isActive: true }]),
				"",
			);
		});
		childProcessMock.execFile.mockImplementationOnce((_file, _args, _options, callback) => {
			callback(null, fakePng(2560, 1600), "");
		});
		const computer = new MacOSHostComputer();

		const state = await computer.getAppState(TARGET_PID, { settleMs: 0 });

		expect(state.appInstructions).toContain("World Clock");
	});

	it("reports mirroring status, image contentKind, and appInstructions for connected iPhone Mirroring", async () => {
		childProcessMock.execFile.mockReset();
		childProcessMock.execFile.mockImplementationOnce((_file, _args, _options, callback) => {
			callback(
				null,
				JSON.stringify([
					{ name: "iPhone Mirroring", bundleId: "com.apple.ScreenContinuity", pid: TARGET_PID, isActive: false },
				]),
				"",
			);
		});
		childProcessMock.execFile.mockImplementationOnce((_file, _args, _options, callback) => {
			callback(null, fakePng(390, 844), "");
		});
		accessibilityMock.extractAccessibilityTree.mockReturnValueOnce({
			elements: [
				{
					id: 0,
					role: "AXWindow",
					label: "iPhone Mirroring",
					value: null,
					frame: { x: 300, y: 150, width: 390, height: 844 },
					actions: [],
					children: [1],
				},
				{
					id: 1,
					role: "AXButton",
					label: "Close",
					value: null,
					frame: { x: 310, y: 160, width: 14, height: 14 },
					actions: ["AXPress"],
					children: [],
				},
			],
			truncated: false,
			axAvailable: true,
			walkKey: "mirror-connected",
		});
		const computer = new MacOSHostComputer();

		const state = await computer.getAppState(TARGET_PID, { settleMs: 250 });

		expect(state.contentKind).toBe("image");
		expect(state.mirroring).toEqual({ state: "connected", connected: true });
		expect(state.appInstructions).toContain("Home Screen");
	});

	it("reports paused mirroring status with retryButton and ax contentKind for interstitial iPhone Mirroring", async () => {
		childProcessMock.execFile.mockReset();
		childProcessMock.execFile.mockImplementationOnce((_file, _args, _options, callback) => {
			callback(
				null,
				JSON.stringify([
					{ name: "iPhone Mirroring", bundleId: "com.apple.ScreenContinuity", pid: TARGET_PID, isActive: false },
				]),
				"",
			);
		});
		childProcessMock.execFile.mockImplementationOnce((_file, _args, _options, callback) => {
			callback(null, fakePng(390, 844), "");
		});
		accessibilityMock.extractAccessibilityTree.mockReturnValueOnce({
			elements: [
				{
					id: 0,
					role: "AXStaticText",
					label: null,
					value: "Connection Paused",
					frame: { x: 340, y: 300, width: 200, height: 30 },
					actions: [],
					children: [],
				},
				{
					id: 1,
					role: "AXButton",
					label: "Resume",
					value: null,
					frame: { x: 380, y: 400, width: 120, height: 40 },
					actions: ["AXPress"],
					children: [],
				},
			],
			truncated: false,
			axAvailable: true,
			walkKey: "mirror-paused",
		});
		const computer = new MacOSHostComputer();

		const state = await computer.getAppState(TARGET_PID, { settleMs: 0 });

		expect(state.contentKind).toBe("ax");
		expect(state.mirroring).toEqual({
			state: "paused",
			connected: false,
			message: ["Connection Paused"],
			retryButton: { id: 1, label: "Resume" },
		});
	});
});

describe("#given a Retina display #when get_app_state runs #then it reports display geometry and backing scale", () => {
	it("includes the logical display size and scale factor", async () => {
		const computer = new MacOSHostComputer();

		const state = await computer.getAppState(TARGET_PID, { settleMs: 0 });

		expect(state.display).toMatchObject({ width: 2560, height: 1440, scaleFactor: 1, id: 2, isMain: true });
	});
});

describe("#given a window-scoped screenshot #when get_app_state returns the tree #then frames share the screenshot pixel space", () => {
	it("remaps global accessibility frames into screenshot pixels", async () => {
		const computer = new MacOSHostComputer();

		const state = await computer.getAppState(TARGET_PID, { settleMs: 0 });

		// scale = 2560/2560 = 1.0; origin offset = window (300,150).
		expect(state.elements[0]?.frame).toEqual({ x: 500, y: 400, width: 200, height: 160 });
		// id and actions are preserved so element_index clicks still work.
		expect(state.elements[0]?.id).toBe(5);
		expect(state.elements[0]?.actions).toEqual(["AXPress"]);
	});
});

describe("#given a prior get_app_state #when reading the screenshot viewport #then it maps pixels onto the window", () => {
	it("exposes the stored viewport for the target pid", async () => {
		const computer = new MacOSHostComputer();
		await computer.getAppState(TARGET_PID, { settleMs: 0 });

		const viewport = await computer.getScreenshotViewport(TARGET_PID);

		expect(viewport).toEqual({ windowBounds: WINDOW_BOUNDS, screenshotWidth: 2560, screenshotHeight: 1600 });
	});

	it("keeps each window's viewport after another window of the same pid is read", async () => {
		const otherBounds = { x: 1333, y: 721, width: 370, height: 182 };
		windowMock.openWindows.mockResolvedValue([
			{ id: 99, owner: { processId: TARGET_PID }, bounds: WINDOW_BOUNDS },
			{ id: 42, owner: { processId: TARGET_PID }, bounds: otherBounds },
		]);
		childProcessMock.execFile.mockReset();
		for (let call = 0; call < 2; call += 1) {
			childProcessMock.execFile.mockImplementationOnce((_file, _args, _options, callback) => {
				callback(
					null,
					JSON.stringify([{ name: "Finder", bundleId: "com.apple.finder", pid: TARGET_PID, isActive: true }]),
					"",
				);
			});
			childProcessMock.execFile.mockImplementationOnce((_file, _args, _options, callback) => {
				callback(null, fakePng(2560, 1600), "");
			});
		}
		const computer = new MacOSHostComputer({ delivery: "background" });
		try {
			await computer.getAppState(TARGET_PID, { settleMs: 0, windowId: 99 });
			await computer.getAppState(TARGET_PID, { settleMs: 0, windowId: 42 });

			const unscoped = await computer.getScreenshotViewport(TARGET_PID);
			const first = await runInInputScope({ target: { pid: TARGET_PID, windowId: 99 } }, () =>
				computer.getScreenshotViewport(TARGET_PID),
			);
			const second = await runInInputScope({ target: { pid: TARGET_PID, windowId: 42 } }, () =>
				computer.getScreenshotViewport(TARGET_PID),
			);

			expect(unscoped?.windowBounds).toEqual(otherBounds);
			expect(first?.windowBounds).toEqual(WINDOW_BOUNDS);
			expect(second?.windowBounds).toEqual(otherBounds);
		} finally {
			await computer.close();
		}
	});
});

describe("#given a password window was observed #when text or a key is sent to it #then it is refused before anything is sent", () => {
	it("refuses set_value and focused typing, and leaves other apps alone", async () => {
		childProcessMock.execFile.mockReset();
		childProcessMock.execFile.mockImplementation((_file, _args, _options, callback) => {
			callback(
				null,
				JSON.stringify([
					{ name: "SecurityAgent", bundleId: "com.apple.SecurityAgent", pid: TARGET_PID, isActive: false },
				]),
				"",
			);
		});
		const computer = new MacOSHostComputer({ delivery: "background" });
		await computer.getAppState(TARGET_PID, { settleMs: 0, includeScreenshot: false });
		accessibilityMock.setValueByIndex.mockClear();
		accessibilityMock.typeIntoFocusedAXElement.mockClear();

		await expect(computer.setValue(TARGET_PID, 0, "hunter2")).rejects.toMatchObject({ code: "PASSWORD_PROMPT" });
		await expect(computer.typeIntoFocused(TARGET_PID, "hunter2")).rejects.toMatchObject({ code: "PASSWORD_PROMPT" });
		expect(accessibilityMock.setValueByIndex).not.toHaveBeenCalled();
		expect(accessibilityMock.typeIntoFocusedAXElement).not.toHaveBeenCalled();
		await computer.close();
	});
});

describe("#given no prior get_app_state #when reading the screenshot viewport #then it derives one from the current window", () => {
	it("derives the viewport from the live target window", async () => {
		const computer = new MacOSHostComputer();

		const viewport = await computer.getScreenshotViewport(TARGET_PID);

		expect(viewport).toEqual({ windowBounds: WINDOW_BOUNDS, screenshotWidth: 2560, screenshotHeight: 1600 });
	});

	it("returns undefined when the target app has no visible window", async () => {
		windowMock.openWindows.mockResolvedValue([]);
		const computer = new MacOSHostComputer();

		expect(await computer.getScreenshotViewport(TARGET_PID)).toBeUndefined();
	});
});

describe("#given no target window #when get_app_state captures the full display #then frames stay in global space", () => {
	it("leaves accessibility frames unscaled and reports no window bounds", async () => {
		windowMock.openWindows.mockResolvedValue([]);
		const computer = new MacOSHostComputer();

		const state = await computer.getAppState(TARGET_PID, { settleMs: 0 });

		expect(state.windowBounds).toBeUndefined();
		expect(state.elements[0]?.frame).toEqual({ x: 800, y: 550, width: 200, height: 160 });
		expect(state.screenshotWidth).toBe(1920);
		expect(await computer.getScreenshotViewport(TARGET_PID)).toBeUndefined();
	});
});

describe("#given an accessibility tree that stabilizes #when get_app_state settles #then it stops at stability, not the cap", () => {
	it("polls the tree until it is stable and returns before the settle cap elapses", async () => {
		vi.useFakeTimers();
		try {
			const stableElement = {
				id: 5,
				role: "AXButton",
				label: "Open",
				value: null,
				frame: { x: 800, y: 550, width: 200, height: 160 },
				actions: ["AXPress"],
				children: [],
			};
			// First poll: tree still changing (extra element). Subsequent polls: stable.
			accessibilityMock.extractAccessibilityTree
				.mockReturnValueOnce({
					axAvailable: true,
					elements: [stableElement, { ...stableElement, id: 6, label: "Transient" }],
				})
				.mockReturnValue({ axAvailable: true, elements: [stableElement] });
			const computer = new MacOSHostComputer({ delivery: "background" });

			const statePromise = computer.getAppState(TARGET_PID, { settleMs: 500 });
			// Let the event-driven settle loop run its (short) poll intervals.
			await vi.advanceTimersByTimeAsync(200);

			// Must have finished WITHOUT advancing the full 500ms cap.
			const state = await statePromise;
			expect(state.elements.map((element) => element.id)).toEqual([5]);
			// Event-driven settle polls the tree more than once to confirm stability.
			expect(accessibilityMock.extractAccessibilityTree.mock.calls.length).toBeGreaterThan(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it("returns immediately once the tree is already stable instead of sleeping the whole cap", async () => {
		vi.useFakeTimers();
		try {
			const computer = new MacOSHostComputer({ delivery: "background" });

			const statePromise = computer.getAppState(TARGET_PID, { settleMs: 500 });
			// Advance far less than the 500ms cap; a stable tree settles right away.
			await vi.advanceTimersByTimeAsync(120);

			const state = await statePromise;
			expect(state.pid).toBe(TARGET_PID);
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("#given an observed AX app #when the host closes #then its retained accessibility snapshot is released", () => {
	it("releases each observed pid", async () => {
		const computer = new MacOSHostComputer({ delivery: "background" });
		await computer.getAppState(TARGET_PID, { settleMs: 0 });

		await computer.close();

		expect(accessibilityMock.releaseAccessibilitySnapshot).toHaveBeenCalledOnce();
		expect(accessibilityMock.releaseAccessibilitySnapshot).toHaveBeenCalledWith(TARGET_PID);
	});
});

describe("#given an inactive observed app #when opening a native menu #then the app is held active only behind the front app", () => {
	// The element table shows an action without its AX prefix, so a caller names it that way too.
	it.each([
		["AXPopUpButton", "AXPress", "AXPress"],
		["AXMenuButton", "AXPress", "AXPress"],
		["AXTextArea", "AXShowMenu", "AXShowMenu"],
		["AXPopUpButton", "AXPress", "Press"],
		["AXTextArea", "AXShowMenu", "ShowMenu"],
	])("activates %s for %s before dispatch when it is asked for as %s", async (role, action, asked) => {
		accessibilityMock.extractAccessibilityTree.mockReturnValue({
			axAvailable: true,
			truncated: false,
			walkKey: "popup-window-99",
			elements: [
				{
					id: 5,
					role,
					label: "Menu",
					value: null,
					frame: { x: 800, y: 550, width: 200, height: 160 },
					actions: [action],
					children: [],
				},
			],
		});
		const computer = new MacOSHostComputer({ delivery: "background" });
		await computer.getAppState(TARGET_PID, { settleMs: 0, includeScreenshot: false });
		let held = false;
		const activation = vi
			.spyOn(MacOSInputController.prototype, "withWindowCommand")
			.mockImplementation(async (_pid, _window, wantsActivation, command) => {
				held = wantsActivation();
				try {
					return await command(held);
				} finally {
					held = false;
				}
			});
		accessibilityMock.performActionByIndex.mockImplementation(() => {
			expect(held).toBe(true);
		});
		try {
			await computer.performAction(TARGET_PID, 5, asked);
			expect(activation).toHaveBeenCalledWith(
				TARGET_PID,
				{ id: 99, bounds: WINDOW_BOUNDS },
				expect.any(Function),
				expect.any(Function),
				"menu",
			);
			expect(accessibilityMock.performActionByIndex).toHaveBeenCalledWith(TARGET_PID, 5, action, {
				offThread: true,
			});
			expect(held).toBe(false);
		} finally {
			activation.mockRestore();
			await computer.close();
		}
	});
});

describe("#given a window on a secondary display #when get_app_state remaps frames #then negative origins are handled", () => {
	it("offsets frames by the negative window origin", async () => {
		const negativeBounds = { x: -1920, y: -200, width: 960, height: 600 };
		windowMock.openWindows.mockResolvedValue([{ id: 99, owner: { processId: TARGET_PID }, bounds: negativeBounds }]);
		accessibilityMock.extractAccessibilityTree.mockReturnValue({
			axAvailable: true,
			elements: [
				{
					id: 5,
					role: "AXButton",
					label: "Open",
					value: null,
					frame: { x: -1440, y: 100, width: 96, height: 60 },
					actions: ["AXPress"],
					children: [],
				},
			],
		});
		childProcessMock.execFile.mockReset();
		childProcessMock.execFile.mockImplementationOnce((_file, _args, _options, callback) => {
			callback(
				null,
				JSON.stringify([{ name: "Finder", bundleId: "com.apple.finder", pid: TARGET_PID, isActive: true }]),
				"",
			);
		});
		childProcessMock.execFile.mockImplementationOnce((_file, _args, _options, callback) => {
			callback(null, fakePng(960, 600), "");
		});
		const computer = new MacOSHostComputer({ delivery: "background" });

		const state = await computer.getAppState(TARGET_PID, { settleMs: 0 });

		expect(state.windowBounds).toEqual(negativeBounds);
		// scale = 960/960 = 1; offset = -(-1920, -200): (-1440+1920, 100+200).
		expect(state.elements[0]?.frame).toEqual({ x: 480, y: 300, width: 96, height: 60 });
	});
});

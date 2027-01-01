import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { vi } from "@opencua/test-support";
import type { MenuKeyEquivalent } from "./macos-menu.js";

const selectText = vi.hoisted(() => ({
	selectAllInFocusedTextElement: vi.fn<(pid: number) => boolean>(() => true),
	selectedTextOfFocusedElement: vi.fn<(pid: number) => string | undefined>(() => "chosen words"),
	replaceSelectionInFocusedTextElement: vi.fn<(pid: number, text: string) => boolean>(() => true),
	selectTextByIndex: vi.fn(),
}));
const pasteboardChanges = vi.hoisted(() => ({ count: 100 }));
const pasteboard = vi.hoisted(() => ({
	writeClipboard: vi.fn((_input: { text: string }) => {
		pasteboardChanges.count += 1;
	}),
	readClipboard: vi.fn<() => { types: string[]; text: string; fileUrls: string[] }>(() => ({
		types: ["public.utf8-plain-text"],
		text: "from clipboard",
		fileUrls: [],
	})),
	pasteboardChangeCount: () => pasteboardChanges.count,
}));
const menu = vi.hoisted(() => ({
	invokeMenu: vi.fn(async (_pid: number, path: readonly string[]) => {
		if (/^(Copy|Cut)\b/.test(path.at(-1) ?? "")) pasteboardChanges.count += 1;
		return { resolvedPath: path, action: "AXPress" };
	}),
	invokeWindowMenu: vi.fn(
		async (
			pid: number,
			path: readonly string[],
			runner: (
				wants: () => boolean,
				command: (held: boolean) => Promise<{ resolvedPath: readonly string[]; action: string }>,
			) => Promise<{ resolvedPath: readonly string[]; action: string }>,
		) =>
			await runner(
				() => false,
				async () => await menu.invokeMenu(pid, path),
			),
	),
	normalizeMenuPath: (path: readonly string[]) => path.map((segment) => segment.trim()),
	commandChordMask: vi.fn<() => number | undefined>(() => undefined),
	findMenuKeyEquivalent: vi.fn<() => MenuKeyEquivalent | undefined>(() => undefined),
	planBackgroundKeyEquivalent: () => ({ kind: "keys" }),
	pressMenuItem: vi.fn(),
	ensureMainWindow: vi.fn(async (_pid: number, _windowId: number, _mayChange: boolean) => false),
	menuCommandIsWindowIndependent: vi.fn((_pid: number, path: readonly string[]) => path.join(" > ") === "File > New"),
	menuCommandClosesWindow: vi.fn((_pid: number, _path: readonly string[]) => false),
	windowCommandShows: vi.fn(() => "command"),
	closeWindowByButton: vi.fn((_pid: number, _windowId: number) => false),
}));
const accessibility = vi.hoisted(() => ({
	// The off-thread reader answers what the test set up for the walk.
	get readAccessibilityTree() {
		return this.extractAccessibilityTree;
	},
	extractAccessibilityTree: vi.fn(),
	focusedWindowIdForPid: vi.fn(() => undefined),
	windowTitlesForPid: () => new Map<number, string>(),
	focusedWindowIdsForObservationPid: vi.fn<
		(pid: number) => {
			readonly focusedWindowId: number | undefined;
			readonly sheetOwnerWindowId: number | undefined;
			readonly focusedElementWindowId?: number;
		}
	>(() => ({ focusedWindowId: undefined, sheetOwnerWindowId: undefined })),
	focusedWindowIsModal: vi.fn(() => false),
	focusedWindowShowsFilePanel: vi.fn((_pid: number, _servicePid?: number) => false),
	panelWindowsForPid: vi.fn<
		(pid: number) => { readonly windowId: number; readonly appModal: boolean; readonly filePanel?: true }[]
	>(() => []),
	focusedElementFrame: vi.fn(() => undefined),
	typeIntoFocusedAXElement: vi.fn(() => true),
	savePanelNameFieldFocused: vi.fn((_pid: number) => false),
	emptyFocusedSavePanelName: vi.fn((_pid: number) => false),
	performActionByIndex: vi.fn(),
	setValueByIndex: vi.fn(),
	releaseAccessibilitySnapshot: vi.fn(),
}));
const filePanel = vi.hoisted(() => ({
	filePanelServicePid: vi.fn<(pid: number) => number | undefined>(() => undefined),
	filePanelServiceWindowOrder: vi.fn<(pid: number, servicePid: number) => "front" | "behind" | "none">(() => "none"),
}));
const keyboardFence = vi.hoisted(() => ({
	awaitKeyboardFence: vi.fn(async (_lastInput: number | undefined) => ({ waited: false, events: 0, elapsedMs: 0 })),
	PendingWrites: class {
		note(): void {}
		async settle(): Promise<void> {}
		clear(): void {}
	},
}));

const windowField = vi.hoisted(() => ({
	state: { value: "hello world", selection: { location: 6, length: 5 }, present: true },
}));
const windowTextField = vi.hoisted(() => ({
	windowFocusIsListSelection: vi.fn<(pid: number, windowId: number) => boolean>(() => false),
	selectedListItemNames: vi.fn<(pid: number, windowId: number) => string[] | undefined>(() => undefined),
	withWindowTextField: vi.fn(
		<T>(
			_pid: number,
			_windowId: number,
			use: (field: import("./window-edit.js").WindowTextField) => T,
		): T | undefined => {
			const state = windowField.state;
			if (!state.present) return undefined;
			return use({
				value: () => state.value,
				selectedRange: () => state.selection,
				selectedText: () =>
					state.value.slice(state.selection.location, state.selection.location + state.selection.length),
				setSelectedText: (text) => {
					const { location, length } = state.selection;
					state.value = state.value.slice(0, location) + text + state.value.slice(location + length);
					state.selection = { location: location + text.length, length: 0 };
					return true;
				},
				setSelectedRange: (range) => {
					state.selection = { ...range };
					return true;
				},
			});
		},
	),
}));

vi.mock("./macos-ffi/select-text.js", () => selectText);
vi.mock("./macos-ffi/window-text-field.js", () => windowTextField);
vi.mock("./macos-ffi/pasteboard.js", () => pasteboard);
vi.mock("./macos-menu.js", () => menu);
vi.mock("./macos-ffi/accessibility.js", () => accessibility);
vi.mock("./macos-ffi/file-panel-service.js", () => filePanel);
vi.mock("./macos-ffi/ax-observer.js", () => ({
	createAxEventWaiter: () => null,
	watchAxEvents: () => null,
	waitForAxQuiet: () => ({ quiet: true, events: 0, elapsedMs: 0 }),
}));
vi.mock("./keyboard-fence.js", () => keyboardFence);
vi.mock("./macos-ffi/lock-screen.js", () => ({ isScreenLocked: () => false }));
/** The app the WindowServer has in front; the driven app (4242) unless a test puts the person's own app there. */
const front = vi.hoisted(() => ({ pid: 4242 }));
vi.mock("./macos-frontmost.js", () => ({ frontmostPid: () => front.pid }));

const { runInInputScope } = await import("../computer/input-scope.js");
const { MacOSInputController, setFocusStealWatcherForTesting, setOnscreenWindowIdsSourceForTesting } = await import(
	"./macos-input.js"
);
const { MacOSHostComputer } = await import("./macos.js");
const { setProcessStartTimeForTesting } = await import("./macos-ffi/process-info.js");
const { setOpenWindowsSourceForTesting } = await import("./macos-open-windows.js");

setFocusStealWatcherForTesting(() => undefined);

const PID = 4242;

beforeEach(() => {
	setProcessStartTimeForTesting(() => "100.1");
});

function showOtherWindowsEditor() {
	const owner = { processId: PID };
	const bounds = { x: 0, y: 0, width: 600, height: 400 };
	setOpenWindowsSourceForTesting(() => [
		{ id: 9001, owner, bounds: { x: 10, y: 40, width: 250, height: 22 } },
		{ id: 9000, owner, bounds },
		{ id: 7505, owner, bounds },
	]);
	setOnscreenWindowIdsSourceForTesting(() => [9001, 9000, 7505]);
}

afterEach(() => {
	setOpenWindowsSourceForTesting(undefined);
	setOnscreenWindowIdsSourceForTesting(() => []);
	vi.restoreAllMocks();
	menu.commandChordMask.mockReturnValue(undefined);
	menu.findMenuKeyEquivalent.mockReturnValue(undefined);
	accessibility.focusedWindowShowsFilePanel.mockReturnValue(false);
	accessibility.focusedWindowIsModal.mockReturnValue(false);
	filePanel.filePanelServicePid.mockReturnValue(undefined);
	filePanel.filePanelServiceWindowOrder.mockReturnValue("none");
});

describe("#given a background Save panel #when its shortcut overlaps the app menu #then the panel receives it", () => {
	it("routes Go to Folder through native keyboard delivery instead of Find Previous", async () => {
		menu.commandChordMask.mockReturnValue(1);
		menu.findMenuKeyEquivalent.mockReturnValue({ path: ["Edit", "Find", "Find Previous"], enabled: false });
		accessibility.focusedWindowShowsFilePanel.mockReturnValue(true);
		const prepare = vi
			.spyOn(MacOSInputController.prototype, "withKeyboardTarget")
			.mockImplementation(async (work) => await work());
		const press = vi.spyOn(MacOSInputController.prototype, "pressKey").mockResolvedValue();
		const computer = new MacOSHostComputer({ defaultTargetPid: PID, delivery: "background" });

		await computer.key("g", { modifiers: ["command", "shift"] });

		expect(prepare).toHaveBeenCalledOnce();
		expect(menu.findMenuKeyEquivalent).not.toHaveBeenCalled();
		expect(press).toHaveBeenCalledWith("g", { modifiers: ["command", "shift"] });
		await computer.close();
	});
});

describe("#given a standalone Open panel #when Go to Folder is pressed", () => {
	const SERVICE = 9191;
	const goToFolder = async () => {
		menu.commandChordMask.mockReturnValue(1);
		menu.findMenuKeyEquivalent.mockReturnValue({ path: ["Edit", "Find", "Find Previous"], enabled: false });
		vi.spyOn(MacOSInputController.prototype, "withKeyboardTarget").mockImplementation(async (work) => await work());
		const press = vi.spyOn(MacOSInputController.prototype, "pressKey").mockResolvedValue();
		const computer = new MacOSHostComputer({ defaultTargetPid: PID, delivery: "background" });
		try {
			await computer.key("g", { modifiers: ["command", "shift"] });
		} finally {
			await computer.close();
		}
		return press;
	};

	it("#when it is a modal window and the service's window shows behind the document #then the chord goes to the panel", async () => {
		filePanel.filePanelServicePid.mockReturnValue(SERVICE);
		filePanel.filePanelServiceWindowOrder.mockReturnValue("behind");
		accessibility.focusedWindowIsModal.mockReturnValue(true);

		const press = await goToFolder();

		expect(menu.findMenuKeyEquivalent).not.toHaveBeenCalled();
		expect(press).toHaveBeenCalledWith("g", { modifiers: ["command", "shift"] });
	});

	it("#when the service owns the panel window, in front of the app's, and the app's focused window reads as a plain window #then the chord goes to the panel", async () => {
		filePanel.filePanelServicePid.mockReturnValue(SERVICE);
		filePanel.filePanelServiceWindowOrder.mockReturnValue("front");

		const press = await goToFolder();

		expect(filePanel.filePanelServiceWindowOrder).toHaveBeenCalledWith(PID, SERVICE);
		expect(menu.findMenuKeyEquivalent).not.toHaveBeenCalled();
		expect(press).toHaveBeenCalledWith("g", { modifiers: ["command", "shift"] });
	});

	it("#when the service shows no window of its own and the panel is its view hosted in a standard app window #then accessibility is asked with the service and the chord goes to the panel", async () => {
		filePanel.filePanelServicePid.mockReturnValue(SERVICE);
		accessibility.focusedWindowShowsFilePanel.mockImplementation((_pid, servicePid) => servicePid === SERVICE);

		const press = await goToFolder();

		expect(menu.findMenuKeyEquivalent).not.toHaveBeenCalled();
		expect(press).toHaveBeenCalledWith("g", { modifiers: ["command", "shift"] });
		accessibility.focusedWindowShowsFilePanel.mockImplementation(() => false);
	});

	it("#when the app names no key window while the call observed that Open panel #then the chord goes to the panel as keys, never to the app's menu", async () => {
		accessibility.panelWindowsForPid.mockReturnValue([{ windowId: 7700, appModal: false, filePanel: true }]);
		menu.commandChordMask.mockReturnValue(1);
		menu.findMenuKeyEquivalent.mockReturnValue({ path: ["Edit", "Find", "Find Previous"], enabled: false });
		vi.spyOn(MacOSInputController.prototype, "withKeyboardTarget").mockImplementation(async (work) => await work());
		const press = vi.spyOn(MacOSInputController.prototype, "pressKey").mockResolvedValue();
		const computer = new MacOSHostComputer({ defaultTargetPid: PID, delivery: "background" });
		Reflect.get(computer, "inputObservations").set(PID, {
			pid: PID,
			processStart: "100.1",
			windowId: 7700,
			windowBounds: { x: 0, y: 0, width: 880, height: 448 },
		});
		try {
			await computer.key("g", { modifiers: ["command", "shift"] });
		} finally {
			await computer.close();
			accessibility.panelWindowsForPid.mockReturnValue([]);
		}

		expect(menu.findMenuKeyEquivalent).not.toHaveBeenCalled();
		expect(press).toHaveBeenCalledWith("g", { modifiers: ["command", "shift"] });
	});

	it("#when a document reports the dialog subrole while a lingering service shows no window #then the chord is judged against the app menu", async () => {
		filePanel.filePanelServicePid.mockReturnValue(SERVICE);
		accessibility.focusedWindowIsModal.mockReturnValue(true);

		await goToFolder();

		expect(menu.findMenuKeyEquivalent).toHaveBeenCalled();
	});
});

describe("#given Edit menu commands that AppKit validates only while its menu is shown", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		selectText.selectedTextOfFocusedElement.mockReturnValue("chosen words");
	});

	it("#when a menu command precedes focused typing #then its completion arms the keyboard readiness fence", async () => {
		const clock = vi.spyOn(performance, "now").mockReturnValue(123);
		const computer = new MacOSHostComputer({ delivery: "background" });
		try {
			await computer.invokeMenu(PID, ["File", "New Folder"]);
			await computer.typeIntoFocused(PID, "bench-folder");

			expect(keyboardFence.awaitKeyboardFence).toHaveBeenCalledWith(123, expect.any(Function), expect.any(Object));
		} finally {
			await computer.close();
			clock.mockRestore();
		}
	});

	it("#when Edit > Copy is invoked #then the focused field's selection goes to the clipboard without opening the menu", async () => {
		const computer = new MacOSHostComputer({ delivery: "background" });

		const result = await computer.invokeMenu(PID, ["Edit", "Copy"]);

		expect(result).toEqual({ resolvedPath: ["Edit", "Copy"], action: "accessibility" });
		expect(pasteboard.writeClipboard).toHaveBeenCalledWith({ type: "text", text: "chosen words" });
		expect(menu.invokeMenu).not.toHaveBeenCalled();
		await computer.close();
	});

	it("#when Edit > Cut is invoked #then the selection is copied and then removed from the field", async () => {
		const computer = new MacOSHostComputer({ delivery: "background" });

		await computer.invokeMenu(PID, ["Edit", "Cut"]);

		expect(pasteboard.writeClipboard).toHaveBeenCalledWith({ type: "text", text: "chosen words" });
		expect(selectText.replaceSelectionInFocusedTextElement).toHaveBeenCalledWith(PID, "");
		await computer.close();
	});

	it("#when Edit > Select All and Paste are invoked #then the field itself is selected and typed into", async () => {
		const computer = new MacOSHostComputer({ delivery: "background" });

		await computer.invokeMenu(PID, ["Edit", "Select All"]);
		await computer.invokeMenu(PID, ["Edit", "Paste"]);

		expect(selectText.selectAllInFocusedTextElement).toHaveBeenCalledWith(PID);
		expect(accessibility.typeIntoFocusedAXElement).toHaveBeenCalledWith(PID, "from clipboard");
		expect(menu.invokeMenu).not.toHaveBeenCalled();
		await computer.close();
	});

	it("#when Select All reaches a background app with no focused field until it is told it is active #then the field is selected, not the stale menu item pressed", async () => {
		selectText.selectAllInFocusedTextElement.mockReturnValueOnce(false).mockReturnValue(true);
		const held = vi
			.spyOn(MacOSInputController.prototype, "withWindowCommand")
			.mockImplementation(async (_pid, _window, wantsActivation, command) => {
				expect(wantsActivation()).toBe(true);
				return await command(true);
			});
		const computer = new MacOSHostComputer({ delivery: "background" });
		Reflect.get(computer, "inputObservations").set(PID, {
			pid: PID,
			processStart: "100.1",
			windowId: 7505,
			windowBounds: { x: 0, y: 0, width: 600, height: 400 },
		});

		const result = await computer.invokeMenu(PID, ["Edit", "Select All"]);

		expect(held).toHaveBeenCalledOnce();
		expect(result).toEqual({ resolvedPath: ["Edit", "Select All"], action: "accessibility" });
		expect(menu.invokeMenu).not.toHaveBeenCalled();
		await computer.close();
	});

	it("#when the focused document window reports a dialog subrole but shows no file panel #then Select All still selects the field", async () => {
		accessibility.focusedWindowIsModal.mockReturnValue(true);
		const computer = new MacOSHostComputer({ delivery: "background" });

		const result = await computer.invokeMenu(PID, ["Edit", "Select All"]);

		expect(result.action).toBe("accessibility");
		expect(menu.invokeMenu).not.toHaveBeenCalled();
		accessibility.focusedWindowIsModal.mockReturnValue(false);
		await computer.close();
	});

	it("#when nothing is selected in a native field #then Copy is handed to the menu, which decides", async () => {
		selectText.selectedTextOfFocusedElement.mockReturnValue(undefined);
		const computer = new MacOSHostComputer({ delivery: "background" });

		await computer.invokeMenu(PID, ["Edit", "Copy"]);

		expect(pasteboard.writeClipboard).not.toHaveBeenCalled();
		expect(menu.invokeMenu).toHaveBeenCalledWith(PID, ["Edit", "Copy"]);
		await computer.close();
	});

	it("#when any other path is invoked #then it is pressed as a menu item", async () => {
		const computer = new MacOSHostComputer({ delivery: "background" });

		const result = await computer.invokeMenu(PID, ["Format", "Font", "Bold"]);

		expect(result.action).toBe("AXPress");
		expect(menu.invokeMenu).toHaveBeenCalledWith(PID, ["Format", "Font", "Bold"]);
		await computer.close();
	});
});

describe("#given an app-level observation, bound to no window, of an app whose focused window is someone else's", () => {
	const observeAppLevel = (computer: InstanceType<typeof MacOSHostComputer>) =>
		Reflect.get(computer, "inputObservations").set(PID, {
			pid: PID,
			processStart: "100.1",
			windowId: 0,
			windowBounds: { x: 0, y: 0, width: 0, height: 0 },
			windowless: true,
		});

	beforeEach(() => {
		vi.clearAllMocks();
		accessibility.focusedWindowIdsForObservationPid.mockReturnValue({
			focusedWindowId: 7505,
			sheetOwnerWindowId: undefined,
		});
	});

	afterEach(() => {
		accessibility.focusedWindowIdsForObservationPid.mockReturnValue({
			focusedWindowId: undefined,
			sheetOwnerWindowId: undefined,
		});
	});

	it("#when a command that acts on the key window is invoked #then it is refused and nothing is pressed", async () => {
		const computer = new MacOSHostComputer({ delivery: "background" });
		observeAppLevel(computer);

		await expect(computer.invokeMenu(PID, ["File", "Close"])).rejects.toThrow(/app-level/);
		expect(menu.invokeMenu).not.toHaveBeenCalled();
		expect(menu.ensureMainWindow).not.toHaveBeenCalled();
		await computer.close();
	});

	it("#when File > New is invoked #then the app runs it with no window made key or main", async () => {
		const computer = new MacOSHostComputer({ delivery: "background" });
		observeAppLevel(computer);

		await computer.invokeMenu(PID, ["File", "New"]);

		expect(menu.invokeMenu).toHaveBeenCalledWith(PID, ["File", "New"]);
		expect(menu.ensureMainWindow).not.toHaveBeenCalled();
		await computer.close();
	});
});

describe("#given a menu command bound to an observed document while another document of the app is main", () => {
	const observe = (computer: InstanceType<typeof MacOSHostComputer>) =>
		Reflect.get(computer, "inputObservations").set(PID, {
			pid: PID,
			processStart: "100.1",
			windowId: 7505,
			windowBounds: { x: 0, y: 0, width: 600, height: 400 },
		});

	beforeEach(() => {
		vi.clearAllMocks();
		vi.spyOn(MacOSInputController.prototype, "withWindowCommand").mockImplementation(
			async (_pid, _window, _wantsActivation, command) => await command(true),
		);
	});

	it("#when the menu path runs #then the observed document is made main before the item is pressed", async () => {
		const computer = new MacOSHostComputer({ delivery: "background" });
		observe(computer);

		await computer.invokeMenu(PID, ["File", "Save"]);

		expect(menu.ensureMainWindow).toHaveBeenCalledWith(PID, 7505, expect.any(Boolean));
		expect(menu.ensureMainWindow.mock.invocationCallOrder[0]).toBeLessThan(
			menu.invokeMenu.mock.invocationCallOrder[0] ?? 0,
		);
		await computer.close();
	});

	it("#when File > New is invoked #then the app runs it without the observed document having to be key or main", async () => {
		const computer = new MacOSHostComputer({ delivery: "background" });
		observe(computer);

		const result = await computer.invokeMenu(PID, ["File", "New"]);

		expect(result).toEqual({ resolvedPath: ["File", "New"], action: "AXPress" });
		expect(menu.invokeMenu).toHaveBeenCalledWith(PID, ["File", "New"]);
		expect(MacOSInputController.prototype.withWindowCommand).not.toHaveBeenCalled();
		expect(menu.ensureMainWindow).not.toHaveBeenCalled();
		await computer.close();
	});

	it("#when the document cannot be made main #then the command is refused and nothing is pressed", async () => {
		menu.ensureMainWindow.mockRejectedValueOnce(new Error("window 7505 is not the app's main window"));
		const computer = new MacOSHostComputer({ delivery: "background" });
		observe(computer);

		await expect(computer.invokeMenu(PID, ["File", "Save"])).rejects.toThrow("is not the app's main window");
		expect(menu.invokeMenu).not.toHaveBeenCalled();
		await computer.close();
	});

	it("#when the app reports itself frontmost because a session told it it is active, while the person's own app (Brave) is in front #then the bound document is made main instead of refused as the person's front app", async () => {
		front.pid = 5828;
		menu.commandChordMask.mockReturnValue(0);
		menu.findMenuKeyEquivalent.mockReturnValue({ path: ["File", "Save"], enabled: true });
		vi.spyOn(MacOSInputController.prototype, "withKeyboardTarget").mockImplementation(async (work) => await work());
		vi.spyOn(MacOSInputController.prototype, "pressKey").mockResolvedValue();
		const computer = new MacOSHostComputer({ defaultTargetPid: PID, delivery: "background" });
		observe(computer);
		try {
			await computer.key("s", { modifiers: ["cmd"] }).catch(() => undefined);
		} finally {
			front.pid = PID;
			await computer.close();
		}

		expect(menu.ensureMainWindow).toHaveBeenCalledWith(PID, 7505, true);
	});

	it("#when its shortcut would run as posted keys #then a document that is not main refuses it and no key is sent", async () => {
		menu.commandChordMask.mockReturnValue(0);
		menu.findMenuKeyEquivalent.mockReturnValue({ path: ["File", "Save"], enabled: true });
		menu.ensureMainWindow.mockRejectedValueOnce(new Error("window 7505 is not the app's main window"));
		vi.spyOn(MacOSInputController.prototype, "withKeyboardTarget").mockImplementation(async (work) => await work());
		const press = vi.spyOn(MacOSInputController.prototype, "pressKey").mockResolvedValue();
		const computer = new MacOSHostComputer({ defaultTargetPid: PID, delivery: "background" });
		observe(computer);

		await expect(computer.key("s", { modifiers: ["cmd"] })).rejects.toThrow("is not the app's main window");
		expect(menu.ensureMainWindow).toHaveBeenCalledWith(PID, 7505, false);
		expect(press).not.toHaveBeenCalled();
		await computer.close();
	});
});

describe("#given File > Close Window for a bound window that fades out after its close button is pressed (Finder's Info window)", () => {
	const INFO_WINDOW = 7600;
	const boundComputer = () => {
		const computer = new MacOSHostComputer({ defaultTargetPid: PID, delivery: "background" });
		Reflect.get(computer, "inputObservations").set(PID, {
			pid: PID,
			processStart: "100.1",
			windowId: INFO_WINDOW,
			windowBounds: { x: 0, y: 0, width: 260, height: 500 },
		});
		return computer;
	};

	beforeEach(() => {
		vi.clearAllMocks();
		menu.menuCommandClosesWindow.mockReturnValue(true);
		menu.closeWindowByButton.mockReturnValue(true);
	});

	afterEach(() => {
		menu.menuCommandClosesWindow.mockReturnValue(false);
		menu.closeWindowByButton.mockReturnValue(false);
		setOnscreenWindowIdsSourceForTesting(() => []);
	});

	it("#when the command runs #then it returns once the window has left the screen, so the read after it finds it closed", async () => {
		let reads = 0;
		setOnscreenWindowIdsSourceForTesting(() => {
			reads += 1;
			return reads <= 3 ? [INFO_WINDOW] : [];
		});
		const computer = boundComputer();

		await computer.invokeMenu(PID, ["File", "Close Window"]);

		expect(menu.closeWindowByButton).toHaveBeenCalledWith(PID, INFO_WINDOW);
		expect(reads).toBeGreaterThan(3);
		await computer.close();
	});

	it("#when the app answers the close with a sheet (unsaved changes) #then it returns without waiting for the window", async () => {
		let reads = 0;
		setOnscreenWindowIdsSourceForTesting(() => {
			reads += 1;
			return [INFO_WINDOW];
		});
		accessibility.focusedWindowIsModal.mockReturnValue(true);
		const computer = boundComputer();

		await computer.invokeMenu(PID, ["File", "Close Window"]);

		expect(reads).toBeLessThanOrEqual(2);
		await computer.close();
	});
});

describe("#given an Edit command for a bound window while another window of the app holds key focus", () => {
	const BOUND = 7505;
	const OTHER_SESSIONS_WINDOW = 9000;
	const EDITOR_WINDOW = 9001;
	const clipboard = { text: undefined as string | undefined };
	const boundComputer = () => {
		const computer = new MacOSHostComputer({ defaultTargetPid: PID, delivery: "background" });
		Reflect.get(computer, "inputObservations").set(PID, {
			pid: PID,
			processStart: "100.1",
			windowId: BOUND,
			windowBounds: { x: 0, y: 0, width: 600, height: 400 },
		});
		return computer;
	};

	beforeEach(() => {
		vi.clearAllMocks();
		windowField.state = { value: "hello world", selection: { location: 6, length: 5 }, present: true };
		clipboard.text = "from clipboard";
		pasteboard.writeClipboard.mockImplementation((input: { text: string }) => {
			clipboard.text = input.text;
			pasteboardChanges.count += 1;
		});
		pasteboard.readClipboard.mockImplementation(() => ({
			types: ["public.utf8-plain-text"],
			text: clipboard.text as string,
			fileUrls: [],
		}));
		accessibility.focusedWindowIdsForObservationPid.mockReturnValue({
			focusedWindowId: OTHER_SESSIONS_WINDOW,
			sheetOwnerWindowId: undefined,
		});
	});

	afterEach(() => {
		accessibility.focusedWindowIdsForObservationPid.mockReturnValue({
			focusedWindowId: undefined,
			sheetOwnerWindowId: undefined,
		});
	});

	it("#when Edit > Copy is invoked #then the bound window's own selection is copied through accessibility, never the key window's", async () => {
		const windowCommand = vi.spyOn(MacOSInputController.prototype, "withWindowCommand");
		const computer = boundComputer();

		const result = await computer.invokeMenu(PID, ["Edit", "Copy"]);

		expect(result).toMatchObject({
			resolvedPath: ["Edit", "Copy"],
			action: "accessibility",
			edit: { command: "Copy", windowId: BOUND, characters: 5 },
		});
		expect(windowTextField.withWindowTextField).toHaveBeenCalledWith(PID, BOUND, expect.any(Function));
		expect(clipboard.text).toBe("world");
		expect(selectText.selectedTextOfFocusedElement).not.toHaveBeenCalled();
		expect(windowCommand).not.toHaveBeenCalled();
		expect(menu.invokeMenu).not.toHaveBeenCalled();
		await computer.close();
	});

	it("#when text is to be written into the app's focused element #then nothing is written into the other window: the caller types by keys instead", async () => {
		const computer = boundComputer();

		const written = await runInInputScope({ target: { pid: PID, windowId: BOUND } }, () =>
			computer.typeIntoFocused(PID, "mine"),
		);

		expect(written).toBe(false);
		expect(accessibility.typeIntoFocusedAXElement).not.toHaveBeenCalled();
		await computer.close();
	});

	it("#when Cut, Paste and Select All are invoked #then each acts on the bound window's field", async () => {
		const computer = boundComputer();

		await computer.invokeMenu(PID, ["Edit", "Cut"]);
		expect(windowField.state.value).toBe("hello ");
		await computer.invokeMenu(PID, ["Edit", "Paste"]);
		expect(windowField.state.value).toBe("hello world");
		const all = await computer.invokeMenu(PID, ["Edit", "Select All"]);

		expect(all.edit?.selection).toEqual({ location: 0, length: 11 });
		expect(menu.invokeMenu).not.toHaveBeenCalled();
		await computer.close();
	});

	it("#when Cmd-C is pressed #then it is the same accessibility Copy and no key is posted to the key window", async () => {
		menu.commandChordMask.mockReturnValue(0);
		const prepare = vi
			.spyOn(MacOSInputController.prototype, "withKeyboardTarget")
			.mockImplementation(async (work) => await work());
		const press = vi.spyOn(MacOSInputController.prototype, "pressKey").mockResolvedValue();
		const computer = boundComputer();

		await computer.key("c", { modifiers: ["cmd"] });

		expect(clipboard.text).toBe("world");
		expect(prepare).not.toHaveBeenCalled();
		expect(press).not.toHaveBeenCalled();
		await computer.close();
	});

	it("#when the bound window has no single native text field #then the command is refused naming the windows, with no menu item or key sent", async () => {
		windowField.state.present = false;
		menu.commandChordMask.mockReturnValue(0);
		const press = vi.spyOn(MacOSInputController.prototype, "pressKey").mockResolvedValue();
		const computer = boundComputer();

		await expect(computer.invokeMenu(PID, ["Edit", "Paste"])).rejects.toMatchObject({
			message: expect.stringContaining(
				`window ${BOUND} is not the app's key window (window ${OTHER_SESSIONS_WINDOW} is)`,
			),
			delivery: "not_sent",
			retry: "safe",
		});
		await expect(computer.key("v", { modifiers: ["cmd"] })).rejects.toThrow("No key or menu item was sent");
		expect(menu.invokeMenu).not.toHaveBeenCalled();
		expect(press).not.toHaveBeenCalled();
		await computer.close();
	});

	it("#when the bound window is the key window #then the existing focused-field path still runs", async () => {
		accessibility.focusedWindowIdsForObservationPid.mockReturnValue({
			focusedWindowId: BOUND,
			sheetOwnerWindowId: undefined,
		});
		selectText.selectedTextOfFocusedElement.mockReturnValue("chosen words");
		const computer = boundComputer();

		await computer.invokeMenu(PID, ["Edit", "Copy"]);

		expect(windowTextField.withWindowTextField).not.toHaveBeenCalled();
		expect(clipboard.text).toBe("chosen words");
		await computer.close();
	});

	it("#when another session's inline name editor holds the keys and the app names no key window #then the bound window's own field is copied, never the editor's text", async () => {
		showOtherWindowsEditor();
		accessibility.focusedWindowIdsForObservationPid.mockReturnValue({
			focusedWindowId: undefined,
			sheetOwnerWindowId: undefined,
			focusedElementWindowId: EDITOR_WINDOW,
		});
		selectText.selectedTextOfFocusedElement.mockReturnValue("untitled folder");
		const computer = boundComputer();

		const result = await runInInputScope({ target: { pid: PID, windowId: BOUND } }, () =>
			computer.invokeMenu(PID, ["Edit", "Copy"]),
		);

		expect(result.edit).toMatchObject({ command: "Copy", windowId: BOUND });
		expect(clipboard.text).toBe("world");
		expect(selectText.selectedTextOfFocusedElement).not.toHaveBeenCalled();
		await computer.close();
	});
});

describe("#given a bound Finder window whose focus is its file list, not a text field, while another window holds key focus", () => {
	const BOUND = 7505;
	const boundComputer = () => {
		const computer = new MacOSHostComputer({ defaultTargetPid: PID, delivery: "background" });
		Reflect.get(computer, "inputObservations").set(PID, {
			pid: PID,
			processStart: "100.1",
			windowId: BOUND,
			windowBounds: { x: 0, y: 0, width: 600, height: 400 },
		});
		return computer;
	};

	beforeEach(() => {
		vi.clearAllMocks();
		windowTextField.windowFocusIsListSelection.mockReturnValue(true);
		windowTextField.selectedListItemNames.mockReturnValue(["a.txt", "b.txt"]);
		pasteboard.readClipboard.mockReturnValue({
			types: ["public.file-url", "public.utf8-plain-text"],
			text: "a.txt",
			fileUrls: ["file:///tmp/work/a.txt", "file:///tmp/work/b.txt"],
		});
		menu.findMenuKeyEquivalent.mockReturnValue({ path: ["Edit", "Copy 2 Items"], enabled: false });
		accessibility.focusedWindowIdsForObservationPid.mockReturnValue({
			focusedWindowId: 9000,
			sheetOwnerWindowId: undefined,
		});
		vi.spyOn(MacOSInputController.prototype, "withWindowCommand").mockImplementation(
			async (_pid, _window, _wantsActivation, command) => await command(true),
		);
	});

	afterEach(() => {
		windowTextField.windowFocusIsListSelection.mockReturnValue(false);
		windowTextField.selectedListItemNames.mockReturnValue(undefined);
		pasteboard.readClipboard.mockReturnValue({
			types: ["public.utf8-plain-text"],
			text: "from clipboard",
			fileUrls: [],
		});
		accessibility.focusedWindowIdsForObservationPid.mockReturnValue({
			focusedWindowId: undefined,
			sheetOwnerWindowId: undefined,
		});
	});

	it("#when Edit > Copy is invoked #then the real menu item Cmd-C names is pressed for the bound window and no text is copied through accessibility", async () => {
		const computer = boundComputer();

		const result = await computer.invokeMenu(PID, ["Edit", "Copy"]);

		expect(result).toEqual({ resolvedPath: ["Edit", "Copy 2 Items"], action: "AXPress", copied: "bound_window" });
		expect(menu.findMenuKeyEquivalent).toHaveBeenCalledWith(PID, "c", ["cmd"]);
		expect(menu.ensureMainWindow).toHaveBeenCalledWith(PID, BOUND, expect.any(Boolean));
		expect(windowTextField.withWindowTextField).not.toHaveBeenCalled();
		expect(selectText.selectedTextOfFocusedElement).not.toHaveBeenCalled();
		expect(pasteboard.writeClipboard).not.toHaveBeenCalled();
		await computer.close();
	});

	it("#when Cmd-C is pressed #then the same menu item is pressed and no key is posted", async () => {
		menu.commandChordMask.mockReturnValue(0);
		const press = vi.spyOn(MacOSInputController.prototype, "pressKey").mockResolvedValue();
		const computer = boundComputer();

		await computer.key("c", { modifiers: ["cmd"] });

		expect(menu.invokeMenu).toHaveBeenCalledWith(PID, ["Edit", "Copy 2 Items"]);
		expect(windowTextField.withWindowTextField).not.toHaveBeenCalled();
		expect(pasteboard.writeClipboard).not.toHaveBeenCalled();
		expect(press).not.toHaveBeenCalled();
		await computer.close();
	});

	it("#when Copy 2 Items leaves the clipboard holding another window's text instead of the two selected files #then the result says another window's selection was copied", async () => {
		pasteboard.readClipboard.mockReturnValue({
			types: ["public.utf8-plain-text"],
			text: "untitled folder",
			fileUrls: [],
		});
		const computer = boundComputer();

		const result = await runInInputScope({ target: { pid: PID, windowId: BOUND } }, () =>
			computer.invokeMenu(PID, ["Edit", "Copy 2 Items"]),
		);

		expect(result.copied).toBe("other_window");
		await computer.close();
	});

	it("#when the clipboard then holds the files of both selected rows #then the result says the bound window's selection was copied", async () => {
		const computer = boundComputer();

		const result = await runInInputScope({ target: { pid: PID, windowId: BOUND } }, () =>
			computer.invokeMenu(PID, ["Edit", "Copy 2 Items"]),
		);

		expect(result.copied).toBe("bound_window");
		await computer.close();
	});

	it("#when another session's inline editor holds Finder's keys and Finder names no key window (wave 10: the clipboard got its 'untitled folder') #then the editor's text is not copied: the bound window's Copy item is pressed, made key first", async () => {
		showOtherWindowsEditor();
		accessibility.focusedWindowIdsForObservationPid.mockReturnValue({
			focusedWindowId: undefined,
			sheetOwnerWindowId: undefined,
			focusedElementWindowId: 9001,
		});
		selectText.selectedTextOfFocusedElement.mockReturnValue("untitled folder");
		const computer = boundComputer();

		const result = await runInInputScope({ target: { pid: PID, windowId: BOUND } }, () =>
			computer.invokeMenu(PID, ["Edit", "Copy"]),
		);

		expect(result).toEqual({ resolvedPath: ["Edit", "Copy 2 Items"], action: "AXPress", copied: "bound_window" });
		expect(MacOSInputController.prototype.withWindowCommand).toHaveBeenCalled();
		expect(selectText.selectedTextOfFocusedElement).not.toHaveBeenCalled();
		expect(pasteboard.writeClipboard).not.toHaveBeenCalled();
		await computer.close();
	});
});

describe("#given one system clipboard shared by every agent", () => {
	const anotherAgentCopies = () => {
		pasteboardChanges.count += 1;
	};

	beforeEach(() => {
		vi.clearAllMocks();
		pasteboardChanges.count = 100;
		pasteboard.writeClipboard.mockImplementation(() => {
			pasteboardChanges.count += 1;
		});
		pasteboard.readClipboard.mockImplementation(() => ({
			types: ["public.utf8-plain-text"],
			text: "from clipboard",
			fileUrls: [],
		}));
		selectText.selectedTextOfFocusedElement.mockReturnValue("chosen words");
	});

	it("#when another agent copies between this session's Copy and its Paste #then the paste is refused and nothing is typed", async () => {
		const computer = new MacOSHostComputer({ delivery: "background" });
		await computer.invokeMenu(PID, ["Edit", "Copy"]);
		anotherAgentCopies();

		await expect(computer.invokeMenu(PID, ["Edit", "Paste"])).rejects.toThrow(
			"the clipboard was changed by another session or app since your copy; copy again",
		);
		expect(accessibility.typeIntoFocusedAXElement).not.toHaveBeenCalled();
		await computer.close();
	});

	it("#when another agent copies between Finder's Copy 2 Items and Move Item Here #then the move is refused and never pressed", async () => {
		const computer = new MacOSHostComputer({ delivery: "background" });
		await computer.invokeMenu(PID, ["Edit", "Copy 2 Items"]);
		anotherAgentCopies();

		await expect(computer.invokeMenu(PID, ["Edit", "Move Item Here"])).rejects.toThrow("copy again");
		expect(menu.invokeMenu).not.toHaveBeenCalledWith(PID, ["Edit", "Move Item Here"]);
		await computer.close();
	});

	it("#when nothing else wrote the clipboard since this session's copy #then Move Item Here is pressed", async () => {
		const computer = new MacOSHostComputer({ delivery: "background" });
		await computer.invokeMenu(PID, ["Edit", "Copy 2 Items"]);

		await computer.invokeMenu(PID, ["Edit", "Move Item Here"]);

		expect(menu.invokeMenu).toHaveBeenCalledWith(PID, ["Edit", "Move Item Here"]);
		expect(computer.clipboardWrittenBySession()).toBe(true);
		await computer.close();
	});

	it("#when this session never copied #then the paste runs and the session reports it did not write the clipboard", async () => {
		const computer = new MacOSHostComputer({ delivery: "background" });

		await computer.invokeMenu(PID, ["Edit", "Paste"]);

		expect(accessibility.typeIntoFocusedAXElement).toHaveBeenCalledWith(PID, "from clipboard");
		expect(computer.clipboardWrittenBySession()).toBe(false);
		await computer.close();
	});

	it("#when Cmd-V follows another agent's copy #then no key is posted", async () => {
		const press = vi.spyOn(MacOSInputController.prototype, "pressKey").mockResolvedValue();
		const computer = new MacOSHostComputer({ defaultTargetPid: PID, delivery: "background" });
		await computer.invokeMenu(PID, ["Edit", "Copy"]);
		anotherAgentCopies();

		await expect(computer.key("v", { modifiers: ["cmd"] })).rejects.toThrow("copy again");
		expect(press).not.toHaveBeenCalled();
		await computer.close();
	});

	it("#when the session wrote the clipboard with clipboard_write and another agent overwrote it #then the paste is refused", async () => {
		const computer = new MacOSHostComputer({ delivery: "background" });
		computer.writeClipboard({ type: "text", text: "mine" });
		anotherAgentCopies();

		await expect(computer.invokeMenu(PID, ["Edit", "Paste and Match Style"])).rejects.toThrow("copy again");
		await computer.close();
	});
});

describe("#given a Save panel's name field holding the keys", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		accessibility.savePanelNameFieldFocused.mockReturnValue(true);
	});

	afterEach(() => {
		accessibility.savePanelNameFieldFocused.mockReturnValue(false);
	});

	it("#when a path is typed into it #then it is refused with nothing sent, since the panel would save one colon-named file", async () => {
		const typed = vi.spyOn(MacOSInputController.prototype, "typeText").mockResolvedValue();
		const computer = new MacOSHostComputer({ defaultTargetPid: PID, delivery: "background" });
		try {
			await expect(computer.type("~/Documents/notes.txt")).rejects.toMatchObject({
				code: "SAVE_NAME_IS_PATH",
				delivery: "not_sent",
			});
			expect(typed).not.toHaveBeenCalled();
		} finally {
			await computer.close();
		}
	});

	it("#when a lone slash is typed, which opens Go to Folder #then it is sent", async () => {
		const typed = vi.spyOn(MacOSInputController.prototype, "typeText").mockResolvedValue();
		const computer = new MacOSHostComputer({ defaultTargetPid: PID, delivery: "background" });
		try {
			await computer.type("/");
			expect(typed).toHaveBeenCalledWith("/");
		} finally {
			await computer.close();
		}
	});

	it.each([
		{ how: "typed", send: (computer: InstanceType<typeof MacOSHostComputer>) => computer.type("/") },
		{ how: "pressed", send: (computer: InstanceType<typeof MacOSHostComputer>) => computer.key("/") },
	])(
		"#when a lone slash is $how while the field holds a name #then the name is emptied first, since a slash after a name joins it instead of opening Go to Folder",
		async ({ send }) => {
			const order: string[] = [];
			accessibility.emptyFocusedSavePanelName.mockImplementation(() => {
				order.push("name emptied");
				return true;
			});
			const sent = async () => {
				order.push("slash sent");
			};
			vi.spyOn(MacOSInputController.prototype, "typeText").mockImplementation(sent);
			vi.spyOn(MacOSInputController.prototype, "pressKey").mockImplementation(sent);
			const computer = new MacOSHostComputer({ defaultTargetPid: PID, delivery: "background" });
			try {
				await send(computer);

				expect(order).toEqual(["name emptied", "slash sent"]);
			} finally {
				accessibility.emptyFocusedSavePanelName.mockImplementation(() => false);
				await computer.close();
			}
		},
	);

	it("#when a tilde is typed #then the name is left as it is, since a file name can hold one", async () => {
		vi.spyOn(MacOSInputController.prototype, "typeText").mockResolvedValue();
		const computer = new MacOSHostComputer({ defaultTargetPid: PID, delivery: "background" });
		try {
			await computer.type("~");

			expect(accessibility.emptyFocusedSavePanelName).not.toHaveBeenCalled();
		} finally {
			await computer.close();
		}
	});
});

describe("#given an observed menu bar item #when perform_secondary_action presses it with AXPress", () => {
	const item = (id: number, role: string, label: string | null, children: number[] = []) => ({
		id,
		role,
		label,
		value: null,
		frame: { x: 0, y: 0, width: 10, height: 10 },
		actions: ["AXPress"],
		children,
	});
	const observeMenus = (computer: InstanceType<typeof MacOSHostComputer>) =>
		Reflect.get(computer, "lastAxTreeByPid").set(PID, {
			elements: [
				item(1, "AXMenuBarItem", "Edit", [2]),
				item(2, "AXMenu", null, [3]),
				item(3, "AXMenuItem", "Undo Move of 4 Items"),
				item(4, "AXMenu", null, [5]),
				item(5, "AXMenuItem", "Open in New Tab"),
			],
			truncated: false,
			walkKey: "menus",
		});

	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("#then it runs through invoke_menu's path instead of a bare press the background app ignores", async () => {
		const computer = new MacOSHostComputer({ delivery: "background" });
		observeMenus(computer);

		await computer.performAction(PID, 3, "AXPress");

		expect(menu.invokeMenu).toHaveBeenCalledWith(PID, ["Edit", "Undo Move of 4 Items"]);
		expect(accessibility.performActionByIndex).not.toHaveBeenCalled();
		await computer.close();
	});

	it("#when the item is a context menu's #then it is pressed as before", async () => {
		const computer = new MacOSHostComputer({ delivery: "background" });
		observeMenus(computer);

		await computer.performAction(PID, 5, "AXPress");

		expect(accessibility.performActionByIndex).toHaveBeenCalledWith(PID, 5, "AXPress", { offThread: true });
		expect(menu.invokeMenu).not.toHaveBeenCalled();
		await computer.close();
	});
});

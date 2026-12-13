import { describe, expect, it } from "bun:test";
import { vi } from "@opencua/test-support";

import type { AppInfo, AppState } from "../accessibility/types.js";
import { findMatchingApp, observeAction, stillNamesApp } from "./actions.js";
import type { ComputerInterface } from "./interface.js";

function fakeAppState(label: string): AppState {
	return {
		app: "Finder",
		bundleId: "com.apple.finder",
		pid: 1234,
		frontmost: true,
		axAvailable: true,
		elements: [
			{
				id: 1,
				role: "AXButton",
				label,
				value: null,
				frame: { x: 0, y: 0, width: 10, height: 10 },
				actions: ["AXPress"],
				children: [],
			},
		],
		screenshotBase64: "",
		screenshotWidth: 2560,
		screenshotHeight: 1600,
		display: { width: 2560, height: 1600, scaleFactor: 2 },
	};
}

function fakeComputer(): ComputerInterface {
	return {
		capabilities: {
			supportsScreenshot: true,
			supportsInput: true,
			supportsAccessibility: true,
			supportsClipboard: true,
		},
		screenshot: vi.fn(),
		setTarget: vi.fn(),
		move: vi.fn(),
		click: vi.fn(),
		rightClick: vi.fn(),
		middleClick: vi.fn(),
		doubleClick: vi.fn(),
		type: vi.fn(),
		key: vi.fn(),
		scroll: vi.fn(),
		drag: vi.fn(),
		getCursorPosition: vi.fn(),
		getScreenSize: vi.fn(),
		getAppState: vi.fn<ComputerInterface["getAppState"]>().mockResolvedValue(fakeAppState("After")),
		getScreenshotViewport: vi.fn(),
		listApps: vi.fn(),
		setValue: vi.fn(),
		selectText: vi.fn(),
		performAction: vi.fn(),
		pressAtPosition: vi.fn(),
		typeIntoFocused: vi.fn(),
		assertObservationCurrent: vi.fn(),
		close: vi.fn(),
	};
}

describe("#given an action #when observed #then it runs the action and returns the fresh app state", () => {
	it("executes the action before reading state", async () => {
		const computer = fakeComputer();
		const order: string[] = [];
		const action = vi.fn(async () => {
			order.push("action");
		});
		(computer.getAppState as ReturnType<typeof vi.fn>).mockImplementation(async () => {
			order.push("observe");
			return fakeAppState("After");
		});

		const state = await observeAction(computer, 1234, action);

		expect(action).toHaveBeenCalledTimes(1);
		expect(order).toEqual(["action", "observe"]);
		expect(state.elements[0]?.label).toBe("After");
	});

	it("propagates the post-action state so the model can verify without a separate call", async () => {
		const computer = fakeComputer();

		const state = await observeAction(computer, 1234, async () => {});

		expect(computer.getAppState).toHaveBeenCalledWith(1234);
		expect(state.pid).toBe(1234);
	});
});

describe("#given a pid an app name resolved to earlier #when stillNamesApp asks about that process #then only an exact name or bundle id confirms it", () => {
	const notes: AppInfo = { name: "Notes", bundleId: "com.apple.Notes", pid: 41, isRunning: true };
	const hostWith = (identity: AppInfo | undefined): ComputerInterface => ({
		...fakeComputer(),
		appWithPid: async () => identity,
	});

	it("confirms the exact name and the exact bundle id, whatever the letter case", async () => {
		expect(await stillNamesApp(hostWith(notes), " notes ", 41)).toBe(true);
		expect(await stillNamesApp(hostWith(notes), "COM.APPLE.NOTES", 41)).toBe(true);
	});

	it("does not confirm a partial name, a process that is gone, or a host that cannot be asked", async () => {
		expect(await stillNamesApp(hostWith(notes), "note", 41)).toBe(false);
		expect(await stillNamesApp(hostWith(undefined), "Notes", 41)).toBe(false);
		expect(await stillNamesApp(fakeComputer(), "Notes", 41)).toBe(false);
	});

	it("confirms the bundle file name as given, and leaves a request with .app to a fresh resolve", async () => {
		const zoom: AppInfo = { ...notes, name: "Zoom", bundleId: "us.zoom.xos", path: "/Applications/zoom.us.app" };

		expect(await stillNamesApp(hostWith(zoom), "zoom.us", 41)).toBe(true);
		expect(await stillNamesApp(hostWith(zoom), "zoom.us.app", 41)).toBe(false);
	});
});

describe("#given Windows apps #when matched by name or executable #then backslash paths and .exe suffixes resolve", () => {
	const winApps: AppInfo[] = [
		{
			name: "Visual Studio Code",
			bundleId: "Microsoft.VSCode",
			pid: 5100,
			isRunning: true,
			isFrontmost: false,
			path: "C:\\Program Files\\Microsoft VS Code\\Code.exe",
		},
		{
			name: "Notepad",
			bundleId: "notepad",
			pid: 5200,
			isRunning: true,
			isFrontmost: true,
			path: "C:\\Windows\\System32\\notepad.exe",
		},
	];

	it("matches by .exe filename, stem, and display name regardless of case", async () => {
		expect(findMatchingApp(winApps, "code.exe")?.pid).toBe(5100);
		expect(findMatchingApp(winApps, "CODE")?.pid).toBe(5100);
		expect(findMatchingApp(winApps, "notepad.exe")?.pid).toBe(5200);
		expect(findMatchingApp(winApps, "Notepad")?.pid).toBe(5200);
		const winHost: ComputerInterface = { ...fakeComputer(), appWithPid: async () => winApps[0] };
		expect(await stillNamesApp(winHost, "code", 5100)).toBe(true);
	});
});

describe("#given an absolute bundle path #when matching running apps #then only that installation matches (issue #85)", () => {
	const at = (pid: number, path: string): AppInfo => ({
		name: "Sample Editor",
		bundleId: "org.example.sample-editor",
		pid,
		isRunning: true,
		path,
	});
	const apps = [at(1, "/Users/me/Applications/Sample Editor.app"), at(2, "/Applications/Sample Editor.app")];

	it("matches the exact path, ignoring a trailing slash and letter case", () => {
		expect(findMatchingApp(apps, "/Applications/Sample Editor.app")?.pid).toBe(2);
		expect(findMatchingApp(apps, "/Users/me/Applications/Sample Editor.app/")?.pid).toBe(1);
		expect(findMatchingApp(apps, "/applications/sample editor.app")?.pid).toBe(2);
	});

	it("never falls back to the bundle file name or a partial path", () => {
		expect(findMatchingApp(apps, "/Volumes/Backup/Sample Editor.app")).toBeUndefined();
		expect(findMatchingApp([apps[0] as AppInfo], "/Applications/Sample Editor.app")).toBeUndefined();
	});

	it("matches a Windows executable path the same way", () => {
		const win: AppInfo = {
			name: "Code",
			bundleId: "code",
			pid: 7,
			isRunning: true,
			path: "C:\\Program Files\\Code\\Code.exe",
		};
		expect(findMatchingApp([win], "c:\\program files\\code\\code.exe")?.pid).toBe(7);
		expect(findMatchingApp([win], "D:\\Code\\Code.exe")).toBeUndefined();
	});
});

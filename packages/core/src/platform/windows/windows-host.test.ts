import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppInfo } from "../../accessibility/types.js";
import { withCursorIdentity } from "../../computer/cursor-scope.js";
import { currentInputScope, runInInputScope } from "../../computer/input-scope.js";
import {
	PowerShellWindowsDriver,
	VK_CONTROL,
	VK_LWIN,
	VK_MENU,
	VK_RETURN,
	VK_SHIFT,
	WINDOWS_WORKER_SCRIPT,
	WindowsCursorOverlay,
	type WindowsDriver,
	WindowsHostComputer,
	WindowsPermissions,
	WindowsWindows,
	buildWindowsWorkerArgs,
	invokeWindowsMenu,
	openWindowsApplication,
	parseWindowsKeyChord,
	readWindowsClipboard,
	resolveWindowsKey,
	resolveWindowsModifierVk,
	writeWindowsClipboard,
} from "../../windows.js";

function createFakeWindowsDriver() {
	const calls: Array<{ readonly method: string; readonly args: readonly unknown[] }> = [];
	let apps: AppInfo[] = [
		{
			name: "Notepad",
			bundleId: "notepad",
			pid: 4242,
			isRunning: true,
			isFrontmost: true,
			path: "C:\\Windows\\System32\\notepad.exe",
		},
	];
	let clipboardText = "initial";
	let processStart = "100.1";
	const windows = [9001, 9002].map((id, index) => ({
		id,
		title: "Untitled - Notepad",
		bundleId: "notepad",
		processId: 4242,
		bounds: { x: 100 + index * 800, y: 80, width: 800, height: 600 },
	}));

	const driver: WindowsDriver = {
		async listApps() {
			calls.push({ method: "listApps", args: [] });
			return apps;
		},
		async listWindows() {
			calls.push({ method: "listWindows", args: [] });
			return windows;
		},
		async processStart(target) {
			calls.push({ method: "processStart", args: [target] });
			return processStart;
		},
		async activeWindow() {
			calls.push({ method: "activeWindow", args: [] });
			return windows[0] ?? null;
		},
		async activateWindow(target) {
			calls.push({ method: "activateWindow", args: [target] });
		},
		async getScreenSize() {
			calls.push({ method: "getScreenSize", args: [] });
			return { width: 1920, height: 1080 };
		},
		async getCursorPosition() {
			calls.push({ method: "getCursorPosition", args: [] });
			return { x: 320, y: 240 };
		},
		async screenshot(options) {
			calls.push({ method: "screenshot", args: [options] });
			return { data: Buffer.from("png-bytes"), mimeType: "image/png", width: 800, height: 600 };
		},
		async getAppState(pid, options) {
			calls.push({ method: "getAppState", args: [pid, options] });
			const window = windows.find((item) => item.id === options?.windowId) ?? windows[0];
			if (!window) return { appName: "Notepad", bundleId: "notepad", pid, elements: [] };
			return {
				appName: "Notepad",
				bundleId: "notepad",
				pid,
				windowId: window.id,
				windowTitle: window.title,
				windowBounds: window.bounds,
				elements: [
					{
						id: 1,
						role: "button",
						label: "Save",
						value: null,
						frame: { x: window.bounds.x + 20, y: 110, width: 80, height: 32 },
						actions: ["AXPress"],
						children: [],
					},
					{
						id: 2,
						role: "text area",
						label: "Text Editor",
						value: "hello",
						frame: { x: window.bounds.x + 20, y: 160, width: 600, height: 400 },
						actions: [],
						children: [],
					},
				],
				screenshot: { data: Buffer.from("shot"), mimeType: "image/png", width: 800, height: 600 },
			};
		},
		async move(position, delivery, pid) {
			calls.push({ method: "move", args: [position, delivery, pid] });
		},
		async click(position, button, clickCount, delivery, pid, options) {
			calls.push({ method: "click", args: [position, button, clickCount, delivery, pid, options] });
		},
		async type(text, delivery, pid) {
			calls.push({ method: "type", args: [text, delivery, pid] });
		},
		async key(chord, delivery, pid, holdMs) {
			calls.push({ method: "key", args: [chord, delivery, pid, holdMs] });
		},
		async scroll(options, delivery, pid) {
			calls.push({ method: "scroll", args: [options, delivery, pid] });
		},
		async drag(options, delivery, pid) {
			calls.push({ method: "drag", args: [options, delivery, pid] });
		},
		async setValue(pid, elementId, value) {
			calls.push({ method: "setValue", args: [pid, elementId, value] });
		},
		async selectText(pid, elementId, options) {
			calls.push({ method: "selectText", args: [pid, elementId, options] });
			return { verified: true };
		},
		async performAction(pid, elementId, action) {
			calls.push({ method: "performAction", args: [pid, elementId, action] });
		},
		async pressAtPosition(pid, position) {
			calls.push({ method: "pressAtPosition", args: [pid, position] });
			return true;
		},
		async elementFrame(pid, elementId) {
			calls.push({ method: "elementFrame", args: [pid, elementId] });
			return elementId === 1 ? { x: 120, y: 110, width: 80, height: 32 } : undefined;
		},
		async elementHitAt(pid, elementId, point) {
			calls.push({ method: "elementHitAt", args: [pid, elementId, point] });
			return { hit: "target" };
		},
		async scrollElementIntoView(pid, elementId) {
			calls.push({ method: "scrollElementIntoView", args: [pid, elementId] });
			return { x: 120, y: 110, width: 80, height: 32 };
		},
		async typeIntoFocused(pid, text) {
			calls.push({ method: "typeIntoFocused", args: [pid, text] });
			return true;
		},
		async readClipboard() {
			calls.push({ method: "readClipboard", args: [] });
			return { types: ["text/plain"], text: clipboardText, fileUrls: [], paths: [] };
		},
		async writeClipboard(input) {
			calls.push({ method: "writeClipboard", args: [input] });
			if (input.type === "text") clipboardText = input.text;
			return { overwritten: true, writtenType: input.type, types: ["text/plain"] };
		},
		async openApplication(target, file, background) {
			calls.push({ method: "openApplication", args: [target, file, background] });
			if (target.toLowerCase().includes("calc")) {
				apps = [
					...apps,
					{
						name: "Calculator",
						bundleId: "calc",
						pid: 7777,
						isRunning: true,
						isFrontmost: false,
						path: "C:\\Windows\\System32\\calc.exe",
					},
				];
			}
		},
		async invokeMenu(pid, path, options) {
			calls.push({ method: "invokeMenu", args: [pid, path, options] });
			return { resolvedPath: [...path], action: "AXPress" };
		},
		async close() {
			calls.push({ method: "close", args: [] });
		},
	};

	return {
		driver,
		calls,
		windows,
		setApps: (next: AppInfo[]) => {
			apps = next;
		},
		setProcessStart: (next: string) => {
			processStart = next;
		},
	};
}

describe("Windows keycodes #given OpenCUA key chords #when parsed for Windows #then Win32 VK codes match", () => {
	it("maps letters, digits, function keys, navigation, and modifier chords", () => {
		expect(resolveWindowsKey("a")).toEqual({ vk: 0x41 });
		expect(resolveWindowsKey("9")).toEqual({ vk: 0x39 });
		expect(resolveWindowsKey("f12")).toEqual({ vk: 0x7b });
		expect(resolveWindowsKey("enter")).toEqual({ vk: VK_RETURN });
		expect(resolveWindowsModifierVk("ctrl")).toBe(VK_CONTROL);
		expect(resolveWindowsModifierVk("alt")).toBe(VK_MENU);
		expect(resolveWindowsModifierVk("shift")).toBe(VK_SHIFT);
		expect(resolveWindowsModifierVk("cmd")).toBe(VK_LWIN);

		expect(parseWindowsKeyChord("ctrl+shift+s")).toEqual({
			key: { vk: 0x53 },
			modifiers: [VK_CONTROL, VK_SHIFT],
		});
		expect(parseWindowsKeyChord("s", ["ctrl", "alt"])).toEqual({
			key: { vk: 0x53 },
			modifiers: [VK_CONTROL, VK_MENU],
		});
	});

	it("rejects empty or unknown keys and modifiers", () => {
		expect(() => resolveWindowsKey("")).toThrow();
		expect(() => resolveWindowsKey("not-a-key")).toThrow();
		expect(() => resolveWindowsModifierVk("hyper")).toThrow();
		expect(() => parseWindowsKeyChord("   ")).toThrow();
	});
});

describe("WindowsHostComputer window isolation", () => {
	const pid = 4242;
	const first = { pid, windowId: 9001 };
	const second = { pid, windowId: 9002 };

	it("reports the physical display holding most of each HWND without scaling its screenshot twice", async () => {
		const { driver, windows } = createFakeWindowsDriver();
		const main = { id: 1, isMain: true, x: 0, y: 0, width: 1920, height: 1080, scaleFactor: 1 };
		const left = { id: 2, isMain: false, x: -2560, y: -200, width: 2560, height: 1440, scaleFactor: 1.5 };
		driver.listDisplays = async () => [main, left];
		const window = windows.find((w) => w.id === first.windowId);
		if (!window) throw new Error("missing fixture");
		window.bounds = { x: -600, y: -80, width: 800, height: 600 };
		const host = new WindowsHostComputer({ driver });
		const state = await host.getAppState(pid, { windowId: first.windowId });
		expect(state.display).toEqual(left);
		expect([state.screenshotWidth, state.screenshotHeight]).toEqual([800, 600]);
		expect((await host.getAppState(pid, { windowId: second.windowId })).display).toEqual(main);
		const observation = host.getInputObservation(pid, first.windowId);
		if (!observation) throw new Error("missing observation");
		expect(await host.preflightInput(observation)).toEqual({ ok: true });
		// The left display still owns most of the HWND, but 200 columns are on the main display.
		main.scaleFactor = 1.25;
		expect(await host.preflightInput(observation)).toEqual({ ok: false, reason: "window-bounds-changed" });
		main.scaleFactor = 1;
		driver.listDisplays = async () => [left];
		expect(await host.preflightInput(observation)).toEqual({ ok: false, reason: "window-bounds-changed" });
		driver.listDisplays = async () => [left, main, { ...main, id: 3, x: 1920, scaleFactor: 2 }];
		expect(await host.preflightInput(observation)).toEqual({ ok: true });
		left.scaleFactor = 2;
		expect(await host.preflightInput(observation)).toEqual({ ok: false, reason: "window-bounds-changed" });
		expect(await host.preflightInput(observation, { requireSameBounds: false })).toEqual({ ok: true });
		const refreshed = await host.getAppState(pid, { windowId: first.windowId });
		expect(refreshed.display.scaleFactor).toBe(2);
		expect(state.display.scaleFactor).toBe(1.5);
	});

	it("keeps keys, frames and viewports independent when sibling windows reuse element IDs", async () => {
		const { driver } = createFakeWindowsDriver();
		const host = new WindowsHostComputer({ driver });
		const a = await host.getAppState(pid, { windowId: first.windowId });
		const observation = host.getInputObservation(pid);
		if (!observation) throw new Error("Missing first observation");
		const b = await host.getAppState(pid, { windowId: second.windowId });
		host.assertObservationCurrent(pid, a.observationKey ?? "", first.windowId);
		expect(() => host.assertObservationCurrent(pid, b.observationKey ?? "", first.windowId)).toThrow(/Stale/);
		expect(await host.preflightInput(observation)).toEqual({ ok: true });
		await runInInputScope({ target: first }, async () => {
			expect(host.getInputObservation(pid)).toBe(observation);
			expect((await host.elementFrame(pid, 2))?.x).toBe(120);
			expect((await host.getScreenshotViewport(pid))?.windowBounds.x).toBe(100);
			expect((await host.getAppState(pid))?.windowId).toBe(first.windowId);
		});
		expect(await host.preflightInput(observation)).toEqual({ ok: false, reason: "observation-replaced" });
		await runInInputScope({ target: second }, async () => {
			host.assertObservationCurrent(pid, b.observationKey ?? "");
			expect((await host.elementFrame(pid, 2))?.x).toBe(920);
		});
	});

	it("does not authorize a sibling scope or an observation superseded during the live check", async () => {
		const { driver, windows } = createFakeWindowsDriver();
		const host = new WindowsHostComputer({ driver });
		await host.getAppState(pid);
		const observed = host.getInputObservation(pid);
		if (!observed) throw new Error("Missing observed window");
		expect(await runInInputScope({ target: second }, () => host.preflightInput(observed))).toEqual({
			ok: false,
			reason: "window-changed",
		});
		driver.listWindows = async () => {
			await host.getAppState(pid);
			return windows;
		};
		expect(await host.preflightInput(observed)).toEqual({ ok: false, reason: "observation-replaced" });
	});

	it("rejects missing, foreign and substituted HWNDs before they can replace an observation", async () => {
		const { driver, windows } = createFakeWindowsDriver();
		const host = new WindowsHostComputer({ driver });
		const state = await host.getAppState(pid);
		const other = windows[1];
		if (!other) throw new Error("Missing sibling window");
		other.processId = 9999;
		await expect(host.getAppState(pid, { windowId: 999 })).rejects.toThrow(/window/i);
		await expect(host.getAppState(pid, { windowId: second.windowId })).rejects.toThrow(/window/i);
		other.processId = pid;
		const read = driver.getAppState;
		driver.getAppState = (target) => read(target);
		await expect(host.getAppState(pid, { windowId: second.windowId })).rejects.toThrow(/window/i);
		host.assertObservationCurrent(pid, state.observationKey ?? "");
	});

	it("checks live ownership and bounds, and does not publish a probe's viewport", async () => {
		const { driver, windows } = createFakeWindowsDriver();
		const host = new WindowsHostComputer({ driver });
		await host.getAppState(pid);
		const observed = host.getInputObservation(pid);
		const window = windows[0];
		if (!observed || !window) throw new Error("Missing observed window");
		window.bounds = { ...window.bounds, x: 101 };
		await host.getAppState(pid, { probe: true });
		expect((await host.getScreenshotViewport(pid))?.windowBounds.x).toBe(100);
		expect(await host.preflightInput(observed)).toEqual({ ok: false, reason: "window-bounds-changed" });
		expect(await host.preflightInput(observed, { requireSameBounds: false })).toEqual({ ok: true });
		window.processId = 9999;
		expect(await host.preflightInput(observed, { requireSameBounds: false })).toEqual({
			ok: false,
			reason: "window-changed",
		});
		window.processId = pid;
		windows.length = 0;
		expect(await host.preflightInput(observed)).toEqual({ ok: false, reason: "window-missing" });
	});

	it("rejects a replacement process even when the PID and bundle are unchanged", async () => {
		const { driver, setProcessStart } = createFakeWindowsDriver();
		const host = new WindowsHostComputer({ driver });
		await host.getAppState(pid);
		const observed = host.getInputObservation(pid);
		if (!observed) throw new Error("Missing observed window");
		expect(observed.processStart).toBe("100.1");
		expect(await host.preflightInput(observed)).toEqual({ ok: true });
		setProcessStart("100.2");
		expect(await host.preflightInput(observed)).toEqual({ ok: false, reason: "observation-replaced" });
	});

	it("refuses an observation whose process was replaced while the tree was read", async () => {
		const { driver, setProcessStart } = createFakeWindowsDriver();
		const read = driver.getAppState.bind(driver);
		driver.getAppState = async (target, options) => {
			const state = await read(target, options);
			setProcessStart("100.2");
			return state;
		};
		const host = new WindowsHostComputer({ driver });
		await expect(host.getAppState(pid)).rejects.toThrow(/replaced during observation/);
		expect(host.getInputObservation(pid)).toBeUndefined();
	});

	it("refuses input when the process is replaced during the window check", async () => {
		const { driver, setProcessStart } = createFakeWindowsDriver();
		const host = new WindowsHostComputer({ driver });
		await host.getAppState(pid);
		const observed = host.getInputObservation(pid);
		if (!observed) throw new Error("Missing observed window");
		const list = driver.listWindows.bind(driver);
		driver.listWindows = async () => {
			setProcessStart("100.2");
			return list();
		};
		expect(await host.preflightInput(observed)).toEqual({ ok: false, reason: "observation-replaced" });
	});

	it("refuses an observation when the driver cannot read the creation time", async () => {
		const { driver } = createFakeWindowsDriver();
		driver.processStart = async () => undefined;
		const host = new WindowsHostComputer({ driver });
		await expect(host.getAppState(pid)).rejects.toThrow(/no creation time/);
	});

	it("pins SDK element and PID-only input to the observed window without leaking the scope", async () => {
		const { driver } = createFakeWindowsDriver();
		const host = new WindowsHostComputer({ driver });
		const seen = new Map<string, unknown>();
		const interruption = () => undefined;
		driver.setValue = async () => {
			seen.set("write", currentInputScope()?.target);
		};
		driver.key = async () => {
			seen.set("key", currentInputScope());
		};
		driver.click = async () => {
			seen.set("click", currentInputScope()?.target);
		};
		await host.getAppState(pid, { windowId: second.windowId });
		await host.setValue(pid, 2, "new");
		await Promise.all([
			runInInputScope({ target: { pid }, interruption }, () => host.key("enter")),
			runInInputScope({ target: first }, () => host.click({ x: 120, y: 110 })),
		]);
		expect(seen.get("write")).toEqual(second);
		expect(seen.get("key")).toEqual({ target: second, interruption });
		expect(seen.get("click")).toEqual(first);
		expect(currentInputScope()).toBeUndefined();
	});

	it("draws and releases a named cursor for the same window as its action and wheel event", async () => {
		const { driver } = createFakeWindowsDriver();
		const overlay = new WindowsCursorOverlay({ enabled: false });
		const events: unknown[] = [];
		overlay.showAt = async (...args) => {
			events.push(args);
		};
		overlay.hide = async (label) => {
			events.push(label);
		};
		const host = new WindowsHostComputer({ driver, cursorOverlay: overlay });
		await host.getAppState(pid, { windowId: second.windowId });
		const position = { x: 960, y: 140 };
		await withCursorIdentity("writer", async () => {
			await host.performAction(pid, 1, "AXPress");
			await runInInputScope({ target: { pid } }, () => host.scroll({ direction: "down", amount: 1, position }));
		});
		await host.hideCursor("writer");
		expect(events).toEqual([
			[{ x: 960, y: 126 }, true, "writer", second],
			[position, false, "writer", second],
			"writer",
		]);
	});

	it("uses the actual client centre reported by a positionless wheel, not the outer frame centre", async () => {
		const { driver } = createFakeWindowsDriver();
		const position = { x: 1012, y: 256 };
		driver.scroll = async (_options, _delivery, _pid, report) => report?.(position);
		const overlay = new WindowsCursorOverlay({ enabled: false });
		const events: unknown[] = [];
		overlay.showAt = async (...args) => {
			events.push(args);
		};
		const host = new WindowsHostComputer({ driver, cursorOverlay: overlay });
		await host.getAppState(pid, { windowId: second.windowId });
		await withCursorIdentity("reader", () =>
			runInInputScope({ target: { pid } }, () => host.scroll({ direction: "down", amount: 1 })),
		);
		expect(events).toEqual([[position, false, "reader", second]]);
	});
});

describe("Windows worker args #given a worker script path #when built #then PowerShell STA -File args stay under Windows command-line limits", () => {
	it("produces -NoProfile -NonInteractive -STA -ExecutionPolicy Bypass -File <path>", () => {
		const args = buildWindowsWorkerArgs("C:\\Temp\\opencua-worker.ps1");
		expect(args).toEqual([
			"-NoProfile",
			"-NonInteractive",
			"-STA",
			"-ExecutionPolicy",
			"Bypass",
			"-File",
			"C:\\Temp\\opencua-worker.ps1",
		]);
		expect(WINDOWS_WORKER_SCRIPT).toContain("UIAutomationClient");
	});

	it("rejects calls cleanly when the worker shell binary does not exist", async () => {
		const dir = mkdtempSync(join(tmpdir(), "opencua-win-drv-"));
		try {
			const driver = new PowerShellWindowsDriver({ shell: join(dir, "missing-powershell.exe"), timeoutMs: 2_000 });
			await expect(driver.listApps()).rejects.toThrow(/Windows worker/);
			await driver.close();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("WindowsHostComputer #given a WindowsDriver #when driving apps #then it matches ComputerInterface parity", () => {
	it("observes state, validates observation currency, tracks viewport, and routes scoped input", async () => {
		const { driver, calls } = createFakeWindowsDriver();
		const computer = new WindowsHostComputer({ delivery: "background", driver });

		expect(computer.capabilities).toEqual({
			supportsAccessibility: true,
			supportsScreenshot: true,
			supportsInput: true,
			supportsClipboard: true,
		});

		const apps = await computer.listAppIdentities();
		expect(apps[0]?.name).toBe("Notepad");
		expect((await computer.appWithPid(4242))?.pid).toBe(4242);

		const state = await computer.getAppState(4242);
		expect(state.app).toBe("Notepad");
		expect(state.observationKey).toBeDefined();
		expect(state.elements).toHaveLength(2);
		expect(state.display).toEqual({ width: 1920, height: 1080, scaleFactor: 1 });
		expect(await computer.getScreenshotViewport(4242)).toEqual({
			windowBounds: { x: 100, y: 80, width: 800, height: 600 },
			screenshotWidth: 800,
			screenshotHeight: 600,
		});

		computer.assertObservationCurrent(4242, state.observationKey ?? "");
		expect(() => computer.assertObservationCurrent(4242, "stale-key")).toThrow(/Stale observation/);

		await computer.getAppState(4242, { probe: true });
		computer.assertObservationCurrent(4242, state.observationKey ?? "");

		await runInInputScope({ target: { pid: 4242 } }, async () => {
			await computer.click({ x: 150, y: 120 });
			await computer.rightClick({ x: 150, y: 120 });
			await computer.doubleClick({ x: 150, y: 120 });
			await computer.type("hello");
			await computer.key("ctrl+s");
			await computer.scroll({ direction: "down", amount: 2 });
			await computer.drag({ from: { x: 10, y: 10 }, to: { x: 50, y: 50 } });
		});

		const clickCalls = calls.filter((c) => c.method === "click");
		expect(clickCalls).toHaveLength(3);
		expect(clickCalls[0]?.args.slice(1, 5)).toEqual(["left", 1, "background", 4242]);
		expect(clickCalls[1]?.args.slice(1, 5)).toEqual(["right", 1, "background", 4242]);
		expect(clickCalls[2]?.args.slice(1, 5)).toEqual(["left", 2, "background", 4242]);

		const keyCall = calls.find((c) => c.method === "key");
		expect(keyCall?.args[0]).toEqual({ key: { vk: 0x53 }, modifiers: [VK_CONTROL] });
		expect(keyCall?.args[2]).toBe(4242);

		expect(await computer.elementFrame(4242, 1)).toEqual({ x: 120, y: 110, width: 80, height: 32 });
		expect(await computer.elementFrame(4242, 2)).toEqual({ x: 120, y: 160, width: 600, height: 400 });
		expect(await computer.typeIntoFocused(4242, "world")).toBe(true);
		expect(await computer.pressAtPosition(4242, { x: 150, y: 120 })).toBe(true);

		await computer.close();
	});

	it("does not start an app if the request stops during the initial inventory read", async () => {
		const { driver, calls } = createFakeWindowsDriver();
		let interrupted = false;
		const listApps = async () => {
			interrupted = true;
			return driver.listApps();
		};
		await expect(
			runInInputScope({ interruption: () => (interrupted ? "stopped during inventory" : undefined) }, () =>
				openWindowsApplication({ listApps }, "calc.exe", { driver, timeoutMs: 1 }),
			),
		).rejects.toThrow("stopped during inventory");
		expect(calls.some((call) => call.method === "openApplication")).toBe(false);
	});

	it("supports WindowsPermissions, WindowsWindows, clipboard, openWindowsApplication, and invokeWindowsMenu", async () => {
		const { driver } = createFakeWindowsDriver();
		const computer = new WindowsHostComputer({ driver });

		const perms = new WindowsPermissions();
		expect(await perms.check("accessibility")).toBe("authorized");
		expect(await perms.check("screen")).toBe("authorized");
		expect(await perms.check("apple-events")).toBe("authorized");

		const winList = new WindowsWindows(driver);
		expect((await winList.list())[0]?.title).toBe("Untitled - Notepad");
		expect((await winList.active())?.processId).toBe(4242);

		const wrote = await writeWindowsClipboard({ type: "text", text: "win-clip" }, driver);
		expect(wrote.overwritten).toBe(true);
		expect((await readWindowsClipboard(driver)).text).toBe("win-clip");

		const already = await openWindowsApplication(computer, "notepad.exe", { driver });
		expect(already.launched).toBe(false);
		expect(already.pid).toBe(4242);

		const launched = await openWindowsApplication(computer, "calc.exe", {
			driver,
			timeoutMs: 1_000,
			pollIntervalMs: 10,
		});
		expect(launched.launched).toBe(true);
		expect(launched.pid).toBe(7777);

		const menu = await invokeWindowsMenu(4242, ["File", "Save"], { driver });
		expect(menu).toEqual({ resolvedPath: ["File", "Save"], action: "AXPress" });

		await expect(invokeWindowsMenu(4242, [], { driver })).rejects.toThrow();
		await expect(openWindowsApplication(computer, "   ", { driver })).rejects.toThrow();
	});
});

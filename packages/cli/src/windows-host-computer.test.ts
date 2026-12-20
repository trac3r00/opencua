import { afterAll, beforeEach, describe, expect, it, mock } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppInfo, ComputerInterface } from "@opencua/core";
import { AppApprovalStore } from "@opencua/core/light";
import type { WindowsCursorOverlayOptions, WindowsDriver, WindowsHostComputerOptions } from "@opencua/core/windows";
import { Command } from "commander";
import type { CommandResult, GlobalOptions, HostOptions, ReadCommandHost } from "./read-commands.js";

const apps: AppInfo[] = [
	{ name: "notepad", bundleId: "notepad", pid: 4242, isRunning: true },
	{ name: "calc", bundleId: "calc", pid: 7777, isRunning: true },
];
const notepadWindow = {
	id: 9001,
	title: "Untitled - Notepad",
	bundleId: "notepad",
	processId: 4242,
	bounds: { x: 100, y: 80, width: 800, height: 600 },
};
const sent: Array<{ readonly method: string; readonly pid: number | undefined }> = [];
const secondary = { id: 7, x: -1200, y: -100, width: 1200, height: 900, scaleFactor: 1.5, isMain: false };
const inventory = () => [{ id: 1, x: 0, y: 0, width: 1920, height: 1080, scaleFactor: 1, isMain: true }, secondary];

const unexpected = (method: string) => async (): Promise<never> => {
	throw new Error(`fake Windows driver: ${method} is not part of this test`);
};

const driver: WindowsDriver = {
	listApps: async () => apps,
	listDisplays: async () => inventory(),
	listWindows: async () => [notepadWindow],
	activeWindow: async () => notepadWindow,
	activateWindow: unexpected("activateWindow"),
	getScreenSize: async () => ({ width: 1920, height: 1080 }),
	getCursorPosition: async () => ({ x: 1, y: 2 }),
	screenshot: unexpected("screenshot"),
	getAppState: async (pid) => ({
		appName: "notepad",
		bundleId: "notepad",
		pid,
		windowId: notepadWindow.id,
		windowTitle: notepadWindow.title,
		windowBounds: notepadWindow.bounds,
		elements: [
			{
				id: 1,
				role: "button",
				label: "Save",
				value: null,
				frame: { x: 120, y: 110, width: 80, height: 32 },
				actions: ["AXPress"],
				children: [],
			},
		],
	}),
	move: unexpected("move"),
	click: async (_position, _button, _count, _delivery, pid) => {
		sent.push({ method: "click", pid });
	},
	type: async (_text, _delivery, pid) => {
		sent.push({ method: "type", pid });
	},
	key: unexpected("key"),
	scroll: unexpected("scroll"),
	drag: unexpected("drag"),
	setValue: async (pid) => {
		sent.push({ method: "setValue", pid });
	},
	selectText: unexpected("selectText"),
	performAction: unexpected("performAction"),
	pressAtPosition: unexpected("pressAtPosition"),
	elementFrame: unexpected("elementFrame"),
	elementHitAt: unexpected("elementHitAt"),
	scrollElementIntoView: unexpected("scrollElementIntoView"),
	typeIntoFocused: unexpected("typeIntoFocused"),
	readClipboard: unexpected("readClipboard"),
	writeClipboard: unexpected("writeClipboard"),
	openApplication: unexpected("openApplication"),
	invokeMenu: unexpected("invokeMenu"),
	close: async () => undefined,
};

// The real Windows host and window list run on the fake driver: no PowerShell worker starts and nothing reaches a desktop.
const realWindows = await import("@opencua/core/windows");
const artwork: unknown[] = [];
let confirmed = true;
mock.module("@opencua/core/windows", () => ({
	...realWindows,
	WindowsCursorOverlay: class extends realWindows.WindowsCursorOverlay {
		constructor(readonly options: WindowsCursorOverlayOptions) {
			super(options);
		}
		override async confirmMode() {
			return confirmed && this.isEnabled();
		}
		override async showAt(...args: Parameters<InstanceType<typeof realWindows.WindowsCursorOverlay>["showAt"]>) {
			if (this.isEnabled()) artwork.push([this.options.mode, args[3]]);
		}
	},
	WindowsHostComputer: class extends realWindows.WindowsHostComputer {
		constructor(options: WindowsHostComputerOptions = {}) {
			super({ ...options, driver });
		}
	},
	WindowsWindows: class extends realWindows.WindowsWindows {
		constructor() {
			super(driver);
		}
	},
}));
// The macOS entry binds the macOS frameworks at load; on Windows nothing may reach for it.
const macOnly = (name: string) => () => {
	throw new Error(`the macOS core entry was used on Windows: ${name}`);
};
mock.module("@opencua/core", () => ({
	MacOSHostComputer: macOnly("MacOSHostComputer"),
	MacOSWindows: macOnly("MacOSWindows"),
	MacOSPermissions: macOnly("MacOSPermissions"),
	getAppStateForApp: macOnly("getAppStateForApp"),
	setElementValue: macOnly("setElementValue"),
	axUnavailableNote: macOnly("axUnavailableNote"),
}));

const { withWindowsComputer, setWindowsCursorMode, readWindowsCursorMode } = await import("./windows-host-computer.js");
const { registerAppsStateCommand, registerScreenCommand, registerScreenshotCommand, registerWindowsListCommand } =
	await import("./read-commands.js");
const { appActions } = await import("./windows-routing.js");

const platform = Object.getOwnPropertyDescriptor(process, "platform");
Object.defineProperty(process, "platform", { value: "win32", configurable: true });
afterAll(() => {
	if (platform !== undefined) Object.defineProperty(process, "platform", platform);
});
beforeEach(() => {
	sent.length = 0;
});

function spec(approval = new AppApprovalStore()) {
	return { cursorRequested: false, appApproval: approval, hostOptions: {} };
}

function click(options: GlobalOptions, approval?: AppApprovalStore): Promise<void> {
	return withWindowsComputer(spec(approval), options, (computer) => computer.click({ x: 5, y: 6 }));
}

function readHost(sink: CommandResult[]): ReadCommandHost {
	return {
		cwd: process.cwd(),
		json: () => false,
		withComputer: <T>(action: (computer: ComputerInterface) => Promise<T>, hostOptions: HostOptions = {}) =>
			withWindowsComputer({ ...spec(), hostOptions }, {}, action),
		emit: (result) => {
			sink.push(result);
		},
	};
}

async function run(register: (parent: Command, host: ReadCommandHost) => void, argv: string[]): Promise<string> {
	const sink: CommandResult[] = [];
	const parent = new Command().exitOverride();
	register(parent, readHost(sink));
	await parent.parseAsync(argv, { from: "user" });
	return sink.map((result) => result.stdout).join("");
}

describe("Windows CLI routing", () => {
	it("uses only confirmed CLI modes, scoped by cursor identity and clipped to the input HWND", async () => {
		const dir = mkdtempSync(join(tmpdir(), "opencua-cli-mode-"));
		const keys = ["OPENCUA_STATE_DIR", "OPENCUA_CURSOR_ID", "OPENCUA_CURSOR"];
		const original = keys.map((key) => process.env[key]);
		try {
			process.env["OPENCUA_STATE_DIR"] = dir;
			process.env["OPENCUA_CURSOR"] = "on";
			process.env["OPENCUA_CURSOR_ID"] = "writer/A";
			expect(await setWindowsCursorMode("thinking")).toBe(true);
			confirmed = false;
			expect(await setWindowsCursorMode("scroll")).toBe(false);
			process.env["OPENCUA_CURSOR_ID"] = "writer/B";
			expect(readWindowsCursorMode()).toBe("pointer");
			process.env["OPENCUA_CURSOR_ID"] = "writer/A";
			await withWindowsComputer({ ...spec(), cursorRequested: true }, { targetPid: 4242 }, (computer) =>
				computer.click({ x: 155, y: 130 }),
			);
			expect(artwork).toEqual([["thinking", { pid: 4242, windowId: 9001 }]]);
		} finally {
			confirmed = true;
			artwork.length = 0;
			for (const [index, key] of keys.entries()) {
				const value = original[index];
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("aims input at the app named by --target-bundle-id", async () => {
		await click({ targetBundleId: "Notepad.exe" });
		expect(sent).toEqual([{ method: "click", pid: 4242 }]);
	});

	it("refuses input that names no app before anything is sent", async () => {
		await expect(click({})).rejects.toThrow("app-target-required");
		expect(sent).toEqual([]);
	});

	it("refuses input to an app outside the allowlist", async () => {
		await expect(click({ targetPid: 7777 }, new AppApprovalStore(["notepad"]))).rejects.toThrow(
			"needs your approval to use 'calc'",
		);
		expect(sent).toEqual([]);
	});

	it("sends input to an allowlisted app", async () => {
		await click({ targetPid: 4242 }, new AppApprovalStore(["NOTEPAD"]));
		expect(sent).toEqual([{ method: "click", pid: 4242 }]);
	});

	it("refuses an unknown display id instead of ignoring it", async () => {
		const options = { ...spec(), hostOptions: { display: 2 } };
		await expect(withWindowsComputer(options, {}, async () => undefined)).rejects.toThrow("--display");
	});

	it("routes screen and screenshot to the same negative-origin display in physical pixels", async () => {
		const dir = mkdtempSync(join(tmpdir(), "opencua-cli-display-"));
		const original = driver.screenshot;
		const regions: unknown[] = [];
		driver.screenshot = async (options) => {
			if (!options?.region || options.pid) throw new Error("Missing display region");
			regions.push(options.region);
			const { width, height } = options.region;
			return { data: Buffer.from("fixture"), mimeType: "image/png", width, height };
		};
		try {
			expect(await run(registerScreenCommand, ["screen", "--display", "7"])).toContain("1200x900");
			const path = join(dir, "selected.png");
			const args = ["screenshot", "--display", "7", "--output", path];
			await run(registerScreenshotCommand, args);
			expect(readFileSync(path, "utf8")).toBe("fixture");
			await run(registerScreenshotCommand, [...args, "--region=-1170,-90,60,50"]);
			expect(regions).toEqual([
				{ x: -1200, y: -100, width: 1200, height: 900 },
				{ x: -1170, y: -90, width: 60, height: 50 },
			]);
			for (const region of ["-5,0,10,10", "-100,40,0,20", "-1201,0,1,1", "-300,799,20,2"]) {
				await expect(run(registerScreenshotCommand, [...args, `--region=${region}`])).rejects.toThrow("region");
			}
			expect(regions).toHaveLength(2);
		} finally {
			driver.screenshot = original;
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("rejects conflicting targets, restricted windows and a scale change without writing a screenshot", async () => {
		const dir = mkdtempSync(join(tmpdir(), "opencua-cli-display-change-"));
		const original = { ...driver };
		const options = { ...spec(), hostOptions: { display: 1 } };
		const path = join(dir, "discard.png");
		const capture = () => run(registerScreenshotCommand, ["screenshot", "--display", "1", "--output", path]);
		let captures = 0;
		driver.screenshot = async () => {
			captures++;
			return { data: Buffer.from("must not publish"), mimeType: "image/png", width: 1920, height: 1080 };
		};
		try {
			await expect(withWindowsComputer(options, { targetPid: 4242 }, (c) => c.screenshot())).rejects.toThrow(
				"--display",
			);
			await expect(
				withWindowsComputer(spec(), { targetPid: 4242 }, (c) => c.screenshot({ region: notepadWindow.bounds })),
			).rejects.toThrow("--region");
			const denied = { ...options, appApproval: new AppApprovalStore(["calc"]) };
			await expect(withWindowsComputer(denied, {}, (c) => c.screenshot())).rejects.toThrow(/restrict/i);
			driver.listWindows = async (opts) =>
				opts?.includeUntitled ? [{ ...notepadWindow, title: "", bundleId: "OpenCuaSurface" }] : [];
			await expect(capture()).rejects.toThrow(/restrict/i);
			await expect(
				run(registerScreenshotCommand, ["screenshot", "--region", "100,80,100,100", "--output", path]),
			).rejects.toThrow(/restrict/i);
			await expect(
				run(registerScreenshotCommand, ["screenshot", "--display", "1x", "--output", path]),
			).rejects.toThrow("--display");
			driver.listWindows = async () => [
				{ ...notepadWindow, bounds: { ...notepadWindow.bounds, width: Number.NaN } },
			];
			await expect(capture()).rejects.toThrow(/geometry/i);
			expect(captures).toBe(0);
			driver.listWindows = original.listWindows;
			driver.listDisplays = async () => inventory().map((d) => (captures ? { ...d, scaleFactor: 2 } : d));
			await expect(capture()).rejects.toThrow(/changed/i);
			expect(captures).toBe(1);
			expect(existsSync(path)).toBe(false);
		} finally {
			Object.assign(driver, original);
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("writes an element value to the observed app without the macOS core entry", async () => {
		const { getAppStateForApp, setElementValue } = await appActions();
		await withWindowsComputer(spec(), {}, async (computer) => {
			const state = await getAppStateForApp(computer, "notepad");
			await setElementValue(computer, state.pid, 1, "x");
		});
		expect(sent).toEqual([{ method: "setValue", pid: 4242 }]);
	});

	it("reads an app's element tree through the Windows host", async () => {
		const output = await run(
			(parent, host) => registerAppsStateCommand(parent.command("apps"), host),
			["apps", "state", "notepad"],
		);
		expect(output).toContain("#1\tbutton\tSave\t[120,110,80,32]");
	});

	it("lists the Windows windows", async () => {
		const output = await run(
			(parent, host) => registerWindowsListCommand(parent.command("windows"), host),
			["windows", "list"],
		);
		expect(output).toContain("Untitled - Notepad");
	});
});

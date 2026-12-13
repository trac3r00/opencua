import { describe, expect, it } from "bun:test";
import type {
	AXTreeElement,
	AppInfo,
	AppStateOptions,
	DragOptions,
	Point,
	Rect,
	ScreenshotResult,
	SelectTextOptions,
	WindowInfo,
} from "@opencua/core";
import { currentInputScope } from "@opencua/core/light";
import { type WindowsAppStateRaw, type WindowsDriver, WindowsHostComputer } from "@opencua/core/windows";
import { createOpenCUA } from "./index.js";

const PID = 8801;
const FIRST_WINDOW = 5001;
const SECOND_WINDOW = 5002;

/** Two top-level windows of one process; the second one's screenshot is twice its size in points. */
const WINDOWS: readonly WindowInfo[] = [
	{ id: FIRST_WINDOW, title: "a.txt - Notepad", processId: PID, bounds: { x: 0, y: 0, width: 800, height: 600 } },
	{
		id: SECOND_WINDOW,
		title: "b.txt - Notepad",
		processId: PID,
		bounds: { x: 1000, y: 100, width: 400, height: 300 },
	},
];
const SCREENSHOT_SCALE = new Map([
	[FIRST_WINDOW, 1],
	[SECOND_WINDOW, 2],
]);

const ELEMENTS: AXTreeElement[] = [
	{
		id: 1,
		role: "button",
		label: "Save",
		value: null,
		frame: { x: 100, y: 50, width: 80, height: 30 },
		actions: [],
		children: [],
	},
	{
		id: 2,
		role: "edit",
		label: "Title",
		value: "Draft",
		frame: { x: 100, y: 120, width: 300, height: 28 },
		actions: [],
		children: [],
	},
];

interface DriverCall {
	readonly method: string;
	readonly args: readonly unknown[];
	readonly scopedWindowId: number | undefined;
}

function unused(method: string): never {
	throw new Error(`${method} is outside this scenario`);
}

class TwoWindowDriver implements WindowsDriver {
	readonly calls: DriverCall[] = [];

	private record(method: string, ...args: unknown[]): void {
		this.calls.push({ method, args, scopedWindowId: currentInputScope()?.target?.windowId });
	}

	async listApps(): Promise<AppInfo[]> {
		return [{ name: "Notepad", bundleId: "notepad", pid: PID, isRunning: true, path: "C:\\notepad.exe" }];
	}
	async listWindows(): Promise<WindowInfo[]> {
		return [...WINDOWS];
	}
	async getAppState(pid: number, options?: AppStateOptions): Promise<WindowsAppStateRaw> {
		const window = WINDOWS.find((candidate) => candidate.id === (options?.windowId ?? FIRST_WINDOW));
		if (window === undefined) {
			throw new Error(`no window ${String(options?.windowId)}`);
		}
		const scale = SCREENSHOT_SCALE.get(window.id) ?? 1;
		if (options?.appOnly) {
			return {
				appName: "Notepad",
				bundleId: "notepad",
				pid,
				windowId: window.id,
				windowBounds: window.bounds,
				elements: [
					{ id: 0, role: "menu bar", label: null, value: null, actions: [], children: [], frame: window.bounds },
				],
			};
		}
		return {
			appName: "Notepad",
			bundleId: "notepad",
			pid,
			windowId: window.id,
			windowTitle: window.title,
			windowBounds: window.bounds,
			elements: ELEMENTS,
			screenshot: {
				data: Buffer.from("png"),
				mimeType: "image/png",
				width: window.bounds.width * scale,
				height: window.bounds.height * scale,
			},
		};
	}
	async getScreenSize() {
		return { width: 1920, height: 1080 };
	}
	async click(position: Point, button: string, clickCount: number): Promise<void> {
		this.record("click", position, button, clickCount);
	}
	async drag(options: DragOptions): Promise<void> {
		this.record("drag", options);
	}
	async setValue(pid: number, elementId: number, value: string): Promise<void> {
		this.record("setValue", pid, elementId, value);
	}
	async selectText(pid: number, elementId: number, options: SelectTextOptions) {
		this.record("selectText", pid, elementId, options);
		return { verified: true };
	}
	async activeWindow(): Promise<WindowInfo | null> {
		return unused("activeWindow");
	}
	async activateWindow(): Promise<void> {
		unused("activateWindow");
	}
	async getCursorPosition(): Promise<Point> {
		return unused("getCursorPosition");
	}
	async screenshot(): Promise<ScreenshotResult> {
		return unused("screenshot");
	}
	async move(): Promise<void> {
		unused("move");
	}
	async type(): Promise<void> {
		unused("type");
	}
	async key(): Promise<void> {
		unused("key");
	}
	async scroll(): Promise<void> {
		unused("scroll");
	}
	async performAction(): Promise<void> {
		unused("performAction");
	}
	async pressAtPosition(): Promise<boolean> {
		return unused("pressAtPosition");
	}
	async elementFrame(): Promise<Rect | undefined> {
		return unused("elementFrame");
	}
	async elementHitAt(): Promise<never> {
		return unused("elementHitAt");
	}
	async scrollElementIntoView(): Promise<Rect | undefined> {
		return unused("scrollElementIntoView");
	}
	async typeIntoFocused(): Promise<boolean> {
		return unused("typeIntoFocused");
	}
	async readClipboard(): Promise<never> {
		return unused("readClipboard");
	}
	async writeClipboard(): Promise<never> {
		return unused("writeClipboard");
	}
	async openApplication(): Promise<void> {
		unused("openApplication");
	}
	async invokeMenu(pid: number, path: readonly string[], options?: { index?: number }) {
		this.record("invokeMenu", pid, path, options);
		return { resolvedPath: path, action: "WM_COMMAND" };
	}
	async close(): Promise<void> {}
}

async function sessionsOnTwoWindowsOfOnePid() {
	const driver = new TwoWindowDriver();
	const client = createOpenCUA({ computer: new WindowsHostComputer({ driver }) });
	const first = await client.app("Notepad", { windowId: FIRST_WINDOW });
	const second = await client.app("Notepad", { windowId: SECOND_WINDOW });
	await first.observe();
	await second.observe();
	return { driver, first, second };
}

describe("Windows sessions on two windows of one pid #given the other window was observed last", () => {
	it("rejects screenshot input across a changed display seam until a fresh observation", async () => {
		const main = { id: 1, x: 0, y: 0, width: 1300, height: 900, scaleFactor: 1, isMain: true };
		const right = { ...main, id: 2, x: 1300, scaleFactor: 1.5, isMain: false };
		const driver = Object.assign(new TwoWindowDriver(), { listDisplays: async () => [main, right] });
		const client = createOpenCUA({ platform: "win32", windowsHostOptions: { driver } });
		try {
			const app = await client.app(PID, { windowId: SECOND_WINDOW });
			await app.observe();
			right.scaleFactor = 2;
			const point = { x: 700, y: 100 };
			await expect(app.click(point)).rejects.toThrow(/window-bounds-changed/);
			await expect(app.drag({ x: 100, y: 50 }, point)).rejects.toThrow(/window-bounds-changed/);
			expect(driver.calls).toEqual([]);
			await app.observe();
			await app.click(point);
			expect(driver.calls).toEqual([
				{ method: "click", args: [{ x: 1350, y: 150 }, "left", 1], scopedWindowId: SECOND_WINDOW },
			]);
		} finally {
			await client.close();
		}
	});

	it("keeps menu authority bound to the observed HWND and refuses clicks until a new window observation", async () => {
		const driver = new TwoWindowDriver();
		const client = createOpenCUA({ platform: "win32", windowsHostOptions: { driver } });
		try {
			const menu = await client.app(PID, { windowId: SECOND_WINDOW });
			await expect(menu.observe({ appOnly: true, windowId: FIRST_WINDOW })).rejects.toThrow(/window/i);
			await menu.observe({ appOnly: true });
			await expect(menu.click({ x: 12, y: 13 })).rejects.toThrow(/menu/i);
			await menu.menu(["File", "New"]);
			expect(driver.calls).toEqual([
				{ method: "invokeMenu", args: [PID, ["File", "New"], { menuOnly: true }], scopedWindowId: SECOND_WINDOW },
			]);
			const other = await client.app(PID, { windowId: SECOND_WINDOW });
			await other.observe();
			await expect(menu.menu(["File", "New"])).rejects.toThrow(/stale/i);
			expect(driver.calls).toHaveLength(1);
		} finally {
			await client.close();
		}
	});
	it("#when the first window's session sets a value #then its observation check and input stay on its window", async () => {
		const { driver, first } = await sessionsOnTwoWindowsOfOnePid();

		await first.setValue({ label: "Title" }, "Final");

		expect(driver.calls).toEqual([{ method: "setValue", args: [PID, 2, "Final"], scopedWindowId: FIRST_WINDOW }]);
	});

	it("#when the first window's session selects text #then its observation check and input stay on its window", async () => {
		const { driver, first } = await sessionsOnTwoWindowsOfOnePid();

		await first.selectText({ label: "Title" }, { selection: "text", text: "Draft" });

		expect(driver.calls).toEqual([
			{
				method: "selectText",
				args: [PID, 2, { selection: "text", text: "Draft" }],
				scopedWindowId: FIRST_WINDOW,
			},
		]);
	});

	it("#when the first window's session drags #then every point converts through its window's screenshot", async () => {
		const { driver, first } = await sessionsOnTwoWindowsOfOnePid();

		await first.drag({ label: "Save" }, { x: 20, y: 30 }, { waypoints: [{ x: 40, y: 60 }] });

		expect(driver.calls).toEqual([
			{
				method: "drag",
				args: [{ from: { x: 140, y: 65 }, to: { x: 20, y: 30 }, waypoints: [{ x: 40, y: 60 }] }],
				scopedWindowId: FIRST_WINDOW,
			},
		]);
	});

	it("#when each session clicks the same screenshot pixel #then each lands in its own window", async () => {
		const { driver, first, second } = await sessionsOnTwoWindowsOfOnePid();

		await second.click({ x: 20, y: 30 });
		await first.click({ x: 20, y: 30 });

		expect(driver.calls).toEqual([
			{ method: "click", args: [{ x: 1010, y: 115 }, "left", 1], scopedWindowId: SECOND_WINDOW },
			{ method: "click", args: [{ x: 20, y: 30 }, "left", 1], scopedWindowId: FIRST_WINDOW },
		]);
	});
});

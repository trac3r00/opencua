import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
	AXTreeElement,
	AppInfo,
	AppState,
	AppStateOptions,
	ComputerInterface,
	DragOptions,
	KeyOptions,
	PinchOptions,
	Point,
	PointerOptions,
	ScreenshotResult,
	ScreenshotViewport,
	ScrollOptions,
	SelectTextOptions,
	StopStatus,
} from "@opencua/core";
import {
	InputInterrupted,
	StopSwitch,
	ToolFailure,
	currentCursorIdentity,
	currentInputScope,
	runInInputScope,
} from "@opencua/core/light";
import { AppSession, OpenCUA, SdkError, createOpenCUA } from "./index.js";

interface RecordedCall {
	readonly method: string;
	readonly args: readonly unknown[];
	readonly scopedPid: number | undefined;
	readonly scopedWindowId: number | undefined;
	readonly cursorIdentity: string | undefined;
}

class FakeComputer implements ComputerInterface {
	readonly capabilities = {
		supportsScreenshot: true,
		supportsInput: true,
		supportsAccessibility: true,
		supportsClipboard: true,
	};
	readonly delivery = "background" as const;
	readonly calls: RecordedCall[] = [];
	readonly appsList: AppInfo[];
	statesByPid = new Map<number, AppState[]>();
	currentKeyByPid = new Map<number, string>();
	failPressIds = new Set<number>();
	typeIntoFocusedReturns = true;
	valueKeysByPid = new Map<number, string>();
	closed = false;
	endedTask = false;

	constructor(appsList: AppInfo[]) {
		this.appsList = appsList;
	}

	private record(method: string, ...args: unknown[]): void {
		this.calls.push({
			method,
			args,
			scopedPid: currentInputScope()?.target?.pid,
			scopedWindowId: currentInputScope()?.target?.windowId,
			cursorIdentity: currentCursorIdentity(),
		});
	}

	setStates(pid: number, states: AppState[]): void {
		this.statesByPid.set(pid, [...states]);
	}

	async screenshot(): Promise<ScreenshotResult> {
		this.record("screenshot");
		return { data: Buffer.from("png"), mimeType: "image/png", width: 100, height: 100 };
	}

	setTarget(pid?: number): void {
		this.record("setTarget", pid);
	}

	async move(position: Point): Promise<void> {
		this.record("move", position);
	}

	async pinch(options: PinchOptions): Promise<void> {
		this.record("pinch", options);
	}

	async click(position: Point, options?: PointerOptions): Promise<void> {
		this.record("click", position, options);
	}

	async rightClick(position: Point, options?: PointerOptions): Promise<void> {
		this.record("rightClick", position, options);
	}

	async middleClick(position: Point, options?: PointerOptions): Promise<void> {
		this.record("middleClick", position, options);
	}

	async doubleClick(position: Point, options?: PointerOptions): Promise<void> {
		this.record("doubleClick", position, options);
	}

	async type(text: string): Promise<void> {
		this.record("type", text);
	}

	async key(key: string, options?: KeyOptions): Promise<void> {
		this.record("key", key, options);
	}

	async scroll(options: ScrollOptions): Promise<void> {
		this.record("scroll", options);
	}

	async drag(options: DragOptions): Promise<void> {
		this.record("drag", options);
	}

	async getCursorPosition(): Promise<Point> {
		return { x: 0, y: 0 };
	}

	async getScreenSize(): Promise<{ width: number; height: number }> {
		return { width: 1440, height: 900 };
	}

	async getAppState(targetPid?: number, options?: AppStateOptions): Promise<AppState> {
		this.record("getAppState", targetPid, options);
		const pid = targetPid ?? 0;
		const queue = this.statesByPid.get(pid);
		const state = queue && queue.length > 1 ? queue.shift() : queue?.[0];
		if (state === undefined) {
			throw new Error(`No fake state configured for pid ${pid}`);
		}
		if (state.observationKey !== undefined) {
			this.currentKeyByPid.set(pid, state.observationKey);
		}
		return state;
	}

	assertObservationCurrent(targetPid: number, observationKey: string): void {
		const current = this.currentKeyByPid.get(targetPid);
		if (current !== undefined && current !== observationKey) {
			throw new Error(`Stale observationKey ${observationKey} (current: ${current})`);
		}
	}

	async getScreenshotViewport(): Promise<ScreenshotViewport | undefined> {
		return undefined;
	}

	async listApps(): Promise<AppInfo[]> {
		this.record("listApps");
		return this.appsList;
	}

	async listAppIdentities(): Promise<AppInfo[]> {
		this.record("listAppIdentities");
		return this.appsList;
	}

	async setValue(targetPid: number, elementIndex: number, value: string): Promise<void> {
		this.record("setValue", targetPid, elementIndex, value);
	}

	takeValueKeys(pid: number): string | undefined {
		const keys = this.valueKeysByPid.get(pid);
		this.valueKeysByPid.delete(pid);
		return keys;
	}

	async selectText(
		targetPid: number,
		elementIndex: number,
		options: SelectTextOptions,
	): Promise<{ readonly verified: boolean }> {
		this.record("selectText", targetPid, elementIndex, options);
		return { verified: true };
	}

	async performAction(targetPid: number, elementIndex: number, action: string): Promise<void> {
		this.record("performAction", targetPid, elementIndex, action);
		if (this.failPressIds.has(elementIndex)) {
			throw new Error(`AXPress unsupported on ${elementIndex}`);
		}
	}

	async pressAtPosition(targetPid: number, position: Point): Promise<boolean> {
		this.record("pressAtPosition", targetPid, position);
		return true;
	}

	async typeIntoFocused(targetPid: number, text: string): Promise<boolean> {
		this.record("typeIntoFocused", targetPid, text);
		return this.typeIntoFocusedReturns;
	}

	endTask(): void {
		this.endedTask = true;
	}

	async close(): Promise<void> {
		this.closed = true;
	}
}

const SAMPLE_APPS: AppInfo[] = [
	{ name: "Notes", bundleId: "com.apple.Notes", pid: 101, isRunning: true, path: "/System/Applications/Notes.app" },
	{ name: "Safari", bundleId: "com.apple.Safari", pid: 202, isRunning: true, path: "/Applications/Safari.app" },
];

function makeAppState(pid: number, elements: AXTreeElement[], key = "obs-1"): AppState {
	const app = SAMPLE_APPS.find((a) => a.pid === pid) ?? SAMPLE_APPS[0];
	return {
		app: app?.name ?? "Notes",
		bundleId: app?.bundleId ?? "com.apple.Notes",
		pid,
		frontmost: false,
		axAvailable: true,
		elements,
		screenshotBase64: "",
		screenshotWidth: 1000,
		screenshotHeight: 700,
		display: { width: 1440, height: 900, scaleFactor: 2 },
		observationKey: key,
		windowId: pid * 10,
		windowTitle: `${app?.name ?? "Notes"} Window`,
	};
}

const BASE_ELEMENTS: AXTreeElement[] = [
	{
		id: 0,
		role: "AXWindow",
		label: "Notes Window",
		value: null,
		frame: { x: 0, y: 0, width: 1000, height: 700 },
		actions: [],
		children: [1, 2, 3],
	},
	{
		id: 1,
		role: "AXButton",
		label: "Save",
		value: null,
		frame: { x: 100, y: 50, width: 80, height: 30 },
		actions: ["AXPress"],
		children: [],
	},
	{
		id: 2,
		role: "AXTextField",
		label: "Title",
		value: "Draft",
		frame: { x: 100, y: 120, width: 300, height: 28 },
		actions: [],
		children: [],
	},
	{
		id: 3,
		role: "AXButton",
		label: "Cancel",
		value: null,
		frame: { x: 200, y: 50, width: 80, height: 30 },
		actions: ["AXPress"],
		children: [],
	},
];

describe("OpenCUA SDK", () => {
	it("creates client with injected computer, discovers apps, and resolves targets", async () => {
		const fake = new FakeComputer(SAMPLE_APPS);
		const client = createOpenCUA({ computer: fake });
		expect(client).toBeInstanceOf(OpenCUA);

		const fastApps = await client.apps();
		expect(fastApps).toHaveLength(2);
		expect(fake.calls.at(-1)?.method).toBe("listAppIdentities");

		await client.apps({ includeUsage: true });
		expect(fake.calls.at(-1)?.method).toBe("listApps");

		const byName = await client.app("Notes");
		const byBundle = await client.app("com.apple.Safari");
		const bySuffix = await client.app("Notes.app");
		const byPid = await client.app(101);
		expect(byName).toBeInstanceOf(AppSession);
		expect(byName.pid).toBe(101);
		expect(byBundle.pid).toBe(202);
		expect(bySuffix.pid).toBe(101);
		expect(byPid.pid).toBe(101);

		await expect(client.app("")).rejects.toThrow(SdkError);
		await expect(client.app("   ")).rejects.toThrow(SdkError);
		await expect(client.app(0)).rejects.toThrow(/Invalid app target: 0/);
		await expect(client.app(-4)).rejects.toThrow(/Invalid app target: -4/);
		await expect(client.app("DefinitelyNotRunning")).rejects.toThrow(ToolFailure);

		await client.close();
		expect(fake.closed).toBe(false);
	});

	it("dispatches actions in input scope with AXPress fallback and staleness enforcement", async () => {
		const fake = new FakeComputer(SAMPLE_APPS);
		fake.setStates(101, [makeAppState(101, BASE_ELEMENTS, "k1")]);
		const client = createOpenCUA({ computer: fake });
		const notes = await client.app("Notes", { cursorLabel: "writer" });

		await expect(notes.click(1)).rejects.toThrow(SdkError);

		const obs = await notes.observe();
		expect(obs.pid).toBe(101);
		expect(notes.state).toBe(obs);

		await notes.click({ role: "button", label: "Save" });
		const pressCall = fake.calls.find((c) => c.method === "performAction");
		expect(pressCall?.args).toEqual([101, 1, "AXPress"]);
		expect(pressCall?.scopedPid).toBe(101);
		expect(pressCall?.cursorIdentity).toBe("writer");

		fake.failPressIds.add(1);
		await notes.click(1);
		const fallbackClick = fake.calls.find((c) => c.method === "click");
		expect(fallbackClick?.args[0]).toEqual({ x: 140, y: 65 });
		expect(fallbackClick?.scopedPid).toBe(101);

		await notes.doubleClick({ x: 10, y: 20 });
		expect(fake.calls.at(-1)?.method).toBe("doubleClick");

		await notes.rightClick({ role: "textfield", label: "Title" });
		expect(fake.calls.at(-1)?.method).toBe("rightClick");

		fake.currentKeyByPid.set(101, "k2-newer");
		await expect(notes.click(1)).rejects.toThrow(/Stale observationKey k1/);
	});

	it("maps hover and pinch in the bound window without pressing, clicking or using global input", async () => {
		const fake = new FakeComputer(SAMPLE_APPS);
		fake.setStates(101, [makeAppState(101, BASE_ELEMENTS)]);
		const notes = await createOpenCUA({ computer: fake }).app(101, { windowId: 1010, cursorLabel: "zoom" });
		fake.getScreenshotViewport = async () => {
			expect(currentInputScope()?.target).toEqual({ pid: 101, windowId: 1010 });
			return {
				windowBounds: { x: -500, y: 20, width: 500, height: 350 },
				screenshotWidth: 1000,
				screenshotHeight: 700,
			};
		};
		fake.calls.length = 0;
		await notes.hover({ label: "Save" });
		await notes.pinch(1.5, { target: 2, duration: 0, modifiers: ["shift"] });
		await notes.pinch(0.5);
		const batch = await notes.run([
			{ kind: "hover", target: { x: 20, y: 40 }, expect: { exists: { label: "Save" } } },
			{ kind: "pinch", scale: 10, options: { target: { x: 40, y: 60 }, duration: 30_000 } },
		]);
		expect(batch.ok).toBe(true);
		expect(fake.calls.map((c) => c.method)).toEqual([
			"getAppState",
			"move",
			"pinch",
			"pinch",
			"move",
			"getAppState",
			"pinch",
		]);
		const inputs = fake.calls.filter((c) => c.method !== "getAppState");
		for (const call of inputs) {
			expect(call).toMatchObject({ scopedPid: 101, scopedWindowId: 1010, cursorIdentity: "zoom" });
		}
		expect(inputs.map((c) => c.args[0])).toEqual([
			{ x: -430, y: 53 },
			{ scale: 1.5, position: { x: -375, y: 87 }, duration: 0, modifiers: ["shift"] },
			{ scale: 0.5 },
			{ x: -490, y: 40 },
			{ scale: 10, position: { x: -480, y: 50 }, duration: 30_000 },
		]);
	});

	it("maps a whole drag in one window viewport and refreshes it for the next stroke", async () => {
		const fake = new FakeComputer(SAMPLE_APPS);
		const notes = await createOpenCUA({ computer: fake }).app(101, { windowId: 1010 });
		let origin = -500;
		fake.getScreenshotViewport = async () => {
			expect(currentInputScope()?.target).toEqual({ pid: 101, windowId: 1010 });
			const x = origin;
			origin += 100;
			return { windowBounds: { x, y: 20, width: 500, height: 350 }, screenshotWidth: 1000, screenshotHeight: 700 };
		};
		for (const x of [-500, -400]) {
			await notes.drag({ x: 10, y: 20 }, { x: 90, y: 80 }, { waypoints: [{ x: 40, y: 60 }] });
			expect(fake.calls.at(-1)).toMatchObject({
				method: "drag",
				scopedWindowId: 1010,
				args: [{ from: { x: x + 5, y: 30 }, waypoints: [{ x: x + 20, y: 50 }], to: { x: x + 45, y: 60 } }],
			});
		}
	});

	it("uses fresh drag geometry after another session reads a different window of the same PID", async () => {
		const fake = new FakeComputer(SAMPLE_APPS);
		const client = createOpenCUA({ computer: fake });
		const first = await client.app(101, { windowId: 1010 });
		const second = await client.app(101, { windowId: 1011 });
		const left = {
			...makeAppState(101, [], "left"),
			windowBounds: { x: -500, y: 20, width: 500, height: 350 },
		};
		const right = {
			...makeAppState(101, [], "right"),
			windowId: 1011,
			windowBounds: { x: 800, y: 100, width: 1000, height: 700 },
		};
		const moved = {
			...left,
			observationKey: "moved",
			screenshotWidth: 500,
			screenshotHeight: 350,
			windowBounds: { ...left.windowBounds, x: -400, y: 50 },
		};
		fake.setStates(101, [left, right, moved, right]);
		let reads = 0;
		fake.getScreenshotViewport = async () => {
			reads++;
			return [left, right, moved].find((state) => state.observationKey === fake.currentKeyByPid.get(101));
		};
		const stroke = async () => {
			await first.observe();
			await second.observe();
			const waypoints = [
				{ x: 40, y: 60 },
				{ x: 70, y: 30 },
			];
			await first.drag({ x: 10, y: 20 }, { x: 90, y: 80 }, { waypoints });
		};

		await stroke();
		await stroke();
		const drags = fake.calls.filter((call) => call.method === "drag");
		expect(drags.map((call) => call.scopedWindowId)).toEqual([1010, 1010]);
		expect(drags.map((call) => call.args[0])).toEqual([
			{
				from: { x: -495, y: 30 },
				waypoints: [
					{ x: -480, y: 50 },
					{ x: -465, y: 35 },
				],
				to: { x: -455, y: 60 },
			},
			{
				from: { x: -390, y: 70 },
				waypoints: [
					{ x: -360, y: 110 },
					{ x: -330, y: 80 },
				],
				to: { x: -310, y: 130 },
			},
		]);
		expect(reads).toBe(0);
	});

	it("refuses either stale drag endpoint and cancelled strokes with observed geometry", async () => {
		const fake = new FakeComputer(SAMPLE_APPS);
		fake.setStates(101, [
			{ ...makeAppState(101, BASE_ELEMENTS), windowBounds: { x: 10, y: 20, width: 500, height: 350 } },
		]);
		const notes = await createOpenCUA({ computer: fake }).app(101);
		await notes.observe();
		const point = { x: 30, y: 40 };
		await runInInputScope({ interruption: () => "cancelled" }, async () => {
			await expect(notes.drag(1, 3)).rejects.toThrow(InputInterrupted);
		});
		fake.currentKeyByPid.set(101, "new");
		await expect(notes.drag(1, point)).rejects.toThrow(/Stale observationKey/);
		await expect(notes.drag(point, 3)).rejects.toThrow(/Stale observationKey/);
		expect(fake.calls.filter((call) => call.method === "drag")).toEqual([]);
	});

	it("cannot replace a pinned observation with another document or accept a substituted window", async () => {
		const fake = new FakeComputer(SAMPLE_APPS);
		const other = { ...makeAppState(101, BASE_ELEMENTS), windowId: 90 };
		fake.setStates(101, [other]);
		const notes = await createOpenCUA({ computer: fake }).app(101, { windowId: 1010 });
		await expect(notes.observe({ windowId: 90 })).rejects.toMatchObject({ code: "INVALID_TARGET" });
		expect(fake.calls.some((c) => c.method === "getAppState")).toBe(false);
		await expect(notes.observe()).rejects.toThrow(/window/i);
		expect(notes.state).toBeUndefined();
	});

	it("uses a per-read window for the action and the next expectation, not the focused document", async () => {
		const fake = new FakeComputer(SAMPLE_APPS);
		const document = { ...makeAppState(101, BASE_ELEMENTS), windowId: 90 };
		fake.setStates(101, [document]);
		const notes = await createOpenCUA({ computer: fake }).app(101);
		const result = await notes.run([
			{ kind: "observe", options: { windowId: 90 } },
			{ kind: "pinch", scale: 1.2, expect: { exists: { label: "Save" } } },
		]);
		expect(result.ok).toBe(true);
		expect(fake.calls.find((c) => c.method === "pinch")?.scopedWindowId).toBe(90);
		const reads = fake.calls.filter((c) => c.method === "getAppState");
		expect(reads).toHaveLength(2);
		expect(reads[1]?.args[1]).toMatchObject({ windowId: 90 });
		await notes.waitFor({ label: "Save" }, { timeoutMs: 500 });
		expect(fake.calls.at(-1)?.args[1]).toMatchObject({ windowId: 90 });
	});

	it("rejects unobserved IDs, stale elements and invalid gestures before sending input", async () => {
		const fake = new FakeComputer(SAMPLE_APPS);
		fake.setStates(101, [makeAppState(101, BASE_ELEMENTS)]);
		const notes = await createOpenCUA({ computer: fake }).app(101);
		await expect(notes.hover(1)).rejects.toMatchObject({ code: "OBSERVATION_REQUIRED" });
		await expect(notes.pinch(2, { target: 1 })).rejects.toMatchObject({ code: "OBSERVATION_REQUIRED" });
		await notes.observe();
		fake.calls.length = 0;
		for (const scale of [0, -1, 10.01, Number.NaN, Number.POSITIVE_INFINITY]) {
			await expect(notes.pinch(scale)).rejects.toMatchObject({ code: "INVALID_TARGET" });
		}
		for (const duration of [-1, 30_001, Number.NaN, Number.POSITIVE_INFINITY]) {
			await expect(notes.pinch(2, { duration })).rejects.toMatchObject({ code: "INVALID_TARGET" });
		}
		for (const target of [
			{ x: Number.NaN, y: 1 },
			{ x: 2, y: Number.POSITIVE_INFINITY },
			{ x: -1, y: 1 },
			{ x: 0, y: 700 },
		]) {
			await expect(notes.hover(target)).rejects.toMatchObject({ code: "INVALID_TARGET" });
			await expect(notes.pinch(2, { target })).rejects.toMatchObject({ code: "INVALID_TARGET" });
		}
		fake.currentKeyByPid.set(101, "new");
		await expect(notes.hover(1)).rejects.toThrow(/Stale observationKey/);
		await expect(notes.pinch(2, { target: { label: "Save" } })).rejects.toThrow(/Stale observationKey/);
		const batch = await notes.run([
			{ kind: "pinch", scale: 0 },
			{ kind: "hover", target: { x: 5, y: 6 } },
		]);
		expect(batch.ok).toBe(false);
		expect(batch.steps).toHaveLength(1);
		expect(batch.steps[0]?.error).toMatch(/scale/);
		expect(fake.calls).toEqual([]);
	});

	it("preserves cancellation through viewport lookup and propagates driver failure without fallback", async () => {
		const fake = new FakeComputer(SAMPLE_APPS);
		const notes = await createOpenCUA({ computer: fake }).app(101, { windowId: 1010 });
		let cancelled = false;
		const interruption = () => (cancelled ? "cancelled" : undefined);
		fake.getScreenshotViewport = async () => {
			expect(currentInputScope()?.interruption).toBe(interruption);
			cancelled = true;
			return undefined;
		};
		fake.calls.length = 0;
		await runInInputScope({ interruption }, async () => {
			await expect(notes.hover({ x: 1, y: 2 })).rejects.toThrow(InputInterrupted);
			cancelled = false;
			await expect(notes.pinch(2, { target: { x: 1, y: 2 } })).rejects.toThrow(InputInterrupted);
			cancelled = false;
			await expect(notes.drag({ x: 1, y: 2 }, { x: 3, y: 4 })).rejects.toThrow(InputInterrupted);
		});
		const failure = new Error("driver refused gesture");
		fake.pinch = async () => {
			throw failure;
		};
		await expect(notes.pinch(2)).rejects.toBe(failure);
		expect(fake.calls).toEqual([]);
	});

	it("handles type, setValue with date-picker fallback, press, pressSequence, scroll, drag, selectText, menu", async () => {
		const fake = new FakeComputer(SAMPLE_APPS);
		fake.setStates(101, [makeAppState(101, BASE_ELEMENTS, "k1")]);
		const menuCalls: Array<{ pid: number; path: readonly string[] }> = [];
		const client = createOpenCUA({
			computer: fake,
			host: {
				invokeMenu: async (pid, path) => {
					menuCalls.push({ pid, path });
					return { resolvedPath: [...path], action: "AXPress" };
				},
			},
		});
		const notes = await client.app("Notes");
		await notes.observe();

		await notes.type("Hello");
		expect(fake.calls.at(-1)?.method).toBe("typeIntoFocused");

		fake.typeIntoFocusedReturns = false;
		await notes.type("Fallback");
		expect(fake.calls.at(-1)?.method).toBe("type");

		const sv1 = await notes.setValue({ role: "textfield", label: "Title" }, "New Title");
		expect(sv1.typed).toBe(false);

		fake.valueKeysByPid.set(101, "2026-12-10");
		const sv2 = await notes.setValue(2, "2026-12-10");
		expect(sv2.typed).toBe(true);
		expect(fake.calls.at(-1)?.method).toBe("type");
		expect(fake.calls.at(-1)?.args[0]).toBe("2026-12-10");

		await notes.press("cmd+s");
		expect(fake.calls.at(-1)?.method).toBe("key");
		expect(fake.calls.at(-1)?.args).toEqual(["s", { modifiers: ["command"] }]);

		await notes.pressSequence([{ key: "a" }, { key: "b" }]);
		expect(fake.calls.filter((c) => c.method === "key").length).toBe(3);

		await notes.scroll({ direction: "down", amount: 3, position: { x: 50, y: 50 } });
		expect(fake.calls.at(-1)?.method).toBe("scroll");

		await notes.drag({ label: "Save" }, { label: "Cancel" });
		expect(fake.calls.at(-1)?.method).toBe("drag");
		expect(fake.calls.at(-1)?.args[0]).toEqual({ from: { x: 140, y: 65 }, to: { x: 240, y: 65 } });

		const sel = await notes.selectText(2, { selection: "text", text: "Draft" });
		expect(sel?.verified).toBe(true);

		const menuRes = await notes.menu(["File", "New Note"]);
		expect(menuRes.resolvedPath).toEqual(["File", "New Note"]);
		expect(menuCalls).toEqual([{ pid: 101, path: ["File", "New Note"] }]);

		await expect(notes.menu([])).rejects.toThrow(SdkError);
	});

	it("honors Windows takeover by default, including with a permissive application switch", async () => {
		const dir = mkdtempSync(join(tmpdir(), "opencua-sdk-stop-"));
		const original = process.env["OPENCUA_STATE_DIR"];
		try {
			const stop = new StopSwitch(dir);
			const fake = new FakeComputer(SAMPLE_APPS);
			const clients = [undefined, { status: () => ({ stopped: false }) as const }].map((extra) => {
				process.env["OPENCUA_STATE_DIR"] = dir;
				try {
					return createOpenCUA({ platform: "win32", computer: fake, ...(extra && { stopSwitch: extra }) });
				} finally {
					if (original === undefined) Reflect.deleteProperty(process.env, "OPENCUA_STATE_DIR");
					else process.env["OPENCUA_STATE_DIR"] = original;
				}
			});
			stop.stop("fixture takeover", "cli");
			for (const client of clients) {
				expect(client.isStopped()).toBe(true);
				expect(await client.apps()).toHaveLength(2);
				const session = await client.app(101);
				await expect(session.type("blocked")).rejects.toMatchObject({ code: "USER_STOPPED" });
			}
			stop.resume();
			for (const client of clients) expect(client.isStopped()).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("enforces StopSwitch on mutating actions while allowing reads", async () => {
		const fake = new FakeComputer(SAMPLE_APPS);
		fake.setStates(101, [makeAppState(101, BASE_ELEMENTS, "k1")]);
		let stopped = true;
		const client = createOpenCUA({
			computer: fake,
			stopSwitch: {
				status: (): StopStatus =>
					stopped
						? {
								stopped: true,
								stoppedAt: "2026-12-10T00:00:00.000Z",
								reason: "user pressed stop chord",
								source: "cli",
							}
						: { stopped: false },
			},
			host: {
				readClipboard: async () => ({ text: "clip", types: ["public.utf8-plain-text"], fileUrls: [], paths: [] }),
				writeClipboard: async () => ({
					overwritten: true,
					writtenType: "text",
					types: ["public.utf8-plain-text"],
				}),
			},
		});

		expect(client.isStopped()).toBe(true);
		expect(await client.apps()).toHaveLength(2);
		expect((await client.clipboard.read()).text).toBe("clip");

		const notes = await client.app("Notes");
		const obs = await notes.observe();
		expect(obs.find({ label: "Save" })?.element.id).toBe(1);

		const assertStopped = async (fn: () => Promise<unknown>) => {
			try {
				await fn();
				throw new Error("Expected USER_STOPPED");
			} catch (err) {
				expect(err).toBeInstanceOf(SdkError);
				expect((err as SdkError).code).toBe("USER_STOPPED");
			}
		};

		await assertStopped(() => notes.click(1));
		await assertStopped(() => notes.type("x"));
		await assertStopped(() => notes.setValue(2, "x"));
		await assertStopped(() => notes.press("return"));
		await assertStopped(() => notes.scroll({ direction: "down", amount: 1 }));
		await assertStopped(() => notes.hover(1));
		await assertStopped(() => notes.pinch(1.5));
		await assertStopped(() => notes.drag({ x: 1, y: 1 }, { x: 2, y: 2 }));
		await assertStopped(() => notes.selectText(2, { selection: "text", text: "Draft" }));
		await assertStopped(() => notes.menu(["File", "New"]));
		await assertStopped(() => client.openApp("Notes"));
		await assertStopped(() => client.clipboard.write({ type: "text", text: "x" }));

		stopped = false;
		expect(client.isStopped()).toBe(false);
		await notes.click(1);
		expect(fake.calls.at(-1)?.method).toBe("performAction");
	});

	it("supports waitFor (immediate, reactive, timeout, abort) and run() batches with expectations", async () => {
		const fake = new FakeComputer(SAMPLE_APPS);
		const toastEl: AXTreeElement = {
			id: 9,
			role: "AXStaticText",
			label: "Saved!",
			value: null,
			frame: { x: 10, y: 10, width: 80, height: 20 },
			actions: [],
			children: [],
		};
		fake.setStates(101, [
			makeAppState(101, BASE_ELEMENTS, "k1"),
			makeAppState(101, [...BASE_ELEMENTS, toastEl], "k2"),
		]);
		const client = createOpenCUA({ computer: fake });
		const notes = await client.app("Notes");

		const waited = await notes.waitFor({ label: "Saved!" }, { timeoutMs: 500, intervalMs: 5 });
		expect(waited.element.id).toBe(9);

		await expect(notes.waitFor({ label: "NeverAppears" }, { timeoutMs: 15, intervalMs: 5 })).rejects.toMatchObject({
			code: "WAIT_TIMEOUT",
		});

		const ac = new AbortController();
		ac.abort("cancelled");
		await expect(notes.waitFor({ label: "Saved!" }, { signal: ac.signal })).rejects.toMatchObject({
			code: "ABORTED",
		});

		const batch = await notes.run([
			{ kind: "observe", expect: { exists: { label: "Save" } } },
			{ kind: "click", target: { label: "Save" }, expect: { absent: { label: "ErrorBanner" } } },
			{
				kind: "press",
				chord: "cmd+s",
				expect: { predicate: (o) => o.byId(9)?.label === "Saved!", description: "toast visible" },
			},
		]);
		expect(batch.ok).toBe(true);
		expect(batch.steps).toHaveLength(3);
		expect(batch.steps.every((s) => s.ok)).toBe(true);

		const failBatch = await notes.run(
			[
				{ kind: "click", target: { label: "NoSuchButton" } },
				{ kind: "press", chord: "return" },
			],
			{ stopOnError: true },
		);
		expect(failBatch.ok).toBe(false);
		expect(failBatch.steps).toHaveLength(1);
		expect(failBatch.steps[0]?.ok).toBe(false);
	});

	it("does not infer absence from partial, unavailable or menu-only trees", async () => {
		const fake = new FakeComputer(SAMPLE_APPS);
		const notes = await createOpenCUA({ computer: fake }).app(101);
		const absent = { absent: { label: "ErrorBanner" } };
		const incomplete: Partial<AppState>[] = [
			{ elementsTruncated: true },
			{ treeOmitted: true },
			{ treeSkipped: true },
			{ axAvailable: false },
			{ readTimedOut: true },
			{ windowless: true },
			{ windowContentUnavailable: true },
			{ unboundWindow: { windowId: 1010, title: "Personal" } },
			{ appOnly: true },
		];
		for (const flags of incomplete) {
			fake.setStates(101, [{ ...makeAppState(101, []), ...flags }]);
			const result = await notes.run([{ kind: "observe", expect: absent }], { observeForExpect: false });
			expect(result.ok).toBe(false);
			expect(result.steps[0]?.error).toMatch(/cannot verify absence.*ErrorBanner/i);
		}
		const partial = { ...makeAppState(101, BASE_ELEMENTS), elementsTruncated: true };
		const full = { ...makeAppState(101, BASE_ELEMENTS), windowOffscreen: "hidden" as const };
		fake.setStates(101, [full, partial, full]);
		const result = await notes.run(
			[
				{ kind: "observe", expect: absent },
				{ kind: "observe", expect: absent },
			],
			{ stopOnError: false },
		);
		expect(result.steps.map((step) => step.ok)).toEqual([false, true]);
		fake.setStates(101, [partial]);
		const present = await notes.run([
			{ kind: "observe", expect: { exists: { label: "Save" } } },
			{ kind: "observe", expect: { absent: { label: "Save" } } },
		]);
		expect(present.steps[0]?.ok).toBe(true);
		expect(present.steps[1]?.error).toMatch(/Expected element to be absent/);
	});

	it("resolves a parallel group from one inventory and picks up relaunched apps in the next group", async () => {
		let generation = 0;
		const fake = new FakeComputer(SAMPLE_APPS);
		fake.listAppIdentities = async () => {
			const offset = generation++ * 1000;
			return SAMPLE_APPS.map((app) => ({ ...app, pid: app.pid + offset }));
		};
		const client = createOpenCUA({ computer: fake });
		const run = async () => {
			const result = await client.parallel([
				{ id: "first", app: "Notes", run: async (session) => session.pid },
				{ id: "second", app: "Safari", run: async (session) => session.pid },
			]);
			return result.lanes.map((lane) => lane.value);
		};
		expect(await run()).toEqual([101, 202]);
		expect(await run()).toEqual([1101, 1202]);
	});

	it("runs concurrent multi-app lanes via parallel() with isolated cursor identities and overlap", async () => {
		const fake = new FakeComputer(SAMPLE_APPS);
		fake.setStates(101, [makeAppState(101, BASE_ELEMENTS, "n1")]);
		fake.setStates(202, [makeAppState(202, BASE_ELEMENTS, "s1")]);
		const client = createOpenCUA({ computer: fake });

		const seenCursors = new Map<string, string | undefined>();
		const res = await client.parallel([
			{
				id: "notes-lane",
				app: "Notes",
				hand: "left",
				cursorLabel: "agent-alpha",
				run: async (session) => {
					await session.observe();
					await new Promise((r) => setTimeout(r, 25));
					seenCursors.set("notes-lane", currentCursorIdentity());
					return session.pid;
				},
			},
			{
				id: "safari-lane",
				app: "Safari",
				hand: "right",
				cursorLabel: "agent-beta",
				run: async (session) => {
					await session.observe();
					await new Promise((r) => setTimeout(r, 25));
					seenCursors.set("safari-lane", currentCursorIdentity());
					return session.pid;
				},
			},
		]);

		expect(res.ok).toBe(true);
		expect(res.aborted).toBe(false);
		expect(res.overlapMs).toBeGreaterThan(0);
		expect(res.lanes).toHaveLength(2);
		expect(res.lanes[0]?.value).toBe(101);
		expect(res.lanes[1]?.value).toBe(202);
		expect(seenCursors.get("notes-lane")).toBe("agent-alpha");
		expect(seenCursors.get("safari-lane")).toBe("agent-beta");
	});

	it("preserves windowId in input scope, does not swallow stale click errors, rejects zero-frame rightClick, resolves drag sequentially with waypoints, and reports notStarted lanes on abort", async () => {
		const fake = new FakeComputer(SAMPLE_APPS);
		const zeroFrameBtn: AXTreeElement = {
			id: 7,
			role: "AXButton",
			label: "Hidden",
			value: null,
			frame: { x: 0, y: 0, width: 0, height: 0 },
			actions: ["AXPress"],
			children: [],
		};
		fake.setStates(101, [makeAppState(101, [...BASE_ELEMENTS, zeroFrameBtn], "k1")]);
		const client = createOpenCUA({ computer: fake });
		const notes = await client.app("Notes", { windowId: 1010 });

		// Drag on a fresh session with two queries observes only once (no race) and passes waypoints.
		await notes.drag({ label: "Save" }, { label: "Cancel" }, { waypoints: [{ x: 180, y: 65 }] });
		expect(fake.calls.filter((c) => c.method === "getAppState")).toHaveLength(1);
		const dragCall = fake.calls.find((c) => c.method === "drag");
		expect(dragCall?.scopedWindowId).toBe(1010);
		expect(dragCall?.args[0]).toEqual({
			from: { x: 140, y: 65 },
			to: { x: 240, y: 65 },
			waypoints: [{ x: 180, y: 65 }],
		});

		// Zero-frame element rejects rightClick/doubleClick instead of silently running AXPress.
		await expect(notes.rightClick(7)).rejects.toMatchObject({ code: "INVALID_TARGET" });
		await expect(notes.doubleClick(7)).rejects.toMatchObject({ code: "INVALID_TARGET" });

		// Stale / ToolFailure from performAction is rethrown rather than falling back to coordinate click.
		const origPerform = fake.performAction.bind(fake);
		fake.performAction = async () => {
			throw new ToolFailure("Stale element identity", {
				code: "STALE_ELEMENT",
				delivery: "not_sent",
				retry: "safe",
				hint: "Re-observe before retrying",
			});
		};
		await expect(notes.click(1)).rejects.toThrow(ToolFailure);
		fake.performAction = origPerform;

		// Pre-aborted parallel() still reports every notStarted lane ID.
		const ac = new AbortController();
		ac.abort("stop now");
		const aborted = await client.parallel(
			[
				{ id: "lane-a", app: "Notes", run: async () => 1 },
				{ id: "lane-b", app: "Safari", run: async () => 2 },
			],
			{ signal: ac.signal },
		);
		expect(aborted.ok).toBe(false);
		expect(aborted.aborted).toBe(true);
		expect(aborted.lanes.map((l) => l.id)).toEqual(["lane-a", "lane-b"]);
		expect(aborted.lanes.every((l) => l.aborted && !l.ok)).toBe(true);
	});
});

describe("OpenCUA Windows platform dispatch #given platform win32 #when SDK runs #then it matches macOS parity without loading macOS FFI", () => {
	it("drives apps, sessions, observations, menus, clipboard, windows, and permissions via @opencua/core/windows", async () => {
		let clip = "win-init";
		const winDriver: import("@opencua/core/windows").WindowsDriver = {
			async listApps() {
				return [
					{
						name: "Notepad",
						bundleId: "notepad",
						pid: 8801,
						isRunning: true,
						isFrontmost: true,
						path: "C:\\Windows\\System32\\notepad.exe",
					},
				];
			},
			async listWindows() {
				return [
					{
						id: 5001,
						title: "Notes.txt - Notepad",
						bundleId: "notepad",
						processId: 8801,
						bounds: { x: 40, y: 40, width: 900, height: 700 },
					},
				];
			},
			async activeWindow() {
				return null;
			},
			async activateWindow() {},
			async getScreenSize() {
				return { width: 1920, height: 1080 };
			},
			async getCursorPosition() {
				return { x: 100, y: 100 };
			},
			async screenshot() {
				return { data: Buffer.from("win-png"), mimeType: "image/png", width: 900, height: 700 };
			},
			async getAppState(pid) {
				return {
					appName: "Notepad",
					bundleId: "notepad",
					pid,
					windowId: 5001,
					windowTitle: "Notes.txt - Notepad",
					windowBounds: { x: 40, y: 40, width: 900, height: 700 },
					elements: [
						{
							id: 1,
							role: "button",
							label: "Save",
							value: null,
							frame: { x: 80, y: 80, width: 80, height: 30 },
							actions: ["AXPress"],
							children: [],
						},
					],
				};
			},
			async move() {},
			async click() {},
			async type() {},
			async key() {},
			async scroll() {},
			async drag() {},
			async setValue() {},
			async selectText() {
				return { verified: true };
			},
			async performAction() {},
			async pressAtPosition() {
				return true;
			},
			async elementFrame() {
				return { x: 80, y: 80, width: 80, height: 30 };
			},
			async elementHitAt() {
				return { hit: "target" };
			},
			async scrollElementIntoView() {
				return { x: 80, y: 80, width: 80, height: 30 };
			},
			async typeIntoFocused() {
				return true;
			},
			async readClipboard() {
				return { types: ["text/plain"], text: clip, fileUrls: [], paths: [] };
			},
			async writeClipboard(input) {
				if (input.type === "text") clip = input.text;
				return { overwritten: true, writtenType: input.type, types: ["text/plain"] };
			},
			async openApplication() {},
			async invokeMenu(_pid, path) {
				return { resolvedPath: [...path], action: "AXPress" };
			},
			async close() {},
		};

		const client = createOpenCUA({
			platform: "win32",
			delivery: "background",
			windowsHostOptions: { driver: winDriver },
		});

		try {
			expect(await client.permissions()).toEqual({
				accessibility: "authorized",
				screen: "authorized",
				appleEvents: "authorized",
			});
			expect((await client.windows())[0]?.title).toBe("Notes.txt - Notepad");
			expect((await client.apps())[0]?.name).toBe("Notepad");
			expect((await client.openApp("notepad.exe")).pid).toBe(8801);

			const notepad = await client.app("notepad.exe");
			const obs = await notepad.observe();
			expect(obs.find({ role: "button", label: "Save" })?.element.id).toBe(1);
			await expect(notepad.pinch(2)).rejects.toMatchObject({ code: "PLATFORM_UNSUPPORTED" });
			await notepad.click(1);
			await notepad.type("hello windows");
			await notepad.press("ctrl+s");
			expect(await notepad.menu(["File", "Save"])).toEqual({
				resolvedPath: ["File", "Save"],
				action: "AXPress",
			});

			await client.clipboard.write({ type: "text", text: "from-sdk-win" });
			expect((await client.clipboard.read()).text).toBe("from-sdk-win");
		} finally {
			await client.close();
		}
	});

	it("rejects unsupported platforms with SdkError PLATFORM_UNSUPPORTED", async () => {
		const linuxClient = createOpenCUA({ platform: "linux" });
		await expect(linuxClient.apps()).rejects.toMatchObject({ code: "PLATFORM_UNSUPPORTED" });
		await expect(linuxClient.permissions()).rejects.toMatchObject({ code: "PLATFORM_UNSUPPORTED" });
		await expect(linuxClient.windows()).rejects.toMatchObject({ code: "PLATFORM_UNSUPPORTED" });
		await expect(linuxClient.clipboard.read()).rejects.toMatchObject({ code: "PLATFORM_UNSUPPORTED" });
		await expect(linuxClient.clipboard.write({ type: "text", text: "x" })).rejects.toMatchObject({
			code: "PLATFORM_UNSUPPORTED",
		});
		await expect(linuxClient.openApp("gedit")).rejects.toMatchObject({ code: "PLATFORM_UNSUPPORTED" });
		await linuxClient.close();
	});
});

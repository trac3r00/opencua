import { randomUUID } from "node:crypto";
import { win32 } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import type { AppInfo, AppState } from "../../accessibility/types.js";
import { findMatchingApp } from "../../computer/actions.js";
import { currentCursorIdentity } from "../../computer/cursor-scope.js";
import type {
	GuardedComputerInterface,
	InputObservation,
	PreflightOptions,
	PreflightResult,
} from "../../computer/guarded-interface.js";
import { assertInputMayContinue, currentInputScope, runInInputScope } from "../../computer/input-scope.js";
import type { ElementHit, ScreenshotResult } from "../../computer/interface.js";
import type { ScreenshotViewport } from "../../computer/viewport.js";
import type { PermissionInterface, PermissionKind, PermissionStatus } from "../../permission/interface.js";
import type {
	AppStateOptions,
	ComputerCapabilities,
	DragOptions,
	InputDelivery,
	KeyOptions,
	Point,
	PointerOptions,
	Rect,
	ScreenshotOptions,
	ScrollOptions,
	SelectTextOptions,
} from "../../types/index.js";
import type { WindowInfo, WindowInterface } from "../../window/interface.js";
import { displayOverlaps } from "../display-placement.js";
import type { ClipboardReadResult, ClipboardWriteInput, ClipboardWriteResult } from "../macos-ffi/pasteboard.js";
import type { InvokeMenuOptions, InvokeMenuResult } from "../macos-menu.js";
import type { AppLister, OpenApplicationOptions, OpenApplicationResult } from "../macos-open-app.js";
import { WindowsCursorOverlay, type WindowsCursorOverlayOptions } from "./windows-cursor-overlay.js";
import {
	PowerShellWindowsDriver,
	type PowerShellWorkerOptions,
	type WindowsDisplayInfo,
	type WindowsDriver,
	type WindowsLaunch,
	type WindowsWindowInfo,
} from "./windows-driver.js";
import { parseWindowsKeyChord } from "./windows-keycodes.js";
import type { WindowsTextRead } from "./windows-ocr.js";

export interface WindowsHostComputerOptions {
	readonly delivery?: InputDelivery;
	readonly driver?: WindowsDriver;
	readonly workerOptions?: PowerShellWorkerOptions;
	readonly cursorOverlay?: WindowsCursorOverlay;
	readonly cursorOverlayOptions?: WindowsCursorOverlayOptions;
}

const DEFAULT_OPEN_TIMEOUT_MS = 10_000;
const DEFAULT_OPEN_POLL_MS = 200;

interface WindowObservation {
	readonly key: string;
	readonly displays: readonly AppState["display"][];
	readonly menuOnly: boolean;
	readonly input: InputObservation;
	readonly frames: Map<number, Rect>;
	readonly viewport?: ScreenshotViewport;
}

export class WindowsHostComputer implements GuardedComputerInterface {
	readonly capabilities: ComputerCapabilities = {
		supportsAccessibility: true,
		supportsScreenshot: true,
		supportsInput: true,
		supportsClipboard: true,
	};
	readonly delivery: InputDelivery;

	private readonly driver: WindowsDriver;
	private readonly ownsDriver: boolean;
	private readonly overlay: WindowsCursorOverlay;
	private readonly ownsOverlay: boolean;
	private defaultTargetPid: number | undefined;
	private generation = 0;
	private readonly observations = new Map<string, WindowObservation>();
	private readonly latestWindow = new Map<number, number>();

	constructor(options: WindowsHostComputerOptions = {}) {
		this.delivery = options.delivery ?? "background";
		if (options.driver !== undefined) {
			this.driver = options.driver;
			this.ownsDriver = false;
		} else {
			this.driver = new PowerShellWindowsDriver(options.workerOptions);
			this.ownsDriver = true;
		}
		if (options.cursorOverlay !== undefined) {
			this.overlay = options.cursorOverlay;
			this.ownsOverlay = false;
		} else {
			this.overlay = new WindowsCursorOverlay({
				...(options.driver !== undefined ? { enabled: false } : {}),
				...options.cursorOverlayOptions,
			});
			this.ownsOverlay = true;
		}
	}

	setTarget(pid?: number): void {
		this.defaultTargetPid = pid;
	}

	private activePid(): number | undefined {
		return currentInputScope()?.target?.pid ?? this.defaultTargetPid;
	}

	private conflictsWithScope(pid: number, requested?: number): boolean {
		const target = currentInputScope()?.target;
		if (!target) return false;
		if (target.pid !== pid) return true;
		return requested !== undefined && target.windowId !== undefined && target.windowId !== requested;
	}

	private scopedWindow(pid: number, requested?: number): number | undefined {
		if (this.conflictsWithScope(pid, requested)) {
			throw new Error(`Window target for pid ${pid} conflicts with the input scope`);
		}
		return requested ?? currentInputScope()?.target?.windowId;
	}

	private async requireWindow(pid: number, windowId: number): Promise<void> {
		const windows = await this.driver.listWindows();
		if (!windows.some((window) => window.id === windowId && window.processId === pid)) {
			throw new Error(`Window ${windowId} is missing or does not belong to pid ${pid}`);
		}
	}

	private observation(pid: number, windowId?: number): WindowObservation | undefined {
		const id = this.scopedWindow(pid, windowId) ?? this.latestWindow.get(pid);
		return this.observations.get(`${pid}:${id}`);
	}

	// PID-only SDK calls must use the HWND whose element IDs and coordinates they just observed.
	private async withWindow<T>(pid: number | undefined, action: () => Promise<T>, menu = false): Promise<T> {
		if (pid === undefined) return action();
		const scope = currentInputScope();
		const windowId = this.scopedWindow(pid) ?? this.latestWindow.get(pid);
		if (windowId === 0) throw new Error(`No observed window for pid ${pid}`);
		if (windowId === undefined) return action();
		const observation = this.observations.get(`${pid}:${windowId}`);
		if (observation?.menuOnly && !menu) throw new Error("Menu observation only; observe the window before input");
		if (!observation) {
			await this.requireWindow(pid, windowId);
		}
		if (scope?.target?.windowId === windowId) return action();
		return runInInputScope({ ...scope, target: { pid, windowId } }, action);
	}

	// SDK coordinate calls do not pass through MCP's token preflight. Check once per gesture,
	// not once per waypoint, before drawing the cursor or sending any pointer input.
	private withPointerWindow<T>(pid: number | undefined, action: () => Promise<T>): Promise<T> {
		return this.withWindow(pid, async () => {
			const observed = pid === undefined ? undefined : this.observation(pid);
			if (observed?.viewport && this.driver.listDisplays) {
				// Owned WebView pixels and input share a private viewport, not the desktop coordinate path.
				const { pid: owner, windowId } = observed.input;
				if (this.driver.surfaces?.inputFor(owner, windowId)) return action();
				const check = await this.preflightInput(observed.input);
				if (!check.ok) throw new Error(`Stale Windows coordinates: ${check.reason}; observe again`);
			}
			return action();
		});
	}

	async invokeMenu(pid: number, path: readonly string[], options?: InvokeMenuOptions): Promise<InvokeMenuResult> {
		return this.withWindow(
			pid,
			() =>
				this.driver.invokeMenu(
					pid,
					path,
					this.observation(pid)?.menuOnly ? { ...options, menuOnly: true } : options,
				),
			true,
		);
	}

	async recognizeWindowText(pid: number, options?: { readonly region?: Rect }): Promise<WindowsTextRead> {
		const observed = this.observation(pid);
		if (!observed?.input.windowId || observed.menuOnly) return { unavailable: "no-window" };
		const bounds = observed.input.windowBounds;
		const region = options?.region ?? bounds;
		if (
			!this.driver.recognizeWindowText ||
			![region.x, region.y, region.width, region.height].every(Number.isSafeInteger) ||
			region.width <= 0 ||
			region.height <= 0 ||
			region.x < bounds.x ||
			region.y < bounds.y ||
			region.x + region.width > bounds.x + bounds.width ||
			region.y + region.height > bounds.y + bounds.height
		)
			return { unavailable: "recognition-failed" };
		const read = this.driver.recognizeWindowText.bind(this.driver);
		const result = await this.withWindow(pid, () => read(pid, region, bounds));
		this.assertObservationCurrent(pid, observed.key, observed.input.windowId);
		return result;
	}

	async screenshot(options?: ScreenshotOptions): Promise<ScreenshotResult> {
		const pid = this.activePid();
		return this.withWindow(pid, () =>
			this.driver.screenshot({ ...options, ...(pid === undefined ? {} : { pid }), ...currentInputScope()?.target }),
		);
	}

	async move(position: Point): Promise<void> {
		const pid = this.activePid();
		await this.withPointerWindow(pid, () => {
			this.showPointerAt(position, false);
			return this.driver.move(position, this.delivery, pid);
		});
	}

	private async clickAt(position: Point, kind: "left" | "right" | "middle" | "double", options?: PointerOptions) {
		const pid = this.activePid();
		await this.withPointerWindow(pid, () => {
			this.showPointerAt(position, true);
			const button = kind === "double" ? "left" : kind;
			return this.driver.click(position, button, kind === "double" ? 2 : 1, this.delivery, pid, options);
		});
	}

	click(position: Point, options?: PointerOptions): Promise<void> {
		return this.clickAt(position, "left", options);
	}

	rightClick(position: Point, options?: PointerOptions): Promise<void> {
		return this.clickAt(position, "right", options);
	}

	middleClick(position: Point, options?: PointerOptions): Promise<void> {
		return this.clickAt(position, "middle", options);
	}

	doubleClick(position: Point, options?: PointerOptions): Promise<void> {
		return this.clickAt(position, "double", options);
	}

	async type(text: string): Promise<void> {
		const pid = this.activePid();
		await this.withWindow(pid, () => this.driver.type(text, this.delivery, pid));
	}

	async key(key: string, options?: KeyOptions): Promise<void> {
		const pid = this.activePid();
		const chord = parseWindowsKeyChord(key, options?.modifiers);
		await this.withWindow(pid, () => this.driver.key(chord, this.delivery, pid, options?.holdMilliseconds));
	}

	async scroll(options: ScrollOptions): Promise<void> {
		const pid = this.activePid();
		await this.withPointerWindow(pid, () => {
			if (options.position) {
				this.showPointerAt(options.position, false);
				return this.driver.scroll(options, this.delivery, pid);
			}
			// The worker resolves the client centre at dispatch, excluding the title bar and menus.
			return this.driver.scroll(options, this.delivery, pid, (point) => {
				if (currentInputScope()?.target?.windowId) this.showPointerAt(point, false, pid);
			});
		});
	}

	async drag(options: DragOptions): Promise<void> {
		const pid = this.activePid();
		await this.withPointerWindow(pid, async () => {
			this.showPointerAt(options.from, true);
			await this.driver.drag(options, this.delivery, pid);
			this.showPointerAt(options.to, false);
		});
	}

	aimPointer(targetPid: number, point: Point): void {
		this.showPointerAt(point, false, targetPid);
	}

	showPointerAt(position: Point, press: boolean, pid = this.activePid()): void {
		const label = currentCursorIdentity() ?? "OpenCUA";
		const windowId = pid === undefined ? undefined : (this.scopedWindow(pid) ?? this.latestWindow.get(pid));
		const target = pid !== undefined && windowId ? { pid, windowId } : undefined;
		void this.overlay.showAt(position, press, label, target);
	}

	async hideCursor(label: string): Promise<void> {
		await this.overlay.hide(label);
	}

	cursorStatus() {
		return this.overlay.status();
	}

	cursorProcessId() {
		return this.overlay.processId?.();
	}

	async listDisplays(): Promise<WindowsDisplayInfo[]> {
		if (this.driver.listDisplays !== undefined) {
			return await this.driver.listDisplays();
		}
		const size = await this.driver.getScreenSize();
		return [
			{
				id: 1,
				isMain: true,
				x: 0,
				y: 0,
				width: size.width,
				height: size.height,
				scaleFactor: size.scaleFactor ?? 1,
			},
		];
	}

	async windowsInRegion(region: Rect): Promise<WindowsWindowInfo[]> {
		const all = await this.driver.listWindows({ includeSpaces: true, includeUntitled: true });
		for (const { bounds, id, processId } of all) {
			if (
				![bounds.x, bounds.y, bounds.width, bounds.height, id, processId].every(Number.isSafeInteger) ||
				id <= 0 ||
				processId <= 0 ||
				bounds.width < 0 ||
				bounds.height < 0
			)
				throw new Error("Window geometry or ownership unavailable");
		}
		return all.filter(
			({ bounds: w }) =>
				w.width > 0 &&
				w.height > 0 &&
				w.x < region.x + region.width &&
				w.x + w.width > region.x &&
				w.y < region.y + region.height &&
				w.y + w.height > region.y,
		);
	}

	/** A display selection is never an app capture. Discard pixels if the monitor or window stack changed. */
	async captureDisplay(
		display: WindowsDisplayInfo | undefined,
		options: ScreenshotOptions,
		assertReadable: (window: WindowsWindowInfo) => void,
	) {
		if (this.activePid() !== undefined) throw new Error("Cannot combine a display with an app target");
		if (process.env["OPENCUA_ALLOWED_BUNDLE_IDS"] !== undefined)
			throw new Error("Display access restricted by app policy");
		const requested = options.region ?? display;
		if (!requested) throw new Error("Specify a display, region or app target");
		const { x, y, width, height } = requested;
		const inventory = await this.listDisplays();
		const screens = display ? inventory.filter((d) => d.id === display.id) : inventory;
		if (display && !isDeepStrictEqual(screens, [display])) return;
		if (
			![x, y, width, height].every(Number.isSafeInteger) ||
			width <= 0 ||
			height <= 0 ||
			x < Math.min(...screens.map((d) => d.x)) ||
			y < Math.min(...screens.map((d) => d.y)) ||
			x + width > Math.max(...screens.map((d) => d.x + d.width)) ||
			y + height > Math.max(...screens.map((d) => d.y + d.height))
		)
			throw new Error("Capture region must be inside the selected display");
		const region = { x, y, width, height };
		const windows = await this.windowsInRegion(region);
		const displayStack = windows.flatMap(({ id, processId, bounds: b }) => [
			id,
			processId,
			b.x,
			b.y,
			b.width,
			b.height,
		]);
		for (const window of windows) assertReadable(window);
		const image = await this.driver.screenshot({ ...options, region, displayStack });
		if (image.width !== width || image.height !== height) return;
		const after = await this.windowsInRegion(region);
		if (!isDeepStrictEqual(inventory, await this.listDisplays()) || !isDeepStrictEqual(windows, after)) return;
		for (const window of after) assertReadable(window);
		return { image, windows };
	}

	async getCursorPosition(): Promise<Point> {
		return await this.driver.getCursorPosition();
	}

	async getScreenSize(): Promise<{ width: number; height: number }> {
		return await this.driver.getScreenSize();
	}

	private async displaysFor(bounds: Rect | undefined) {
		if (bounds && this.driver.listDisplays) {
			const displays = displayOverlaps(bounds, await this.driver.listDisplays()).map(({ display }) => {
				const { id, isMain, x, y, width, height, scaleFactor } = display;
				return { id, x, y, width, height, scaleFactor, ...(isMain === undefined ? {} : { isMain }) };
			});
			// Keep the largest overlap public, but compare the complete footprint independently of enumeration order.
			const primary = displays[0];
			if (primary) return { display: { ...primary }, displays: displays.sort((a, b) => a.id - b.id) };
		}
		// Offscreen windows and old drivers have no confirmed containing display.
		const { width, height, scaleFactor } = await this.driver.getScreenSize();
		const display = { width, height, scaleFactor: scaleFactor ?? 1 };
		return { display, displays: [{ ...display }] };
	}

	async getAppState(targetPid?: number, options?: AppStateOptions): Promise<AppState> {
		const pid = targetPid ?? this.activePid();
		if (pid === undefined) {
			throw new Error("targetPid is required for Windows getAppState");
		}
		const processStart = await this.readProcessStart(pid);
		let windowId = this.scopedWindow(pid, options?.windowId);
		if (options?.appOnly) {
			if (options.subtreeOf !== undefined || options.includeScreenshot || options.includeAccessibilityTree === false)
				throw new Error("Menu-only observations require a menu tree without a screenshot or subtree");
			if (windowId === undefined) {
				const candidates = (await this.driver.listWindows()).filter((window) => window.processId === pid);
				if (candidates.length !== 1 || !candidates[0]) throw new Error("Specify window_id for a Windows menu");
				windowId = candidates[0].id;
			}
		}
		const request = options?.appOnly ? { ...options, includeScreenshot: false, includeMenuBar: true } : options;
		if (windowId !== undefined) {
			await this.requireWindow(pid, windowId);
		}
		const raw =
			windowId === undefined
				? await this.driver.getAppState(pid, request)
				: await runInInputScope({ ...currentInputScope(), target: { pid, windowId } }, () =>
						this.driver.getAppState(pid, { ...request, windowId }),
					);
		if (raw.pid !== pid || (windowId !== undefined && raw.windowId !== windowId)) {
			throw new Error(`Windows driver returned a different window or process for pid ${pid}`);
		}
		if (
			options?.appOnly &&
			(raw.screenshot ||
				!raw.elements.some((el) => el.role === "menu bar") ||
				raw.elements.some((el) => el.role !== "menu bar" && el.role !== "menu item"))
		) {
			throw new Error("The Windows driver did not return an isolated menu tree");
		}
		const { display, displays } = await this.displaysFor(raw.windowBounds);
		if (
			raw.bundleId.toLowerCase() === "opencuasurface" &&
			(!raw.windowId || this.driver.surfaces?.windowId(pid) !== raw.windowId)
		)
			throw new Error("Owned surface closed or replaced during observation");
		if ((await this.readProcessStart(pid)) !== processStart) {
			throw new Error(`Windows process ${pid} was replaced during observation`);
		}
		const observationKey = randomUUID();
		if (!options?.probe) {
			const frames = new Map(raw.elements.map((element) => [element.id, element.frame]));
			const bounds = raw.windowBounds ?? { x: 0, y: 0, width: 0, height: 0 };
			const screenshotWidth = raw.screenshot?.width ?? bounds.width;
			const screenshotHeight = raw.screenshot?.height ?? bounds.height;
			const input: InputObservation = {
				generation: ++this.generation,
				...(processStart === undefined ? {} : { processStart }),
				pid,
				bundleId: raw.bundleId,
				windowId: raw.windowId ?? 0,
				windowBounds: bounds,
				screenshotViewport: { width: screenshotWidth, height: screenshotHeight, bounds },
				observedElementIds: new Set(frames.keys()),
				...(raw.windowId === undefined ? { windowless: true as const } : {}),
			};
			this.latestWindow.set(pid, input.windowId);
			this.observations.set(`${pid}:${input.windowId}`, {
				key: observationKey,
				displays,
				menuOnly: options?.appOnly === true,
				input,
				frames,
				...(raw.windowBounds === undefined
					? {}
					: { viewport: { windowBounds: bounds, screenshotWidth, screenshotHeight } }),
			});
		}
		const state: AppState = {
			app: raw.appName,
			bundleId: raw.bundleId,
			pid: raw.pid,
			frontmost: false,
			axAvailable: options?.includeAccessibilityTree !== false && raw.elements.length > 0,
			elements: raw.elements,
			...(raw.elementsTruncated ? { elementsTruncated: true } : {}),
			screenshotBase64: raw.screenshot?.data.toString("base64") ?? "",
			screenshotWidth: raw.screenshot?.width ?? raw.windowBounds?.width ?? 0,
			screenshotHeight: raw.screenshot?.height ?? raw.windowBounds?.height ?? 0,
			screenshotMimeType: raw.screenshot?.mimeType ?? "image/png",
			display,
			observationKey,
			...(raw.windowId === undefined ? {} : { windowId: raw.windowId }),
			...(options?.appOnly
				? { appOnly: true as const }
				: raw.windowTitle === undefined
					? {}
					: { windowTitle: raw.windowTitle }),
			...(raw.windowBounds === undefined ? {} : { windowBounds: raw.windowBounds }),
		};
		return state;
	}

	getInputObservation(targetPid: number, windowId?: number): InputObservation | undefined {
		return this.observation(targetPid, windowId)?.input;
	}

	forgetWindow(pid: number, windowId: number): void {
		this.observations.delete(`${pid}:${windowId}`);
		if (this.latestWindow.get(pid) === windowId) this.latestWindow.delete(pid);
	}

	async preflightInput(expected: InputObservation, options?: PreflightOptions): Promise<PreflightResult> {
		const key = `${expected.pid}:${expected.windowId}`;
		const observed = this.observations.get(key);
		const current = observed?.input;
		if (!current || !isDeepStrictEqual(current, expected)) {
			return { ok: false, reason: "observation-replaced" };
		}
		if (this.conflictsWithScope(expected.pid, expected.windowId)) {
			return { ok: false, reason: "window-changed" };
		}
		if (!(await this.sameProcess(expected))) {
			return { ok: false, reason: "observation-replaced" };
		}
		if (this.observations.get(key)?.input !== current) {
			return { ok: false, reason: "observation-replaced" };
		}
		if (expected.windowless) {
			return options?.appLevel ? { ok: true } : { ok: false, reason: "window-missing" };
		}
		const windows = await this.driver.listWindows();
		if (this.observations.get(key)?.input !== current) {
			return { ok: false, reason: "observation-replaced" };
		}
		const window = windows.find((candidate) => candidate.id === expected.windowId);
		if (!window) {
			return { ok: false, reason: "window-missing" };
		}
		if (window.processId !== expected.pid || (window.bundleId && window.bundleId !== expected.bundleId)) {
			return { ok: false, reason: "window-changed" };
		}
		if (options?.requireSameBounds !== false && !isDeepStrictEqual(window.bounds, expected.windowBounds)) {
			return { ok: false, reason: "window-bounds-changed" };
		}
		if (options?.requireSameBounds !== false && this.driver.listDisplays) {
			const { displays } = await this.displaysFor(window.bounds);
			if (this.observations.get(key) !== observed) return { ok: false, reason: "observation-replaced" };
			if (!isDeepStrictEqual(observed?.displays, displays)) return { ok: false, reason: "window-bounds-changed" };
		}
		if (!(await this.sameProcess(expected))) {
			return { ok: false, reason: "observation-replaced" };
		}
		if (this.observations.get(key)?.input !== current) {
			return { ok: false, reason: "observation-replaced" };
		}
		return { ok: true };
	}

	private async readProcessStart(pid: number): Promise<string | undefined> {
		if (this.driver.processStart === undefined) return undefined;
		const started = await this.driver.processStart(pid);
		if (started === undefined) {
			throw new Error(`Windows process ${pid} has no creation time`);
		}
		return started;
	}

	private async sameProcess(expected: InputObservation): Promise<boolean> {
		if (this.driver.processStart === undefined) return expected.processStart === undefined;
		if (expected.processStart === undefined) return false;
		return (await this.driver.processStart(expected.pid)) === expected.processStart;
	}

	assertObservationCurrent(targetPid: number, observationKey: string, windowId?: number): void {
		if (this.observation(targetPid, windowId)?.key !== observationKey) {
			throw new Error(`Stale observation for pid ${targetPid}: observe the app again before acting.`);
		}
	}

	async getScreenshotViewport(targetPid: number, windowId?: number): Promise<ScreenshotViewport | undefined> {
		return this.observation(targetPid, windowId)?.viewport;
	}

	async listApps(): Promise<AppInfo[]> {
		return await this.driver.listApps();
	}

	async listAppIdentities(): Promise<AppInfo[]> {
		return await this.driver.listApps();
	}

	async appWithPid(pid: number): Promise<AppInfo | undefined> {
		const apps = await this.driver.listApps();
		return apps.find((app) => app.pid === pid);
	}

	async setValue(targetPid: number, elementIndex: number, value: string): Promise<void> {
		await this.withWindow(targetPid, () => {
			this.aimElement(targetPid, elementIndex);
			return this.driver.setValue(targetPid, elementIndex, value);
		});
	}

	async selectText(
		targetPid: number,
		elementIndex: number,
		options: SelectTextOptions,
	): Promise<{ readonly verified: boolean } | undefined> {
		return this.withWindow(targetPid, () => this.driver.selectText(targetPid, elementIndex, options));
	}

	private aimElement(targetPid: number, elementIndex: number): void {
		const frame = this.observation(targetPid)?.frames.get(elementIndex);
		if (frame !== undefined && frame.width > 0 && frame.height > 0) {
			this.showPointerAt({ x: frame.x + frame.width / 2, y: frame.y + frame.height / 2 }, true, targetPid);
		}
	}

	async performAction(targetPid: number, elementIndex: number, action: string): Promise<void> {
		await this.withWindow(targetPid, () => {
			this.aimElement(targetPid, elementIndex);
			return this.driver.performAction(targetPid, elementIndex, action);
		});
	}

	async pressAtPosition(targetPid: number, position: Point): Promise<boolean> {
		return this.withPointerWindow(targetPid, () => {
			this.showPointerAt(position, true, targetPid);
			return this.driver.pressAtPosition(targetPid, position);
		});
	}

	async elementFrame(targetPid: number, elementIndex: number): Promise<Rect | undefined> {
		const cached = this.observation(targetPid)?.frames.get(elementIndex);
		return (await this.withWindow(targetPid, () => this.driver.elementFrame(targetPid, elementIndex))) ?? cached;
	}

	async elementHitAt(targetPid: number, elementIndex: number, point: Point): Promise<ElementHit> {
		return this.withWindow(targetPid, () => this.driver.elementHitAt(targetPid, elementIndex, point));
	}

	async scrollElementIntoView(targetPid: number, elementIndex: number): Promise<Rect | undefined> {
		return this.withWindow(targetPid, () => this.driver.scrollElementIntoView(targetPid, elementIndex));
	}

	async refreshElementFrame(targetPid: number, elementIndex: number): Promise<Rect | undefined> {
		const frames = this.observation(targetPid)?.frames;
		const live = await this.withWindow(targetPid, () => this.driver.elementFrame(targetPid, elementIndex));
		if (live !== undefined) {
			frames?.set(elementIndex, live);
		}
		return live;
	}

	async typeIntoFocused(targetPid: number, text: string): Promise<boolean> {
		return this.withWindow(targetPid, () => this.driver.typeIntoFocused(targetPid, text));
	}

	endTask(): void {
		this.defaultTargetPid = undefined;
	}

	async close(): Promise<void> {
		this.observations.clear();
		this.latestWindow.clear();
		if (this.ownsOverlay) {
			await this.overlay.close();
		}
		if (this.ownsDriver) {
			await this.driver.close();
		}
	}
}

export class WindowsPermissions implements PermissionInterface {
	async check(_kind: PermissionKind, _bundleId?: string): Promise<PermissionStatus> {
		return "authorized";
	}

	async request(_kind: PermissionKind, _bundleId?: string): Promise<void> {
		return undefined;
	}
}

export class WindowsWindows implements WindowInterface {
	private readonly driver: WindowsDriver;
	private readonly ownsDriver: boolean;

	constructor(driver?: WindowsDriver, workerOptions?: PowerShellWorkerOptions) {
		if (driver !== undefined) {
			this.driver = driver;
			this.ownsDriver = false;
		} else {
			this.driver = new PowerShellWindowsDriver(workerOptions);
			this.ownsDriver = true;
		}
	}

	async active(): Promise<WindowInfo | null> {
		try {
			return await this.driver.activeWindow();
		} finally {
			if (this.ownsDriver) {
				await this.driver.close();
			}
		}
	}

	async list(): Promise<readonly WindowInfo[]> {
		try {
			return await this.driver.listWindows();
		} finally {
			if (this.ownsDriver) {
				await this.driver.close();
			}
		}
	}

	async activate(bundleIdOrName: string): Promise<void> {
		try {
			await this.driver.activateWindow(bundleIdOrName);
		} finally {
			if (this.ownsDriver) {
				await this.driver.close();
			}
		}
	}
}

export async function readWindowsClipboard(
	driver?: WindowsDriver,
	workerOptions?: PowerShellWorkerOptions,
): Promise<ClipboardReadResult> {
	const activeDriver = driver ?? new PowerShellWindowsDriver(workerOptions);
	try {
		return await activeDriver.readClipboard();
	} finally {
		if (driver === undefined) {
			await activeDriver.close();
		}
	}
}

export async function writeWindowsClipboard(
	input: ClipboardWriteInput,
	driver?: WindowsDriver,
	workerOptions?: PowerShellWorkerOptions,
): Promise<ClipboardWriteResult> {
	const activeDriver = driver ?? new PowerShellWindowsDriver(workerOptions);
	try {
		return await activeDriver.writeClipboard(input);
	} finally {
		if (driver === undefined) {
			await activeDriver.close();
		}
	}
}

export async function openWindowsApplication(
	lister: AppLister,
	app: string,
	options: OpenApplicationOptions & {
		readonly driver?: WindowsDriver;
		readonly workerOptions?: PowerShellWorkerOptions;
		readonly onLaunch?: (launch: WindowsLaunch) => void;
	} = {},
): Promise<OpenApplicationResult> {
	const trimmed = app.trim();
	if (trimmed.length === 0) {
		throw new Error("app must be a non-empty application name or executable path");
	}
	const listApps = () => (lister.listAppIdentities !== undefined ? lister.listAppIdentities() : lister.listApps());
	const exactPath = win32.isAbsolute(trimmed) ? win32.normalize(trimmed).toLowerCase() : undefined;
	const matching = (apps: readonly AppInfo[]) =>
		exactPath === undefined
			? findMatchingApp(apps, trimmed)
			: apps.find((app) => app.path && win32.normalize(app.path).toLowerCase() === exactPath);
	const before = await listApps();
	assertInputMayContinue(currentInputScope());
	const existing = matching(before);
	if (existing !== undefined && options.file === undefined) {
		return {
			name: existing.name,
			bundleId: existing.bundleId,
			pid: existing.pid,
			launched: false,
			activated: false,
			windowReady: true,
		};
	}

	const ownsDriver = options.launcher === undefined && options.driver === undefined;
	const driver = options.driver ?? (ownsDriver ? new PowerShellWindowsDriver(options.workerOptions) : undefined);
	try {
		let receipt: WindowsLaunch | undefined;
		if (options.launcher !== undefined) {
			await options.launcher.launch(trimmed, options.file);
		} else if (driver !== undefined) {
			if (options.onLaunch && options.file === undefined) {
				await driver.openApplication(trimmed, undefined, true, (launch) => {
					receipt = launch;
				});
			} else await driver.openApplication(trimmed, options.file, true);
		}
		const launch = receipt;
		const timeoutMs = options.timeoutMs ?? DEFAULT_OPEN_TIMEOUT_MS;
		const pollMs = options.pollIntervalMs ?? DEFAULT_OPEN_POLL_MS;
		const deadline = Date.now() + timeoutMs;
		for (;;) {
			const current = await listApps();
			const match = matching(launch ? current.filter((app) => app.pid === launch.pid) : current);
			if (match !== undefined) {
				if (launch && !before.some((app) => app.pid === launch.pid)) options.onLaunch?.(launch);
				return {
					name: match.name,
					bundleId: match.bundleId,
					pid: match.pid,
					launched: existing === undefined,
					activated: false,
					windowReady: true,
				};
			}
			if (Date.now() >= deadline) {
				throw new Error(`Timed out waiting for Windows application "${trimmed}" to start within ${timeoutMs} ms`);
			}
			await sleep(pollMs);
		}
	} finally {
		if (ownsDriver && driver !== undefined) {
			await driver.close();
		}
	}
}

export async function invokeWindowsMenu(
	pid: number,
	path: readonly string[],
	options: InvokeMenuOptions & {
		readonly driver?: WindowsDriver;
		readonly workerOptions?: PowerShellWorkerOptions;
	} = {},
): Promise<InvokeMenuResult> {
	if (path.length === 0) {
		throw new Error("Menu path must contain at least one segment");
	}
	const activeDriver = options.driver ?? new PowerShellWindowsDriver(options.workerOptions);
	try {
		return await activeDriver.invokeMenu(
			pid,
			path,
			options.index === undefined ? undefined : { index: options.index },
		);
	} finally {
		if (options.driver === undefined) {
			await activeDriver.close();
		}
	}
}

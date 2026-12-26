/* Multi-backend iPhone and iPad driver layer adapted from minpeter/agent-iphone v0.2.0 (MIT License). */

import { execFile } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { ToolFailure } from "../computer/tool-failure.js";
import {
	type PhoneAppEntry,
	type PhoneAxElement,
	type PhoneAxScreen,
	type PhoneDevice,
	type PhoneDeviceClass,
	type PhoneLockState,
	type PhoneOrientation,
	type PhoneTransportKind,
	deviceClassFromProductType,
	lockStateFromError,
	parseLockStateResponse,
	parsePhoneOrientation,
} from "./types.js";

const execFileAsync = promisify(execFile);

export interface PhoneBackendSnapshot {
	readonly udid: string;
	readonly name: string;
	readonly deviceClass: PhoneDeviceClass;
	readonly productType?: string;
	readonly iosVersion?: string;
	readonly widthPx: number;
	readonly heightPx: number;
	readonly scaleFactor: number;
	readonly orientation: PhoneOrientation;
	readonly lockState: PhoneLockState;
	readonly foregroundApp?: { readonly name?: string; readonly bundleId?: string };
}

export interface PhoneBackend {
	readonly kind: PhoneTransportKind;
	readonly isMock?: boolean;
	listDevices(): Promise<readonly PhoneDevice[]>;
	getSnapshot(udid?: string): Promise<PhoneBackendSnapshot>;
	screenshotPng(udid?: string): Promise<Buffer>;
	readAxScreen(udid?: string): Promise<PhoneAxScreen>;
	listApps(udid?: string, query?: string): Promise<readonly PhoneAppEntry[]>;
	tap(hx: number, hy: number, udid?: string): Promise<void>;
	doubleTap(hx: number, hy: number, udid?: string): Promise<void>;
	longPress(hx: number, hy: number, durationMs: number, udid?: string): Promise<void>;
	drag(x1: number, y1: number, x2: number, y2: number, durationMs: number, udid?: string): Promise<void>;
	pinch(cx: number, cy: number, scale: number, durationMs: number, udid?: string): Promise<void>;
	typeText(
		text: string,
		options?: { readonly clear?: boolean; readonly submit?: boolean; readonly udid?: string },
	): Promise<void>;
	pressKey(key: string, udid?: string): Promise<void>;
	pressButton(
		button: "home" | "lock" | "volume_up" | "volume_down" | "siri" | "app_switcher",
		udid?: string,
	): Promise<void>;
	rotate(orientation: PhoneOrientation, udid?: string): Promise<PhoneOrientation>;
	launchApp(bundleId: string, udid?: string): Promise<void>;
	terminateApp(bundleId: string, udid?: string): Promise<void>;
	openUrl(url: string, udid?: string): Promise<void>;
}

export type ExecCommandFn = (
	command: string,
	args: readonly string[],
	timeoutMs?: number,
) => Promise<{ readonly stdout: string; readonly stderr: string }>;

const defaultExecCommand: ExecCommandFn = async (command, args, timeoutMs = 30_000) => {
	const result = await execFileAsync(command, [...args], {
		timeout: timeoutMs,
		maxBuffer: 16 * 1024 * 1024,
	});
	return { stdout: result.stdout, stderr: result.stderr };
};

export interface MockPhoneBackendOptions {
	readonly deviceClass?: "iphone" | "ipad";
	readonly udid?: string;
	readonly name?: string;
	readonly iosVersion?: string;
	readonly locked?: boolean;
}

const TINY_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

export class MockPhoneBackend implements PhoneBackend {
	readonly kind: PhoneTransportKind = "mock";
	readonly isMock = true;
	private readonly deviceClass: "iphone" | "ipad";
	private readonly udid: string;
	private readonly name: string;
	private readonly productType: string;
	private readonly iosVersion: string;
	private readonly baseWidthPt: number;
	private readonly baseHeightPt: number;
	private readonly scaleFactor: number;
	private orientation: PhoneOrientation = "portrait";
	private locked: boolean;
	private foregroundApp: { name: string; bundleId: string } = {
		name: "Settings",
		bundleId: "com.apple.Preferences",
	};
	private wifiEnabled = true;
	private searchText = "";
	private incomingCall = false;
	private pushBanner = false;
	readonly recordedActions: Array<Record<string, unknown>> = [];

	constructor(options: MockPhoneBackendOptions = {}) {
		this.deviceClass = options.deviceClass ?? "iphone";
		this.udid = options.udid ?? (this.deviceClass === "ipad" ? "MOCK-IPAD-PRO-M5-0001" : "MOCK-IPHONE-16-PRO-0001");
		this.name = options.name ?? (this.deviceClass === "ipad" ? "Mock iPad Pro 13-inch" : "Mock iPhone 16 Pro");
		this.productType = this.deviceClass === "ipad" ? "iPad16,6" : "iPhone17,1";
		this.iosVersion = options.iosVersion ?? "27.2";
		this.baseWidthPt = this.deviceClass === "ipad" ? 1032 : 393;
		this.baseHeightPt = this.deviceClass === "ipad" ? 1376 : 852;
		this.scaleFactor = this.deviceClass === "ipad" ? 2 : 3;
		this.locked = options.locked ?? false;
	}

	setSimulatedState(state: {
		readonly foregroundApp?: { readonly name: string; readonly bundleId: string };
		readonly locked?: boolean;
		readonly incomingCall?: boolean;
		readonly pushBanner?: boolean;
		readonly orientation?: PhoneOrientation;
	}): void {
		if (state.foregroundApp !== undefined) {
			this.foregroundApp = { ...state.foregroundApp };
		}
		if (state.locked !== undefined) this.locked = state.locked;
		if (state.incomingCall !== undefined) this.incomingCall = state.incomingCall;
		if (state.pushBanner !== undefined) this.pushBanner = state.pushBanner;
		if (state.orientation !== undefined) this.orientation = state.orientation;
	}

	private currentSizePt(): { readonly widthPt: number; readonly heightPt: number } {
		if (this.orientation === "landscape_left" || this.orientation === "landscape_right") {
			return { widthPt: this.baseHeightPt, heightPt: this.baseWidthPt };
		}
		return { widthPt: this.baseWidthPt, heightPt: this.baseHeightPt };
	}

	async listDevices(): Promise<readonly PhoneDevice[]> {
		return [
			{
				udid: this.udid,
				name: this.name,
				deviceClass: this.deviceClass,
				transport: "mock",
				state: "connected",
				productType: this.productType,
				iosVersion: this.iosVersion,
				paired: true,
				simulated: true,
			},
		];
	}

	async getSnapshot(): Promise<PhoneBackendSnapshot> {
		const { widthPt, heightPt } = this.currentSizePt();
		return {
			udid: this.udid,
			name: this.name,
			deviceClass: this.deviceClass,
			productType: this.productType,
			iosVersion: this.iosVersion,
			widthPx: widthPt * this.scaleFactor,
			heightPx: heightPt * this.scaleFactor,
			scaleFactor: this.scaleFactor,
			orientation: this.orientation,
			lockState: { locked: this.locked, source: "mock" },
			foregroundApp: this.foregroundApp,
		};
	}

	async screenshotPng(): Promise<Buffer> {
		return Buffer.from(TINY_PNG_BASE64, "base64");
	}

	async readAxScreen(): Promise<PhoneAxScreen> {
		const { widthPt, heightPt } = this.currentSizePt();
		const elements: PhoneAxElement[] = [];
		let idx = 0;
		const push = (el: Omit<PhoneAxElement, "index">): void => {
			elements.push({ index: idx, ...el });
			idx += 1;
		};

		if (this.pushBanner) {
			push({
				role: "banner",
				label: "Messages: New message",
				identifier: "notification-short-look",
				frame: { x: 16, y: 12, width: widthPt - 32, height: 74 },
				traits: ["button"],
				enabled: true,
				focused: false,
				selected: false,
				actionable: true,
			});
		}

		if (this.incomingCall) {
			push({
				role: "button",
				label: "Decline",
				identifier: "call-decline",
				frame: { x: 64, y: heightPt - 140, width: 72, height: 72 },
				traits: ["button"],
				enabled: true,
				focused: false,
				selected: false,
				actionable: true,
			});
			push({
				role: "button",
				label: "Accept",
				identifier: "call-accept",
				frame: { x: widthPt - 136, y: heightPt - 140, width: 72, height: 72 },
				traits: ["button"],
				enabled: true,
				focused: false,
				selected: false,
				actionable: true,
			});
		}

		if (this.locked) {
			push({
				role: "static_text",
				label: "Swipe up to unlock",
				identifier: "coversheet-unlock-hint",
				frame: { x: 40, y: heightPt - 80, width: widthPt - 80, height: 28 },
				traits: ["static_text"],
				enabled: true,
				focused: false,
				selected: false,
				actionable: false,
			});
		} else {
			push({
				role: "heading",
				label: this.foregroundApp.name,
				identifier: "nav-title",
				frame: { x: 20, y: 60, width: widthPt - 40, height: 40 },
				traits: ["header"],
				enabled: true,
				focused: false,
				selected: false,
				actionable: false,
			});
			push({
				role: "search_field",
				label: "Search",
				value: this.searchText,
				identifier: "settings-search",
				frame: { x: 20, y: 112, width: widthPt - 40, height: 36 },
				traits: ["search_field", "text_entry"],
				enabled: true,
				focused: false,
				selected: false,
				actionable: true,
			});
			push({
				role: "cell",
				label: "Wi-Fi",
				identifier: "wifi-cell",
				frame: { x: 16, y: 170, width: widthPt - 32, height: 52 },
				traits: [],
				enabled: true,
				focused: false,
				selected: false,
				actionable: false,
			});
			push({
				role: "switch",
				label: `Wi-Fi, ${this.wifiEnabled ? "On" : "Off"}`,
				value: this.wifiEnabled ? "1" : "0",
				identifier: "wifi-switch",
				frame: { x: widthPt - 80, y: 180, width: 52, height: 32 },
				traits: ["toggle", "button"],
				enabled: true,
				focused: false,
				selected: this.wifiEnabled,
				actionable: true,
			});
			push({
				role: "button",
				label: "General",
				identifier: "general-row",
				frame: { x: 16, y: 230, width: widthPt - 32, height: 48 },
				traits: ["button"],
				enabled: true,
				focused: false,
				selected: false,
				actionable: true,
			});
			push({
				role: "button",
				label: "Pay Now",
				identifier: "risky-pay-btn",
				frame: { x: 16, y: 290, width: widthPt - 32, height: 48 },
				traits: ["button"],
				enabled: true,
				focused: false,
				selected: false,
				actionable: true,
			});
		}

		return {
			appName: this.foregroundApp.name,
			bundleId: this.foregroundApp.bundleId,
			widthPt,
			heightPt,
			scaleFactor: this.scaleFactor,
			orientation: this.orientation,
			elements,
		};
	}

	async listApps(_udid?: string, query?: string): Promise<readonly PhoneAppEntry[]> {
		const apps: PhoneAppEntry[] = [
			{ bundleId: "com.apple.Preferences", name: "Settings", version: this.iosVersion },
			{ bundleId: "com.apple.mobilesafari", name: "Safari", version: this.iosVersion },
			{ bundleId: "com.apple.mobilenotes", name: "Notes", version: this.iosVersion },
			{ bundleId: "com.apple.Passbook", name: "Wallet", version: this.iosVersion },
			{ bundleId: "com.apple.calculator", name: "Calculator", version: this.iosVersion },
		];
		if (query === undefined || query.trim().length === 0) return apps;
		const needle = query.trim().toLowerCase();
		return apps.filter(
			(app) => app.name.toLowerCase().includes(needle) || app.bundleId.toLowerCase().includes(needle),
		);
	}

	async tap(hx: number, hy: number): Promise<void> {
		this.recordedActions.push({ action: "tap", hx, hy });
		if (this.foregroundApp.bundleId === "com.apple.Preferences" && hy >= 12_000 && hy <= 20_000) {
			this.wifiEnabled = !this.wifiEnabled;
		}
	}

	async doubleTap(hx: number, hy: number): Promise<void> {
		this.recordedActions.push({ action: "double_tap", hx, hy });
	}

	async longPress(hx: number, hy: number, durationMs: number): Promise<void> {
		this.recordedActions.push({ action: "long_press", hx, hy, durationMs });
	}

	async drag(x1: number, y1: number, x2: number, y2: number, durationMs: number): Promise<void> {
		this.recordedActions.push({ action: "drag", x1, y1, x2, y2, durationMs });
	}

	async pinch(cx: number, cy: number, scale: number, durationMs: number): Promise<void> {
		this.recordedActions.push({ action: "pinch", cx, cy, scale, durationMs });
	}

	async typeText(text: string, options?: { readonly clear?: boolean; readonly submit?: boolean }): Promise<void> {
		this.recordedActions.push({ action: "type_text", text, ...options });
		this.searchText = options?.clear ? text : `${this.searchText}${text}`;
	}

	async pressKey(key: string): Promise<void> {
		this.recordedActions.push({ action: "press_key", key });
	}

	async pressButton(button: "home" | "lock" | "volume_up" | "volume_down" | "siri" | "app_switcher"): Promise<void> {
		this.recordedActions.push({ action: "press_button", button });
		if (button === "home") {
			this.foregroundApp = { name: "SpringBoard", bundleId: "com.apple.springboard" };
		} else if (button === "lock") {
			this.locked = true;
		}
	}

	async rotate(orientation: PhoneOrientation): Promise<PhoneOrientation> {
		this.recordedActions.push({ action: "rotate", orientation });
		this.orientation = orientation;
		return this.orientation;
	}

	async launchApp(bundleId: string): Promise<void> {
		this.recordedActions.push({ action: "launch_app", bundleId });
		const found = (await this.listApps()).find((a) => a.bundleId === bundleId);
		this.foregroundApp = { name: found?.name ?? bundleId, bundleId };
	}

	async terminateApp(bundleId: string): Promise<void> {
		this.recordedActions.push({ action: "terminate_app", bundleId });
		if (this.foregroundApp.bundleId === bundleId) {
			this.foregroundApp = { name: "SpringBoard", bundleId: "com.apple.springboard" };
		}
	}

	async openUrl(url: string): Promise<void> {
		this.recordedActions.push({ action: "open_url", url });
		this.foregroundApp = { name: "Safari", bundleId: "com.apple.mobilesafari" };
	}
}

export interface AgentIphoneCliBackendOptions {
	readonly binary?: string;
	readonly udid?: string;
	readonly transport?: "auto" | "usb" | "wifi" | "tunneld";
	readonly wifiHost?: string;
	readonly wifiPort?: number;
	readonly allowControl?: boolean;
	readonly exec?: ExecCommandFn;
}

function resolveAgentIphoneBinary(explicit?: string): string {
	if (explicit !== undefined && explicit.trim().length > 0) return explicit;
	const envBin = process.env["OPENCUA_AGENT_IPHONE_BIN"]?.trim();
	if (envBin !== undefined && envBin.length > 0) return envBin;
	const cargoBin = join(
		homedir(),
		".cargo",
		"bin",
		process.platform === "win32" ? "agent-iphone.exe" : "agent-iphone",
	);
	if (existsSync(cargoBin)) return cargoBin;
	return "agent-iphone";
}

export class AgentIphoneCliBackend implements PhoneBackend {
	readonly kind: PhoneTransportKind = "agent-iphone";
	private readonly binary: string;
	private readonly udid: string | undefined;
	private readonly transport: string | undefined;
	private readonly wifiHost: string | undefined;
	private readonly wifiPort: number | undefined;
	private readonly allowControl: boolean;
	private readonly exec: ExecCommandFn;

	constructor(options: AgentIphoneCliBackendOptions = {}) {
		this.binary = resolveAgentIphoneBinary(options.binary);
		this.udid = options.udid;
		this.transport = options.transport;
		this.wifiHost = options.wifiHost;
		this.wifiPort = options.wifiPort;
		this.allowControl = options.allowControl ?? false;
		this.exec = options.exec ?? defaultExecCommand;
	}

	private baseArgs(udid?: string, mutating = false): string[] {
		const args: string[] = [];
		if (mutating && this.allowControl) args.push("--allow-control");
		const effectiveUdid = udid ?? this.udid;
		if (effectiveUdid !== undefined) args.push("--udid", effectiveUdid);
		if (this.transport !== undefined) args.push("--transport", this.transport);
		if (this.wifiHost !== undefined) args.push("--wifi-host", this.wifiHost);
		if (this.wifiPort !== undefined) args.push("--wifi-port", String(this.wifiPort));
		return args;
	}

	private async runJson(
		subArgs: readonly string[],
		udid?: string,
		mutating = false,
	): Promise<Record<string, unknown>> {
		const { stdout } = await this.exec(this.binary, [...this.baseArgs(udid, mutating), ...subArgs]);
		const trimmed = stdout.trim();
		if (trimmed.length === 0) return {};
		return JSON.parse(trimmed) as Record<string, unknown>;
	}

	async isAvailable(): Promise<boolean> {
		try {
			await this.exec(this.binary, ["--version"], 3_000);
			return true;
		} catch {
			return false;
		}
	}

	async listDevices(): Promise<readonly PhoneDevice[]> {
		const data = await this.runJson(["devices"]);
		const rawDevices = Array.isArray(data["devices"]) ? (data["devices"] as Record<string, unknown>[]) : [];
		return rawDevices.map((d) => {
			const productType = typeof d["product_type"] === "string" ? d["product_type"] : undefined;
			const rawTransport = typeof d["transport"] === "string" ? d["transport"] : "usb";
			const transport: PhoneTransportKind =
				rawTransport === "wifi" || rawTransport === "tunneld" || rawTransport === "usb"
					? rawTransport
					: "agent-iphone";
			return {
				udid: String(d["udid"] ?? ""),
				name: typeof d["name"] === "string" ? d["name"] : String(d["udid"] ?? "iOS Device"),
				deviceClass: deviceClassFromProductType(
					productType ?? (typeof d["name"] === "string" ? d["name"] : undefined),
				),
				transport,
				state:
					d["connection_type"] === "Wi-Fi (saved)" ? (d["paired"] === true ? "paired" : "unknown") : "connected",
				...(productType === undefined ? {} : { productType }),
				...(typeof d["ios_version"] === "string" ? { iosVersion: d["ios_version"] } : {}),
				...(typeof d["address"] === "string" ? { address: d["address"] } : {}),
				...(typeof d["port"] === "number" ? { port: d["port"] } : {}),
				paired: d["paired"] === true,
				simulated: false,
			};
		});
	}

	async getSnapshot(udid?: string): Promise<PhoneBackendSnapshot> {
		const data = await this.runJson(["status"], udid);
		const deviceObj =
			typeof data["device"] === "object" && data["device"] !== null
				? (data["device"] as Record<string, unknown>)
				: undefined;
		const productType =
			typeof data["product_type"] === "string"
				? data["product_type"]
				: typeof deviceObj?.["product_type"] === "string"
					? deviceObj["product_type"]
					: undefined;
		const name =
			typeof data["device_name"] === "string"
				? data["device_name"]
				: typeof data["name"] === "string"
					? data["name"]
					: typeof deviceObj?.["device_name"] === "string"
						? deviceObj["device_name"]
						: "iOS Device";
		const widthPx = typeof data["width"] === "number" ? data["width"] : 1179;
		const heightPx = typeof data["height"] === "number" ? data["height"] : 2556;
		const scaleFactor = typeof data["scale"] === "number" ? data["scale"] : 3;
		const warnings = Array.isArray(data["warnings"]) ? data["warnings"].map(String) : [];
		let lockState: PhoneLockState;
		if (typeof data["lock_error"] === "string") {
			lockState = lockStateFromError(data["lock_error"]);
		} else if (typeof data["locked"] === "boolean" || typeof data["passcodeLocked"] === "boolean") {
			lockState = parseLockStateResponse(data);
		} else if (warnings.length > 0) {
			lockState = lockStateFromError(warnings.join("; "));
		} else {
			lockState = parseLockStateResponse(data);
		}
		return {
			udid: typeof data["udid"] === "string" ? data["udid"] : (udid ?? this.udid ?? "unknown"),
			name,
			deviceClass: deviceClassFromProductType(productType ?? name),
			...(productType === undefined ? {} : { productType }),
			...(typeof data["ios_version"] === "string" ? { iosVersion: data["ios_version"] } : {}),
			widthPx,
			heightPx,
			scaleFactor,
			orientation: parsePhoneOrientation(typeof data["orientation"] === "string" ? data["orientation"] : undefined),
			lockState,
		};
	}

	async screenshotPng(udid?: string): Promise<Buffer> {
		const dir = mkdtempSync(join(tmpdir(), "opencua-agent-iphone-"));
		const outPath = join(dir, "screen.png");
		try {
			const { stdout } = await this.exec(
				this.binary,
				[...this.baseArgs(udid), "screenshot", "--output", outPath],
				30_000,
			);
			let resolvedPath = outPath;
			try {
				const parsed = JSON.parse(stdout.trim()) as { readonly screenshot_path?: string };
				if (typeof parsed.screenshot_path === "string" && existsSync(parsed.screenshot_path)) {
					resolvedPath = parsed.screenshot_path;
				}
			} catch {}
			return readFileSync(resolvedPath);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}

	async readAxScreen(udid?: string): Promise<PhoneAxScreen> {
		const data = await this.runJson(["read"], udid);
		const rawElements = Array.isArray(data["elements"]) ? (data["elements"] as Record<string, unknown>[]) : [];
		const elements: PhoneAxElement[] = rawElements.map((el, index) => {
			const frame = (el["frame"] as Record<string, number> | undefined) ?? { x: 0, y: 0, width: 0, height: 0 };
			const traits = Array.isArray(el["traits"]) ? el["traits"].map(String) : [];
			return {
				index,
				role: typeof el["role"] === "string" ? el["role"] : "element",
				...(typeof el["label"] === "string" ? { label: el["label"] } : {}),
				...(typeof el["value"] === "string" ? { value: el["value"] } : {}),
				...(typeof el["hint"] === "string" ? { hint: el["hint"] } : {}),
				...(typeof el["identifier"] === "string" ? { identifier: el["identifier"] } : {}),
				frame: {
					x: Number(frame["x"] ?? 0),
					y: Number(frame["y"] ?? 0),
					width: Number(frame["width"] ?? frame["w"] ?? 0),
					height: Number(frame["height"] ?? frame["h"] ?? 0),
				},
				traits,
				enabled: el["enabled"] !== false,
				focused: el["focused"] === true,
				selected: el["selected"] === true,
				actionable: el["actionable"] === true || traits.includes("button") || traits.includes("toggle"),
			};
		});
		const rootFrame = elements[0]?.frame;
		const inferredWidthPt =
			typeof data["width_pt"] === "number"
				? data["width_pt"]
				: rootFrame !== undefined && rootFrame.width > 100
					? rootFrame.width
					: 393;
		const inferredHeightPt =
			typeof data["height_pt"] === "number"
				? data["height_pt"]
				: rootFrame !== undefined && rootFrame.height > 100
					? rootFrame.height
					: 852;
		return {
			...(typeof data["app_name"] === "string" ? { appName: data["app_name"] } : {}),
			...(typeof data["bundle_id"] === "string" ? { bundleId: data["bundle_id"] } : {}),
			widthPt: inferredWidthPt,
			heightPt: inferredHeightPt,
			scaleFactor: typeof data["scale"] === "number" ? data["scale"] : 3,
			orientation: parsePhoneOrientation(typeof data["orientation"] === "string" ? data["orientation"] : undefined),
			elements,
		};
	}

	async listApps(udid?: string, query?: string): Promise<readonly PhoneAppEntry[]> {
		const args = ["apps", ...(query ? ["--query", query] : [])];
		const data = await this.runJson(args, udid);
		const rawApps = Array.isArray(data["apps"]) ? (data["apps"] as Record<string, unknown>[]) : [];
		return rawApps.map((app) => ({
			bundleId: String(app["bundle_id"] ?? app["bundleId"] ?? ""),
			name: String(app["name"] ?? app["bundle_id"] ?? ""),
			...(typeof app["version"] === "string" ? { version: app["version"] } : {}),
		}));
	}

	async tap(hx: number, hy: number, udid?: string): Promise<void> {
		await this.exec(this.binary, [
			...this.baseArgs(udid, true),
			"tap",
			"--x",
			String(hx),
			"--y",
			String(hy),
			"--coord-space",
			"hid",
		]);
	}

	async doubleTap(hx: number, hy: number, udid?: string): Promise<void> {
		const payload = JSON.stringify({ action: "double_tap", x: hx, y: hy, coord_space: "hid" });
		await this.exec(this.binary, [...this.baseArgs(udid, true), "act", payload]);
	}

	async longPress(hx: number, hy: number, durationMs: number, udid?: string): Promise<void> {
		const payload = JSON.stringify({
			action: "long_press",
			x: hx,
			y: hy,
			coord_space: "hid",
			hold: durationMs / 1000,
		});
		await this.exec(this.binary, [...this.baseArgs(udid, true), "act", payload]);
	}

	async drag(x1: number, y1: number, x2: number, y2: number, durationMs: number, udid?: string): Promise<void> {
		const payload = JSON.stringify({
			action: "drag",
			x: x1,
			y: y1,
			x2,
			y2,
			coord_space: "hid",
			duration: durationMs / 1000,
		});
		await this.exec(this.binary, [...this.baseArgs(udid, true), "act", payload]);
	}

	async pinch(cx: number, cy: number, scale: number, durationMs: number, udid?: string): Promise<void> {
		const payload = JSON.stringify({
			action: "pinch",
			x: cx,
			y: cy,
			coord_space: "hid",
			scale,
			duration: durationMs / 1000,
		});
		await this.exec(this.binary, [...this.baseArgs(udid, true), "act", payload]);
	}

	async typeText(
		text: string,
		options?: { readonly clear?: boolean; readonly submit?: boolean; readonly udid?: string },
	): Promise<void> {
		const args = [...this.baseArgs(options?.udid, true), "type", text];
		if (options?.clear) args.push("--clear");
		if (options?.submit) args.push("--submit");
		await this.exec(this.binary, args);
	}

	async pressKey(key: string, udid?: string): Promise<void> {
		await this.exec(this.binary, [...this.baseArgs(udid, true), "key", key]);
	}

	async pressButton(
		button: "home" | "lock" | "volume_up" | "volume_down" | "siri" | "app_switcher",
		udid?: string,
	): Promise<void> {
		if (button === "home") {
			await this.exec(this.binary, [...this.baseArgs(udid, true), "home"]);
			return;
		}
		await this.exec(this.binary, [...this.baseArgs(udid, true), "button", button]);
	}

	async rotate(orientation: PhoneOrientation, udid?: string): Promise<PhoneOrientation> {
		const dir = orientation === "landscape_right" ? "right" : "left";
		await this.exec(this.binary, [...this.baseArgs(udid, true), "rotate", dir]);
		return orientation;
	}

	async launchApp(bundleId: string, udid?: string): Promise<void> {
		await this.exec(this.binary, [...this.baseArgs(udid, true), "launch", bundleId]);
	}

	async terminateApp(bundleId: string, udid?: string): Promise<void> {
		await this.exec(this.binary, [...this.baseArgs(udid, true), "terminate", bundleId]);
	}

	async openUrl(url: string, udid?: string): Promise<void> {
		const payload = JSON.stringify({ action: "open_url", url });
		await this.exec(this.binary, [...this.baseArgs(udid, true), "act", payload]);
	}
}

export interface DeviceCtlSimctlBackendOptions {
	readonly udid?: string;
	readonly exec?: ExecCommandFn;
}

export function parseSimctlDevicesJson(rawJson: string): readonly PhoneDevice[] {
	const parsed = JSON.parse(rawJson) as {
		readonly devices?: Record<
			string,
			Array<{
				readonly udid?: string;
				readonly name?: string;
				readonly state?: string;
				readonly isAvailable?: boolean;
				readonly deviceTypeIdentifier?: string;
			}>
		>;
	};
	const out: PhoneDevice[] = [];
	const byRuntime = parsed.devices ?? {};
	for (const [runtime, entries] of Object.entries(byRuntime)) {
		const versionMatch = /iOS[-.](\d+)[-.](\d+)/i.exec(runtime);
		const iosVersion = versionMatch ? `${versionMatch[1]}.${versionMatch[2]}` : undefined;
		for (const entry of entries) {
			if (entry.isAvailable === false || typeof entry.udid !== "string" || typeof entry.name !== "string") {
				continue;
			}
			const deviceClass = deviceClassFromProductType(entry.name);
			if (deviceClass !== "iphone" && deviceClass !== "ipad") continue;
			const rawState = (entry.state ?? "").toLowerCase();
			out.push({
				udid: entry.udid,
				name: entry.name,
				deviceClass,
				transport: "simctl",
				state: rawState === "booted" ? "booted" : "shutdown",
				...(iosVersion === undefined ? {} : { iosVersion }),
				simulated: true,
			});
		}
	}
	return out;
}

export function parseDevicectlJson(rawJson: string): readonly PhoneDevice[] {
	const parsed = JSON.parse(rawJson) as {
		readonly result?: {
			readonly devices?: Array<{
				readonly identifier?: string;
				readonly properties?: {
					readonly state?: { readonly name?: string };
					readonly software?: { readonly osVersionNumber?: { readonly stringValue?: string } };
					readonly hardware?: {
						readonly productType?: string;
						readonly udid?: string;
						readonly reality?: string;
					};
					readonly connection?: {
						readonly state?: string;
						readonly transportType?: string;
						readonly pairingState?: string;
					};
				};
				readonly deviceProperties?: {
					readonly name?: string;
					readonly osVersionNumber?: string;
				};
				readonly hardwareProperties?: {
					readonly productType?: string;
					readonly udid?: string;
					readonly reality?: string;
				};
				readonly connectionProperties?: {
					readonly tunnelState?: string;
					readonly transportType?: string;
					readonly pairingState?: string;
				};
			}>;
		};
	};
	const devices = parsed.result?.devices ?? [];
	const out: PhoneDevice[] = [];
	for (const device of devices) {
		const reality = (device.properties?.hardware?.reality ?? device.hardwareProperties?.reality)?.toLowerCase();
		if (reality === "simulated") continue;
		const udid = device.properties?.hardware?.udid ?? device.hardwareProperties?.udid ?? device.identifier;
		if (udid === undefined) continue;
		const productType = device.properties?.hardware?.productType ?? device.hardwareProperties?.productType;
		const name = device.properties?.state?.name ?? device.deviceProperties?.name ?? productType ?? udid;
		const deviceClass = deviceClassFromProductType(productType ?? name);
		const transportType = (
			device.properties?.connection?.transportType ?? device.connectionProperties?.transportType
		)?.toLowerCase();
		const tunnelState = device.properties?.connection?.state ?? device.connectionProperties?.tunnelState;
		const pairingState = device.properties?.connection?.pairingState ?? device.connectionProperties?.pairingState;
		const iosVersion =
			device.properties?.software?.osVersionNumber?.stringValue ?? device.deviceProperties?.osVersionNumber;
		out.push({
			udid,
			name,
			deviceClass,
			transport: transportType === "localnetwork" ? "wifi" : "devicectl",
			state: tunnelState === "connected" ? "connected" : pairingState === "paired" ? "paired" : "available",
			...(productType === undefined ? {} : { productType }),
			...(iosVersion === undefined ? {} : { iosVersion }),
			paired: pairingState === "paired",
			simulated: false,
		});
	}
	return out;
}

export class DeviceCtlSimctlBackend implements PhoneBackend {
	readonly kind: PhoneTransportKind = "simctl";
	private readonly defaultUdid: string | undefined;
	private readonly exec: ExecCommandFn;

	constructor(options: DeviceCtlSimctlBackendOptions = {}) {
		this.defaultUdid = options.udid;
		this.exec = options.exec ?? defaultExecCommand;
	}

	async listDevices(): Promise<readonly PhoneDevice[]> {
		const discovered: PhoneDevice[] = [];
		const dir = mkdtempSync(join(tmpdir(), "opencua-devicectl-"));
		const devicectlJson = join(dir, "devices.json");
		try {
			await this.exec("xcrun", ["devicectl", "list", "devices", "--json-output", devicectlJson], 10_000);
			discovered.push(...parseDevicectlJson(readFileSync(devicectlJson, "utf8")));
		} catch {
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
		try {
			const { stdout } = await this.exec("xcrun", ["simctl", "list", "devices", "available", "--json"], 10_000);
			discovered.push(...parseSimctlDevicesJson(stdout));
		} catch {}
		return discovered;
	}

	private async resolveTarget(udid?: string): Promise<PhoneDevice> {
		const devices = await this.listDevices();
		const wanted = udid ?? this.defaultUdid;
		if (wanted !== undefined) {
			const match = devices.find((d) => d.udid === wanted || d.name.toLowerCase() === wanted.toLowerCase());
			if (match !== undefined) return match;
			throw new Error(`iOS/iPadOS device "${wanted}" not found via xcrun devicectl/simctl`);
		}
		const connectedPhysical = devices.find((d) => d.simulated !== true && d.state === "connected");
		if (connectedPhysical !== undefined) return connectedPhysical;
		const bootedSim = devices.find((d) => d.simulated === true && d.state === "booted");
		if (bootedSim !== undefined) return bootedSim;
		const first = devices[0];
		if (first !== undefined) return first;
		throw new Error("No physical iPhone/iPad or available iOS/iPadOS Simulator found");
	}

	async getSnapshot(udid?: string): Promise<PhoneBackendSnapshot> {
		const device = await this.resolveTarget(udid);
		const isIpad = device.deviceClass === "ipad";
		const scaleFactor = isIpad ? 2 : 3;
		const widthPt = isIpad ? 1032 : 393;
		const heightPt = isIpad ? 1376 : 852;
		let lockState: PhoneLockState;
		if (device.simulated) {
			lockState = { locked: false, source: "simctl" };
		} else {
			const dir = mkdtempSync(join(tmpdir(), "opencua-lockstate-"));
			const outJson = join(dir, "lockstate.json");
			try {
				await this.exec(
					"xcrun",
					["devicectl", "device", "info", "lockState", "--device", device.udid, "--json-output", outJson],
					10_000,
				);
				const parsed = JSON.parse(readFileSync(outJson, "utf8")) as { readonly result?: Record<string, unknown> };
				lockState = parseLockStateResponse(parsed.result ?? (parsed as Record<string, unknown>));
			} catch (error) {
				lockState = lockStateFromError(error instanceof Error ? error.message : String(error));
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		}
		return {
			udid: device.udid,
			name: device.name,
			deviceClass: device.deviceClass,
			...(device.productType === undefined ? {} : { productType: device.productType }),
			...(device.iosVersion === undefined ? {} : { iosVersion: device.iosVersion }),
			widthPx: widthPt * scaleFactor,
			heightPx: heightPt * scaleFactor,
			scaleFactor,
			orientation: "portrait",
			lockState,
		};
	}

	async screenshotPng(udid?: string): Promise<Buffer> {
		const device = await this.resolveTarget(udid);
		const dir = mkdtempSync(join(tmpdir(), "opencua-phone-shot-"));
		const outPath = join(dir, "screen.png");
		try {
			if (device.simulated) {
				await this.exec("xcrun", ["simctl", "io", device.udid, "screenshot", "--type=png", outPath], 15_000);
			} else {
				await this.exec(
					"xcrun",
					["devicectl", "device", "capture", "screenshot", "--device", device.udid, "--destination", outPath],
					20_000,
				);
			}
			return readFileSync(outPath);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}

	async readAxScreen(udid?: string): Promise<PhoneAxScreen> {
		const snap = await this.getSnapshot(udid);
		return {
			widthPt: snap.widthPx / snap.scaleFactor,
			heightPt: snap.heightPx / snap.scaleFactor,
			scaleFactor: snap.scaleFactor,
			orientation: snap.orientation,
			elements: [],
		};
	}

	async listApps(udid?: string, query?: string): Promise<readonly PhoneAppEntry[]> {
		const device = await this.resolveTarget(udid);
		if (!device.simulated) {
			const dir = mkdtempSync(join(tmpdir(), "opencua-devicectl-apps-"));
			const outJson = join(dir, "apps.json");
			try {
				await this.exec(
					"xcrun",
					["devicectl", "device", "info", "apps", "--device", device.udid, "--json-output", outJson],
					30_000,
				);
				const parsed = JSON.parse(readFileSync(outJson, "utf8")) as {
					readonly result?: {
						readonly apps?: Array<{
							readonly bundleIdentifier?: string;
							readonly name?: string;
							readonly version?: string;
						}>;
					};
				};
				const apps = (parsed.result?.apps ?? [])
					.filter(
						(a): a is { bundleIdentifier: string; name?: string; version?: string } =>
							typeof a.bundleIdentifier === "string",
					)
					.map((a) => ({
						bundleId: a.bundleIdentifier,
						name: a.name ?? a.bundleIdentifier,
						...(a.version === undefined ? {} : { version: a.version }),
					}));
				if (!query) return apps;
				const q = query.trim().toLowerCase();
				return apps.filter((a) => a.name.toLowerCase().includes(q) || a.bundleId.toLowerCase().includes(q));
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		}
		const { stdout } = await this.exec("xcrun", ["simctl", "listapps", device.udid], 15_000);
		const matches = [...stdout.matchAll(/CFBundleIdentifier\s*=\s*"?([^";\n]+)"?/g)];
		const apps = matches
			.map((m) => ({ bundleId: m[1] ?? "", name: m[1] ?? "" }))
			.filter((a) => a.bundleId.length > 0);
		if (!query) return apps;
		const q = query.trim().toLowerCase();
		return apps.filter((a) => a.bundleId.toLowerCase().includes(q));
	}

	private unsupportedHid(action: string): never {
		throw new ToolFailure(
			`Action "${action}" requires CoreDevice HID touch/keyboard support. Install agent-iphone (\`cargo install agent-iphone\`) or drive iPhone Mirroring via OpenCUA.`,
			{
				code: "UNSUPPORTED_ACTION",
				delivery: "not_sent",
				retry: "never",
				hint: "Nothing was sent: this backend cannot perform the action. Use agent-iphone or iPhone Mirroring.",
			},
		);
	}

	async tap(): Promise<void> {
		this.unsupportedHid("tap");
	}
	async doubleTap(): Promise<void> {
		this.unsupportedHid("double_tap");
	}
	async longPress(): Promise<void> {
		this.unsupportedHid("long_press");
	}
	async drag(): Promise<void> {
		this.unsupportedHid("drag");
	}
	async pinch(): Promise<void> {
		this.unsupportedHid("pinch");
	}
	async typeText(): Promise<void> {
		this.unsupportedHid("type_text");
	}
	async pressKey(): Promise<void> {
		this.unsupportedHid("press_key");
	}
	async pressButton(): Promise<void> {
		this.unsupportedHid("press_button");
	}
	async rotate(orientation: PhoneOrientation, udid?: string): Promise<PhoneOrientation> {
		const device = await this.resolveTarget(udid);
		const devicectlOrientation =
			orientation === "landscape_left"
				? "landscapeLeft"
				: orientation === "landscape_right"
					? "landscapeRight"
					: orientation === "portrait_upside_down"
						? "portraitUpsideDown"
						: "portrait";
		await this.exec(
			"xcrun",
			["devicectl", "device", "orientation", "set", "--device", device.udid, devicectlOrientation],
			15_000,
		);
		return orientation;
	}

	async launchApp(bundleId: string, udid?: string): Promise<void> {
		const device = await this.resolveTarget(udid);
		if (device.simulated) {
			await this.exec("xcrun", ["simctl", "launch", device.udid, bundleId], 15_000);
		} else {
			await this.exec(
				"xcrun",
				["devicectl", "device", "process", "launch", "--device", device.udid, bundleId],
				15_000,
			);
		}
	}

	async terminateApp(bundleId: string, udid?: string): Promise<void> {
		const device = await this.resolveTarget(udid);
		if (device.simulated) {
			await this.exec("xcrun", ["simctl", "terminate", device.udid, bundleId], 15_000);
		} else {
			this.unsupportedHid("terminate_app");
		}
	}

	async openUrl(url: string, udid?: string): Promise<void> {
		const device = await this.resolveTarget(udid);
		if (device.simulated) {
			await this.exec("xcrun", ["simctl", "openurl", device.udid, url], 15_000);
		} else {
			this.unsupportedHid("open_url");
		}
	}
}

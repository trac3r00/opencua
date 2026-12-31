/**
 * Platform-neutral iPhone and iPad control types, iOS 27.3-safe lock state resolution,
 * and UIAccessibilityTraits decoding.
 *
 * Adapted from minpeter/agent-iphone v0.2.0 (MIT License):
 * - agent-iphone-protocol/src/types.rs
 * - agent-iphone-protocol/src/lockstate.rs
 * - agent-iphone-protocol/src/ax_tree.rs
 */

export type PhoneDeviceClass = "iphone" | "ipad" | "apple_tv" | "watch" | "unknown";

export type PhoneTransportKind =
	| "agent-iphone"
	| "simctl"
	| "devicectl"
	| "mirroring"
	| "usb"
	| "wifi"
	| "tunneld"
	| "mock";

export type PhoneOrientation = "portrait" | "landscape_right" | "portrait_upside_down" | "landscape_left";

export type PhoneCoordinateSpace = "pixel" | "point" | "normalized" | "hid";

export interface PhoneRect {
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
}

export interface PhonePoint {
	readonly x: number;
	readonly y: number;
}

export interface PhoneDevice {
	readonly udid: string;
	readonly name: string;
	readonly deviceClass: PhoneDeviceClass;
	readonly transport: PhoneTransportKind;
	readonly state: "connected" | "booted" | "shutdown" | "paired" | "available" | "unknown";
	readonly productType?: string;
	readonly iosVersion?: string;
	readonly address?: string;
	readonly port?: number;
	readonly paired?: boolean;
	readonly simulated?: boolean;
}

export interface PhoneLockState {
	readonly locked: boolean | null;
	readonly source: "getlockstate" | "ax_coversheet" | "mirroring" | "simctl" | "mock" | "unavailable";
	readonly warning?: string;
}

export interface PhoneAxElement {
	readonly index: number;
	readonly ref?: string;
	readonly role: string;
	readonly label?: string;
	readonly value?: string;
	readonly hint?: string;
	readonly identifier?: string;
	readonly frame: PhoneRect;
	readonly traits: readonly string[];
	readonly enabled: boolean;
	readonly focused: boolean;
	readonly selected: boolean;
	readonly actionable: boolean;
}

export interface PhoneAxScreen {
	readonly appName?: string;
	readonly bundleId?: string;
	readonly widthPt: number;
	readonly heightPt: number;
	readonly scaleFactor: number;
	readonly orientation: PhoneOrientation;
	readonly elements: readonly PhoneAxElement[];
}

export interface PhoneUiElement {
	readonly id: number;
	readonly ref: string;
	readonly badge: string;
	readonly role: string;
	readonly label: string;
	readonly value?: string;
	readonly identifier?: string;
	readonly source: "ax" | "ocr" | "fused";
	readonly framePx: PhoneRect;
	readonly framePt: PhoneRect;
	readonly centerPx: PhonePoint;
	readonly centerPt: PhonePoint;
	readonly enabled: boolean;
	readonly actionable: boolean;
}

export interface PhoneAppEntry {
	readonly bundleId: string;
	readonly name: string;
	readonly version?: string;
	readonly hidden?: boolean;
	readonly internal?: boolean;
}

export interface PhoneGuardAlerts {
	readonly incomingCall: boolean;
	readonly pushBanner: boolean;
	readonly authPrompt: boolean;
	readonly lockScreen: boolean;
	readonly details: readonly string[];
}

export interface PhoneStatus {
	readonly udid: string;
	readonly name: string;
	readonly deviceClass: PhoneDeviceClass;
	readonly backend: PhoneTransportKind;
	readonly productType?: string;
	readonly iosVersion?: string;
	readonly widthPx: number;
	readonly heightPx: number;
	readonly widthPt: number;
	readonly heightPt: number;
	readonly scaleFactor: number;
	readonly orientation: PhoneOrientation;
	readonly lockState: PhoneLockState;
	readonly foregroundApp?: {
		readonly name?: string;
		readonly bundleId?: string;
	};
	readonly controlEnabled: boolean;
	readonly dryRun: boolean;
	readonly paused: boolean;
	readonly lastObservationId?: string;
}

export interface PhoneObservation {
	readonly observationId: string;
	readonly capturedAt: string;
	readonly udid: string;
	readonly deviceClass: PhoneDeviceClass;
	readonly backend: PhoneTransportKind;
	readonly widthPx: number;
	readonly heightPx: number;
	readonly widthPt: number;
	readonly heightPt: number;
	readonly scaleFactor: number;
	readonly orientation: PhoneOrientation;
	readonly foregroundApp?: {
		readonly name?: string;
		readonly bundleId?: string;
	};
	readonly lockState: PhoneLockState;
	readonly elements: readonly PhoneUiElement[];
	readonly axScreen?: PhoneAxScreen;
	readonly guards: PhoneGuardAlerts;
	readonly screenshotBase64?: string;
	readonly screenshotMimeType?: "image/png" | "image/jpeg";
}

export type PhoneActionKind =
	| "tap"
	| "double_tap"
	| "long_press"
	| "swipe"
	| "drag"
	| "pinch"
	| "scroll"
	| "type_text"
	| "press_key"
	| "press_button"
	| "home"
	| "rotate"
	| "launch_app"
	| "terminate_app"
	| "open_url"
	| "wait";

export interface PhoneActionRequest {
	readonly action: string;
	readonly target?: string | Record<string, unknown>;
	readonly x?: number;
	readonly y?: number;
	readonly fromX?: number;
	readonly fromY?: number;
	readonly toX?: number;
	readonly toY?: number;
	readonly coordSpace?: PhoneCoordinateSpace;
	readonly direction?: "up" | "down" | "left" | "right" | PhoneOrientation;
	readonly distance?: number;
	readonly durationMs?: number;
	readonly scale?: number;
	readonly text?: string;
	readonly key?: string;
	readonly button?: "home" | "lock" | "volume_up" | "volume_down" | "siri" | "app_switcher";
	readonly clear?: boolean;
	readonly submit?: boolean;
	readonly bundleId?: string;
	readonly url?: string;
	readonly expectedObservationId?: string;
	readonly confirmRisky?: boolean;
	readonly observeAfter?: boolean;
	readonly expectText?: string;
	readonly expectTimeoutMs?: number;
	readonly sessionKey?: string;
}

export interface PhoneActionResult {
	readonly ok: boolean;
	readonly outcome: "dry_run" | "sent" | "verified";
	readonly expectation?: { readonly before: PhoneTextVisibility; readonly after: PhoneTextVisibility };
	readonly action: string;
	readonly dryRun: boolean;
	readonly resolvedPointPx?: PhonePoint;
	readonly resolvedHid?: { readonly x: number; readonly y: number };
	readonly matchedRef?: string;
	readonly matchedLabel?: string;
	readonly detail?: string;
	readonly observation?: PhoneObservation;
}

export type PhoneTextVisibility = "visible" | "not_visible" | "screen_unreadable";

export interface PhoneDoctorCheck {
	readonly name: string;
	readonly ok: boolean;
	readonly detail: string;
}

export interface PhoneDoctorReport {
	readonly ok: boolean;
	readonly platform: NodeJS.Platform;
	readonly preferredBackend: PhoneTransportKind;
	readonly checks: readonly PhoneDoctorCheck[];
	readonly devices: readonly PhoneDevice[];
}

export function deviceClassFromProductType(productType: string | undefined): PhoneDeviceClass {
	if (productType === undefined) return "unknown";
	const lower = productType.trim().toLowerCase();
	if (lower.startsWith("iphone")) return "iphone";
	if (lower.startsWith("ipad")) return "ipad";
	if (lower.startsWith("appletv") || lower.includes("apple tv")) return "apple_tv";
	if (lower.startsWith("watch") || lower.includes("apple watch")) return "watch";
	return "unknown";
}

export function parsePhoneOrientation(raw: string | undefined): PhoneOrientation {
	if (raw === undefined) return "portrait";
	switch (raw.trim().toLowerCase()) {
		case "landscape_right":
		case "landscaperight":
		case "rot90":
		case "90":
			return "landscape_right";
		case "portrait_upside_down":
		case "portraitupsidedown":
		case "rot180":
		case "180":
			return "portrait_upside_down";
		case "landscape_left":
		case "landscapeleft":
		case "landscape":
		case "rot270":
		case "270":
			return "landscape_left";
		default:
			return "portrait";
	}
}

export function orientationRotationDegrees(orientation: PhoneOrientation): 0 | 90 | 180 | 270 {
	switch (orientation) {
		case "portrait":
			return 0;
		case "landscape_right":
			return 90;
		case "portrait_upside_down":
			return 180;
		case "landscape_left":
			return 270;
	}
}

/**
 * Parse a CoreDevice `com.apple.coredevice.feature.getlockstate` response safely.
 * Explicitly ignores `PasswordProtected` so iOS 27.3 beta regressions never report false locks.
 */
export function parseLockStateResponse(payload: Record<string, unknown> | null | undefined): PhoneLockState {
	if (payload !== null && payload !== undefined) {
		if (typeof payload["passcodeLocked"] === "boolean") {
			return { locked: payload["passcodeLocked"], source: "getlockstate" };
		}
		if (typeof payload["passcodeRequired"] === "boolean") {
			return { locked: payload["passcodeRequired"], source: "getlockstate" };
		}
		if (typeof payload["locked"] === "boolean") {
			return { locked: payload["locked"], source: "getlockstate" };
		}
	}
	return {
		locked: null,
		source: "unavailable",
		warning:
			"CoreDevice getlockstate returned neither passcodeLocked, passcodeRequired, nor locked; lock state is unknown (PasswordProtected is intentionally not used).",
	};
}

export function lockStateFromError(rawError: string): PhoneLockState {
	const summary = rawError.length > 240 ? `${rawError.slice(0, 240)}...` : rawError;
	return {
		locked: null,
		source: "unavailable",
		warning: `CoreDevice getlockstate unavailable: ${summary}`,
	};
}

export function classifyLockFromAx(screen: PhoneAxScreen | undefined): PhoneLockState | undefined {
	if (screen === undefined) return undefined;
	const bundle = (screen.bundleId ?? "").toLowerCase();
	const app = (screen.appName ?? "").toLowerCase();
	if (bundle.includes("coversheet") || app.includes("lock screen") || app.includes("coversheet")) {
		return { locked: true, source: "ax_coversheet" };
	}
	for (const el of screen.elements) {
		const id = (el.identifier ?? "").toLowerCase();
		const label = (el.label ?? "").toLowerCase();
		if (
			id.includes("coversheet") ||
			id.includes("passcode-entry") ||
			label.includes("swipe up to unlock") ||
			label.includes("enter passcode")
		) {
			return { locked: true, source: "ax_coversheet" };
		}
	}
	if (screen.elements.length > 0) {
		return { locked: false, source: "ax_coversheet" };
	}
	return undefined;
}

const UI_ACCESSIBILITY_TRAIT_BITS: ReadonlyArray<readonly [bigint, string]> = [
	[1n << 0n, "button"],
	[1n << 1n, "link"],
	[1n << 2n, "image"],
	[1n << 3n, "selected"],
	[1n << 4n, "plays_sound"],
	[1n << 5n, "keyboard_key"],
	[1n << 6n, "static_text"],
	[1n << 7n, "summary"],
	[1n << 8n, "not_enabled"],
	[1n << 9n, "updates_frequently"],
	[1n << 10n, "search_field"],
	[1n << 11n, "starts_media"],
	[1n << 12n, "adjustable"],
	[1n << 13n, "direct_interaction"],
	[1n << 14n, "causes_page_turn"],
	[1n << 15n, "tab_bar"],
	[1n << 16n, "header"],
	[1n << 18n, "text_entry"],
	[1n << 21n, "editing"],
	[1n << 24n, "secure_text"],
	[1n << 27n, "back_button"],
	[1n << 28n, "tab_button"],
	[1n << 53n, "toggle"],
];

export function decodeUiAccessibilityTraits(bits: bigint | number): readonly string[] {
	const mask = typeof bits === "bigint" ? bits : BigInt(Math.max(0, Math.trunc(bits)));
	const out: string[] = [];
	for (const [bit, name] of UI_ACCESSIBILITY_TRAIT_BITS) {
		if ((mask & bit) !== 0n) {
			out.push(name);
		}
	}
	return out;
}

export function canonicalPhoneAxRole(traits: readonly string[], rawRole?: string): string {
	const traitSet = new Set(traits);
	if (traitSet.has("toggle")) return "switch";
	if (traitSet.has("search_field")) return "search_field";
	if (traitSet.has("text_entry") || traitSet.has("secure_text")) return "text_field";
	if (traitSet.has("tab_button")) return "tab";
	if (traitSet.has("back_button") || traitSet.has("button")) return "button";
	if (traitSet.has("link")) return "link";
	if (traitSet.has("header")) return "heading";
	if (traitSet.has("static_text")) return "static_text";
	if (traitSet.has("image")) return "image";
	if (rawRole !== undefined && rawRole.trim().length > 0) {
		return rawRole.trim().toLowerCase().replace(/^ax/, "");
	}
	return "element";
}

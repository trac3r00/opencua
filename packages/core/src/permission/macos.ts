import type { AutomationStatus } from "../platform/macos-ffi/permission-prompts.js";
import type { PermissionInterface, PermissionKind, PermissionStatus } from "./interface.js";

type MacPermissionName = "screen" | "accessibility" | "input-monitoring";

type NativePermissionStatus = "not-determined" | "not determined" | "denied" | "authorized" | "restricted";

const DEFAULT_APPLE_EVENTS_BUNDLE_ID = "com.apple.finder";

export class MacOSPermissions implements PermissionInterface {
	async check(kind: PermissionKind, bundleId = DEFAULT_APPLE_EVENTS_BUNDLE_ID): Promise<PermissionStatus> {
		if (kind === "apple-events") {
			return fromAutomationStatus(await automationPermission(bundleId, false));
		}
		const macPermissions = await importMacPermissions();
		return mapNativeStatus(getAuthStatus(macPermissions, kind));
	}

	async request(kind: PermissionKind, bundleId = DEFAULT_APPLE_EVENTS_BUNDLE_ID): Promise<void> {
		if (kind === "apple-events") {
			await automationPermission(bundleId, true);
			return;
		}
		const macPermissions = await importMacPermissions();

		switch (kind) {
			case "screen":
				await Promise.resolve(macPermissions.askForScreenCaptureAccess());
				return;
			case "accessibility":
				await Promise.resolve(macPermissions.askForAccessibilityAccess());
				return;
			case "input-monitoring":
				await macPermissions.askForInputMonitoringAccess();
				return;
		}
	}
}

/**
 * node-mac-permissions cannot report Apple Events, so Automation is read the way the doctor reads it:
 * AEDeterminePermissionToAutomateTarget, which only shows macOS's dialog when `ask` is set.
 */
async function automationPermission(bundleId: string, ask: boolean): Promise<AutomationStatus> {
	const prompts = await import("../platform/macos-ffi/permission-prompts.js");
	return prompts.automationPermission(bundleId, ask);
}

/** macOS can only answer for a running app, so a target that is not running reads as unknown, not undecided. */
function fromAutomationStatus(status: AutomationStatus): PermissionStatus {
	switch (status) {
		case "granted":
			return "authorized";
		case "denied":
			return "denied";
		case "not-determined":
			return "not-determined";
		case "not-running":
		case "unknown":
			return "unknown";
	}
}

function mapNativeStatus(status: string): PermissionStatus {
	if (!isNativePermissionStatus(status)) {
		throw new Error(`Unknown macOS permission status: ${status}`);
	}

	switch (status) {
		case "not-determined":
		case "not determined":
			return "not-determined";
		case "denied":
			return "denied";
		case "authorized":
			return "authorized";
		case "restricted":
			return "restricted";
	}
}

interface MacPermissions {
	getAuthStatus(kind: MacPermissionName): unknown;
	askForScreenCaptureAccess(): unknown;
	askForAccessibilityAccess(): unknown;
	askForInputMonitoringAccess(): unknown;
}

async function importMacPermissions(): Promise<MacPermissions> {
	const moduleName = "node-mac-permissions";
	const mod: MacPermissions & { readonly default?: MacPermissions } = await import(moduleName);
	return mod.default ?? mod;
}

function getAuthStatus(macPermissions: MacPermissions, kind: MacPermissionName): string {
	const status = macPermissions.getAuthStatus(kind);
	if (typeof status !== "string") {
		throw new TypeError("Expected macOS permission status to be a string");
	}
	return status;
}

function isNativePermissionStatus(status: string): status is NativePermissionStatus {
	return (
		status === "not-determined" ||
		status === "not determined" ||
		status === "denied" ||
		status === "authorized" ||
		status === "restricted"
	);
}

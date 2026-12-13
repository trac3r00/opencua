import { spawnSync } from "node:child_process";
import {
	StopSwitch,
	automationPermission,
	getSckitLoadError,
	isSckitAvailable,
	probeHostCapabilities,
	requestAccessibility,
	requestMicrophone,
	requestScreenRecording,
	tccDecision,
} from "@opencua/core";
import type { AutomationStatus, HostCapabilities, StopStatusSource, TccDecision } from "@opencua/core";
import { capabilityReport } from "./capability-tools.js";
import { PERMISSION_REQUEST_FLAG, SELF_CHECK_FLAG } from "./entry-flags.js";
import { allowedBundleIdsFromProcessEnvironment, deliveryFromProcessEnvironment } from "./native-policy.js";
import { toolNamesFor } from "./tool-names.js";
import { resolveServerOptions } from "./toolset.js";

export { PERMISSION_REQUEST_FLAG, SELF_CHECK_FLAG };

/** The apps the server sends Apple Events to on its own: window lookup through System Events, desktop size from Finder. */
const AUTOMATION_TARGETS = ["com.apple.systemevents", "com.apple.finder"] as const;

const SYSTEM_EVENTS = "com.apple.systemevents";
const LAUNCH_WAIT_MS = 10_000;
const LAUNCH_POLL_MS = 200;

export interface NativeCaptureStatus {
	readonly available: boolean;
	/** Why the native ScreenCaptureKit library cannot be used here; empty when it can. */
	readonly error: string;
}

export interface SelfCheckSources {
	readonly probeHost: () => HostCapabilities;
	readonly stop: StopStatusSource;
	readonly nativeCapture: () => NativeCaptureStatus;
	/** Reads the Automation permission for an app without asking. */
	readonly automation: (bundleId: string) => AutomationStatus;
	/** Reads macOS's decision on record for a permission without asking. */
	readonly tccDecision: (permission: "accessibility" | "screen-recording" | "microphone") => TccDecision;
}

/**
 * What this process may do on this Mac, read without raising a permission prompt: Accessibility and Screen
 * Recording come from AXIsProcessTrusted and CGPreflightScreenCaptureAccess, which only report. Launched through
 * the signed helper app, the answers describe the helper's identity ("opencua-mcp"), the one MCP clients run the
 * server under, which is why `opencua doctor` reads its permissions from here rather than from its own process.
 * `tccDecisions` adds what those two cannot say: whether a permission that reads false is switched off or was never
 * asked for, in which case System Settings does not list the helper at all.
 */
export function selfCheckReport(sources: SelfCheckSources = nativeSelfCheckSources()): Record<string, unknown> {
	const { toolset } = resolveServerOptions();
	const capabilities = capabilityReport({
		delivery: deliveryFromProcessEnvironment(),
		probeHost: sources.probeHost,
		allowedBundleIds: allowedBundleIdsFromProcessEnvironment(),
		stop: sources.stop,
		toolset,
		toolNames: toolNamesFor(toolset),
	});
	const microphoneDecision = sources.tccDecision("microphone");
	const permissions =
		typeof capabilities["permissions"] === "object" && capabilities["permissions"] !== null
			? { ...(capabilities["permissions"] as Record<string, unknown>), microphone: microphoneDecision === "granted" }
			: capabilities["permissions"];
	return {
		...capabilities,
		permissions,
		process: { node: process.version, arch: process.arch, execPath: process.execPath, pid: process.pid },
		nativeCapture: sources.nativeCapture(),
		automation: Object.fromEntries(AUTOMATION_TARGETS.map((bundleId) => [bundleId, sources.automation(bundleId)])),
		tccDecisions: {
			accessibility: sources.tccDecision("accessibility"),
			screenRecording: sources.tccDecision("screen-recording"),
			microphone: microphoneDecision,
		},
	};
}

export type PermissionRequest =
	| { readonly kind: "accessibility" }
	| { readonly kind: "screen-recording" }
	| { readonly kind: "microphone" }
	| { readonly kind: "automation"; readonly bundleId: string; readonly ask: boolean };

export function parsePermissionRequests(value: string): PermissionRequest[] {
	return value
		.split(",")
		.map((item) => item.trim())
		.filter((item) => item !== "")
		.map((item): PermissionRequest => {
			if (item === "accessibility" || item === "screen-recording" || item === "microphone") {
				return { kind: item };
			}
			const [prefix = "", ...rest] = item.split(":");
			const bundleId = rest.join(":").trim();
			if ((prefix !== "automation" && prefix !== "automation-status") || bundleId === "") {
				throw new Error(
					`unknown permission request "${item}" (accessibility, screen-recording, microphone, automation:<bundle id>, automation-status:<bundle id>)`,
				);
			}
			return { kind: "automation", bundleId, ask: prefix === "automation" };
		});
}

export interface PermissionRequestSources {
	readonly requestAccessibility: () => boolean;
	readonly requestScreenRecording: () => boolean;
	readonly requestMicrophone?: () => boolean;
	readonly automation: (bundleId: string, ask: boolean) => AutomationStatus;
	/** Starts System Events in the background; it has no window, and Automation can only be asked of a running app. */
	readonly launchSystemEvents: () => void;
	readonly pause: (milliseconds: number) => void;
}

export interface PermissionRequestReport {
	accessibility?: boolean;
	screenRecording?: boolean;
	microphone?: boolean;
	automation?: Record<string, AutomationStatus>;
}

/** Asks for each permission in turn; an Automation dialog blocks until the person answers it. */
export function requestPermissions(
	requests: readonly PermissionRequest[],
	sources: PermissionRequestSources = nativePermissionRequestSources(),
): PermissionRequestReport {
	const report: PermissionRequestReport = {};
	for (const request of requests) {
		if (request.kind === "accessibility") {
			report.accessibility = sources.requestAccessibility();
		} else if (request.kind === "screen-recording") {
			report.screenRecording = sources.requestScreenRecording();
		} else if (request.kind === "microphone") {
			report.microphone = sources.requestMicrophone?.() ?? false;
		} else {
			let status = sources.automation(request.bundleId, false);
			if (status === "not-running" && request.bundleId === SYSTEM_EVENTS) {
				sources.launchSystemEvents();
				for (let waited = 0; status === "not-running" && waited < LAUNCH_WAIT_MS; waited += LAUNCH_POLL_MS) {
					sources.pause(LAUNCH_POLL_MS);
					status = sources.automation(request.bundleId, false);
				}
			}
			if (status === "not-determined" && request.ask) {
				status = sources.automation(request.bundleId, true);
			}
			report.automation = { ...report.automation, [request.bundleId]: status };
		}
	}
	return report;
}

function nativePermissionRequestSources(): PermissionRequestSources {
	const sleeper = new Int32Array(new SharedArrayBuffer(4));
	return {
		requestAccessibility,
		requestScreenRecording,
		requestMicrophone,
		automation: automationPermission,
		launchSystemEvents: () => {
			spawnSync("/usr/bin/open", ["-g", "-j", "-b", SYSTEM_EVENTS], { stdio: "ignore" });
		},
		pause: (milliseconds) => {
			Atomics.wait(sleeper, 0, 0, milliseconds);
		},
	};
}

function nativeSelfCheckSources(): SelfCheckSources {
	return {
		probeHost: probeHostCapabilities,
		stop: new StopSwitch(),
		nativeCapture: () => ({ available: isSckitAvailable(), error: getSckitLoadError() }),
		automation: (bundleId) => automationPermission(bundleId, false),
		tccDecision,
	};
}

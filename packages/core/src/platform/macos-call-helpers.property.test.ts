import { describe, expect, it } from "bun:test";
import { exhaustive } from "@opencua/test-support";
import { isDiscoverableApplication, isSystemCallHost } from "./macos-call-helpers.js";

const ALLOWLISTED: readonly (readonly [string, string])[] = [
	["com.apple.notificationcenterui", "/System/Library/CoreServices/NotificationCenter.app"],
	[
		"com.apple.FaceTime.FaceTimeNotificationExtension",
		"/System/Library/ExtensionKit/Extensions/FaceTimeNotificationExtension.appex",
	],
	[
		"com.apple.facetime.NotificationViewBridgeService",
		"/System/Library/PrivateFrameworks/FaceTimeNotificationViewBridge.framework/Versions/A/XPCServices/FaceTimeNotificationViewBridgeService.xpc",
	],
	[
		"com.apple.facetime.NotificationService",
		"/System/Library/PrivateFrameworks/FaceTimeNotification.framework/Versions/A/XPCServices/FaceTimeNotificationService.xpc",
	],
	["com.apple.controlcenter", "/System/Library/CoreServices/ControlCenter.app"],
];

describe("#given macos call helpers #when checking discovery invariants #then they hold", () => {
	it.failing(
		"#given an accessory policy process with an Apple bundle id variant and a system path variant #when checking discovery #then it is never discoverable (invariant inv-570)",
		() => {
			const bundleIds = ["com.apple.x", "Com.Apple.x", "COM.APPLE.x", "com.apple", "Com.Apple.SecurityAgent"];
			const paths = [
				"/system/Library/X.app",
				"//System/X.app",
				"/./System/X.app",
				"/private/../System/X.app",
				"/Volumes/Macintosh HD/System/X.app",
				"/System/Volumes/Data/../X.app",
			];
			const run = exhaustive([bundleIds, paths] as const, (bundleId: string, path: string) => {
				expect(isDiscoverableApplication(1, bundleId, path)).toBe(false);
			});
			expect(run.cases).toBe(30);
		},
	);

	it("#given each allowlisted host entry #when checking discovery under accessory and prohibited policy #then the entry is an Apple system exception admitted only by its own allowlist (invariant inv-575)", () => {
		const run = exhaustive([ALLOWLISTED, [1, 2]] as const, (entry: readonly [string, string], policy: number) => {
			const [bundleId, path] = entry;
			expect(bundleId.startsWith("com.apple.")).toBe(true);
			expect(path.startsWith("/System/")).toBe(true);
			expect(isDiscoverableApplication(policy, bundleId, path)).toBe(true);
			expect(isSystemCallHost(bundleId, path)).toBe(bundleId !== "com.apple.controlcenter");
			expect(isDiscoverableApplication(policy, bundleId, "/Applications/Probe.app")).toBe(false);
		});
		expect(run.cases).toBe(10);
	});
});

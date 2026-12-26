import { describe, expect, it } from "bun:test";
import { isDiscoverableApplication } from "./macos-call-helpers.js";

describe("#given background call helpers #when discovering apps #then only verified system helpers are included", () => {
	it("discovers the notification extension despite its prohibited activation policy", () => {
		expect(
			isDiscoverableApplication(
				2,
				"com.apple.FaceTime.FaceTimeNotificationExtension",
				"/System/Library/ExtensionKit/Extensions/FaceTimeNotificationExtension.appex",
			),
		).toBe(true);
	});

	it("keeps ordinary background agents and impersonated helpers out", () => {
		expect(isDiscoverableApplication(2, "com.example.agent", "/tmp/Agent.app")).toBe(false);
		expect(isDiscoverableApplication(2, "com.apple.FaceTime.FaceTimeNotificationExtension", "/tmp/Fake.appex")).toBe(
			false,
		);
	});

	it("preserves regular application discovery", () => {
		expect(isDiscoverableApplication(0, "com.apple.FaceTime", "/System/Applications/FaceTime.app")).toBe(true);
	});

	it("discovers the Notification Center host despite its accessory activation policy", () => {
		expect(
			isDiscoverableApplication(
				1,
				"com.apple.notificationcenterui",
				"/System/Library/CoreServices/NotificationCenter.app",
			),
		).toBe(true);
	});

	it("#given a third-party menu bar app #when discovering #then it is a target, while Apple's Touch ID prompt stays out", () => {
		expect(isDiscoverableApplication(1, "dev.opentool.OpenTool", "/Applications/OpenTool.app")).toBe(true);
		expect(
			isDiscoverableApplication(
				1,
				"com.apple.LocalAuthentication.UIAgent",
				"/System/Library/Frameworks/LocalAuthentication.framework/Support/coreautha.bundle",
			),
		).toBe(false);
		expect(isDiscoverableApplication(2, "dev.opentool.OpenTool", "/Applications/OpenTool.app")).toBe(false);
	});

	it.each([
		["com.apple.UserNotificationCenter", "/System/Library/CoreServices/UserNotificationCenter.app"],
		[
			"com.apple.accessibility.universalAccessAuthWarn",
			"/System/Library/PrivateFrameworks/UniversalAccess.framework/Versions/A/Resources/universalAccessAuthWarn.app",
		],
		[
			"com.apple.SecurityAgent",
			"/System/Library/Frameworks/Security.framework/Versions/A/MachServices/SecurityAgent.bundle",
		],
		["com.apple.CoreLocationAgent", "/System/Library/CoreServices/CoreLocationAgent.app"],
		["com.apple.tcc.AuthorizationPromptService", "/System/Library/CoreServices/AuthorizationPromptService.app"],
		["com.apple.coreservices.uiagent", "/System/Library/CoreServices/CoreServicesUIAgent.app"],
	])(
		"#given macOS's permission request host %s #when discovering #then only the system's own is a target",
		(id, path) => {
			expect(isDiscoverableApplication(1, id, path)).toBe(true);
			expect(isDiscoverableApplication(1, id, "/Applications/Fake.app")).toBe(false);
		},
	);

	it("#given Control Center #when the verified bundle path is discovered #then its system UI process is included", () => {
		expect(
			isDiscoverableApplication(1, "com.apple.controlcenter", "/System/Library/CoreServices/ControlCenter.app"),
		).toBe(true);
		expect(isDiscoverableApplication(1, "com.apple.controlcenter", "/tmp/ControlCenter.app")).toBe(false);
		expect(isDiscoverableApplication(1, "com.apple.other-ui", "/System/Library/CoreServices/ControlCenter.app")).toBe(
			false,
		);
	});
});

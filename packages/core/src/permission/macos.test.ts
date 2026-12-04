import { describe, expect, it } from "bun:test";
import { vi } from "@opencua/test-support";
import type { AutomationStatus } from "../platform/macos-ffi/permission-prompts.js";

const macPermissionsMock = vi.hoisted(() => ({
	askForAccessibilityAccess: vi.fn<() => Promise<void>>(),
	askForInputMonitoringAccess: vi.fn<() => Promise<void>>(),
	askForScreenCaptureAccess: vi.fn<() => Promise<void>>(),
	getAuthStatus: vi.fn<(kind: string) => string>(),
}));

const automationMock = vi.hoisted(() => ({
	automationPermission: vi.fn<(bundleId: string, ask: boolean) => AutomationStatus>(),
}));

vi.mock("node-mac-permissions", () => ({
	default: macPermissionsMock,
	...macPermissionsMock,
}));

vi.mock("../platform/macos-ffi/permission-prompts.js", () => automationMock);

describe("#given macos permissions", () => {
	describe("#when checking screen, accessibility and input monitoring", () => {
		it("#then calls node-mac-permissions with the matching permission name", async () => {
			const { MacOSPermissions } = await import("./macos.js");
			const permissions = new MacOSPermissions();
			macPermissionsMock.getAuthStatus.mockReturnValue("authorized");

			await expect(permissions.check("screen")).resolves.toBe("authorized");
			await expect(permissions.check("accessibility")).resolves.toBe("authorized");
			await expect(permissions.check("input-monitoring")).resolves.toBe("authorized");

			expect(macPermissionsMock.getAuthStatus).toHaveBeenNthCalledWith(1, "screen");
			expect(macPermissionsMock.getAuthStatus).toHaveBeenNthCalledWith(2, "accessibility");
			expect(macPermissionsMock.getAuthStatus).toHaveBeenNthCalledWith(3, "input-monitoring");
		});
	});

	describe("#when checking every supported native status", () => {
		it("#then maps each status into the public permission status union", async () => {
			const { MacOSPermissions } = await import("./macos.js");
			const permissions = new MacOSPermissions();

			macPermissionsMock.getAuthStatus.mockReturnValue("not-determined");
			await expect(permissions.check("screen")).resolves.toBe("not-determined");

			macPermissionsMock.getAuthStatus.mockReturnValue("denied");
			await expect(permissions.check("screen")).resolves.toBe("denied");

			macPermissionsMock.getAuthStatus.mockReturnValue("authorized");
			await expect(permissions.check("screen")).resolves.toBe("authorized");

			macPermissionsMock.getAuthStatus.mockReturnValue("restricted");
			await expect(permissions.check("screen")).resolves.toBe("restricted");
		});
	});

	describe("#when checking apple-events", () => {
		it("#then reads the Automation decision without asking, defaulting to Finder", async () => {
			const { MacOSPermissions } = await import("./macos.js");
			const permissions = new MacOSPermissions();
			macPermissionsMock.getAuthStatus.mockClear();
			automationMock.automationPermission.mockClear();
			automationMock.automationPermission.mockReturnValue("granted");

			await expect(permissions.check("apple-events")).resolves.toBe("authorized");
			await expect(permissions.check("apple-events", "com.apple.Safari")).resolves.toBe("authorized");

			expect(automationMock.automationPermission.mock.calls).toEqual([
				["com.apple.finder", false],
				["com.apple.Safari", false],
			]);
			expect(macPermissionsMock.getAuthStatus).not.toHaveBeenCalled();
		});

		it.each([
			["granted", "authorized"],
			["denied", "denied"],
			["not-determined", "not-determined"],
			["not-running", "unknown"],
			["unknown", "unknown"],
		] as const)("#then reports Automation %s as %s", async (automation, expected) => {
			const { MacOSPermissions } = await import("./macos.js");
			automationMock.automationPermission.mockReturnValue(automation);

			await expect(new MacOSPermissions().check("apple-events")).resolves.toBe(expected);
		});
	});

	describe("#when requesting each permission kind", () => {
		it("#then calls the matching request method, and asks macOS for Automation of the named app", async () => {
			const { MacOSPermissions } = await import("./macos.js");
			const permissions = new MacOSPermissions();
			automationMock.automationPermission.mockClear();
			automationMock.automationPermission.mockReturnValue("not-determined");

			await permissions.request("screen");
			await permissions.request("accessibility");
			await permissions.request("input-monitoring");
			await permissions.request("apple-events", "com.apple.Safari");

			expect(macPermissionsMock.askForScreenCaptureAccess).toHaveBeenCalledTimes(1);
			expect(macPermissionsMock.askForAccessibilityAccess).toHaveBeenCalledTimes(1);
			expect(macPermissionsMock.askForInputMonitoringAccess).toHaveBeenCalledTimes(1);
			expect(automationMock.automationPermission.mock.calls).toEqual([["com.apple.Safari", true]]);
		});
	});
});

import type { PermissionInterface, WindowInterface } from "@opencua/core";

// The full core entry binds the macOS frameworks when it loads, so Windows takes every capability from the light and
// Windows entries instead; macOS keeps the full entry it always used.

export async function appActions() {
	return process.platform === "win32" ? await import("@opencua/core/light") : await import("@opencua/core");
}

export async function hostWindows(): Promise<WindowInterface> {
	if (process.platform === "win32") {
		const { WindowsWindows } = await import("@opencua/core/windows");
		return new WindowsWindows();
	}
	const { MacOSWindows } = await import("@opencua/core");
	return new MacOSWindows();
}

export async function hostPermissions(): Promise<PermissionInterface> {
	if (process.platform === "win32") {
		const { WindowsPermissions } = await import("@opencua/core/windows");
		return new WindowsPermissions();
	}
	const { MacOSPermissions } = await import("@opencua/core");
	return new MacOSPermissions();
}

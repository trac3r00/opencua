import { describe, expect, it, mock } from "bun:test";
import { exhaustive } from "@opencua/test-support";
import type { HostPermission } from "./host-capabilities.js";

type Behavior<T> = { readonly kind: "value"; readonly value: T } | { readonly kind: "throw" };
interface Size {
	readonly width: number;
	readonly height: number;
}

const state: {
	ax: Behavior<boolean>;
	screen: Behavior<boolean>;
	iohid: Behavior<number>;
	logical: Behavior<Size>;
	pixels: Behavior<Size>;
} = {
	ax: { kind: "value", value: true },
	screen: { kind: "value", value: true },
	iohid: { kind: "value", value: 0 },
	logical: { kind: "value", value: { width: 1512, height: 982 } },
	pixels: { kind: "value", value: { width: 3024, height: 1964 } },
};

function run<T>(behavior: Behavior<T>): T {
	if (behavior.kind === "throw") throw new Error("binding failed");
	return behavior.value;
}

mock.module("./macos-ffi/koffi.js", () => ({
	koffi: {
		load: () => ({
			func: (name: string) =>
				name === "AXIsProcessTrusted"
					? () => run(state.ax)
					: name === "IOHIDCheckAccess"
						? () => run(state.iohid)
						: () => 0,
		}),
	},
}));
mock.module("./macos-ffi/lock-screen.js", () => ({ isScreenLocked: () => false, sessionOnConsole: () => true }));
mock.module("./macos-ffi/screenshot.js", () => ({
	getMainDisplayLogicalSize: () => run(state.logical),
	getMainDisplayNativePixelSize: () => run(state.pixels),
	screenCaptureAllowed: () => run(state.screen),
}));

const { probeHostCapabilities } = await import("./host-capabilities.js");

const PERMISSIONS: readonly HostPermission[] = ["accessibility", "screenRecording"];

function boolBehavior(choice: string): Behavior<boolean> {
	return choice === "throw" ? { kind: "throw" } : { kind: "value", value: choice === "true" };
}

function resetDisplays(): void {
	state.logical = { kind: "value", value: { width: 1512, height: 982 } };
	state.pixels = { kind: "value", value: { width: 3024, height: 1964 } };
}

describe("host capabilities properties", () => {
	it("#given each permission read returns true, false or throws #when host capabilities are probed #then errors is absent or non-empty and every errored permission reads false (invariant inv-476)", () => {
		resetDisplays();
		const choices = ["true", "false", "throw"];
		const result = exhaustive([choices, choices, choices], (ax, screen, iohid) => {
			state.ax = boolBehavior(ax);
			state.screen = boolBehavior(screen);
			state.iohid = iohid === "throw" ? { kind: "throw" } : { kind: "value", value: iohid === "true" ? 0 : 1 };
			const { permissions } = probeHostCapabilities();
			const errors = permissions.errors;
			if (errors !== undefined) {
				expect(Object.keys(errors).length).toBeGreaterThan(0);
				for (const key of PERMISSIONS) {
					if (errors[key] !== undefined) expect(permissions[key]).toBe(false);
				}
			}
		});
		expect(result.cases).toBe(27);
	});
});

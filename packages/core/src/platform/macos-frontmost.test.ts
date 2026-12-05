import { describe, expect, it } from "bun:test";
import { vi } from "@opencua/test-support";

const native = vi.hoisted(() => ({
	frontProcess: undefined as number | undefined,
	appListings: 0,
}));

const actualSkyLight = { ...(await import("./macos-ffi/skylight.js")) };
vi.mock("./macos-ffi/skylight.js", () => ({
	...actualSkyLight,
	frontProcessPid: () => native.frontProcess,
}));
const actualWorkspace = { ...(await import("./macos-ffi/workspace.js")) };
vi.mock("./macos-ffi/workspace.js", () => ({
	...actualWorkspace,
	getRunningApplications: () => {
		native.appListings += 1;
		return [
			{ pid: 10, isActive: false },
			{ pid: 20, isActive: true },
		];
	},
}));

const { frontmostPid } = await import("./macos-frontmost.js");

describe("frontmostPid #given the WindowServer's front process and AppKit's active app", () => {
	it("#when the WindowServer names a front process #then it is the answer and the running apps are not listed", () => {
		native.frontProcess = 30;
		native.appListings = 0;

		expect(frontmostPid()).toBe(30);
		expect(native.appListings).toBe(0);
	});

	it("#when the WindowServer names none #then the app AppKit reports active is the answer", () => {
		native.frontProcess = undefined;

		expect(frontmostPid()).toBe(20);
	});
});

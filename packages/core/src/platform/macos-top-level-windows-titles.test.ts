import { describe, expect, it } from "bun:test";
import { vi } from "@opencua/test-support";

import type { ListedWindow } from "./macos-ffi/window-list.js";

const untitled: ListedWindow = {
	id: 7,
	ownerPid: 70,
	layer: 0,
	ownerName: "Preview",
	title: "",
	bounds: { x: 0, y: 0, width: 300, height: 200 },
	onScreen: true,
};
const native = vi.hoisted(() => ({ captureAllowed: true, appsAsked: [] as number[] }));

vi.mock("./macos-ffi/window-list.js", () => ({
	listWindows: () => [untitled],
	listOnscreenWindows: () => [{ id: untitled.id, ownerPid: untitled.ownerPid, layer: 0 }],
}));
const actualScreenshot = { ...(await import("./macos-ffi/screenshot.js")) };
vi.mock("./macos-ffi/screenshot.js", () => ({
	...actualScreenshot,
	screenCaptureAllowed: () => native.captureAllowed,
}));
const actualAccessibility = { ...(await import("./macos-ffi/accessibility.js")) };
vi.mock("./macos-ffi/accessibility.js", () => ({
	...actualAccessibility,
	windowTitlesForPid: (pid: number) => {
		native.appsAsked.push(pid);
		return new Map([[untitled.id, "notes.pdf"]]);
	},
}));
const actualWorkspace = { ...(await import("./macos-ffi/workspace.js")) };
vi.mock("./macos-ffi/workspace.js", () => ({ ...actualWorkspace, findRunningApplication: () => undefined }));

const { listTopLevelWindows } = await import("./macos-top-level-windows.js");

describe("listTopLevelWindows #given an untitled window and titles asked for every app", () => {
	it("#when this process may capture the screen #then the WindowServer's titles stand and no app is asked", async () => {
		native.captureAllowed = true;
		native.appsAsked.length = 0;

		const windows = await listTopLevelWindows({ includeOffscreen: true, titlesFor: "all" });

		expect(windows.map((window) => window.title)).toEqual([""]);
		expect(native.appsAsked).toEqual([]);
	});

	it("#when it may not #then the app is asked and names its window", async () => {
		native.captureAllowed = false;
		native.appsAsked.length = 0;

		const windows = await listTopLevelWindows({ includeOffscreen: true, titlesFor: "all" });

		expect(windows.map((window) => window.title)).toEqual(["notes.pdf"]);
		expect(native.appsAsked).toEqual([70]);
	});
});

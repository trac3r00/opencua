import { expect, test } from "bun:test";
import { rejects } from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { runInInputScope } from "../../computer/input-scope.js";
import { WindowsCursorOverlay } from "./windows-cursor-overlay.js";
import { PowerShellWindowsDriver } from "./windows-driver.js";
import { WindowsHostComputer } from "./windows-host.js";
import { WindowsSurfaces } from "./windows-surfaces.js";

// A real child pipe, but no WebView, user profile, native input or network.
const helper = `
import { createInterface } from "node:readline";
const reader = createInterface({input:process.stdin});
for await (const line of reader) {
  const {id,method,params}=JSON.parse(line);
  if (method==="open" && params.title==="stall") continue;
  if (method==="open" && params.title==="policy" && params.blocked?.[0]!=="https://blocked.invalid/*")
    throw Error("lost blocklist");
  const result=method==="open"
    ? {pid:process.pid+(params.title==="bad"?1:0),windowId:123,title:params.title}
    : method==="navigate" ? {navigated:params.url==="https://example.invalid/ok",windowId:123}
    : method==="audio" ? {playing:true}
    : method==="bounds" ? {x:100,y:100,width:300,height:200,scale:2}
    : method==="cdp" && params.name==="Page.captureScreenshot"
      ? {data:"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII="}
    : method==="cdp" && params.name==="Input.dispatchMouseEvent"
      ? {ok:true} : null;
  console.log(JSON.stringify({id,result}));
}`;
function setup(blocklist: readonly string[] = []) {
	const dirs: string[] = [];
	const surfaces = new WindowsSurfaces((profile) => {
		dirs.push(profile);
		const runtime = process.platform === "win32" ? "node.exe" : process.execPath;
		return spawn(runtime, ["--input-type=module", "-e", helper], {
			stdio: ["pipe", "pipe", "ignore"],
			windowsHide: true,
			env: process.env,
		});
	}, blocklist);
	return { surfaces, dirs };
}
const board = { url: "opencua:board", title: "board", frame: { x: 100, y: 100, width: 300, height: 200 } };

test("navigation checks canonical URLs, exact ownership, interrupted input and the helper's confirmation", async () => {
	const { surfaces, dirs } = setup(["https://blocked.invalid/*"]);
	const signal = new AbortController().signal;
	try {
		await expect(surfaces.open({ ...board, url: "https://BLOCKED.invalid/start" }, signal)).rejects.toThrow(
			/blocked/,
		);
		expect(dirs).toHaveLength(0);
		const { pid, windowId } = await surfaces.open({ ...board, title: "policy" }, signal);
		const target = { pid, windowId };
		const valid = "https://EXAMPLE.invalid/ok";
		for (const url of [
			"https://blo\tcked.invalid/redirect",
			"https://name:secret@example.invalid",
			"file:///C:/private",
			"javascript:alert(1)",
			"someapp://handler",
			"/relative",
		]) {
			expect(() => surfaces.prepareNavigation(pid, windowId, url)).toThrow(/URL/);
		}
		expect(() => surfaces.prepareNavigation(pid, 456, valid)).toThrow(/owned/);
		const navigate = surfaces.prepareNavigation(pid, windowId, valid);
		await expect(runInInputScope({ target: { pid, windowId: 456 } }, navigate)).rejects.toThrow(/target/);
		await expect(runInInputScope({ target, interruption: () => "cancelled" }, navigate)).rejects.toThrow(/cancelled/);
		await runInInputScope({ target }, navigate);
		await rejects(
			runInInputScope({ target }, surfaces.prepareNavigation(pid, windowId, "https://example.invalid/error")),
			/did not confirm/,
		);
		await surfaces.close(pid);
		await expect(runInInputScope({ target }, navigate)).rejects.toThrow(/target/);
	} finally {
		await surfaces.dispose();
	}
	expect(dirs.some(existsSync)).toBe(false);
});

test("an owned web observation takes pixels from its private pipe and paints the same window", async () => {
	const { surfaces } = setup();
	const driver = new PowerShellWindowsDriver({ surfaces });
	const overlay = new WindowsCursorOverlay({ enabled: false });
	const paints: unknown[] = [];
	overlay.showAt = async (...args) => {
		paints.push(args);
	};
	const computer = new WindowsHostComputer({ driver, cursorOverlay: overlay });
	try {
		const { pid, windowId } = await surfaces.open({ ...board, pointers: "single" }, new AbortController().signal);
		const target = { pid, windowId };
		// Only native metadata is needed. Pixels and pointer events must not use the desktop driver.
		const methods: string[] = [];
		Object.defineProperty(driver, "nativeRequest", {
			value: async (method: string, params: Record<string, unknown>) => {
				methods.push(method);
				if (method === "listDisplays") return [{ id: 3, x: 0, y: 0, width: 1024, height: 768, scaleFactor: 2 }];
				if (method === "processStart") {
					expect(params).toMatchObject({ pid });
					return "100.1";
				}
				if (method !== "getAppState") throw new Error(`unexpected Win32 call: ${method}`);
				expect(params).toMatchObject({ ...target, includeScreenshot: false });
				return {
					...target,
					appName: "OpenCuaSurface",
					bundleId: "OpenCuaSurface",
					windowBounds: board.frame,
					elements: [],
				};
			},
		});
		const observed = await computer.getAppState(pid, { includeScreenshot: true });
		expect([observed.screenshotWidth, observed.screenshotHeight]).toEqual([1, 1]);
		expect(observed.screenshotBase64).toStartWith("iVBOR");
		expect(observed.display).toMatchObject({ id: 3, scaleFactor: 2 });
		const point = { x: 150, y: 160 };
		await runInInputScope({ target }, () => computer.click(point));
		expect(paints).toEqual([[point, true, "OpenCUA", target]]);
		expect(methods).toEqual(["processStart", "getAppState", "listDisplays", "processStart"]);
	} finally {
		await computer.close();
		await driver.close();
	}
});

test("aborting an open request closes a still-starting child and removes its profile", async () => {
	const { surfaces, dirs } = setup();
	const controller = new AbortController();
	try {
		const pending = surfaces.open({ ...board, title: "stall" }, controller.signal);
		controller.abort();
		await expect(pending).rejects.toThrow(/closed|abort/i);
		expect(dirs).toHaveLength(1);
		expect(dirs.some(existsSync)).toBe(false);
		expect(surfaces.pids()).toEqual([]);
	} finally {
		await surfaces.dispose();
	}
});

test("the creating pipe owns the surface; dispatch is HWND-bound and shutdown removes only its profile", async () => {
	const { surfaces, dirs } = setup();
	const other = setup().surfaces;
	const driver = new PowerShellWindowsDriver({ surfaces, shell: "no-native-driver-in-this-test" });
	try {
		const { pid, windowId } = await surfaces.open(board, new AbortController().signal);
		expect(windowId).toBe(123);
		expect(surfaces.pids()).toEqual([pid]);
		await expect(other.close(pid)).rejects.toThrow(/owned/);
		await expect(other.listen(pid, 50, new AbortController().signal)).rejects.toThrow(/owned/);
		expect(await surfaces.listen(pid, 50, new AbortController().signal)).toMatchObject({ playing: true });
		await expect(
			runInInputScope({ target: { pid, windowId: 999 } }, () =>
				driver.click({ x: 120, y: 140 }, "left", 1, "background", pid),
			),
		).rejects.toThrow(/window/i);
		await runInInputScope({ target: { pid, windowId } }, () =>
			driver.click({ x: 120, y: 140 }, "left", 1, "background", pid),
		);
		await surfaces.close(pid);
		expect(surfaces.pids()).toEqual([]);
		await expect(surfaces.close(pid)).rejects.toThrow(/owned/);
		await expect(driver.type("late", "background", pid)).rejects.toThrow(/closed/i);
	} finally {
		await driver.close();
		await other.dispose();
	}
	expect(dirs).toHaveLength(1);
	expect(dirs.some(existsSync)).toBe(false);
});

test("startup validates protocol identity and owns cleanup on failure, cancellation and session shutdown", async () => {
	const { surfaces, dirs } = setup();
	try {
		const signal = new AbortController().signal;
		for (const url of [
			"file:///other",
			"javascript:alert(1)",
			"data:text/plain,x",
			"https://user:pw@example.invalid",
		]) {
			await expect(surfaces.open({ ...board, url }, signal)).rejects.toThrow(/url/i);
		}
		await expect(surfaces.open(board, AbortSignal.abort())).rejects.toThrow();
		expect(dirs).toHaveLength(0);
		await expect(surfaces.open({ ...board, title: "bad" }, signal)).rejects.toThrow(/identity/i);
		expect(surfaces.pids()).toEqual([]);
		expect(dirs.some(existsSync)).toBe(false);
		await surfaces.open(board, signal);
		expect(dirs.some(existsSync)).toBe(true);
	} finally {
		await surfaces.dispose();
	}
	expect(dirs.some(existsSync)).toBe(false);
	await expect(surfaces.open(board, new AbortController().signal)).rejects.toThrow(/closed/i);
});

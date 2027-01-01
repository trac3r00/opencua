import { afterEach, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { AppStateOptions, Point } from "@opencua/core";
import { StopSwitch, currentCursorIdentity, currentInputScope } from "@opencua/core/light";
import {
	PowerShellWindowsDriver,
	WindowClaims,
	type WindowsAppStateRaw,
	WindowsCursorOverlay,
	WindowsHostComputer,
	WindowsStopSwitch,
	WindowsSurfaces,
} from "@opencua/core/windows";
import { LEAN_TOOL_NAMES, STANDARD_ONLY_TOOL_NAMES, TOOL_NAMES } from "./tool-names.js";
import { createWindowsMcpServer, windowsSelfCheck } from "./windows-mcp-server.js";

const bounds = { x: 100, y: 80, width: 500, height: 300 };
const app = { name: "Editor", bundleId: "editor", pid: 42, isRunning: true, isFrontmost: false };

class Editors extends PowerShellWindowsDriver {
	constructor(surfaces = new WindowsSurfaces()) {
		super({ shell: "nonexistent-windows-test-shell", surfaces });
	}
	override async processStart() {
		return "100.1";
	}
	readonly fields = new Map([
		[10, "one"],
		[11, "two"],
	]);
	readonly writes: unknown[] = [];
	override async desktopSession() {
		return { sessionId: 1, interactive: true };
	}
	override async clearClipboard() {
		this.writes.push("clear");
	}
	override async listApps() {
		return [app];
	}
	override async listWindows() {
		return [...this.fields.keys()].map((id) => ({
			id,
			title: `Doc ${id}`,
			processId: 42,
			bundleId: "editor",
			bounds,
		}));
	}
	override async getScreenSize() {
		return { width: 1024, height: 768 };
	}
	override async listDisplays() {
		return [{ id: 1, isMain: true, x: 0, y: 0, width: 1024, height: 768, scaleFactor: 1 }];
	}
	override async getCursorPosition() {
		return { x: 200, y: 200 };
	}
	override async getAppState(pid: number, options?: AppStateOptions): Promise<WindowsAppStateRaw> {
		const windowId = options?.windowId ?? 10;
		const value = this.fields.get(windowId);
		if (pid !== 42 || value === undefined) throw new Error("window missing");
		const menu = [
			{ id: 1, role: "menu bar", label: null, value: null, actions: [], children: [2], frame: bounds },
			{ id: 2, role: "menu item", label: "File", value: null, actions: [], children: [3, 4], frame: bounds },
			{ id: 3, role: "menu item", label: "New", value: null, actions: ["AXPress"], children: [], frame: bounds },
			{ id: 4, role: "menu item", label: "Locked", value: null, actions: [], children: [], frame: bounds },
		];
		return {
			appName: app.name,
			bundleId: app.bundleId,
			pid,
			windowId,
			windowTitle: `Doc ${windowId}`,
			windowBounds: bounds,
			elements: options?.appOnly
				? menu
				: [
						{ id: 0, role: "text field", label: "Title", value, actions: [], children: [], frame: bounds },
						...(options?.includeMenuBar ? menu : []),
					],
		};
	}
	override async invokeMenu(pid: number, path: readonly string[], options?: { index?: number }) {
		this.writes.push({ pid, window: currentInputScope()?.target?.windowId, path, options });
		return { resolvedPath: path, action: "AXPress" };
	}
	override async setValue(_pid: number, id: number, value: string) {
		const win = currentInputScope()?.target?.windowId;
		this.writes.push([win, id, value, currentCursorIdentity()]);
		if (win !== undefined) this.fields.set(win, value);
	}
	override async click(point: Point) {
		this.writes.push(point);
	}
	override async scroll(options: { position?: Point }) {
		this.writes.push(options.position);
	}
	override async zoom(pid: number, scale: number, point?: Point) {
		this.writes.push([pid, scale, point, currentInputScope()?.target?.windowId]);
	}
}

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const close of cleanups.splice(0)) await close();
});

async function connect(claims?: WindowClaims, surfaces?: WindowsSurfaces, stop?: StopSwitch) {
	const driver = new Editors(surfaces);
	driver.recognizeWindowText = async () => ({ unavailable: "recognition-failed" });
	const paints: unknown[] = [];
	const cursorOverlay = new WindowsCursorOverlay({ enabled: false });
	cursorOverlay.showAt = async (...args) => {
		paints.push(args);
	};
	const computer = new WindowsHostComputer({ driver, cursorOverlay });
	const server = createWindowsMcpServer(computer, driver, stop, claims);
	const client = new Client({ name: "tester", version: "1" });
	const [left, right] = InMemoryTransport.createLinkedPair();
	cleanups.push(async () => {
		await client.close();
		await server.close();
		await computer.close();
	});
	await Promise.all([client.connect(left), server.connect(right)]);
	async function call(name: string, args: Record<string, unknown>, failure = false) {
		const result = await client.callTool({ name, arguments: args });
		const first = Array.isArray(result.content) ? result.content[0] : undefined;
		const text = String(first?.text);
		expect(result.isError === true, `${name}: ${text}`).toBe(failure);
		if (failure) return { error: text };
		return JSON.parse(text.split("\n")[0] ?? "") as Record<string, unknown>;
	}
	const observe = async (window_id = 10) =>
		(await call("get_app_state", { app: "Editor", window_id }))["observation_token"];
	return { driver, client, call, observe, paints, cursorOverlay, computer };
}

function launchable(driver: Editors, launchedPid = 42) {
	let running = false;
	let front = false;
	const closed: number[] = [];
	driver.fields.delete(11);
	driver.listApps = async () => (running ? [{ ...app, isFrontmost: front }] : []);
	driver.activeWindow = async () => (front ? ((await driver.listWindows())[0] ?? null) : null);
	driver.openApplication = async (_name, _file, _background, started) => {
		running = true;
		started?.({
			pid: launchedPid,
			async quit(windowId) {
				closed.push(windowId);
				running = false;
				return true;
			},
		});
	};
	return {
		closed,
		foreground(value: boolean) {
			front = value;
		},
	};
}

test("quit requires an exact launch receipt, not a matching name or a preexisting PID", async () => {
	const { call, driver } = await connect();
	const quit = { name: "Editor", quit: true };
	expect(await call("open_app", { name: "Editor" })).toMatchObject({ launched: false });
	await call("open_app", quit, true);
	const other = launchable(driver, 55);
	await call("open_app", { name: "Editor.exe", timeout_ms: 1 }, true);
	await call("open_app", quit, true);
	expect(other.closed).toEqual([]);
});

test("quit consumes the same connection's launch, refuses a busy app and revokes its token", async () => {
	const { call, driver } = await connect();
	const owned = launchable(driver);
	expect(await call("open_app", { name: "Editor.exe" })).toMatchObject({ launched: true, can_request_quit: true });
	const opened = await call("open_app", { name: "Editor" });
	expect(opened).toMatchObject({ launched: false, can_request_quit: true });
	const quit = { name: "Editor", quit: true };
	owned.foreground(true);
	await call("open_app", quit, true);
	owned.foreground(false);
	driver.fields.set(11, "someone opened this");
	await call("open_app", quit, true);
	driver.fields.delete(11);
	expect(owned.closed).toEqual([]);
	expect(await call("open_app", quit)).toMatchObject({ quit: true, pid: 42 });
	await call("open_app", quit, true);
	await call("click", { app: "Editor", observation_token: opened["observation_token"], x: 5, y: 5 }, true);
	expect(owned.closed).toEqual([10]);
});

test("a close that was delivered but did not exit cannot be repeated by cleanup", async () => {
	const { call, driver } = await connect();
	const owned = launchable(driver);
	const start = driver.openApplication;
	driver.openApplication = (name, file, background, started) =>
		start(name, file, background, (launch) =>
			started?.({
				pid: launch.pid,
				async quit(windowId) {
					await launch.quit(windowId);
					return false;
				},
			}),
		);
	await call("open_app", { name: "Editor" });
	expect(await call("open_app", { name: "Editor", quit: true })).toMatchObject({ quit: false });
	await call("run_script", { code: "return await apple.cleanUp();" });
	await call("open_app", { name: "Editor", quit: true }, true);
	expect(owned.closed).toEqual([10]);
});

test("script cleanup respects keep, worker ownership and the foreground before quitting its own app", async () => {
	const { call, driver } = await connect();
	const owned = launchable(driver);
	const cleanup = { code: "return await apple.cleanUp();" };
	await call("open_app", { name: "Editor" });
	owned.foreground(true);
	expect(await call("run_script", cleanup)).toMatchObject({ value: { kept: [{ app: "Editor" }] } });
	owned.foreground(false);
	await call("manage_workers", { op: "assign", worker_id: "hold", app: "Editor", window_id: 10 });
	await call("open_app", { name: "Editor", quit: true }, true);
	await call("manage_workers", { op: "release_session" });
	expect(owned.closed).toEqual([]);
	expect(await call("run_script", cleanup)).toMatchObject({ value: { quit: [{ app: "Editor", ok: true }] } });
	expect(owned.closed).toEqual([10]);
	await call("open_app", { name: "Editor" });
	await call("run_script", { code: `return await apple.cleanUp({keep:["42"]});` });
	await call("run_script", cleanup);
	await call("open_app", { name: "Editor", quit: true }, true);
	expect(owned.closed).toEqual([10]);
});

test("new_windows reports only fresh, unleased, titled direct children once and keeps the parent token", async () => {
	const dir = mkdtempSync(join(tmpdir(), "opencua-new-windows-"));
	try {
		const claims = new WindowClaims({ ownerPid: 51, stateDir: () => dir, identify: String });
		const other = new WindowClaims({ ownerPid: 52, stateDir: () => dir, identify: String });
		const { driver, call, observe } = await connect(claims);
		const docs = await driver.listWindows();
		let opened = false;
		driver.listWindows = async (options?: { includeUntitled?: boolean; includeOwners?: boolean }) => {
			const child = (id: number, title: string, ownerWindowId: number, processId = 42) => ({
				id,
				title,
				processId,
				bundleId: "editor",
				bounds,
				...(options?.includeOwners ? { ownerWindowId } : {}),
			});
			const windows = [child(12, "Existing", 10), child(13, opened ? "Now titled" : "", 10), ...docs];
			if (opened) {
				windows.unshift(
					child(14, "Sibling dialog", 11),
					child(15, "Foreign process", 10, 43),
					child(16, "Leased", 10),
					child(17, "", 10),
					child(18, "Preview", 10),
					child(19, "Nested", 18),
					{ id: 20, title: "Unowned", processId: 42, bundleId: "editor", bounds },
				);
			}
			return windows.filter((window) => options?.includeUntitled || window.title);
		};
		driver.click = async () => {
			driver.writes.push(currentInputScope()?.target?.windowId);
			if (opened) return;
			opened = true;
			other.claim({ appPid: 42, windowId: 16 }, "observed");
		};

		const click = { app: "Editor", observation_token: await observe(10), x: 30, y: 20 };
		const result = await call("click", click);
		expect(claims.holderOf(16)?.pid).toBe(52);
		expect(result["new_windows"]).toEqual([{ window_id: 18, title: "Preview", app: "editor", owner_window_id: 10 }]);
		expect(result["window_id"]).toBe(10);
		expect(typeof result["observation_token"]).toBe("string");
		expect(result["observation_token"]).not.toBe(click.observation_token);
		expect((await call("click", click, true))["error"]).toContain("STALE_REF");
		const next = await call("click", { ...click, observation_token: result["observation_token"] });
		expect(next["window_id"]).toBe(10);
		expect(next["new_windows"] ?? []).toEqual([]);
		expect(driver.writes).toEqual([10, 10]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("app_only exposes only a bound menu and cannot turn into a window token after an invocation or verification", async () => {
	const { call, driver } = await connect();
	const app = "Editor";
	expect((await call("get_app_state", { app, app_only: true }, true))["error"]).toContain("window_id");
	const query = { app, app_only: true, window_id: 11 };
	await call("get_app_state", { ...query, include_screenshot: true }, true);
	const view = await call("get_app_state", query);
	expect(view).toMatchObject({ app_only: true, window_id: 11, element_count: 4 });
	expect(JSON.stringify(view)).not.toContain("Title");
	const args = { app, observation_token: view["observation_token"] };
	await call("click", { ...args, x: 10, y: 20 }, true);
	await call("invoke_menu", { ...args, path: ["File", "Locked"] }, true);
	await call("invoke_menu", { ...args, path: ["Edit", "New"] }, true);
	await call(
		"run_steps",
		{
			...args,
			steps: [
				["invoke_menu", "File", "New"],
				["type_text", "no"],
			],
		},
		true,
	);
	expect(driver.writes).toEqual([]);
	await call("invoke_menu", { ...args, path: ["File", "New"], index: 1 }, true);
	const next = await call("invoke_menu", { ...args, path: ["File", "New"], index: 0 });
	expect(next).toMatchObject({
		app_only: true,
		window_id: 11,
		element_count: 4,
		invokeMenu: { resolvedPath: ["File", "New"], action: "AXPress" },
	});
	expect(driver.writes).toMatchObject([
		{ pid: 42, window: 11, path: ["File", "New"], options: { menuOnly: true, index: 0 } },
	]);
	await call("invoke_menu", { ...args, path: ["File", "New"] }, true);
	const checked = await call("verify_state", {
		app,
		observation_token: next["observation_token"],
		checks: [{ target: { label: "New" } }],
	});
	expect(checked).toMatchObject({ app_only: true, verified: true });
	await call(
		"set_value",
		{ app, observation_token: checked["observation_token"], element_id: 0, value: "blocked" },
		true,
	);
	expect(driver.writes).toHaveLength(1);
});

test("scripts can wait for a menu command and invoke it without a full window read", async () => {
	const { call, driver } = await connect();
	const result = await call("run_script", {
		code: `
		const doc = apple.app("Editor", {window: 11});
		await doc.observe({appOnly: true});
		await doc.waitFor({label:"New"});
		return (await doc.menu("File > New")).app_only;
	`,
	});
	expect(result).toMatchObject({ ok: true, value: true });
	expect(driver.writes).toMatchObject([{ window: 11, options: { menuOnly: true } }]);
});

test("a menu token in another parallel lane cannot permit partial input", async () => {
	const { call, driver, observe } = await connect();
	const first = await observe(10);
	const menu = await call("get_app_state", { app: "Editor", window_id: 11, app_only: true });
	await call(
		"run_parallel",
		{
			lanes: [
				{ id: "a", observation_token: first, steps: [["set_value", 0, "no"]] },
				{ id: "b", observation_token: menu["observation_token"], steps: [["type_text", "no"]] },
			],
		},
		true,
	);
	expect(driver.writes).toEqual([]);
	await call(
		"run_parallel",
		{
			include_screenshot: true,
			lanes: [
				{ id: "a", observation_token: first, steps: [["set_value", 0, "no"]] },
				{ id: "b", observation_token: menu["observation_token"], steps: [["invoke_menu", "File", "New"]] },
			],
		},
		true,
	);
	expect(driver.writes).toEqual([]);
	const full = await call("get_app_state", { app: "Editor", window_id: 11, include_menu_bar: true });
	expect(full["element_count"]).toBe(5);
	expect(JSON.stringify(full)).toContain("Title");
});

test("Windows diagnostics probe the worker without exposing titles or claiming app permissions", async () => {
	const driver = new Editors();
	const report = await windowsSelfCheck(driver);
	expect(report.nativeWorker).toEqual({ available: true, windows: 2 });
	expect(report).toHaveProperty("desktop", { status: "interactive", session_id: 1 });
	expect(JSON.stringify(report)).not.toContain("Doc 10");
	expect(driver.writes).toEqual([]);
});

test("an unsupported URL target blocks the whole batch and every parallel lane before input", async () => {
	const { call, driver, observe } = await connect();
	const first = await observe(10);
	const second = await observe(11);
	const write = { type: "set_value", element_index: "0", value: "must not run" };
	const navigate = { type: "open_url", url: "https://example.invalid/" };
	await call("run_steps", { app: "Editor", observation_token: first, steps: [write, navigate] }, true);
	expect(driver.writes).toEqual([]);
	await call(
		"run_parallel",
		{
			lanes: [
				{ id: "writer", observation_token: first, steps: [write] },
				{ id: "browser", observation_token: second, steps: [navigate] },
			],
		},
		true,
	);
	expect(driver.writes).toEqual([]);
	await call("verify_state", { app: "Editor", observation_token: first });
	await call("verify_state", { app: "Editor", observation_token: second });
});

test("surface cannot launch arbitrary local files or close a person's own HWND", async () => {
	const { call, client, driver } = await connect();
	expect((await client.listTools()).tools.map((tool) => tool.name)).toContain("surface");
	await call("surface", { op: "open", url: "file:///C:/Users/test/private.txt", frame: [0, 0, 800, 600] }, true);
	await call("surface", { op: "open", url: "https://example.invalid", frame: [0, 0, 10, 10] }, true);
	await call("surface", { op: "close", pid: 42 }, true);
	await call("surface", { op: "listen", pid: 42 }, true);
	expect(driver.writes).toEqual([]);
});

async function openBoardSession(claims?: WindowClaims) {
	let profile = "";
	let exit!: () => Promise<void>;
	const surface = new WindowsSurfaces((directory) => {
		profile = directory;
		const child = spawn(
			process.execPath,
			[
				"-e",
				`
		import { createInterface } from "node:readline";
		for await (const line of createInterface({input: process.stdin})) {
			const { id, method, params } = JSON.parse(line);
			if (method === "open" && !params.url.endsWith("/board.html")) throw Error("not the board");
			if (method === "navigate" && params.url !== "https://example.invalid/next") throw Error("wrong destination");
			const result = method === "open" ? { pid: process.pid, windowId: 333 } :
				method === "navigate" ? { navigated: true, windowId: 333 } : { playing: false };
			console.log(JSON.stringify({ id, result }));
		}
	`,
			],
			{ stdio: ["pipe", "pipe", "ignore"], windowsHide: true, env: process.env },
		);
		exit = async () => {
			const closed = once(child, "close");
			child.stdin.end();
			await closed;
		};
		return child;
	});
	const a = await connect(claims, surface);
	const listEditors = a.driver.listWindows.bind(a.driver);
	const readEditor = a.driver.getAppState.bind(a.driver);
	const inventory = async () =>
		surface
			.pids()
			.map((processId) => ({ id: 333, processId, title: "opencua board", bundleId: "OpenCuaSurface", bounds }));
	a.driver.listWindows = inventory;
	const opened = await a.call("surface", { op: "open", url: "opencua:board", frame: [100, 80, 500, 300] });
	const pid = opened["pid"];
	if (typeof pid !== "number") throw new Error("missing helper pid");
	expect(opened).toMatchObject({ app: String(pid), window_id: 333, pointers: "multi", window_bounds: bounds });
	const editor = await a.driver.getAppState(42);
	a.driver.getAppState = async (current, options) => {
		if (current !== pid || options?.windowId !== 333) throw new Error("wrong window");
		return { ...editor, appName: "OpenCuaSurface", bundleId: "OpenCuaSurface", pid: current, windowId: 333 };
	};
	const replaceWithEditor = () => {
		a.driver.fields.set(333, "replacement");
		a.driver.listWindows = listEditors;
		a.driver.getAppState = readEditor;
	};
	return { a, pid, inventory, exit, profile, surface, replaceWithEditor };
}

test.each(["pipe exit", "explicit close"])("owned board %s releases its window", async (mode) => {
	const dir = mkdtempSync(join(tmpdir(), "opencua-board-claims-"));
	const claims = new WindowClaims({ ownerPid: 51, stateDir: () => dir, identify: String });
	const other = new WindowClaims({ ownerPid: 52, stateDir: () => dir, identify: String });
	try {
		const { a, pid, exit, profile, surface } = await openBoardSession(claims);
		const hidden: string[] = [];
		a.cursorOverlay.hide = async (label = "") => {
			hidden.push(label);
		};
		const worker = { worker_id: "painter" };
		const assigned = await a.call("manage_workers", { op: "assign", ...worker, app: String(pid), window_id: 333 });
		expect(other.holderOf(333)?.pid).toBe(51);
		expect(a.computer.getInputObservation(pid, 333)).toBeDefined();
		expect(existsSync(profile)).toBe(true);
		if (mode === "pipe exit") await exit();
		else await a.call("surface", { op: "close", pid });
		expect(surface.pids()).toEqual([]);
		expect((await a.call("manage_workers", { op: "list" }))["workers"]).toEqual([]);
		expect(other.holderOf(333)).toBeUndefined();
		expect(hidden).toEqual(["painter"]);
		expect(a.computer.getInputObservation(pid, 333)).toBeUndefined();
		await a.call(
			"run_worker",
			{ ...worker, observation_token: assigned["observation_token"], steps: [{ type: "click", x: 5, y: 5 }] },
			true,
		);
		expect(a.driver.writes).toEqual([]);
		await surface.dispose();
		expect(existsSync(profile)).toBe(false);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("an owned board closing during observation cannot publish a late token", async () => {
	const { a, pid, exit } = await openBoardSession();
	const read = a.driver.getAppState.bind(a.driver);
	a.driver.getAppState = async (...args) => {
		const state = await read(...args);
		await exit();
		return state;
	};
	const failure = await a.call("get_app_state", { app: String(pid), window_id: 333 }, true);
	expect(failure["error"]).toContain("closed or replaced");
	expect(a.computer.getInputObservation(pid, 333)).toBeUndefined();
});

test("an owned board exit revokes passive token reads even before a replacement is observed", async () => {
	const { a, pid, exit } = await openBoardSession();
	const app = String(pid);
	const observed = await a.call("get_app_state", { app, window_id: 333 });
	const find = { app, observation_token: observed["observation_token"], query: { label: "Title" } };
	expect((await a.call("find_elements", find))["matches"]).toHaveLength(1);
	await exit();
	expect((await a.call("find_elements", find, true))["error"]).toContain("STALE_REF");
});

test("an owned board exiting after HWND reuse preserves the replacement worker and its token", async () => {
	const { a, pid, exit, replaceWithEditor } = await openBoardSession();
	const old = await a.call("get_app_state", { app: String(pid), window_id: 333 });
	replaceWithEditor();
	const worker = { worker_id: "replacement" };
	const assigned = await a.call("manage_workers", { ...worker, op: "assign", app: "Editor", window_id: 333 });
	await exit();
	expect(a.computer.getInputObservation(pid, 333)).toBeUndefined();
	expect(a.computer.getInputObservation(42, 333)?.windowId).toBe(333);
	await a.call("verify_state", { observation_token: old["observation_token"], app: String(pid) }, true);
	await a.call("run_worker", {
		...worker,
		observation_token: assigned["observation_token"],
		steps: [{ type: "click", x: 5, y: 5 }],
	});
	expect(a.driver.writes).toEqual([{ x: 105, y: 85 }]);
});

test("the owned-window pipe and native list must agree; other connections cannot observe the host", async () => {
	const { a, pid, inventory } = await openBoardSession();
	const b = await connect();
	b.driver.listWindows = inventory;
	const surfaceState = await a.call("get_app_state", { app: String(pid), window_id: 333 });
	const observation_token = surfaceState["observation_token"];
	const navigate = (url: string) => ({ type: "open_url", url });
	await a.call(
		"run_steps",
		{
			app: String(pid),
			observation_token,
			steps: [{ type: "set_value", element_index: "0", value: "must not run" }, navigate("file:///C:/private")],
		},
		true,
	);
	expect(a.driver.writes).toEqual([]);
	const request = { app: String(pid), observation_token, steps: [navigate("https://EXAMPLE.invalid/next")] };
	await a.call("run_steps", { ...request, steps: [...request.steps, { type: "click", x: 20, y: 20 }] }, true);
	expect(a.driver.writes).toEqual([]);
	expect(await a.call("run_steps", request)).toMatchObject({ ok: true, window_id: 333 });
	expect((await a.call("run_steps", request, true))["error"]).toContain("STALE_REF");
	const denied = await b.call("get_app_state", { app: String(pid), window_id: 333 }, true);
	expect(denied["error"]).toContain("not owned");
	expect((await b.call("list_windows", { app: String(pid) }))["windows"]).toEqual([]);
	const query = { source: `tell application "${pid}" to get id of front window` };
	expect(await a.call("run_applescript", query)).toMatchObject({ result: "333" });
	expect((await b.call("run_applescript", query, true))["error"]).toContain("not owned");
	await b.call("surface", { op: "close", pid }, true);
	expect((await a.call("surface", { op: "listen", pid, duration_ms: 50 }))["playing"]).toBe(false);
	expect(await a.call("surface", { op: "close", pid })).toMatchObject({ closed: pid, open: [] });
	expect(await inventory()).toEqual([]);
});

test("literal window queries return Z-order metadata without replacing an observation or dispatching input", async () => {
	const { call, observe, driver } = await connect();
	const observation_token = await observe(11);
	const query = (expression: string) =>
		call("run_applescript", { source: `tell application "Editor.exe" to ${expression}` });
	expect(await query("get name of every window")).toMatchObject({ ok: true, result: "Doc 10, Doc 11" });
	expect(await query("count windows")).toMatchObject({ result: "2" });
	expect(await query("bounds of window 2")).toMatchObject({ result: "100, 80, 600, 380" });
	expect(
		await call("run_applescript", { source: 'Application("Editor").windows[1].id()', language: "javascript" }),
	).toMatchObject({ result: "11" });
	expect(
		await call("run_script", {
			code: `return (await apple.osascript('tell application "42" to name of front window')).result;`,
		}),
	).toMatchObject({ ok: true, value: "Doc 10" });
	expect(driver.writes).toEqual([]);
	await call("set_value", { app: "Editor", observation_token, element_id: 0, value: "after" });
	expect([...driver.fields.values()]).toEqual(["one", "after"]);
});

test("a nonliteral or compound script cannot reach the Windows driver", async () => {
	const { call, driver } = await connect();
	let reads = 0;
	const inventory = driver.listWindows.bind(driver);
	driver.listWindows = () => {
		reads++;
		return inventory();
	};
	for (const source of [
		'tell application "Editor" to activate',
		'tell application "Editor" to count windows\ndo shell script "echo nope"',
		'tell application ("Edi" & "tor") to get name of every window',
		'tell application "Editor" to name of window 0',
	]) {
		await call("run_applescript", { source }, true);
	}
	await call(
		"run_applescript",
		{ language: "javascript", source: 'Application("Editor").windows.name(); foo()' },
		true,
	);
	expect(reads).toBe(0);
	expect(driver.writes).toEqual([]);
});

test("window queries cannot bypass worker ownership or silently skip a reserved window", async () => {
	const { call } = await connect();
	await call("manage_workers", { op: "assign", worker_id: "other", app: "Editor", window_id: 11 });
	const source = 'tell application "Editor" to get name of every window';
	expect((await call("run_applescript", { source }, true))["error"]).toContain("different worker");
	expect(await call("run_applescript", { source: 'tell application "Editor" to get id of window 1' })).toMatchObject({
		result: "10",
	});
	await call("run_applescript", { source: 'tell application "Editor" to get id of window 2' }, true);
	expect((await call("list_windows", {}))["windows"]).toMatchObject([{ id: 10 }]);
});

test("window queries refuse ambiguous apps and discard late answers", async () => {
	const { call, driver } = await connect();
	const source = 'tell application "Editor" to get name of front window';
	const inventory = await driver.listWindows();
	driver.listWindows = async () => inventory.map((w) => ({ ...w, processId: w.id }));
	expect((await call("run_applescript", { source }, true))["error"]).toContain("Ambiguous");
	driver.listWindows = () => new Promise((resolve) => setTimeout(() => resolve(inventory), 50));
	const late = await call("run_applescript", { source, timeout_ms: 1 }, true);
	expect(late["error"]).not.toContain("Doc 10");
});

test("takeover invalidates app, worker and screen tokens on resume, including reads while stopped", async () => {
	const dir = mkdtempSync(join(tmpdir(), "opencua-stop-tokens-"));
	try {
		const stop = new StopSwitch(dir);
		const { driver, call, observe } = await connect(undefined, undefined, stop);
		driver.screenHit = async () => ({ pid: 42, windowId: 10 });
		const worker = { worker_id: "other" };
		const assigned = await call("manage_workers", { ...worker, op: "assign", app: "Editor", window_id: 11 });
		const screen = await call("get_app_state", { app: "screen:1" });
		const before = await observe();
		const set = (observation_token: unknown, fail = true) =>
			call("set_value", { observation_token, element_id: 0, value: "after" }, fail);
		stop.stop("fixture", "cli");
		expect((await set(before))["error"]).toContain("user stopped");
		stop.resume();
		await set(before);
		await call("click", { app: "screen:1", observation_token: screen["observation_token"], x: 130, y: 100 }, true);
		const steps = [{ action: "set_value", element_id: 0, value: "worker" }];
		await call("run_worker", { ...worker, observation_token: assigned["observation_token"], steps }, true);
		stop.stop("read only", "cli");
		const during = await observe();
		stop.resume();
		await set(during);
		expect(driver.writes).toEqual([]);
		await set(await observe(), false);
		const fresh = await call("manage_workers", { ...worker, op: "observe" });
		await call("run_worker", { ...worker, observation_token: fresh["observation_token"], steps });
		expect([...driver.fields.values()]).toEqual(["after", "worker"]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a Windows takeover completed between MCP requests still expires the observation", async () => {
	const dir = mkdtempSync(join(tmpdir(), "opencua-resume-"));
	try {
		const { observe, call, driver } = await connect(undefined, undefined, new WindowsStopSwitch(dir));
		const observation_token = await observe();
		const otherProcess = new WindowsStopSwitch(dir);
		otherProcess.stop("takeover", "cli");
		otherProcess.resume();
		await call("set_value", { observation_token, element_id: 0, value: "stale" }, true);
		expect(driver.writes).toEqual([]);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test.each(["noninteractive", "unknown"])("a %s desktop refuses screen reads before capture", async (status) => {
	const { driver, client, call } = await connect();
	const detail = "private-session-probe-detail";
	driver.desktopSession = async () => {
		if (status === "unknown") throw new Error(detail);
		return { sessionId: 0, interactive: false };
	};
	let captures = 0;
	driver.screenshot = async () => {
		captures++;
		throw new Error("Unexpected desktop read");
	};

	const desktop = status === "unknown" ? { status } : { status, session_id: 0 };
	const report = await windowsSelfCheck(driver);
	const capabilities = await call("get_capabilities", {});
	expect(report.nativeWorker.available).toBe(true);
	expect(report).toHaveProperty("desktop", desktop);
	expect(capabilities["desktop"]).toEqual(desktop);
	expect(JSON.stringify([report, capabilities])).not.toContain(detail);

	for (const request of [
		{ name: "get_app_state", arguments: { app: "screen" } },
		{ name: "find_elements", arguments: { app: "screen:1", query: { label: "Doc 10" } } },
		{ name: "get_app_state", arguments: { app: "screen:1", profile: "visual" } },
	]) {
		const result = await client.callTool(request);
		expect(result.isError).toBe(true);
		expect(result.content).toEqual([{ type: "text", text: expect.any(String) }]);
		const reply = JSON.stringify(result);
		expect(reply).not.toContain("observation_token");
		expect(reply).not.toContain(detail);
		expect(captures).toBe(0);
	}
});

test("switching interactive sessions consumes the screen token before hit testing", async () => {
	const { driver, call } = await connect();
	let sessionId = 1;
	let hits = 0;
	driver.desktopSession = async () => ({ sessionId, interactive: true });
	driver.screenHit = async () => {
		hits++;
		return { pid: 42, windowId: 10 };
	};
	const app = "screen:1";
	const observe = async () => (await call("get_app_state", { app }))["observation_token"];
	const click = { app, observation_token: await observe(), x: 130, y: 100 };
	expect(typeof click.observation_token).toBe("string");
	sessionId = 2;
	await call("click", click, true);
	// Returning to the original desktop must not make the spent token usable again.
	sessionId = 1;
	await call("click", click, true);
	expect(hits).toBe(0);
	expect(driver.writes).toEqual([]);

	sessionId = 2;
	const fresh = await observe();
	expect(fresh).not.toBe(click.observation_token);
	const clicked = await call("click", { ...click, observation_token: fresh });
	expect(clicked).toMatchObject({ pid: 42, window_id: 10, app: "Editor" });
	expect(hits).toBeGreaterThan(0);
	expect(driver.writes).toEqual([{ x: 130, y: 100 }]);
});

test("screen search and global point actions hand off to the observed HWND only once", async () => {
	const { driver, call } = await connect();
	driver.screenHit = async () => ({ pid: 42, windowId: 10 });
	const app = "screen:1";
	const found = await call("find_elements", { app, query: { label: "Doc 10" } });
	expect(found).toMatchObject({ surface: app, found: true, matches: [{ window_id: 10, pid: 42 }] });
	const click = { app, observation_token: found["observation_token"], x: 130, y: 100 };
	const clicked = await call("click", click);
	expect(clicked).toMatchObject({ pid: 42, window_id: 10, app: "Editor" });
	await call("click", click, true);
	await call("click", { app: "Editor", observation_token: clicked["observation_token"], x: 30, y: 20 });
	const screen = await call("get_app_state", { app });
	await call("scroll", { ...click, observation_token: screen["observation_token"], direction: "down" });
	expect(driver.writes).toEqual(Array(3).fill({ x: 130, y: 100 }));
});

function screenBarrier() {
	const gate = new EventEmitter();
	const entered = once(gate, "entered");
	const released = once(gate, "released");
	return {
		async hold() {
			gate.emit("entered");
			await released;
		},
		async during<T>(work: () => Promise<T>) {
			await entered;
			try {
				return await work();
			} finally {
				gate.emit("released");
			}
		},
	};
}

test.each(["live", "spent"])("a late screen read cannot supersede a %s screen:1 search", async (state) => {
	const { driver, call } = await connect();
	const gate = screenBarrier();
	driver.getCursorPosition = async () => {
		await gate.hold();
		return { x: 200, y: 200 };
	};
	driver.screenHit = async () => ({ pid: 42, windowId: 10 });
	const older = call("get_app_state", { app: "screen" }, true);
	const click = await gate.during(async () => {
		const app = "screen:1";
		const found = await call("find_elements", { app, query: { label: "Doc 10" } });
		const args = { app, observation_token: found["observation_token"], x: 130, y: 100 };
		if (state === "spent") await call("click", args);
		return args;
	});
	expect((await older)["error"]).toContain("STALE_REF");
	await call("click", click, state === "spent");
	expect(driver.writes).toEqual([{ x: 130, y: 100 }]);
});

test.each(["screen:1", "screen:2"])("a screen:1 handoff rechecks its display after observing %s", async (app) => {
	const { driver, call } = await connect();
	const displays = await driver.listDisplays();
	driver.listDisplays = async () => [
		...displays,
		{ id: 2, isMain: false, x: 1024, y: 0, width: 1024, height: 768, scaleFactor: 1 },
	];
	const gate = screenBarrier();
	driver.screenHit = async () => {
		await gate.hold();
		return { pid: 42, windowId: 10 };
	};
	const first = await call("get_app_state", { app: "screen" });
	const click = { app: "screen:1", observation_token: first["observation_token"], x: 130, y: 100 };
	const sameDisplay = app === click.app;
	const pending = call("click", click, sameDisplay);
	const fresh = await gate.during(() => call("get_app_state", { app }));
	const result = await pending;
	if (sameDisplay) {
		expect(result["error"]).toContain("STALE_REF");
		expect(driver.writes).toEqual([]);
		await call("click", { ...click, observation_token: fresh["observation_token"] });
	}
	expect(driver.writes).toEqual([{ x: 130, y: 100 }]);
});

test.each(["screen:1", "screen:2"])("a screen:1 hover withholds the click only if superseded by %s", async (app) => {
	const { driver, call } = await connect();
	const main = { id: 1, x: 0, y: 0, width: 500, height: 768, scaleFactor: 1, isMain: true };
	driver.listDisplays = async () => [main, { ...main, id: 2, x: 500, isMain: false }];
	driver.screenHit = async () => ({ pid: 42, windowId: 10 });
	const gate = screenBarrier();
	driver.move = async (point) => {
		driver.writes.push({ hover: point });
		await gate.hold();
	};
	const first = await call("get_app_state", { app: "screen:1" });
	const point = { x: 130, y: 100 };
	const sameDisplay = app === "screen:1";
	const pending = call(
		"click",
		{ app: "screen:1", observation_token: first["observation_token"], hover_first: true, ...point },
		sameDisplay,
	);
	const fresh = await gate.during(() => call("find_elements", { app, query: { label: "Doc 10" } }));
	const result = await pending;
	if (sameDisplay) {
		expect(result["error"]).toContain("POST_ACTION_ERROR");
		expect(result["error"]).toContain('"delivery":"sent"');
		expect(result["error"]).toContain('"retry":"unsafe"');
	}
	const sent = sameDisplay ? [{ hover: point }] : [{ hover: point }, point];
	expect(driver.writes).toEqual(sent);
	const next = { x: sameDisplay ? 140 : 540, y: 100 };
	await call("click", { app, observation_token: fresh["observation_token"], ...next });
	expect(driver.writes).toEqual([...sent, next]);
});

test.each(["preflight", "post-delivery"])("a screen refresh during %s stops only unsent input", async (phase) => {
	const { driver, call } = await connect();
	const app = "screen:1";
	const first = await call("get_app_state", { app });
	const gate = screenBarrier();
	const preflight = phase === "preflight";
	const list = driver.listWindows.bind(driver);
	let ownerReads = 0;
	driver.listWindows = async (options?: { includeOwners?: boolean }) => {
		if (options?.includeOwners) {
			ownerReads++;
			if (ownerReads === (preflight ? 1 : 2)) await gate.hold();
		}
		return list();
	};
	driver.screenHit = async () => ({ pid: 42, windowId: 10 });
	const point = { x: 130, y: 100 };
	const pending = call("click", { app, observation_token: first["observation_token"], ...point }, preflight);
	const sent = preflight ? [] : [point];
	const fresh = await gate.during(() => {
		expect(driver.writes).toEqual(sent);
		return call("find_elements", { app, query: { label: "Doc 10" } });
	});
	const result = await pending;
	if (preflight) expect(result["error"]).toContain('"delivery":"not_sent"');
	else expect(result).toMatchObject({ pid: 42, window_id: 10 });
	expect(driver.writes).toEqual(sent);
	const next = { x: 140, y: 100 };
	await call("click", { app, observation_token: fresh["observation_token"], ...next });
	expect(driver.writes).toEqual([...sent, next]);
});

test("a cancelled screen read cannot replace the last usable observation", async () => {
	const { driver, client, call } = await connect();
	const app = "screen:1";
	const first = await call("get_app_state", { app });
	const gate = screenBarrier();
	const list = driver.listWindows.bind(driver);
	driver.listWindows = async () => {
		await gate.hold();
		return list();
	};
	driver.screenHit = async () => ({ pid: 42, windowId: 10 });
	const controller = new AbortController();
	const pending = client.callTool({ name: "get_app_state", arguments: { app } }, undefined, {
		signal: controller.signal,
	});
	await gate.during(async () => {
		controller.abort("cancel screen read");
		await expect(pending).rejects.toThrow("cancel screen read");
	});
	// The SDK drops cancelled replies. Drain the in-memory handler and confirm it finished before using the token.
	await setImmediate();
	expect(await call("get_tool_usage", {})).toMatchObject({ by_tool: { get_app_state: { calls: 2 } } });
	await call("click", { app, observation_token: first["observation_token"], x: 130, y: 100 });
	expect(driver.writes).toEqual([{ x: 130, y: 100 }]);
});

test("a screen search cannot authorize a nonmatching window or a replaced document", async () => {
	const { driver, call } = await connect();
	driver.screenHit = async () => ({ pid: 42, windowId: 10 });
	const app = "screen";
	const find = (label: string) => call("find_elements", { app, query: { label } });
	const click = (result: Record<string, unknown>) =>
		call("click", { app, observation_token: result["observation_token"], x: 120, y: 120 }, true);
	await click(await find("Doc 11"));
	await click(await find("missing document"));
	const record = await find("Doc 10");
	const rows = await driver.listWindows();
	driver.listWindows = async () => rows.map((row) => ({ ...row, title: "replaced" }));
	await click(record);
	expect(driver.writes).toEqual([]);
});

test("only this connection's marked cursor can be ignored as a screen cover", async () => {
	const { driver, call, cursorOverlay } = await connect();
	cursorOverlay.processId = () => 1234;
	const rows = await driver.listWindows();
	const cover = { id: 101, title: "", bundleId: "overlay", bounds, processId: 1234, cursorOverlay: true };
	driver.listWindows = async () => [cover, ...rows];
	driver.screenHit = async (_point, cursorPid) => {
		expect(cursorPid).toBe(1234);
		return { pid: 42, windowId: 10 };
	};
	const app = "screen:1";
	const click = async (failure: boolean) => {
		const state = await call("get_app_state", { app });
		await call("click", { app, x: 130, y: 110, observation_token: state["observation_token"] }, failure);
	};
	await click(false);
	cover.processId = 1235;
	await click(true);
	cover.processId = 1234;
	cover.cursorOverlay = false;
	await click(true);
	expect(driver.writes).toEqual([{ x: 130, y: 110 }]);
});

test("screen tokens refuse changed stacking, display, reservation and bounds without falling through", async () => {
	const { driver, call } = await connect();
	const app = "screen:1";
	const observe = async () => (await call("get_app_state", { app }))["observation_token"];
	const refuse = async (token: unknown, x = 130) => call("click", { app, observation_token: token, x, y: 100 }, true);
	const inventory = await driver.listWindows();
	const displays = await driver.listDisplays();
	driver.screenHit = async () => ({ pid: 42, windowId: 10 });
	const old = await observe();
	const newest = await observe();
	await refuse(old);
	await refuse(newest, 1024);
	await refuse(newest);
	const covered = await observe();
	driver.screenHit = async () => ({ pid: 42, windowId: 11 });
	await refuse(covered);
	driver.screenHit = async () => ({ pid: 42, windowId: 10 });
	const moved = await observe();
	driver.listWindows = async () => inventory.map((w) => ({ ...w, bounds: { ...w.bounds, x: 110 } }));
	await refuse(moved);
	driver.listWindows = async () => inventory;
	const scaled = await observe();
	driver.listDisplays = async () => displays.map((d) => ({ ...d, scaleFactor: 2 }));
	await refuse(scaled);
	const reserved = await observe();
	await call("manage_workers", { op: "assign", worker_id: "busy", app: "Editor", window_id: 10 });
	await refuse(reserved);
	const obscured = await observe();
	await call("manage_workers", { op: "release_session" });
	driver.screenHit = async () => ({ pid: 42, windowId: 11 });
	await refuse(obscured);
	expect(driver.writes).toEqual([]);
});

test("screen visual profile defaults to physical pixels unless include_screenshot overrides it", async () => {
	const { driver, client } = await connect();
	const displays = await driver.listDisplays();
	const region = { x: -1440, y: -120, width: 1440, height: 900 };
	driver.listDisplays = async () => [...displays, { id: 2, isMain: false, ...region, scaleFactor: 1.5 }];
	let captures = 0;
	driver.screenshot = async (options) => {
		expect(options?.region).toEqual(region);
		captures++;
		const data = Buffer.from(`screen:2 frame ${captures}`);
		return { data, mimeType: "image/png", width: region.width, height: region.height };
	};

	for (const [options, images] of [
		[{}, 0],
		[{ profile: "fast" }, 0],
		[{ profile: "visual", include_screenshot: false }, 0],
		[{ profile: "visual" }, 1],
		[{ profile: "full", include_screenshot: true }, 1],
	] as const) {
		const before = captures;
		const result = await client.callTool({ name: "get_app_state", arguments: { app: "screen:2", ...options } });
		expect(result.isError).not.toBe(true);
		expect(captures - before).toBe(images);
		if (!Array.isArray(result.content)) throw new Error("Missing screen content");
		const [text, ...frames] = result.content;
		expect(text?.type).toBe("text");
		const state = JSON.parse(text.text.split("\n")[0]);
		expect(frames).toHaveLength(images);
		if (images === 0) {
			expect(state).not.toHaveProperty("image_scale");
		} else {
			expect(state.image_scale).toBe(1);
			expect(frames[0]).toMatchObject({
				type: "image",
				mimeType: "image/png",
				data: Buffer.from(`screen:2 frame ${before + 1}`).toString("base64"),
			});
		}
	}
});

test("a display capture discards its pixels on scale, dimension, or mid-capture lease changes", async () => {
	const dir = mkdtempSync(join(tmpdir(), "opencua-display-"));
	cleanups.push(async () => rmSync(dir, { recursive: true, force: true }));
	const reader = new WindowClaims({ ownerPid: 801, stateDir: () => dir, identify: String });
	const other = new WindowClaims({ ownerPid: 802, stateDir: () => dir, identify: String });
	const { driver, call, client } = await connect(reader);
	const request = { app: "screen:1", include_screenshot: true };
	const displays = await driver.listDisplays();
	let scale = 1;
	let mode = "ok";
	const data = Buffer.from("synthetic display");
	driver.listDisplays = async () => displays.map((d) => ({ ...d, scaleFactor: scale }));
	driver.screenshot = async (options) => {
		expect(options?.region).toEqual({ x: 0, y: 0, width: 1024, height: 768 });
		if (mode === "scale") scale = 2;
		if (mode === "lease") other.claim({ appPid: 42, windowId: 10 }, "observed");
		return { data, mimeType: "image/png", width: mode === "size" ? 1023 : 1024, height: 768 };
	};
	expect((await client.callTool({ name: "get_app_state", arguments: request })).content).toMatchObject([
		{ type: "text" },
		{ type: "image", data: data.toString("base64") },
	]);
	for (mode of ["scale", "size", "lease"]) {
		const failed = await call("get_app_state", request, true);
		expect(failed["error"]).not.toContain(data.toString("base64"));
	}
});

test("a display observation cannot reveal a reserved window through metadata or pixels", async () => {
	const { call, driver } = await connect();
	let captures = 0;
	driver.screenshot = async () => {
		captures++;
		throw new Error("Unexpected desktop read");
	};
	await call("manage_workers", { op: "assign", worker_id: "other", app: "Editor", window_id: 11 });
	expect((await call("get_app_state", { app: "screen:1" }))["windows"]).toMatchObject([{ id: 10 }]);
	await call("get_app_state", { app: "screen:1", include_screenshot: true }, true);
	expect(captures).toBe(0);
	const inventory = await driver.listWindows();
	const untitled = inventory.map((row) => (row.id === 11 ? { ...row, title: "" } : row));
	driver.listWindows = async (options?: { includeUntitled?: boolean }) =>
		options?.includeUntitled ? untitled : untitled.filter((w) => w.title);
	await call("get_app_state", { app: "screen:1", include_screenshot: true }, true);
	expect(captures).toBe(0);
});

test("Spaces reads use only accessible windows and never switch the person's desktop", async () => {
	const { call, driver } = await connect();
	const inventory = await driver.listWindows();
	driver.listWindows = async () =>
		inventory.map((w) => ({
			...w,
			desktopId: w.id === 10 ? "desktop-a" : "desktop-b",
			space: w.id === 10 ? "current" : "other",
		}));
	const code = `const s = apple.spaces();
		return {active: await s.active(), displays: await s.displays(), layout: await s.layout()};`;
	const result = await call("run_script", { code, read_only: true });
	expect(result).toMatchObject({
		ok: true,
		value: {
			active: { activeSpaceId: 1, type: 0 },
			displays: [
				{
					currentSpaceId: 1,
					spaces: [
						{ id: 1, uuid: "desktop-a" },
						{ id: 2, uuid: "desktop-b" },
					],
				},
			],
			layout: [
				{
					spaces: [
						{ current: true, windows: [10] },
						{ current: false, windows: [11] },
					],
				},
			],
		},
	});
	expect(await call("get_app_state", { app: "screen:1" })).toMatchObject({ windows: [{ id: 10 }] });
	const show = await call("run_script", {
		code: `const s=apple.spaces(); const here=await s.show(10);
			try { await s.show(11); } catch (error) { return [here, error.refused]; }`,
	});
	expect(show).toMatchObject({ value: [{ shown: true, already: true, window_id: 10 }, "unsupported-on-windows"] });
	await call("manage_workers", { op: "assign", worker_id: "other", app: "Editor", window_id: 11 });
	const reserved = await call("run_script", { code, read_only: true });
	expect(reserved).toMatchObject({ value: { layout: [{ spaces: [{ windows: [10] }] }] } });
	expect(JSON.stringify(reserved)).not.toContain("desktop-b");
	expect(driver.writes).toEqual([]);
});

test("when desktop membership is unavailable Spaces never labels a window as current", async () => {
	const { call } = await connect();
	const result = await call("run_script", {
		read_only: true,
		code: "const s=apple.spaces(); return [await s.active(), await s.layout(), await s.displays()];",
	});
	expect(result).toMatchObject({ ok: true, value: [{ reason: expect.any(String) }, [], []] });
});

test("conflicting current desktop IDs do not choose one based on window order", async () => {
	const { call, driver } = await connect();
	const inventory = await driver.listWindows();
	driver.listWindows = async () => inventory.map((w) => ({ ...w, desktopId: `desktop-${w.id}`, space: "current" }));
	const result = await call("run_script", { code: "return await apple.spaces().active();" });
	expect(result).toMatchObject({ ok: true, value: { reason: expect.stringMatching(/ambiguous/) } });
});

test("current tool windows without a GUID appear only with independent evidence for the current desktop", async () => {
	const { call, driver } = await connect();
	const inventory = await driver.listWindows();
	driver.listWindows = async () =>
		inventory.map((w) => ({ ...w, space: "current", ...(w.id === 10 ? { desktopId: "desktop-a" } : {}) }));
	const code = "return await apple.spaces().layout();";
	const layout = await call("run_script", { code, read_only: true });
	expect(layout).toMatchObject({ value: [{ spaces: [{ current: true, windows: [10, 11] }] }] });
	await call("manage_workers", { op: "assign", worker_id: "other", app: "Editor", window_id: 10 });
	const hidden = await call("run_script", { code, read_only: true });
	expect(hidden).toMatchObject({ value: [] });
});

test("publishes agent tools without losing the original Windows spellings", async () => {
	const { client, call } = await connect();
	const { tools } = await client.listTools();
	const names = tools.map(({ name }) => name);
	const observation = tools.find(({ name }) => name === "get_app_state")?.inputSchema.properties;
	expect(observation).toHaveProperty("window_id");
	expect(observation).not.toHaveProperty("action_goal");
	const capabilities = await call("get_capabilities", {});
	expect(capabilities["desktop"]).toEqual({ status: "interactive", session_id: 1 });
	expect(capabilities["tools"]).toEqual(expect.arrayContaining(names));
	expect(TOOL_NAMES.filter((name) => !names.includes(name))).toEqual([
		"run_goals",
		"virtual_space",
		"enter_saved_password",
	]);
	expect(capabilities["run_applescript"]).toMatchObject({ mode: "window-queries-only", native_runtime: false });
	expect(capabilities["find"]).toMatchObject({
		auto: "accessibility-then-window-ocr",
		vision_only: "native-window-ocr",
	});
	expect(capabilities["unavailable"]).toEqual(TOOL_NAMES.filter((name) => !names.includes(name)));
	expect(names).toEqual(
		expect.arrayContaining([
			...LEAN_TOOL_NAMES,
			...STANDARD_ONLY_TOOL_NAMES.filter((name) => name !== "run_goals"),
			"type",
			"press_key",
			"read_clipboard",
			"write_clipboard",
		]),
	);
	expect(names).not.toContain("run_goals");
});

test("run_goals is rejected on Windows without input while run_steps still writes on a fresh target", async () => {
	const { client, call, driver, observe } = await connect();
	const target = { label: "Title" };
	const issued = await observe(11);
	expect(typeof issued).toBe("string");
	const listed = (await client.listTools()).tools.map(({ name }) => name);
	expect(listed).not.toContain("run_goals");
	const capabilities = await call("get_capabilities", {});
	expect(capabilities["unavailable"]).toContain("run_goals");
	expect(capabilities["tools"]).not.toContain("run_goals");
	const fieldsBefore = [...driver.fields.values()];
	const rejected = await client.callTool({
		name: "run_goals",
		arguments: {
			targets: [{ app: "Editor", observation_token: issued }],
			goals: [
				{
					id: "g",
					target: "Editor",
					expect: { checks: [{ target, value: "goal" }] },
					routes: [{ id: "direct", steps: [{ type: "set_value", target, value: "goal" }] }],
				},
			],
			execute: true,
		},
	});
	expect(rejected.isError).toBe(true);
	expect(rejected.content).toContainEqual({ type: "text", text: expect.stringContaining("Tool run_goals not found") });
	expect(driver.writes).toEqual([]);
	expect([...driver.fields.values()]).toEqual(fieldsBefore);
	await call("verify_state", { app: "Editor", window_id: 11, observation_token: issued });
	const fresh = await observe(11);
	const changed = await call("run_steps", {
		app: "Editor",
		observation_token: fresh,
		steps: [["set_value", target, "한글"]],
		expect: { checks: [{ target, value: "한글" }] },
	});
	expect(changed["verified"]).toBe(true);
	expect([...driver.fields.values()]).toEqual(["one", "한글"]);
});

async function pagedEditor(replace = false) {
	const linked = await connect();
	const { driver, observe, call } = linked;
	const state = driver.getAppState.bind(driver);
	let page = 0;
	driver.getAppState = async (pid, options) => {
		const current = await state(pid, options);
		const id = 10 + page;
		const row = (id: number, label: string) => ({
			id,
			role: "button",
			label,
			value: null,
			actions: ["AXPress"],
			children: [],
			frame: bounds,
		});
		return {
			...current,
			elements: [
				row(1, "Row 2"),
				{
					...row(id, "Results"),
					role: "list",
					actions: ["AXScrollDownByPage"],
					runtimeId: replace && page ? "42.101" : "42.100",
					children: [id + 20],
				},
				row(id + 20, `Row ${page}`),
			],
		};
	};
	driver.performAction = async (pid, id, action) => {
		driver.writes.push([pid, currentInputScope()?.target?.windowId, id, action]);
		if (action === "AXScrollDownByPage") page++;
	};
	const observation_token = await observe(11);
	const run = (steps: unknown[], failure = false) =>
		call("run_steps", { app: "Editor", observation_token, steps }, failure);
	return { ...linked, run, observation_token };
}

test("paged reveal does not claim a vanished row was visible from the initial cached tree", async () => {
	const { driver, run } = await pagedEditor();
	const state = driver.getAppState.bind(driver);
	driver.getAppState = async (pid, options) => {
		const current = await state(pid, options);
		return { ...current, elements: [] };
	};
	await run([{ type: "reveal", target: { label: "Row 0" } }], true);
	expect(driver.writes).toEqual([]);
});

test("paged reveal from a script uses the named list and is refused in read-only mode", async () => {
	const { driver, call } = await pagedEditor();
	const code = `const doc = apple.app("Editor", {window:11});
		await doc.reveal({label:"Row 2"}, {scrollWithin:{label:"Results"},maxPages:2,vision:"off"});
		return "shown";`;
	await call("run_script", { code, read_only: true }, true);
	expect(driver.writes).toEqual([]);
	expect(await call("run_script", { code })).toMatchObject({ ok: true, value: "shown" });
	expect(driver.writes).toEqual([
		[42, 11, 10, "AXScrollDownByPage"],
		[42, 11, 11, "AXScrollDownByPage"],
	]);
});

test("paged find doesn't escape a subtree when wait_for refreshes the native element map", async () => {
	const { call, driver } = await connect();
	const state = driver.getAppState.bind(driver);
	let inside = false;
	driver.getAppState = async (pid, options) => {
		const current = await state(pid, options);
		inside = options?.subtreeOf === 7 || (options?.subtreeOf === 0 && inside);
		return {
			...current,
			elements: current.elements.map((e) => ({ ...e, id: inside ? 2 : 1, actions: ["AXPress"] })),
		};
	};
	driver.performAction = async (_, id) => {
		driver.writes.push(id);
	};
	const initial = await call("get_app_state", { app: "Editor", window_id: 11, subtree_of: 7 });
	await call("run_steps", {
		app: "Editor",
		observation_token: initial["observation_token"],
		steps: [
			{ type: "wait_for", window_title: "Doc 11" },
			{ type: "click", target: { label: "Title" }, find: {} },
		],
	});
	expect(driver.writes).toEqual([2]);
});

test("paged find refuses a same-label replacement after ScrollIntoView", async () => {
	const { driver, observe, call } = await connect();
	const state = driver.getAppState.bind(driver);
	driver.getAppState = async (pid, options) => {
		const current = await state(pid, options);
		const moved = driver.writes.length > 0;
		return {
			...current,
			elements: current.elements.map((e) => ({
				...e,
				actions: ["AXScrollToVisible", "AXPress"],
				offscreen: !moved,
				runtimeId: moved ? "42.102" : "42.101",
			})),
		};
	};
	driver.performAction = async (_, id, action) => {
		driver.writes.push([id, action]);
	};
	await call(
		"run_steps",
		{
			app: "Editor",
			observation_token: await observe(),
			steps: [{ type: "click", target: { label: "Title" }, find: {} }],
		},
		true,
	);
	expect(driver.writes).toEqual([[0, "AXScrollToVisible"]]);
});

test("paged reveal allows the last page to settle without spending an extra page", async () => {
	const { driver, run } = await pagedEditor();
	const state = driver.getAppState.bind(driver);
	let pending = true;
	driver.getAppState = async (pid, options) => {
		const current = await state(pid, options);
		if (!pending || !driver.writes.length) return current;
		pending = false;
		return {
			...current,
			elements: current.elements.map((e) => (e.label === "Row 1" ? { ...e, label: "Row 0" } : e)),
		};
	};
	const result = await run([{ type: "reveal", target: { label: "Row 1" }, find: { max_pages: 1 } }]);
	expect(result).toMatchObject({ steps: [{ found: { pages_scrolled: 1 } }] });
	expect(driver.writes).toEqual([[42, 11, 10, "AXScrollDownByPage"]]);
});

test("paged find clicks only the requested list's row even when an earlier sibling has the same label", async () => {
	const { driver, run } = await pagedEditor();
	const result = await run([
		{ type: "click", target: { label: "Row 2" }, find: { scroll_within: "10", max_pages: 2, vision: "off" } },
	]);
	expect(driver.writes).toEqual([
		[42, 11, 10, "AXScrollDownByPage"],
		[42, 11, 11, "AXScrollDownByPage"],
		[42, 11, 32, "AXPress"],
	]);
	expect(result).toMatchObject({
		steps: [{ found: { found_by: "accessibility", pages_scrolled: 2, vision: "off" } }],
	});
});

test("paged reveal never presses its match, and a failed search stops the batch with a usable token", async () => {
	const { call, driver, run } = await pagedEditor();
	const reveal = { type: "reveal", target: { label: "Row 1" } };
	const result = await run([reveal]);
	expect(result).toMatchObject({ steps: [{ found: { found_by: "accessibility", pages_scrolled: 1 } }] });
	const miss = await call(
		"run_steps",
		{
			app: "Editor",
			observation_token: result["observation_token"],
			steps: [
				{ ...reveal, target: { label: "Missing" }, find: { scroll_within: { label: "Results" }, max_pages: 1 } },
				{ type: "click", x: 10, y: 10 },
			],
		},
		true,
	);
	const report = JSON.parse(String(miss["error"]).split("\n")[0] ?? "{}");
	expect(report).toMatchObject({ ok: false, steps: [{ status: "skipped", found: { pages_scrolled: 1 } }] });
	expect(report.steps[0].reason).toContain("max_pages");
	await call("verify_state", { app: "Editor", observation_token: report.observation_token });
	expect(driver.writes).toEqual([
		[42, 11, 10, "AXScrollDownByPage"],
		[42, 11, 11, "AXScrollDownByPage"],
	]);
});

test("auto OCR uses UIA first and recognizes only missing text within the chosen sparse list", async () => {
	const { driver, run } = await pagedEditor();
	const area = { x: 130, y: 120, width: 200, height: 160 };
	const state = driver.getAppState.bind(driver);
	driver.getAppState = async (pid, options) => {
		const current = await state(pid, options);
		return { ...current, elements: current.elements.map((e) => ({ ...e, frame: area })) };
	};
	let reads = 0;
	driver.recognizeWindowText = async (pid, rect) => {
		expect(pid).toBe(42);
		expect(rect).toEqual(area);
		reads++;
		return { entries: [{ text: "Painted", frame: area, confidence: 0 }] };
	};
	const result = await run([
		{ type: "reveal", target: { label: "Row 0" } },
		{ type: "reveal", target: { label: "Painted" } },
		{ type: "click", target: { text: "Painted" }, find: { vision: "auto", scroll_within: "10" } },
	]);
	expect(result).toMatchObject({
		steps: [
			{ found: { found_by: "accessibility", vision: "not-needed" } },
			{ found: { found_by: "vision", vision: "used" } },
			{ found: { found_by: "vision", matched_text: "Painted" } },
		],
	});
	expect(reads).toBe(3);
	expect(driver.writes).toEqual([{ x: 230, y: 200 }]);
});

test("auto OCR unavailable is reported without losing the next UIA page", async () => {
	const { driver, run } = await pagedEditor();
	let reads = 0;
	driver.recognizeWindowText = async () => {
		reads++;
		return { unavailable: "recognition-failed" };
	};
	const result = await run([{ type: "reveal", target: { label: "Row 1" } }]);
	expect(reads).toBe(1);
	expect(result).toMatchObject({
		steps: [{ found: { found_by: "accessibility", pages_scrolled: 1, vision: "skipped: recognition-failed" } }],
	});
});

test("auto OCR never treats a truncated tree as proof that an area lacks readable text", async () => {
	const { driver, observe, call } = await connect();
	const state = driver.getAppState.bind(driver);
	driver.getAppState = async (pid, options) => ({ ...(await state(pid, options)), elementsTruncated: true });
	let reads = 0;
	driver.recognizeWindowText = async () => {
		reads++;
		return { entries: [{ text: "Later", frame: bounds, confidence: 0 }] };
	};
	const token = await observe();
	const step = { type: "click", target: { label: "Later" } };
	const result = await call(
		"run_steps",
		{ app: "Editor", observation_token: token, steps: [{ ...step, find: { vision: "auto" } }] },
		true,
	);
	const failed = JSON.parse(String(result["error"]).split("\n")[0] ?? "{}");
	expect(failed).toMatchObject({
		elementsTruncated: true,
		steps: [{ status: "skipped", found: { partial_read: "truncated", vision: "skipped: truncated" } }],
	});
	expect(reads).toBe(0);
	expect(driver.writes).toEqual([]);
});

test("auto OCR never substitutes for an observed offscreen target or an explicitly disabled search", async () => {
	const { driver, run } = await pagedEditor();
	const state = driver.getAppState.bind(driver);
	driver.getAppState = async (pid, options) => {
		const current = await state(pid, options);
		if (driver.writes.length) return current;
		return {
			...current,
			elements: current.elements.map((e) => (e.id === 30 ? { ...e, label: "Row 1", offscreen: true } : e)),
		};
	};
	let reads = 0;
	driver.recognizeWindowText = async () => {
		reads++;
		return { entries: [{ text: "Row 1", frame: bounds, confidence: 0 }] };
	};
	await run([
		{ type: "reveal", target: { label: "Row 1" } },
		{ type: "reveal", target: { label: "Row 3" }, find: { vision: "off", scroll_within: { label: "Results" } } },
	]);
	expect(reads).toBe(0);
	expect(driver.writes).toHaveLength(3);
});

for (const lost of [true, false]) {
	const reason = lost ? "lost ScrollItem" : "missing UIA ordinal";
	test(`auto OCR never replaces a ${reason} with pixels on a later page`, async () => {
		const { driver, run } = await pagedEditor();
		const state = driver.getAppState.bind(driver);
		driver.getAppState = async (pid, options) => {
			const current = await state(pid, options);
			return {
				...current,
				elements: current.elements.map((el) =>
					el.id === 30 && lost
						? {
								...el,
								label: driver.writes.length ? "Other" : el.label,
								runtimeId: driver.writes.length ? "42.103" : "42.102",
								offscreen: true,
								actions: ["AXScrollToVisible", "AXPress"],
							}
						: el,
				),
			};
		};
		let reads = 0;
		driver.recognizeWindowText = async () => {
			reads++;
			const entry = { text: "Row 0", frame: bounds, confidence: 0 };
			return { entries: lost ? [entry] : [entry, entry] };
		};
		const find = { scroll_within: "10", max_pages: 1 };
		await run([{ type: "click", target: { label: "Row 0" }, target_index: lost ? 0 : 1, find }], true);
		expect(reads).toBe(0);
		expect(driver.writes).toEqual([lost ? [42, 11, 30, "AXScrollToVisible"] : [42, 11, 10, "AXScrollDownByPage"]]);
	});
}

test("auto OCR skips an unlocalizable phrase and finds the actual UIA button on the next page", async () => {
	const { driver, run } = await pagedEditor();
	driver.recognizeWindowText = async () => ({
		entries: [{ text: "Row 1 of 20", confidence: 0, frame: bounds }],
	});
	const result = await run([{ type: "click", target: { label_contains: "Row 1" }, find: { max_pages: 1 } }]);
	expect(result).toMatchObject({ steps: [{ found: { found_by: "accessibility", pages_scrolled: 1 } }] });
	expect(driver.writes).toEqual([
		[42, 11, 10, "AXScrollDownByPage"],
		[42, 11, 31, "AXPress"],
	]);
});

test("auto OCR skips a readable list, protected content, non-click mutations and role queries", async () => {
	for (const mode of ["readable", "secure", "edit", "role"]) {
		const { driver, run } = await pagedEditor();
		const state = driver.getAppState.bind(driver);
		driver.getAppState = async (pid, options) => {
			const current = await state(pid, options);
			const [first, list, row] = current.elements;
			if (!first || !list || !row) throw new Error("Incomplete fixture");
			if (mode === "secure") return { ...current, elements: [{ ...first, secure: true }, list, row] };
			if (mode !== "readable") return current;
			return {
				...current,
				elements: [
					first,
					{ ...list, children: [row.id, 60, 61] },
					row,
					{ ...row, id: 60, label: "Alpha" },
					{ ...row, id: 61, label: "Beta" },
				],
			};
		};
		let reads = 0;
		driver.recognizeWindowText = async () => {
			reads++;
			return { entries: [{ text: "Absent", frame: bounds, confidence: 0 }] };
		};
		const step = mode === "edit" ? { type: "set_value", value: "wrong" } : { type: "click" };
		const target = mode === "role" ? { role: "button", label: "Absent" } : { label: "Absent" };
		await run([{ ...step, target, find: { max_pages: 1 } }], true);
		expect(reads, mode).toBe(0);
		expect(driver.writes).toEqual([[42, 11, 10, "AXScrollDownByPage"]]);
	}
});

test("vision-only reveal and click use the observed area's physical OCR coordinates, never an AX namesake", async () => {
	const { driver, run } = await pagedEditor();
	const regions: unknown[] = [];
	driver.recognizeWindowText = async (pid, region) => {
		regions.push([pid, currentInputScope()?.target?.windowId, region]);
		return { entries: [{ text: "Row 2", confidence: 0, frame: { x: 140, y: 190, width: 100, height: 40 } }] };
	};
	const query = { target: { label: "Row 2" }, find: { vision: "only", scroll_within: "10" } };
	const result = await run([
		{ type: "reveal", ...query },
		{ type: "click", ...query },
	]);
	expect(result).toMatchObject({
		steps: [
			{ found: { found_by: "vision", matched_text: "Row 2", pages_scrolled: 0 } },
			{ found: { found_by: "vision", matched_text: "Row 2", pages_scrolled: 0 } },
		],
	});
	expect(regions).toEqual(Array(3).fill([42, 11, bounds]));
	expect(driver.writes).toEqual([{ x: 190, y: 210 }]);
});

test("vision-only click uses the matched word, never the centre of the line over its neighbour", async () => {
	const { driver, run } = await pagedEditor();
	const word = (text: string, x: number) => ({ text, frame: { x, y: 180, width: 60, height: 24 } });
	driver.recognizeWindowText = async () => ({
		entries: [
			{
				text: "Cancel Delete Save",
				confidence: 0,
				frame: { x: 120, y: 180, width: 300, height: 24 },
				words: [word("Cancel", 120), word("Delete", 240), word("Save", 360)],
			},
		],
	});
	await run([{ type: "click", target: { text: "Save" }, find: { vision: "only" } }]);
	expect(driver.writes).toEqual([{ x: 390, y: 192 }]);
});

test("vision-only search detects moving pixels even if the UIA tree never changes", async () => {
	const { driver, run } = await pagedEditor();
	driver.performAction = async (_, id, action) => {
		driver.writes.push([id, action]);
	};
	driver.recognizeWindowText = async () => ({
		entries: [{ text: `Card ${driver.writes.length}`, frame: bounds, confidence: 0 }],
	});
	const result = await run([{ type: "reveal", target: { label: "Card 3" }, find: { vision: "only", max_pages: 3 } }]);
	expect(result).toMatchObject({ steps: [{ found: { pages_scrolled: 3, matched_text: "Card 3" } }] });
	expect(driver.writes).toEqual(Array(3).fill([10, "AXScrollDownByPage"]));
});

test("vision-only search clips an observed scroll area to the window before recognition", async () => {
	const { driver, run } = await pagedEditor();
	const state = driver.getAppState.bind(driver);
	driver.getAppState = async (pid, options) => {
		const current = await state(pid, options);
		return {
			...current,
			elements: current.elements.map((e) => ({ ...e, frame: { ...bounds, y: 110 } })),
		};
	};
	const region = { ...bounds, y: 110, height: 270 };
	driver.recognizeWindowText = async (_, rect) => {
		expect(rect).toEqual(region);
		return { entries: [{ text: "Canvas", frame: region, confidence: 0 }] };
	};
	await run([{ type: "reveal", target: { label: "Canvas" }, find: { vision: "only", scroll_within: "10" } }]);
	expect(driver.writes).toEqual([]);
});

test("vision-only click rechecks the scroll area and refuses protected and ambiguous targets", async () => {
	const { driver, observe, call } = await pagedEditor();
	const state = driver.getAppState.bind(driver);
	let reads = 0;
	let mode = "protected";
	driver.getAppState = async (pid, options) => {
		const current = await state(pid, options);
		if (mode === "protected") return { ...current, elements: current.elements.map((e) => ({ ...e, secure: true })) };
		if (mode !== "replace" || !reads) return current;
		return { ...current, elements: current.elements.map((e) => ({ ...e, runtimeId: "42.999" })) };
	};
	driver.recognizeWindowText = async () => {
		reads++;
		const entry = { text: "Orange", confidence: 0, frame: bounds };
		return { entries: mode === "duplicate" ? [entry, entry] : [entry] };
	};
	const click = async () =>
		call(
			"run_steps",
			{
				app: "Editor",
				observation_token: await observe(11),
				steps: [{ type: "click", target: { label: "Orange" }, find: { vision: "only", scroll_within: "10" } }],
			},
			true,
		);
	await click();
	expect(reads).toBe(0);
	mode = "replace";
	expect((await click())["error"]).toContain("area changed");
	expect(reads).toBe(1);
	mode = "duplicate";
	expect((await click())["error"]).toContain("Ambiguous OCR");
	expect(driver.writes).toEqual([]);
});

test("vision-only click refuses changed pixels and rejects non-text actions before any input", async () => {
	const { driver, run } = await pagedEditor();
	let reads = 0;
	driver.recognizeWindowText = async () => ({
		entries: [{ text: "Row 2", confidence: 0, frame: { x: 140 + ++reads, y: 190, width: 100, height: 40 } }],
	});
	const query = { target: { label: "Row 2" }, find: { vision: "only" } };
	await run(
		[
			{ type: "click", x: 10, y: 10 },
			{ type: "set_value", value: "wrong", ...query },
		],
		true,
	);
	expect(reads).toBe(0);
	await run([{ type: "click", ...query }], true);
	expect(reads).toBe(2);
	expect(driver.writes).toEqual([]);
});

test("paged find refuses an area replacement and rejects unsupported or stale selectors before input", async () => {
	const { driver, run } = await pagedEditor(true);
	const target = { type: "click", target: { label: "Row 2" } };
	for (const find of [{ scroll_within: "99" }, { scroll_within: { label: "Missing" } }]) {
		await run(
			[
				{ type: "click", x: 10, y: 10 },
				{ ...target, find },
			],
			true,
		);
		expect(driver.writes).toEqual([]);
	}
	await run([{ ...target, find: { scroll_within: "10" } }], true);
	expect(driver.writes).toEqual([[42, 11, 10, "AXScrollDownByPage"]]);
});

test("observe_apps issues distinct usable tokens; usage counts refused observations per connection", async () => {
	const { call, driver } = await connect();
	const viewer = { ...app, pid: 43, name: "Viewer", bundleId: "viewer" };
	driver.listApps = async () => [app, viewer];
	driver.listWindows = async () => [
		{ id: 10, title: "Doc 10", processId: 42, bundleId: "editor", bounds },
		{ id: 11, title: "Doc 11", processId: 43, bundleId: "viewer", bounds },
	];
	const state = driver.getAppState.bind(driver);
	driver.getAppState = async (pid, options) => {
		const current = await state(42, options);
		return pid === 43 ? { ...current, pid, appName: viewer.name, bundleId: viewer.bundleId } : current;
	};
	const observed = await call("observe_apps", { apps: ["Editor", "Viewer"] });
	expect(observed["apps"]).toMatchObject([
		{ pid: 42, window_id: 10, elements: [{ value: "one" }] },
		{ pid: 43, window_id: 11, elements: [{ value: "two" }] },
	]);
	const apps = observed["apps"] as { observation_token: string; app: string; window_id: number }[];
	expect(new Set(apps.map((a) => a.observation_token)).size).toBe(2);
	for (const { observation_token, app, window_id } of apps)
		await call("verify_state", { observation_token, app, window_id });
	await call("observe_apps", { apps: ["Editor", "Missing"] }, true);
	expect(await call("get_tool_usage", {})).toMatchObject({
		by_tool: { observe_apps: { calls: 2, errors: 1 }, verify_state: { calls: 2, errors: 0 } },
	});
	expect(await (await connect()).call("get_tool_usage", {})).toMatchObject({ calls: 0, errors: 0 });
});

test("a non-interactive client receives the handoff question and image without elicitation or sampling", async () => {
	const { driver, call, client } = await connect();
	const question = { question: "Which window?", options: ["A", "B"], reason: "ambiguous_target" };
	expect(await call("ask_user", question)).toMatchObject({ ...question, needs_user: true });
	await call("ask_user", { question: "" }, true);
	const state = driver.getAppState.bind(driver);
	driver.getAppState = async (pid, options) => {
		expect(options?.includeScreenshot).toBe(true);
		return {
			...(await state(pid, options)),
			screenshot: { data: Buffer.from("fixture"), width: 500, height: 300, mimeType: "image/png" as const },
		};
	};
	const result = await client.callTool({ name: "analyze_screen", arguments: { app: "Editor", window_id: 11 } });
	expect(result.isError).toBeFalsy();
	expect(result.content).toMatchObject([
		{ type: "text" },
		{ type: "image", data: Buffer.from("fixture").toString("base64") },
	]);
	if (!Array.isArray(result.content)) throw new Error("Missing analysis content");
	expect(JSON.parse(result.content[0].text)).toMatchObject({
		window_id: 11,
		visualAnalysisUnavailable: expect.stringContaining("sampling unsupported"),
		observation_token: expect.any(String),
	});
	await call("analyze_screen", { app: "Editor", window_id: 99 }, true);
	expect(driver.writes).toEqual([]);
});

test("phone reports the mock device and refuses a missing selector without contacting a phone", async () => {
	const previous = process.env["OPENCUA_PHONE_MOCK"];
	try {
		process.env["OPENCUA_PHONE_MOCK"] = "1";
		const { call } = await connect();
		const devices = await call("phone", { op: "devices" });
		expect(devices).toMatchObject({ ok: true, count: 1 });
		const failed = await call("phone", { op: "find", args: {} }, true);
		expect(failed["error"]).toContain("not_sent");
	} finally {
		if (previous === undefined) Reflect.deleteProperty(process.env, "OPENCUA_PHONE_MOCK");
		else process.env["OPENCUA_PHONE_MOCK"] = previous;
	}
});

test("clipboard_write is scoped and single use; clipboard_read reads only the fake clipboard", async () => {
	const { call, driver, observe } = await connect();
	let text = "before";
	driver.readClipboard = async () => ({ types: ["UnicodeText"], text, paths: [], fileUrls: [] });
	driver.writeClipboard = async (input) => {
		if (input.type !== "text") throw new Error("Unexpected format");
		driver.writes.push(input);
		text = input.text;
		return { writtenType: input.type, overwritten: true, types: ["UnicodeText"] };
	};
	const request = { app: "Editor", observation_token: await observe(), text: "문서 🌿" };
	await call("clipboard_write", { ...request, observation_token: "wrong" }, true);
	expect(await call("clipboard_read", {})).toMatchObject({ text: "before" });
	const result = await call("clipboard_write", request);
	expect(result["observation_token"]).not.toBe(request.observation_token);
	await call("clipboard_write", request, true);
	expect(await call("clipboard_read", {})).toMatchObject({ text: request.text });
	expect(driver.writes).toEqual([{ type: "text", text: request.text }]);
});

test("clipboard_clear requires a valid scoped token and returns a new one", async () => {
	const { call, driver, observe } = await connect();
	await call("clipboard_clear", { app: "Editor", observation_token: "spent" }, true);
	const observation_token = await observe();
	const result = await call("clipboard_clear", { app: "Editor", observation_token });
	expect(result["observation_token"]).toEqual(expect.any(String));
	await call("clipboard_clear", { app: "Editor", observation_token }, true);
	expect(driver.writes).toEqual(["clear"]);
});

test("set_fields validates every ID and protected target before the first write", async () => {
	const { call, driver, observe } = await connect();
	const state = driver.getAppState.bind(driver);
	driver.getAppState = async (pid, options) => {
		const current = await state(pid, options);
		return {
			...current,
			elements: [
				...current.elements,
				{
					id: 1,
					role: "text field",
					label: null,
					value: null,
					secure: true,
					frame: bounds,
					actions: [],
					children: [],
				},
			],
		};
	};
	const observation_token = await observe();
	for (const index of ["999", "1"]) {
		const result = await call(
			"set_fields",
			{
				app: "Editor",
				observation_token,
				updates: [
					{ element_index: "0", value: "do not write" },
					{ element_index: index, value: "private-marker" },
				],
			},
			true,
		);
		expect(result["error"]).not.toContain("private-marker");
		expect(driver.writes).toEqual([]);
	}
	await call("set_value", { app: "Editor", observation_token, element_index: "1", value: "private-marker" }, true);
	expect(driver.writes).toEqual([]);
	const result = await call("set_value", { app: "Editor", observation_token, element_index: "0", value: "입력" });
	expect(result).toMatchObject({
		verified: true,
		setValue: { element_index: 0, requested_value: "입력", observed_value: "입력", verified: true },
	});
});

test("set_fields stops at a provider's silent normalization and never dispatches the next write", async () => {
	const { call, driver, observe } = await connect();
	const write = driver.setValue.bind(driver);
	driver.setValue = (pid, id, value) => write(pid, id, value.trim());
	const observation_token = await observe(11);
	const result = await call(
		"set_fields",
		{
			app: "Editor",
			observation_token,
			updates: ["first", " changed ", "must not run"].map((value) => ({ element_index: "0", value })),
		},
		true,
	);
	const report = JSON.parse(String(result["error"]).split("\n")[0] ?? "{}");
	expect(report).toMatchObject({
		ok: false,
		verified: false,
		setFields: {
			requested: 3,
			inputDispatched: 2,
			verified: 1,
			stoppedEarly: true,
			outcomeVerified: false,
			steps: [{ status: "verified" }, { status: "unverified", observed_value: "changed" }],
		},
	});
	expect(driver.fields.get(11)).toBe("changed");
	expect(driver.writes).toHaveLength(2);
	await call("verify_state", { app: "Editor", observation_token }, true);
	await call("verify_state", { app: "Editor", observation_token: report.observation_token, window_id: 11 });
});

test("set_fields does not reuse an index that now names another control", async () => {
	const { call, driver, observe } = await connect();
	const observation_token = await observe();
	const state = driver.getAppState.bind(driver);
	driver.getAppState = async (pid, options) => {
		const current = await state(pid, options);
		return { ...current, elements: current.elements.map((e) => ({ ...e, label: "Replaced" })) };
	};
	await call(
		"set_fields",
		{ app: "Editor", observation_token, updates: [{ element_index: "0", value: "wrong" }] },
		true,
	);
	expect(driver.writes).toEqual([]);
});

test("set_fields preserves a large subtree across probes, final readback and the next token", async () => {
	const { call, driver, observe } = await connect();
	const state = driver.getAppState.bind(driver);
	await observe();
	const roots: (number | undefined)[] = [];
	driver.getAppState = async (pid, options) => {
		const current = await state(pid, options);
		roots.push(options?.subtreeOf);
		const elements = (options?.maxElements ?? 400) > 400 ? current.elements.map((e) => ({ ...e, id: 400 })) : [];
		return { ...current, elements };
	};
	const observed = await call("get_app_state", { app: "Editor", window_id: 10, max_elements: 500, subtree_of: 7 });
	const updates = ["first", "second"].map((value) => ({ element_index: "400", value }));
	const result = await call("set_fields", {
		app: "Editor",
		observation_token: observed["observation_token"],
		updates,
	});
	expect(result).toMatchObject({ verified: true, setFields: { verified: 2 } });
	const next = await call("set_value", {
		app: "Editor",
		observation_token: result["observation_token"],
		element_index: "400",
		value: "third",
	});
	expect(next).toMatchObject({ verified: true, setValue: { observed_value: "third" } });
	// The native walk renumbers a subtree's root to zero, not the previous tree's index.
	expect(roots).toEqual([7, 0, 0, 0, 0, 0]);
});

test("set_fields rejects a replacement with the same traversal ID, geometry, label and requested value", async () => {
	const { call, driver, observe } = await connect();
	const state = driver.getAppState.bind(driver);
	driver.getAppState = async (pid, options) => {
		const current = await state(pid, options);
		const runtimeId = driver.writes.length ? "42.202" : "42.101";
		return { ...current, elements: current.elements.map((e) => ({ ...e, runtimeId })) };
	};
	const result = await call(
		"set_fields",
		{
			app: "Editor",
			observation_token: await observe(),
			updates: ["new", "must not run"].map((value) => ({ element_index: "0", value })),
		},
		true,
	);
	const reply = JSON.parse(String(result["error"]).split("\n")[0] ?? "{}");
	expect(reply.setFields).toMatchObject({ inputDispatched: 1, verified: 0, stoppedEarly: true });
	expect(driver.writes).toHaveLength(1);
});

test("parallel writes refuse a protected or read-only target before consuming either token", async () => {
	const { call, driver, observe } = await connect();
	const state = driver.getAppState.bind(driver);
	for (const flags of [{ secure: true }, { writable: false }] as const) {
		driver.getAppState = async (pid, options) => {
			const current = await state(pid, options);
			return options?.windowId === 11
				? { ...current, elements: current.elements.map((e) => ({ ...e, ...flags })) }
				: current;
		};
		const lanes = [
			{ id: "a", observation_token: await observe(10), steps: [["set_value", 0, "wrong"]] },
			{ id: "b", observation_token: await observe(11), steps: [["set_value", 0, "private-marker"]] },
		];
		await call("run_parallel", { lanes }, true);
		expect(driver.writes).toEqual([]);
		for (const lane of lanes)
			await call("verify_state", { app: "Editor", observation_token: lane.observation_token });
	}
});

test("set_fields does not confirm a field that a later write reset", async () => {
	const { call, driver, observe } = await connect();
	const state = driver.getAppState.bind(driver);
	let details = "before";
	driver.getAppState = async (pid, options) => {
		const current = await state(pid, options);
		const extra = {
			id: 1,
			role: "text field",
			label: "Details",
			value: details,
			frame: bounds,
			actions: [],
			children: [],
		};
		return { ...current, elements: [...current.elements, extra] };
	};
	driver.setValue = async (_pid, id, value) => {
		if (id === 1) details = value;
		driver.fields.set(10, id === 1 ? "reset" : value);
	};
	const result = await call(
		"set_fields",
		{
			app: "Editor",
			observation_token: await observe(),
			updates: [
				{ element_index: "0", value: "first" },
				{ element_index: "1", value: "second" },
			],
		},
		true,
	);
	const reply = JSON.parse(String(result["error"]).split("\n")[0] ?? "{}");
	expect(reply.setFields).toMatchObject({
		inputDispatched: 2,
		verified: 1,
		outcomeVerified: false,
		steps: [{ status: "unverified", observed_value: "reset" }, { status: "verified" }],
	});
});

test("a legacy click consumes its token once even with concurrent callers", async () => {
	const { driver, client, observe } = await connect();
	const args = { observation_token: await observe(), x: 120, y: 150 };
	const results = await Promise.all([1, 2].map(() => client.callTool({ name: "click", arguments: args })));
	expect(results.filter((r) => !r.isError)).toHaveLength(1);
	expect(driver.writes).toEqual([{ x: 120, y: 150 }]);
});

test("click_target gives alternatives and a live token without dispatch when the requested index is absent", async () => {
	const { call, driver } = await connect();
	const result = await call("click_target", {
		app: "Editor",
		window_id: 11,
		query: { label: "Title" },
		index: 1,
		timeout_ms: 0,
	});
	expect(result).toMatchObject({
		found: false,
		matchCount: 1,
		actionDispatched: false,
		attempts: 1,
		alternatives: [{ element_index: "0", label: "Title" }],
	});
	await call("verify_state", { app: "Editor", window_id: 11, observation_token: result["observation_token"] });
	const none = await call("click_target", { app: "Editor", window_id: 11, query: { label: "Title extra" } });
	expect(none).toMatchObject({
		found: false,
		matchCount: 0,
		actionDispatched: false,
		nearMisses: [{ element_index: "0", label: "Title" }],
	});
	expect(driver.writes).toEqual([]);
});

test("click_target cannot supersede a newer observation while resolving its next poll", async () => {
	const { call, driver, observe } = await connect();
	const state = driver.getAppState.bind(driver);
	const list = driver.listWindows.bind(driver);
	let newer: unknown;
	let reads = 0;
	driver.getAppState = async (pid, options) => {
		const current = await state(pid, options);
		if (++reads === 1) {
			driver.listWindows = async () => {
				driver.listWindows = list;
				newer = await observe(10);
				return list();
			};
			return { ...current, elements: [] };
		}
		return {
			...current,
			elements: [
				{ id: 0, role: "button", label: "Title", value: null, actions: ["AXPress"], children: [], frame: bounds },
			],
		};
	};
	driver.performAction = async () => {
		driver.writes.push("unexpected");
	};
	const failed = await call(
		"click_target",
		{ app: "Editor", window_id: 10, query: { label: "Title" }, timeout_ms: 1000 },
		true,
	);
	expect(failed["error"]).toContain("STALE_REF");
	expect(driver.writes).toEqual([]);
	expect(typeof newer).toBe("string");
	await call("verify_state", { app: "Editor", observation_token: newer });
});

test("click_target waits for the requested index, not just the first candidate, and records the actual match", async () => {
	const { call, driver } = await connect();
	const state = driver.getAppState.bind(driver);
	let reads = 0;
	driver.getAppState = async (pid, options) => {
		const current = await state(pid, options);
		const ids = ++reads === 1 ? [1] : [1, 2];
		return {
			...current,
			elements: ids.map((id) => ({
				id,
				role: "button",
				label: "Save",
				frame: { ...bounds, y: 80 + id * 40, height: 30 },
				value: null,
				actions: ["AXPress"],
				children: [],
			})),
		};
	};
	driver.performAction = async (pid, id, action) => {
		driver.writes.push([pid, currentInputScope()?.target?.windowId, id, action]);
	};
	const result = await call("click_target", {
		app: "Editor",
		window_id: 11,
		query: { label: "Save" },
		index: 1,
		timeout_ms: 1000,
		press: "accessibility",
	});
	expect(result).toMatchObject({
		found: true,
		matchCount: 2,
		actionDispatched: true,
		attempts: 2,
		target: { element_index: "2", label: "Save" },
		alternatives: [{ element_index: "1" }],
	});
	expect(driver.writes).toEqual([[42, 11, 2, "AXPress"]]);
});

test("targeted edits, waits and value checks use fresh UIA state and the same window", async () => {
	const { call, driver } = await connect();
	const target = { label: "Title" };
	const found = await call("find_elements", { app: "Editor", window_id: 11, query: target });
	const changed = await call("run_steps", {
		app: "Editor",
		observation_token: found["observation_token"],
		steps: [
			["set_value", target, "한글"],
			["wait_for", { value_contains: "한글" }, 100],
		],
		expect: { checks: [{ target, value: "한글" }] },
	});
	expect(changed["verified"]).toBe(true);
	expect([...driver.fields.values()]).toEqual(["one", "한글"]);
	await call(
		"verify_state",
		{ app: "Editor", observation_token: changed["observation_token"], checks: [{ target, value: "wrong" }] },
		true,
	);
	await call("verify_state", { app: "Editor", window_id: 11, expect_exists: [{ value: "wrong" }] }, true);
});

test("a worker owns one HWND, not its whole process; release revokes the token", async () => {
	const { call, driver } = await connect();
	const assign = (worker_id: string, window_id: number, failure = false) =>
		call("manage_workers", { op: "assign", worker_id, app: "Editor", window_id }, failure);
	const a = await assign("a", 10);
	const b = await assign("b", 11);
	await assign("third", 10, true);
	const observation_token = a["observation_token"];
	const edit = { observation_token, element_id: 0, value: "wrong" };
	await call("set_value", edit, true);
	await call("get_app_state", { app: "Editor", window_id: 10 }, true);
	const steps = [{ action: "set_value", element_id: 0, value: "first" }];
	await call("run_worker", { worker_id: "a", observation_token, steps });
	await call("run_worker", { worker_id: "a", observation_token, steps }, true);
	await call("manage_workers", { op: "release", worker_id: "b" });
	await call("set_value", { ...edit, observation_token: b["observation_token"] }, true);
	expect(driver.writes).toHaveLength(1);
	expect([...driver.fields.values()]).toEqual(["first", "two"]);
});

test("a repeated parallel target or invalid trailing step dispatches nothing", async () => {
	const { call, driver, observe } = await connect();
	const observation_token = await observe();
	const good = { action: "set_value", element_id: 0, value: "bad" };
	const lane = { observation_token, steps: [good] };
	await call(
		"run_parallel",
		{
			lanes: [
				{ id: "a", ...lane },
				{ id: "b", ...lane },
			],
		},
		true,
	);
	await call("run_steps", { observation_token, steps: [good, { action: "drag" }] }, true);
	expect(driver.writes).toEqual([]);
});

test("a failed script batch restores its last confirmed frame, even when the OS clamps it", async () => {
	const { call, driver } = await connect();
	const inventory = await driver.listWindows();
	const state = driver.getAppState.bind(driver);
	let current = bounds;
	let clamp = false;
	driver.listWindows = async () => inventory.map((w) => (w.id === 11 ? { ...w, bounds: current } : w));
	driver.getAppState = async (pid, options) => ({ ...(await state(pid, options)), windowBounds: current });
	driver.setWindowFrame = async (_pid, _id, frame) => {
		current = clamp ? { ...frame, width: 645 } : frame;
	};
	driver.key = async () => {
		driver.writes.push("key");
		throw new Error("fixture key failure");
	};
	const code = `const doc=apple.app("Editor", {window:11});
		await doc.batch([
			{type:"set_window_frame",x:30,y:20,width:600,height:350},
			{type:"press_keys",keys:"F8"}
		]);`;
	for (const clamped of [false, true]) {
		clamp = clamped;
		driver.writes.length = 0;
		await call("run_script", { code }, true);
		expect(current.width).toBe(clamped ? 645 : 600);
		clamp = false;
		const restored = await call("run_script", { code: "return await apple.cleanUp();" });
		expect(restored["value"]).toMatchObject({ restoredFrames: [{ windowId: 11, ok: true }] });
		expect(current).toEqual(bounds);
		expect(driver.writes).toEqual(clamped ? [] : ["key"]);
	}
});

test("an untargeted scroll cannot fall back to the centre of a hands window", async () => {
	const { call, driver, observe } = await connect();
	const request = { app: "Editor", observation_token: await observe(11) };
	const first = { pointer: [{ type: "click", x: 5, y: 8 }] };
	const scroll = { type: "scroll", direction: "down" };
	await call("run_hands", { ...request, chunks: [first, { pointer: [scroll] }] }, true);
	expect(driver.writes).toEqual([]);
	await call("run_hands", { ...request, pointer: [{ ...scroll, x: 5, y: 8 }] });
	expect(driver.writes).toEqual([{ x: 105, y: 88 }]);
});

test("vision waits before the bounded observation and does not change the next read's cap", async () => {
	const { call, driver, observe } = await connect();
	const observation_token = await observe(11);
	const state = driver.getAppState.bind(driver);
	const reads: Array<{ limit: number | undefined; elapsed: number }> = [];
	const started = performance.now();
	driver.getAppState = async (pid, options) => {
		reads.push({ limit: options?.maxElements, elapsed: performance.now() - started });
		return state(pid, options);
	};
	await call("run_hands", {
		app: "Editor",
		observation_token,
		chunks: [
			{ vision: { settle_ms: 50, max_elements: 1, include_screenshot: false } },
			{ vision: { include_screenshot: false } },
		],
	});
	expect(reads.map((r) => r.limit)).toEqual([1, undefined]);
	expect(reads[0]?.elapsed).toBeGreaterThanOrEqual(45);
});

const heldF8 = { type: "press_keys", keys: "F8", hold_seconds: 0.25 };
const sweep = { type: "drag", from_x: 20, from_y: 40, to_x: 80, to_y: 60, duration_ms: 100 };

test("hands vision sees the held key before release; final observation and vision have distinct images", async () => {
	const { driver, client, observe } = await connect();
	const shot = (label: string) => ({ data: Buffer.from(label), mimeType: "image/png" as const, ...bounds });
	const state = driver.getAppState.bind(driver);
	let held = false;
	let captured!: () => void;
	const tookFrame = new Promise<void>((resolve) => {
		captured = resolve;
	});
	driver.getAppState = async (pid, options) => ({
		...(await state(pid, options)),
		...(options?.includeScreenshot ? { screenshot: shot("after") } : {}),
	});
	driver.prepareWindowCapture = async () => async () => {
		expect(currentInputScope()?.target).toEqual({ pid: 42, windowId: 11 });
		const image = shot(held ? "during" : "outside");
		captured();
		return image;
	};
	driver.heldPress = async () => {
		held = true;
		await tookFrame;
		held = false;
		return 10;
	};
	const args = {
		app: "Editor",
		observation_token: await observe(11),
		keyboard: [heldF8],
		pointer: [sweep],
		vision: { include_screenshot: true },
		include_screenshot: true,
	};
	const result = await client.callTool({ name: "run_hands", arguments: args });
	expect(result.isError).not.toBe(true);
	const parts = Array.isArray(result.content) ? result.content : [];
	expect(JSON.parse(parts[0].text)).toMatchObject({
		hands: { vision: { captured: true, image_index: 1, bytes: 6, width: 500, height: 300 } },
	});
	expect(parts.slice(1).map((part) => Buffer.from(part.data, "base64").toString())).toEqual(["after", "during"]);
}, 1500);

test("a failed hands input cancels its pending vision and never returns a late capture", async () => {
	const { driver, call, observe } = await connect();
	let armed = false;
	let captured = false;
	driver.prepareWindowCapture = async () => {
		armed = true;
		return async () => {
			captured = true;
			throw new Error("late capture");
		};
	};
	driver.heldPress = async () => {
		throw new Error("input refused");
	};
	const request = {
		app: "Editor",
		observation_token: await observe(11),
		keyboard: [heldF8],
		pointer: [sweep],
		vision: { settle_ms: 10_000 },
	};
	await call("run_hands", request, true);
	expect(armed).toBe(true);
	expect(captured).toBe(false);
	await call("run_hands", request, true);
}, 1500);

test("failed input interrupts an in-flight vision read before the next observation", async () => {
	const { driver, call, observe } = await connect();
	let started!: () => void;
	const reading = new Promise<void>((resolve) => {
		started = resolve;
	});
	let stopped = false;
	driver.prepareWindowCapture = async () => async (signal?: AbortSignal) => {
		started();
		if (!signal) throw new Error("no capture signal");
		await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
		stopped = true;
		throw new Error("capture cancelled");
	};
	driver.heldPress = async () => {
		await reading;
		throw new Error("fixture refused");
	};
	const result = await call(
		"run_hands",
		{ app: "Editor", observation_token: await observe(11), keyboard: [heldF8], pointer: [sweep], vision: {} },
		true,
	);
	expect(result["error"]).toContain("fixture refused");
	expect(stopped).toBe(true);
	expect(await observe(11)).toBeString();
}, 1500);

test("serial vision stays on the input worker and numbers only images actually returned", async () => {
	const { driver, call, observe } = await connect();
	const state = driver.getAppState.bind(driver);
	driver.prepareWindowCapture = async () => {
		throw new Error("never must not arm a second worker");
	};
	driver.getAppState = async (pid, options) => ({
		...(await state(pid, options)),
		...(options?.includeScreenshot
			? { screenshot: { data: Buffer.from("post"), mimeType: "image/png" as const, ...bounds } }
			: {}),
	});
	const result = await call("run_hands", {
		app: "Editor",
		observation_token: await observe(),
		overlap: "never",
		chunks: [
			{ vision: { include_screenshot: false } },
			{ pointer: [{ type: "click", x: 10, y: 20 }], vision: {} },
			{ vision: {} },
		],
	});
	expect(result["hands"]).toMatchObject({
		policy: "never",
		chunks: [
			{ vision: { captured: false } },
			{ vision: { captured: true, schedule: "after", image_index: 0 } },
			{ vision: { captured: true, schedule: "after", image_index: 1 } },
		],
	});
	expect(driver.writes).toEqual([{ x: 110, y: 100 }]);
});

test("run_hands binds a held key and drag to one HWND and reports only native overlap", async () => {
	const { call, driver, observe } = await connect();
	driver.heldPress = async (...args) => {
		driver.writes.push([currentInputScope()?.target, ...args]);
		return 103.25;
	};
	const request = {
		app: "Editor",
		observation_token: await observe(11),
		overlap: "always",
		keyboard: [heldF8],
		pointer: [sweep],
	};
	const result = await call("run_hands", request);
	expect(result).toMatchObject({
		ok: true,
		overlap_ms: 103.25,
		steps: [{ action: "press_keys" }, { action: "drag" }],
	});
	await call("run_hands", request, true);
	expect(driver.writes).toEqual([
		[
			{ pid: 42, windowId: 11 },
			42,
			{ vk: 119, extended: false, holdMs: 250 },
			[
				{ x: 120, y: 120 },
				{ x: 180, y: 140 },
			],
			"left",
			100,
		],
	]);
});

test("invalid hands chunks fail before either hand writes or spends the token", async () => {
	const { call, driver, observe } = await connect();
	const observation_token = await observe();
	const first = { pointer: [{ type: "click", x: 3, y: 4 }] };
	const request = { app: "Editor", observation_token };
	for (const chunk of [
		{ keyboard: [heldF8], pointer: [{ ...sweep, modifiers: ["ctrl"] }] },
		{ keyboard: [heldF8], pointer: [{ ...sweep, duration_ms: 800 }] },
		{ keyboard: [{ ...heldF8, keys: "ctrl+a" }], pointer: [sweep] },
		{ keyboard: [heldF8], pointer: [{ type: "click", x: 3, y: 4, context: true }] },
	]) {
		await call("run_hands", { ...request, overlap: "always", chunks: [first, chunk] }, true);
	}
	await call("run_hands", { ...request, chunks: [first, { pointer: [["click", 0]] }] }, true);
	expect(driver.writes).toEqual([]);
	await call("run_hands", { ...request, ...first, overlap: "never" });
	expect(driver.writes).toEqual([{ x: 103, y: 84 }]);
});

test("late hands errors cannot follow an already delivered click in auto or never", async () => {
	const { call, driver, observe } = await connect();
	const first = { pointer: [{ type: "click", x: 3, y: 4 }] };
	for (const last of [
		{ keyboard: [{ ...heldF8, keys: "not-a-Windows-key" }] },
		{ pointer: [{ ...sweep, waypoints: [{ x: -1, y: 30 }] }] },
		{ pointer: [{ type: "click", x: 500, y: 40 }] },
		{ pointer: [{ type: "click", x: 20, y: 40 }], intent: { keyboard: "missing lane" } },
	]) {
		const observation_token = await observe();
		await call("run_hands", { app: "Editor", observation_token, overlap: "never", chunks: [first, last] }, true);
		expect(driver.writes).toEqual([]);
		await call("verify_state", { app: "Editor", observation_token, checks: [{ element_index: "0" }] });
	}
});

test("a straddling HWND refuses stale clicks on the smaller display overlap before drawing a cursor", async () => {
	const { call, driver, observe, paints } = await connect();
	const main = { id: 1, x: 0, y: 0, width: 500, height: 768, scaleFactor: 1, isMain: true };
	const right = { ...main, id: 2, x: 500, scaleFactor: 1.5, isMain: false };
	driver.listDisplays = async () => [main, right];
	const observation_token = await observe(11);
	right.scaleFactor = 2;
	const click = { app: "Editor", x: 440, y: 20 };
	const failed = await call("click", { ...click, observation_token }, true);
	expect(failed["error"]).toContain("window-bounds-changed");
	expect(driver.writes).toEqual([]);
	expect(paints).toEqual([]);
	await call("click", { ...click, observation_token: await observe(11) });
	expect(driver.writes).toEqual([{ x: 540, y: 100 }]);
	driver.move = async (point) => {
		driver.writes.push({ hover: point });
		right.scaleFactor = 1.25;
	};
	const duringHover = await call("click", { ...click, hover_first: true, observation_token: await observe(11) }, true);
	expect(duringHover["error"]).toContain("Hover sent, click withheld: window-bounds-changed");
	expect(duringHover["error"]).toContain('"delivery":"sent"');
	expect(driver.writes).toEqual([{ x: 540, y: 100 }, { hover: { x: 540, y: 100 } }]);
});

test("a display scale change invalidates a click without moving the HWND or posting input", async () => {
	const { call, driver, observe } = await connect();
	const observation_token = await observe(11);
	const displays = await driver.listDisplays();
	driver.listDisplays = async () => displays.map((d) => ({ ...d, scaleFactor: 1.5 }));
	const click = { app: "Editor", x: 20, y: 40 };
	const failed = await call("click", { ...click, observation_token }, true);
	expect(failed["error"]).toContain("window-bounds-changed");
	expect(driver.writes).toEqual([]);
	await call("click", { ...click, observation_token: await observe(11) });
	expect(driver.writes).toEqual([{ x: 120, y: 120 }]);
});

test("direct keyboard tools bind text and chords to the observed HWND and reject a bad sequence before input", async () => {
	const { call, driver, observe } = await connect();
	expect(await call("list_apps", {})).toMatchObject({ apps: [app] });
	driver.typeIntoFocused = async (pid, text) => {
		driver.writes.push([pid, currentInputScope()?.target?.windowId, text]);
		return true;
	};
	driver.key = async (chord, delivery, pid) => {
		driver.writes.push([pid, currentInputScope()?.target?.windowId, delivery, chord.key.vk, chord.modifiers]);
	};
	const invalid = { app: "Editor", observation_token: await observe(11), keys: ["F8", "NoSuchKey"] };
	await call("press_keys", invalid, true);
	expect(driver.writes).toEqual([]);
	const write = { app: "Editor", observation_token: await observe(11), text: "새 문서" };
	const typed = await call("type_text", write);
	await call("type_text", write, true);
	const keys = { app: "Editor", observation_token: typed["observation_token"], keys: ["ctrl", "a", "F8"] };
	const pressed = await call("press_keys", keys);
	await call("press_keys", keys, true);
	expect(pressed["window_id"]).toBe(11);
	expect(driver.writes).toEqual([
		[42, 11, write.text],
		[42, 11, "background", 65, [17]],
		[42, 11, "background", 119, []],
	]);
});

test("direct set_window_frame refreshes the drag origin, including intermediate points, only on that window", async () => {
	const { call, driver, observe } = await connect();
	const inventory = await driver.listWindows();
	const state = driver.getAppState.bind(driver);
	let current = bounds;
	driver.listWindows = async () => inventory.map((w) => (w.id === 11 ? { ...w, bounds: current } : w));
	driver.getAppState = async (pid, options) => ({ ...(await state(pid, options)), windowBounds: current });
	driver.setWindowFrame = async (pid, id, frame) => {
		driver.writes.push([pid, id, frame]);
		current = frame;
	};
	driver.drag = async (path, delivery, pid) => {
		driver.writes.push([pid, currentInputScope()?.target?.windowId, delivery, path]);
	};
	const frame = { ...bounds, x: 40, y: 50 };
	const move = { ...frame, app: "Editor", observation_token: await observe(11) };
	const moved = await call("set_window_frame", move);
	await call("set_window_frame", move, true);
	expect(moved["window_bounds"]).toEqual(frame);
	const drag = {
		app: "Editor",
		observation_token: moved["observation_token"],
		from_x: 10,
		from_y: 20,
		waypoints: [{ x: 30, y: 40 }],
		to_x: 50,
		to_y: 60,
	};
	await call("drag", drag);
	await call("drag", drag, true);
	expect(driver.writes).toMatchObject([
		[42, 11, frame],
		[42, 11, "background", { from: { x: 50, y: 70 }, waypoints: [{ x: 70, y: 90 }], to: { x: 90, y: 110 } }],
	]);
});

test("window screenshot coordinates are translated once for click, scroll and zoom", async () => {
	const { call, driver, observe } = await connect();
	let observation_token = await observe(11);
	for (const name of ["click", "scroll", "pinch"]) {
		const result = await call(name, {
			app: "Editor",
			observation_token,
			x: 20,
			y: 40,
			direction: "down",
			scale: 1.5,
		});
		observation_token = result["observation_token"];
	}
	const point = { x: 120, y: 120 };
	expect(driver.writes).toEqual([point, point, [42, 1.5, point, 11]]);
});

test("worker pause revokes the old observation; resume requires a new one", async () => {
	const { call, driver } = await connect();
	const worker = { worker_id: "writer", session_id: "review" };
	const first = await call("manage_workers", { ...worker, op: "assign", app: "Editor" });
	const edit = { ...worker, observation_token: first["observation_token"], steps: [["set_value", 0, "recovered"]] };
	await call("manage_workers", { ...worker, op: "pause" });
	await call("run_worker", edit, true);
	await call("manage_workers", { ...worker, op: "resume" });
	await call("run_worker", edit, true);
	const fresh = await call("manage_workers", { ...worker, op: "observe" });
	await call("run_worker", { ...edit, observation_token: fresh["observation_token"] });
	expect(driver.writes).toHaveLength(1);
	expect(driver.fields.get(10)).toBe("recovered");
});

test("agent scripts use the real Windows observation, mutation and verification handlers", async () => {
	const { call, driver } = await connect();
	const answer = await call("run_script", {
		code: `
		const doc = apple.app("Editor", { window: 11 });
		await doc.observe();
		await doc.setValue(0, "스크립트");
		return (await doc.observe()).elements[0].value;
	`,
	});
	expect(JSON.stringify(answer)).toContain("스크립트");
	expect([...driver.fields.values()]).toEqual(["one", "스크립트"]);
});

test("an app mismatch or a window disappearing between observation and input never sends a click", async () => {
	const { call, driver, observe } = await connect();
	const args = { observation_token: await observe(), x: 120, y: 150 };
	await call("click", { ...args, app: "Different" }, true);
	driver.fields.delete(10);
	await call("click", args, true);
	expect(driver.writes).toEqual([]);
});

test("diff-only observations replace the token and describe the same window without repeating the tree", async () => {
	const { call, driver, observe } = await connect();
	const old = await observe(11);
	driver.fields.set(11, "수정됨");
	const diff = await call("get_app_state", { app: "Editor", window_id: 11, diff_only: true });
	expect(diff["elements"]).toBeUndefined();
	expect(JSON.stringify(diff["axChanges"])).toContain("수정됨");
	await call("set_value", { observation_token: old, element_id: 0, value: "stale" }, true);
	expect(driver.writes).toHaveLength(0);
});

test("two server processes cannot claim one HWND; release transfers only that window", async () => {
	const dir = mkdtempSync(join(tmpdir(), "opencua-windows-claims-"));
	const claims = (ownerPid: number) => new WindowClaims({ ownerPid, stateDir: () => dir, identify: String });
	try {
		const a = await connect(claims(51));
		const b = await connect(claims(52));
		await a.call("manage_workers", { op: "assign", worker_id: "a", app: "Editor", window_id: 10 });
		const refused = await b.call("get_app_state", { app: "Editor", window_id: 10 }, true);
		expect(refused["error"]).toContain("WINDOW_LEASED");
		const request = { source: 'tell application "Editor" to count windows' };
		expect((await b.call("run_applescript", request, true))["error"]).toContain("WINDOW_LEASED");
		expect((await b.call("list_windows", { app: "Editor" }))["windows"]).toMatchObject([{ id: 11 }]);
		expect(
			await b.call("run_applescript", { source: 'tell application "Editor" to name of window 2' }),
		).toMatchObject({ result: "Doc 11" });
		await b.observe(11);
		await a.call("manage_workers", { op: "release_session" });
		await b.observe(10);
		await a.call("get_app_state", { app: "Editor", window_id: 11 }, true);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("parallel windows of one process get distinct cursor labels and fresh tokens", async () => {
	const { driver, call, observe, paints } = await connect();
	const lanes = await Promise.all(
		[10, 11].map(async (window) => ({
			id: `writer-${window}`,
			observation_token: await observe(window),
			steps: [["set_value", 0, `편집 ${window}`]],
		})),
	);
	const result = await call("run_parallel", { lanes });
	expect(result["lanes"]).toMatchObject([
		{ id: "writer-10", ok: true, observation_token: expect.any(String) },
		{ id: "writer-11", ok: true, observation_token: expect.any(String) },
	]);
	expect(driver.writes).toEqual(
		expect.arrayContaining([
			[10, 0, "편집 10", "writer-10"],
			[11, 0, "편집 11", "writer-11"],
		]),
	);
	expect(paints).toEqual(
		expect.arrayContaining(
			[10, 11].map((windowId) => [{ x: 350, y: 230 }, true, `writer-${windowId}`, { pid: 42, windowId }]),
		),
	);
});

test("a bad observed id in another lane cannot partially edit a valid window", async () => {
	const { driver, call, observe } = await connect();
	const lanes = [
		{ id: "a", observation_token: await observe(10), steps: [["set_value", 0, "wrong"]] },
		{ id: "b", observation_token: await observe(11), steps: [["set_value", 999, "other"]] },
	];
	await call("run_parallel", { lanes }, true);
	expect(driver.writes).toEqual([]);
});

test("find_elements rejects a token and HWND that refer to different windows", async () => {
	const { call, observe } = await connect();
	await call("find_elements", { observation_token: await observe(10), window_id: 11, label: "Title" }, true);
});

test("a legacy action preserves the common element_index and rejects conflicting aliases", async () => {
	const { call, driver, observe } = await connect();
	const edit = { action: "set_value", element_index: "0", value: "한글" };
	await call("run_steps", { observation_token: await observe(), steps: [{ ...edit, element_id: 1 }] }, true);
	await call("run_steps", { observation_token: await observe(), steps: [edit] });
	expect(driver.fields.get(10)).toBe("한글");
});

test.each(["target", "index"])("a truncated read can verify a match but not a missing %s", async (selector) => {
	const { call, driver, observe } = await connect();
	const observation_token = await observe();
	const read = driver.getAppState.bind(driver);
	driver.getAppState = async (...args) => ({ ...(await read(...args)), elementsTruncated: true });
	const present = selector === "target" ? { target: { label: "Title" } } : { element_index: "0" };
	const missing = selector === "target" ? { target: { label: "Missing" } } : { element_index: "9" };
	const match = await call("verify_state", { app: "Editor", observation_token, checks: [present] });
	expect(match).toMatchObject({ elementsTruncated: true, ok: true, verified: true });

	const checks = [{ ...missing, exists: false }];
	const request = { app: "Editor", observation_token: match["observation_token"], checks };
	const miss = await call("verify_state", request, true);
	const report = JSON.parse(String(miss["error"]).split("\n")[0] ?? "{}");
	expect(report).toMatchObject({ elementsTruncated: true, ok: false, verified: false });
	expect(report.failed_checks).toEqual([expect.stringContaining("incomplete: accessibility tree truncated")]);

	driver.getAppState = read;
	const complete = await call("verify_state", { app: "Editor", observation_token: await observe(), checks });
	expect(complete).toMatchObject({ ok: true, verified: true, failed_checks: [] });
});

test("legacy expect_absent cannot verify a miss when UIA returns no elements", async () => {
	const { call, driver, observe } = await connect();
	const observation_token = await observe();
	const read = driver.getAppState.bind(driver);
	driver.getAppState = async (...args) => ({ ...(await read(...args)), elements: [] });
	const expect_absent = [{ label: "Missing" }];
	const miss = await call("verify_state", { app: "Editor", observation_token, expect_absent }, true);
	const report = JSON.parse(String(miss["error"]).split("\n")[0] ?? "{}");
	expect(report).toMatchObject({ element_count: 0, ok: false, verified: false });
	expect(report.failed_checks).toEqual([expect.stringContaining("incomplete: accessibility unavailable")]);

	driver.getAppState = read;
	const complete = await call("verify_state", { app: "Editor", observation_token: await observe(), expect_absent });
	expect(complete).toMatchObject({ ok: true, verified: true });
});

test.each(["app_only", "subtree_of"])("a nonempty %s read cannot verify window-wide absence", async (scope) => {
	const { call } = await connect();
	const options = scope === "app_only" ? { app_only: true } : { subtree_of: 7 };
	const view = await call("get_app_state", { app: "Editor", window_id: 10, ...options });
	const miss = await call(
		"verify_state",
		{
			app: "Editor",
			observation_token: view["observation_token"],
			checks: [{ target: { label: "Missing" }, exists: false }],
		},
		true,
	);
	const report = JSON.parse(String(miss["error"]).split("\n")[0] ?? "{}");
	expect(report).toMatchObject({ element_count: scope === "app_only" ? 4 : 1, ok: false, verified: false });
	expect(report.failed_checks).toEqual([expect.stringContaining("incomplete:")]);
});

test("gone waits through truncated misses and withholds the edit until a fresh complete observation", async () => {
	const { call, driver, observe } = await connect();
	const observation_token = await observe();
	const steps = [
		{ type: "wait_for", target: { label: "Missing" }, gone: true, timeout_ms: 100 },
		["set_value", 0, "after"],
	];
	const read = driver.getAppState.bind(driver);
	let reads = 0;
	driver.getAppState = async (...args) => {
		reads++;
		return { ...(await read(...args)), elementsTruncated: true };
	};
	const clock = Date.now;
	const start = clock();
	try {
		// Keep the first poll inside the deadline and land the second exactly on it.
		Date.now = () => start + (reads < 2 ? 0 : 100);
		const failed = await call("run_steps", { app: "Editor", observation_token, steps }, true);
		expect(failed["error"]).toContain("wait_for timed out");
		expect(failed["error"]).toContain("incomplete: accessibility tree truncated");
		expect(reads).toBeGreaterThanOrEqual(2);
		expect(driver.writes).toEqual([]);
	} finally {
		Date.now = clock;
		driver.getAppState = read;
	}
	const retry = await call("run_steps", { app: "Editor", observation_token: await observe(), steps });
	expect(retry["ok"]).toBe(true);
	expect(driver.writes).toHaveLength(1);
	expect(driver.fields.get(10)).toBe("after");
});

test("gone without an element target cannot authorize input based on a title still present", async () => {
	const { call, driver, observe } = await connect();
	await call(
		"run_steps",
		{
			observation_token: await observe(),
			steps: [{ type: "wait_for", window_title: "Doc", gone: true }, ["set_value", 0, "wrong"]],
		},
		true,
	);
	expect(driver.writes).toEqual([]);
});

test("a wait that first matches after its deadline cannot authorize a later edit", async () => {
	const { call, driver, observe } = await connect();
	const observation_token = await observe();
	const clock = Date.now;
	let elapsed = 0;
	const read = driver.getAppState.bind(driver);
	driver.getAppState = async (...args) => {
		elapsed += 200;
		return read(...args);
	};
	try {
		Date.now = () => clock() + elapsed;
		await call(
			"run_steps",
			{
				observation_token,
				steps: [
					["wait_for", { label: "Title" }, 10],
					["set_value", 0, "late"],
				],
			},
			true,
		);
		expect(driver.writes).toEqual([]);
	} finally {
		Date.now = clock;
	}
});

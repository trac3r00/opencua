import { afterEach, describe, expect, it } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerWindowsScript } from "./windows-script.js";

type Args = Record<string, unknown>;
type Handler = (args: Args, signal: AbortSignal) => Promise<Args> | Args;
interface Rect {
	readonly x: number;
	readonly y: number;
	readonly width: number;
	readonly height: number;
}

const SAVE = {
	id: 7,
	role: "Button",
	label: "Save",
	value: null,
	frame: { x: 1, y: 2, width: 30, height: 10 },
	actions: ["Invoke"],
	children: [],
};
const WINDOWS = [
	{ id: 11, title: "draft.txt - Notepad", processId: 100, app: "Notepad" },
	{ id: 12, title: "notes.txt - Notepad", processId: 100, app: "Notepad" },
	{ id: 21, title: "Untitled - Paint", processId: 200, app: "Paint" },
];
const ARRANGED_NOTEPAD = { x: 1000, y: 0, width: 500, height: 800 };
const ARRANGED_PAINT = { x: 1500, y: 0, width: 500, height: 800 };

function isRecord(value: unknown): value is Args {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isRect(value: unknown): value is Rect {
	return isRecord(value) && ["x", "y", "width", "height"].every((key) => typeof value[key] === "number");
}

function deferred<T>(): { readonly promise: Promise<T>; readonly resolve: (value: T) => void } {
	let resolve: (value: T) => void = () => undefined;
	const promise = new Promise<T>((settle) => {
		resolve = settle;
	});
	return { promise, resolve };
}

/**
 * The Windows tool handlers as the adapter's `call` reaches them: an observation token is good for one call and
 * names the window it was read from, so a stale or reused token fails here as it does on the host.
 */
class FakeWindowsHost {
	readonly calls: { readonly name: string; readonly args: Args }[] = [];
	readonly overrides = new Map<string, Handler>();
	readonly frames = new Map<number, Rect>([
		[11, { x: 1210, y: 20, width: 300, height: 200 }],
		[12, { x: 40, y: 40, width: 300, height: 200 }],
		[21, { x: 60, y: 80, width: 400, height: 300 }],
	]);
	private readonly tokenWindow = new Map<string, number>();
	private issued = 0;

	readonly call = async (name: string, args: Args, signal: AbortSignal): Promise<Args> => {
		this.calls.push({ name, args });
		const override = this.overrides.get(name);
		return override === undefined ? this.answer(name, args) : await override(args, signal);
	};

	names(): string[] {
		return this.calls.map((call) => call.name);
	}

	state(app: unknown, windowId: unknown): Args {
		const window = WINDOWS.find((entry) =>
			typeof windowId === "number" ? entry.id === windowId : entry.app === app,
		);
		if (window === undefined) throw new Error(`No window for ${String(app)}`);
		this.issued += 1;
		const token = `t${this.issued}`;
		this.tokenWindow.set(token, window.id);
		return {
			app: window.app,
			pid: window.processId,
			window_id: window.id,
			window_title: window.title,
			window_bounds: this.frames.get(window.id),
			observation_token: token,
			elements: [SAVE],
			screenshotWidth: 0,
			screenshotHeight: 0,
		};
	}

	private consume(args: Args): Args {
		const token = String(args["observation_token"]);
		const windowId = this.tokenWindow.get(token);
		if (windowId === undefined) throw new Error("Invalid or expired observation_token. Call get_app_state first.");
		this.tokenWindow.delete(token);
		const steps = Array.isArray(args["steps"]) ? args["steps"].filter(isRecord) : [];
		for (const step of steps) {
			const { type, ...frame } = step;
			if (type === "set_window_frame" && isRect(frame)) this.frames.set(windowId, frame);
		}
		return {
			ok: true,
			verified: true,
			steps: steps.map((step) => ({ type: step["type"], ok: true })),
			...this.state(args["app"], windowId),
		};
	}

	private answer(name: string, args: Args): Args {
		switch (name) {
			case "get_app_state":
				return this.state(args["app"], args["window_id"]);
			case "find_elements": {
				const { observation_token } = this.state(args["app"], args["window_id"]);
				return { matches: [{ element: SAVE, score: 40, matchedBy: ["label"] }], observation_token };
			}
			case "run_steps":
			case "run_hands":
			case "verify_state":
				return this.consume(args);
			case "list_windows":
				return {
					windows: WINDOWS.filter((window) => args["app"] === undefined || window.app === args["app"]).map(
						({ app: _app, ...window }) => ({ ...window, bounds: this.frames.get(window.id) }),
					),
				};
			case "list_apps":
				return { apps: [{ name: "Notepad", bundleId: "notepad.exe", pid: 100, isRunning: true }] };
			case "list_displays":
				return {
					displays: [
						{ id: 1, isMain: true, x: 0, y: 0, width: 1000, height: 800, scaleFactor: 1 },
						{ id: 2, isMain: false, x: 1000, y: 0, width: 1000, height: 800, scaleFactor: 1 },
					],
				};
			default:
				throw new Error(`unknown tool ${name}`);
		}
	}
}

function payloadOf(result: unknown): Args {
	const content = isRecord(result) && Array.isArray(result["content"]) ? result["content"] : [];
	const text = content.find((item: unknown) => isRecord(item) && item["type"] === "text");
	const parsed: unknown = JSON.parse(isRecord(text) ? String(text["text"]) : "null");
	if (!isRecord(parsed)) throw new Error("run_script did not answer with a JSON object");
	return parsed;
}

let close: (() => Promise<void>) | undefined;

afterEach(async () => {
	await close?.();
	close = undefined;
});

async function start(host = new FakeWindowsHost()) {
	const server = new McpServer({ name: "windows-script-test", version: "0.0.0" });
	registerWindowsScript(server, host.call);
	const client = new Client({ name: "windows-script-test", version: "0.0.0" });
	const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
	await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
	close = async () => await server.close();
	const run = async (code: string, options: Args = {}): Promise<Args> =>
		payloadOf(await client.callTool({ name: "run_script", arguments: { code, ...options } }));
	return { host, client, run };
}

describe("windows run_script #given a script that drives one app #when it runs in the sandbox worker", () => {
	it("#then each action is one handler call with Mac field names and the token the last answer gave", async () => {
		const { host, run } = await start();

		const payload = await run(`
			const pad = apple.app("Notepad");
			const state = await pad.observe({ maxElements: 50 });
			const found = await pad.find({ labelContains: "Save" }, { maxResults: 3 });
			await pad.click(found.matches[0].element.id);
			await pad.batch([apple.steps.type("hi"), apple.steps.press("ctrl+s")]);
			await pad.chain([apple.steps.type("x")]);
			const checked = await pad.verify([{ target: { label: "Save" }, exists: true }]);
			await pad.hands({ keyboard: [{ type: "type_text", text: "y" }] });
			return { windowId: state.windowId, verified: checked.verified };
		`);

		expect(payload).toMatchObject({ ok: true, value: { windowId: 11, verified: true } });
		expect(host.calls).toEqual([
			{ name: "get_app_state", args: { app: "Notepad", max_elements: 50 } },
			{ name: "find_elements", args: { app: "Notepad", query: { label_contains: "Save" }, max_results: 3 } },
			{
				name: "run_steps",
				args: { app: "Notepad", observation_token: "t2", steps: [{ type: "click", element_index: "7" }] },
			},
			{
				name: "run_steps",
				args: {
					app: "Notepad",
					observation_token: "t3",
					steps: [
						{ type: "type_text", text: "hi" },
						{ type: "press_keys", keys: ["ctrl+s"] },
					],
				},
			},
			{
				name: "run_steps",
				args: {
					app: "Notepad",
					observation_token: "t4",
					steps: [{ type: "type_text", text: "x" }],
					pace: "fast",
				},
			},
			{
				name: "verify_state",
				args: { app: "Notepad", observation_token: "t5", checks: [{ target: { label: "Save" }, exists: true }] },
			},
			{
				name: "run_hands",
				args: { app: "Notepad", observation_token: "t6", keyboard: [{ type: "type_text", text: "y" }] },
			},
		]);
		expect(payload["actions"]).toMatchObject([
			{ n: 1, app: "Notepad", kind: "observe", status: "ok" },
			{ n: 2, kind: "find" },
			{ n: 3, kind: "click" },
			{ n: 4, kind: "batch" },
			{ n: 5, kind: "chain" },
			{ n: 6, kind: "verify" },
			{ n: 7, kind: "hands" },
		]);
	});

	it("#then an element id with no observation is refused unsent, and a described target observes for itself", async () => {
		const { host, run } = await start();

		const payload = await run(`
			const pad = apple.app("Notepad");
			let refused;
			try {
				await pad.click(9);
			} catch (error) {
				refused = error.refused;
			}
			await pad.click({ label: "Save" });
			return refused;
		`);

		expect(payload).toMatchObject({ ok: true, value: "needs-observation" });
		expect(host.names()).toEqual(["get_app_state", "run_steps"]);
	});

	it("#then a step the handler fails is catchable and drops the token it spent", async () => {
		const host = new FakeWindowsHost();
		host.overrides.set("run_steps", () => {
			throw new Error("Element 7 has no screen frame");
		});
		const { run } = await start(host);

		const payload = await run(`
			const pad = apple.app("Notepad");
			await pad.observe();
			const seen = [];
			for (const attempt of [1, 2]) {
				try {
					await pad.click(7);
				} catch (error) {
					seen.push(error.refused ?? error.message);
				}
			}
			return seen;
		`);

		expect(payload).toMatchObject({ ok: true, value: ["Element 7 has no screen frame", "needs-observation"] });
		expect(host.names()).toEqual(["get_app_state", "run_steps"]);
	});

	it("#then the script has no process, require or macOS-only API to reach the host through", async () => {
		const { host, run } = await start();

		const payload = await run(`
			let refused;
			try {
				await apple.osascript("beep");
			} catch (error) {
				refused = error.refused;
			}
			return [typeof process, typeof require, refused];
		`);

		expect(payload).toMatchObject({ ok: true, value: ["undefined", "undefined", "unsupported-on-windows"] });
		expect(host.calls).toEqual([]);
	});
});

describe("windows run_script #given windows to name #when a script lists, binds and arranges them", () => {
	it("#then listings carry the window_id a handle takes", async () => {
		const { run } = await start();

		const payload = await run(`
			const windows = await apple.windows("Paint");
			return [windows.map((window) => window.window_id), (await apple.apps()).apps.map((app) => app.name)];
		`);

		expect(payload).toMatchObject({ ok: true, value: [[21], ["Notepad"]] });
	});

	it("#then two windows of one app observed together each keep the token of their own window", async () => {
		const { host, run } = await start();

		const payload = await run(`
			const draft = apple.app("Notepad", { window: 11 });
			const notes = apple.app("Notepad", { window: 12 });
			await Promise.all([draft.observe(), notes.observe()]);
			const answers = await Promise.all([draft.click(7), notes.click(7)]);
			return answers.map((answer) => answer.window_id);
		`);

		expect(payload).toMatchObject({ ok: true, value: [11, 12] });
		expect(host.calls.slice(2).map((call) => [call.name, call.args["observation_token"]])).toEqual([
			["run_steps", "t1"],
			["run_steps", "t2"],
		]);
	});

	it("#then a title binds its one matching window for the whole run and an ambiguous title is refused", async () => {
		const { host, run } = await start();

		const payload = await run(`
			const notes = apple.app("Notepad", { window: "notes" });
			const first = await notes.observe();
			await notes.type("a");
			let refused;
			try {
				await apple.app("Notepad", { window: "notepad" }).observe();
			} catch (error) {
				refused = error.refused;
			}
			return { window: first.window_id, refused };
		`);

		expect(payload).toMatchObject({ ok: true, value: { window: 12, refused: "window-ambiguous" } });
		expect(host.names()).toEqual(["list_windows", "get_app_state", "run_steps", "list_windows"]);
		expect(host.calls[1]?.args).toEqual({ app: "Notepad", window_id: 12 });
	});

	it("#then arrange tiles them on the first window's display and a later cleanUp puts back all but the kept", async () => {
		const { host, run } = await start();
		const original = host.frames.get(11);

		const arranged = await run(`return await apple.arrange([apple.app("Notepad"), apple.app("Paint")]);`);

		expect(arranged).toMatchObject({
			ok: true,
			value: [
				{ app: "Notepad", frame: ARRANGED_NOTEPAD },
				{ app: "Paint", frame: ARRANGED_PAINT },
			],
		});
		expect(host.frames.get(11)).toEqual(ARRANGED_NOTEPAD);
		expect(host.frames.get(21)).toEqual(ARRANGED_PAINT);

		const cleaned = await run(`return await apple.cleanUp({ keep: ["Paint"] });`);
		const again = await run("return await apple.cleanUp();");

		expect(cleaned["value"]).toEqual({
			restoredFrames: [{ app: "Notepad", windowId: 11, ok: true }],
			kept: [{ app: "Paint", reason: "kept" }],
		});
		expect(host.frames.get(11)).toEqual(original);
		expect(host.frames.get(21)).toEqual(ARRANGED_PAINT);
		expect(again["value"]).toEqual({ restoredFrames: [], kept: [] });
	});

	it("leaves manual moves and HWNDs reused by another process alone, even on later cleanup", async () => {
		const { host, run } = await start();
		await run(`return await apple.arrange([apple.app("Notepad"), apple.app("Paint")]);`);
		const manual = { ...ARRANGED_NOTEPAD, x: -730 };
		host.frames.set(11, manual);
		host.overrides.set("get_app_state", (args) => {
			const state = host.state(args["app"], args["window_id"]);
			return args["window_id"] === 21 ? { ...state, pid: 201 } : state;
		});
		host.calls.length = 0;
		const result = await run("return await apple.cleanUp();");
		expect(result["value"]).toMatchObject({
			restoredFrames: [],
			kept: expect.arrayContaining([
				{ app: "Notepad", reason: "frame-changed" },
				{ app: "Paint", reason: "window-changed" },
			]),
		});
		expect(host.frames.get(11)).toEqual(manual);
		host.overrides.clear();
		host.frames.set(11, ARRANGED_NOTEPAD);
		await run("return await apple.cleanUp();");
		expect(host.names()).not.toContain("run_steps");
	});

	it("retries a failed restore only after confirming the last placement again", async () => {
		const { host, run } = await start();
		const original = host.frames.get(11);
		await run(`return await apple.arrange([apple.app("Notepad"), apple.app("Paint")]);`);
		host.overrides.set("run_steps", () => {
			throw new Error("busy");
		});
		const failed = await run(`return await apple.cleanUp({keep:["Paint"]});`);
		expect(failed["value"]).toMatchObject({ restoredFrames: [{ windowId: 11, ok: false }] });
		host.overrides.clear();
		const retry = await run("return await apple.cleanUp();");
		expect(retry["value"]).toMatchObject({ restoredFrames: [{ windowId: 11, ok: true }] });
		expect(host.frames.get(11)).toEqual(original);
	});

	it("tiles inside the physical work area, excluding a left taskbar and bottom dock", async () => {
		const { host, run } = await start();
		host.overrides.set("list_displays", () => ({
			displays: [
				{
					id: 2,
					x: 1000,
					y: -40,
					width: 1000,
					height: 840,
					scaleFactor: 1.5,
					workArea: { x: 1060, y: -40, width: 940, height: 800 },
				},
			],
		}));
		const result = await run(`return await apple.arrange([apple.app("Notepad"), apple.app("Paint")]);`);
		expect(result["ok"]).toBe(true);
		expect(host.frames.get(11)).toEqual({ x: 1060, y: -40, width: 470, height: 800 });
		expect(host.frames.get(21)).toEqual({ x: 1530, y: -40, width: 470, height: 800 });
	});

	it("rejects an arrangement involving another desktop before it moves either window", async () => {
		const { host, run } = await start();
		host.overrides.set("list_windows", ({ app }) => ({
			windows: WINDOWS.filter((w) => w.app === app).map((w) => ({
				...w,
				space: w.id === 21 ? "other" : "current",
			})),
		}));
		const result = await run(`return await apple.arrange([apple.app("Notepad"), apple.app("Paint")]);`);
		expect(result).toMatchObject({ ok: false, actionDispatched: false });
		expect(result["error"]).toContain("another Space");
		expect(host.names()).not.toContain("run_steps");
	});
});

describe("windows run_script #given a run that must not act #when it is read-only, out of time or cancelled", () => {
	it("#then read_only refuses a mutation before any handler is called", async () => {
		const { host, run } = await start();

		const payload = await run(`await apple.app("Notepad").type("x");`, { read_only: true });

		expect(payload).toMatchObject({
			ok: false,
			kind: "action-failed",
			actionDispatched: false,
			failedAction: { app: "Notepad", kind: "type_text", status: "refused:read-only" },
		});
		expect(host.calls).toEqual([]);
	});

	it("#then a script that never yields is ended at its timeout", async () => {
		const { host, run } = await start();

		const payload = await run("while (true) {}", { timeout_ms: 50 });

		expect(payload).toMatchObject({ ok: false, kind: "timeout", actionDispatched: false });
		expect(host.calls).toEqual([]);
	});

	it("#then cancelling aborts the handler call in flight and nothing is sent when it answers afterwards", async () => {
		const host = new FakeWindowsHost();
		const entered = deferred<void>();
		const aborted = deferred<void>();
		const answer = deferred<Args>();
		host.overrides.set("get_app_state", (_args, signal) => {
			signal.addEventListener("abort", () => aborted.resolve(), { once: true });
			entered.resolve();
			return answer.promise;
		});
		const { client } = await start(host);
		const cancel = new AbortController();

		const pending = client.callTool(
			{ name: "run_script", arguments: { code: `await apple.app("Notepad").click({ label: "Save" });` } },
			undefined,
			{ signal: cancel.signal },
		);
		await entered.promise;
		cancel.abort();
		await expect(pending).rejects.toThrow();
		await aborted.promise;
		answer.resolve(host.state("Notepad", undefined));
		// Every continuation the answer wakes is a microtask, so all of them have run by the next macrotask.
		await new Promise((resolve) => setImmediate(resolve));

		expect(host.names()).toEqual(["get_app_state"]);
	});
});

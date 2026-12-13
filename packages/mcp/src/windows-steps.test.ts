import { describe, expect, it } from "bun:test";
import type { AXTreeElement, ClipboardWriteInput, ElementHit, Rect } from "@opencua/core";
import { runInInputScope } from "@opencua/core/light";
import { VK_CONTROL, VK_RETURN, type WindowsDriver, WindowsHostComputer } from "@opencua/core/windows";
import type { RunStep } from "./tool-schemas.js";
import { type WindowsStepOptions, dispatchWindowsStep } from "./windows-steps.js";

const PID = 4242;
const WINDOW = 9001;
const BOUNDS: Rect = { x: 100, y: 80, width: 800, height: 600 };
const element = (id: number, label: string, frame: Rect, actions: string[]): AXTreeElement => ({
	id,
	role: "button",
	label,
	value: null,
	frame,
	actions,
	children: [],
});
const ELEMENTS = [
	element(1, "Save", { x: 120, y: 110, width: 80, height: 32 }, ["AXPress"]),
	element(2, "Editor", { x: 120, y: 160, width: 600, height: 400 }, []),
	element(3, "Row 40", { x: 0, y: 0, width: 0, height: 0 }, ["AXScrollToVisible"]),
];
// Driver calls that only read; every other recorded call is something sent to the app or the system.
const READS = new Set(["listWindows", "elementFrame", "elementHitAt"]);

interface Fake {
	hit: ElementHit;
	stale: ReadonlySet<number>;
	pressError?: Error;
	scrolledInto?: Rect;
	selected?: { readonly verified: boolean };
	resolvedPath?: string[];
	clampTo?: Rect;
	movable: boolean;
	placed: Rect;
}

// A real WindowsHostComputer over a recording driver: nothing reaches PowerShell, a window or this desktop.
async function setup(tweak: Partial<Fake> = {}) {
	const fake: Fake = { hit: { hit: "target" }, stale: new Set(), movable: true, placed: BOUNDS, ...tweak };
	const calls: { readonly method: string; readonly args: readonly unknown[] }[] = [];
	const answer =
		<Args extends unknown[], Result>(method: string, reply: (...args: Args) => Result) =>
		async (...args: Args): Promise<Result> => {
			calls.push({ method, args });
			return reply(...args);
		};
	const done = () => undefined;
	const live = (id: number) => (fake.stale.has(id) ? undefined : ELEMENTS.find((el) => el.id === id)?.frame);
	const window = { id: WINDOW, title: "Untitled - Notepad", bundleId: "notepad", processId: PID };
	const driver: WindowsDriver = {
		listApps: async () => [{ name: "Notepad", bundleId: "notepad", pid: PID, isRunning: true, isFrontmost: false }],
		listWindows: answer("listWindows", () => [{ ...window, bounds: fake.placed }]),
		activeWindow: async () => null,
		activateWindow: answer("activateWindow", done),
		getScreenSize: async () => ({ width: 1920, height: 1080 }),
		getCursorPosition: async () => ({ x: 0, y: 0 }),
		screenshot: async () => ({ data: Buffer.from(""), mimeType: "image/png", width: 800, height: 600 }),
		getAppState: async (pid) => ({
			appName: "Notepad",
			bundleId: "notepad",
			pid,
			windowId: WINDOW,
			windowTitle: window.title,
			windowBounds: BOUNDS,
			elements: ELEMENTS,
		}),
		move: answer("move", done),
		click: answer("click", done),
		type: answer("type", done),
		key: answer("key", done),
		scroll: answer("scroll", done),
		drag: answer("drag", done),
		setValue: answer("setValue", done),
		selectText: answer("selectText", () => fake.selected),
		performAction: answer("performAction", () => {
			if (fake.pressError) throw fake.pressError;
		}),
		pressAtPosition: answer("pressAtPosition", () => true),
		elementFrame: answer("elementFrame", (_pid: number, id: number) => live(id)),
		elementHitAt: answer("elementHitAt", () => fake.hit),
		scrollElementIntoView: answer("scrollElementIntoView", () => fake.scrolledInto),
		typeIntoFocused: answer("typeIntoFocused", () => false),
		readClipboard: async () => ({ types: [], fileUrls: [], paths: [] }),
		writeClipboard: answer("writeClipboard", (input: ClipboardWriteInput) => ({
			overwritten: true as const,
			writtenType: input.type,
			types: [],
		})),
		openApplication: answer("openApplication", done),
		invokeMenu: answer("invokeMenu", (_pid: number, path: readonly string[]) => ({
			resolvedPath: fake.resolvedPath ?? [...path],
			action: "AXPress",
		})),
		close: async () => undefined,
		...(fake.movable
			? {
					setWindowFrame: answer("setWindowFrame", (_pid: number, _window: number, bounds: Rect) => {
						fake.placed = fake.clampTo ?? bounds;
					}),
				}
			: {}),
	};
	const computer = new WindowsHostComputer({ driver });
	const state = await computer.getAppState(PID, { windowId: WINDOW });
	calls.length = 0;
	const sent = () => calls.filter((call) => !READS.has(call.method)).map(({ method, args }) => [method, ...args]);
	const run = (step: RunStep, options?: WindowsStepOptions, guard: () => void = () => undefined) =>
		runInInputScope({ target: { pid: PID, windowId: WINDOW } }, () =>
			dispatchWindowsStep(computer, driver, state, step, guard, options),
		);
	return { run, sent, calls, driver, fake };
}

describe("dispatchWindowsStep clicks", () => {
	it("presses an element through UI Automation once per click, with no pointer click", async () => {
		const { run, sent } = await setup();
		await run({ type: "click", element_index: "1", click_count: 2 });
		expect(sent()).toEqual([
			["performAction", PID, 1, "AXPress"],
			["performAction", PID, 1, "AXPress"],
		]);
	});

	it("hovers, then clicks the element's live centre on the pointer route", async () => {
		const { run, sent } = await setup();
		await run({ type: "click", element_index: "1" }, { press: "pointer", hoverFirst: true });
		expect(sent()).toEqual([
			["move", { x: 160, y: 126 }, "background", PID],
			["click", { x: 160, y: 126 }, "left", 1, "background", PID, undefined],
		]);
	});

	it("does not click through a menu opened by the hover", async () => {
		const { run, sent, driver, fake } = await setup();
		const move = driver.move;
		driver.move = async (...args) => {
			await move(...args);
			fake.hit = { hit: "covered", role: "menu" };
		};
		await expect(
			run({ type: "click", element_index: "1" }, { press: "pointer", hoverFirst: true }),
		).rejects.toMatchObject({
			code: "TARGET_COVERED",
		});
		expect(sent()).toEqual([["move", { x: 160, y: 126 }, "background", PID]]);
	});

	it("clicks the centre of an element that offers no accessibility press", async () => {
		const { run, sent } = await setup();
		await run({ type: "click", element_index: "2" });
		expect(sent()).toEqual([["click", { x: 420, y: 360 }, "left", 1, "background", PID, undefined]]);
	});

	it("refuses a covered element before anything is sent", async () => {
		const { run, sent } = await setup({ hit: { hit: "covered", role: "dialog", label: "Save As" } });
		await expect(run({ type: "click", element_index: "2" })).rejects.toMatchObject({ code: "TARGET_COVERED" });
		expect(sent()).toEqual([]);
	});

	it("refuses an element gone from the window instead of clicking its observed frame", async () => {
		const { run, sent } = await setup({ stale: new Set([2]) });
		await expect(run({ type: "click", element_index: "2" })).rejects.toMatchObject({ code: "STALE_REF" });
		expect(sent()).toEqual([]);
	});

	it("does not follow a failed accessibility press with a pointer click", async () => {
		const { run, sent } = await setup({ pressError: new Error("Element not found in observation") });
		await expect(run({ type: "click", element_index: "1" })).rejects.toThrow("Element not found in observation");
		expect(sent()).toEqual([["performAction", PID, 1, "AXPress"]]);
	});

	it.each<[string, RunStep]>([
		["an element without a press", { type: "click", element_index: "2" }],
		["a right click", { type: "click", element_index: "1", mouse_button: "right" }],
		["a point", { type: "click", x: 300, y: 300 }],
	])("refuses an accessibility press on %s before anything is sent", async (_name, step) => {
		const { run, sent } = await setup();
		await expect(run(step, { press: "accessibility" })).rejects.toMatchObject({ delivery: "not_sent" });
		expect(sent()).toEqual([]);
	});

	it("clicks a global point with the button, count and modifiers asked for", async () => {
		const { run, sent } = await setup();
		await run({ type: "click", x: 300, y: 300, mouse_button: "right", click_count: 3, modifiers: ["ctrl"] });
		expect(sent()).toEqual([["click", { x: 300, y: 300 }, "right", 3, "background", PID, { modifiers: ["ctrl"] }]]);
	});

	it("refuses a point outside the observed window", async () => {
		const { run, sent } = await setup();
		await expect(run({ type: "click", x: 50, y: 300 })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
		expect(sent()).toEqual([]);
	});
});

describe("dispatchWindowsStep scrolling", () => {
	it.each<[string, RunStep, { readonly x: number; readonly y: number }, number]>([
		["an element", { type: "scroll", element_index: "2", direction: "down", pages: 2 }, { x: 420, y: 360 }, 2],
		["the window", { type: "scroll", direction: "up", element_index: undefined }, { x: 500, y: 380 }, 3],
		["a given point", { type: "scroll", direction: "left", x: 300, y: 250 } as RunStep, { x: 300, y: 250 }, 3],
	])("scrolls at %s", async (_name, step, position, amount) => {
		const { run, sent } = await setup();
		await run(step);
		const direction = step.type === "scroll" ? step.direction : undefined;
		expect(sent()).toEqual([["scroll", { direction, amount, position }, "background", PID]]);
	});

	it.each<[string, Record<string, unknown>]>([
		["a point outside the window", { x: 50, y: 250 }],
		["x without y", { x: 300 }],
		["a point and an element", { x: 300, y: 250, element_index: "2" }],
	])("refuses a scroll at %s before anything is sent", async (_name, fields) => {
		const { run, sent } = await setup();
		await expect(run({ type: "scroll", direction: "down", ...fields } as RunStep)).rejects.toMatchObject({
			code: "INVALID_ARGUMENT",
		});
		expect(sent()).toEqual([]);
	});

	it("reveals an element by scrolling it into the window", async () => {
		const { run, sent } = await setup({ scrolledInto: { x: 120, y: 500, width: 200, height: 20 } });
		await run({ type: "reveal", target: { label: "Row 40" }, element_index: "3" } as RunStep);
		expect(sent()).toEqual([["scrollElementIntoView", PID, 3]]);
	});

	it("refuses to call an off-screen element revealed when it cannot be scrolled into view", async () => {
		const { run } = await setup();
		await expect(
			run({ type: "reveal", target: { label: "Row 40" }, element_index: "3" } as RunStep),
		).rejects.toMatchObject({ code: "UNSUPPORTED_OPERATION" });
	});
});

describe("dispatchWindowsStep keys and text", () => {
	it("holds a listed modifier for the key after it", async () => {
		const { run, sent } = await setup();
		await run({ type: "press_keys", keys: ["ctrl", "a", "enter"] });
		expect(sent()).toEqual([
			["key", { key: { vk: 0x41 }, modifiers: [VK_CONTROL] }, "background", PID, undefined],
			["key", { key: { vk: VK_RETURN }, modifiers: [] }, "background", PID, undefined],
		]);
	});

	it("refuses a sequence with an unsupported key before its first key is sent", async () => {
		const { run, sent } = await setup();
		await expect(run({ type: "press_keys", keys: ["a", "hyperspace"] })).rejects.toMatchObject({
			code: "INVALID_ARGUMENT",
		});
		expect(sent()).toEqual([]);
	});

	it("stops a key sequence when the guard trips between keys", async () => {
		const { run, sent, calls } = await setup();
		const guard = () => {
			if (calls.some((call) => call.method === "key")) throw new Error("user stopped");
		};
		await expect(run({ type: "press_keys", keys: ["a", "b"] }, undefined, guard)).rejects.toThrow("user stopped");
		expect(sent()).toEqual([["key", { key: { vk: 0x41 }, modifiers: [] }, "background", PID, undefined]]);
	});

	it("posts the text when the focused element is not the target's", async () => {
		const { run, sent } = await setup();
		await run({ type: "type_text", text: "hi" });
		expect(sent()).toEqual([
			["typeIntoFocused", PID, "hi"],
			["type", "hi", "background", PID],
		]);
	});

	it("places the caret after the given text", async () => {
		const { run, sent } = await setup({ selected: { verified: true } });
		await run({ type: "select_text", element_index: "2", text: "hello", selection: "after" });
		expect(sent()).toEqual([["selectText", PID, 2, { selection: "after", text: "hello" }]]);
	});

	it("keeps both adjacent strings when disambiguating a repeated match", async () => {
		const { run, sent } = await setup({ selected: { verified: true } });
		const match = { prefix: "둘째 🌱", text: "선택", suffix: " 끝" };
		await run({ type: "select_text", element_index: "2", ...match });
		expect(sent()).toEqual([["selectText", PID, 2, { selection: "text", ...match }]]);
	});

	it.each(["text", "before", "after"] as const)("uses the entire field for %s without a match", async (selection) => {
		const { run, sent } = await setup({ selected: { verified: true } });
		await run({ type: "select_text", element_index: "2", selection });
		expect(sent()).toEqual([["selectText", PID, 2, { selection }]]);
	});

	it("reports text that was not found instead of a selection", async () => {
		const { run } = await setup({ selected: { verified: false } });
		await expect(run({ type: "select_text", element_index: "2", text: "absent" })).rejects.toThrow(/not found/);
	});

	it("refuses an accessibility action the element does not offer", async () => {
		const { run, sent } = await setup();
		await expect(
			run({ type: "perform_secondary_action", element_index: "2", action: "AXShowMenu" }),
		).rejects.toMatchObject({ code: "UNSUPPORTED_OPERATION" });
		expect(sent()).toEqual([]);
	});
});

describe("dispatchWindowsStep window and system steps", () => {
	it("invokes the menu path with the index asked for", async () => {
		const { run, sent } = await setup();
		await run({ type: "invoke_menu", path: ["File", "Save"], target_index: 1 });
		expect(sent()).toEqual([["invokeMenu", PID, ["File", "Save"], { index: 1 }]]);
	});

	it("does not report a menu path the driver resolved only in part", async () => {
		const { run } = await setup({ resolvedPath: ["File"] });
		await expect(run({ type: "invoke_menu", path: ["File", "Save"] })).rejects.toMatchObject({
			code: "POST_ACTION_ERROR",
		});
	});

	it("moves the observed window and confirms where it landed", async () => {
		const { run, sent } = await setup();
		const frame = { x: 10, y: 20, width: 640, height: 480 };
		await run({ type: "set_window_frame", ...frame });
		expect(sent()).toEqual([["setWindowFrame", PID, WINDOW, frame]]);
	});

	it("reports a window the system placed elsewhere", async () => {
		const { run } = await setup({ clampTo: { x: 10, y: 20, width: 900, height: 480 } });
		await expect(run({ type: "set_window_frame", x: 10, y: 20, width: 640, height: 480 })).rejects.toMatchObject({
			code: "POST_ACTION_ERROR",
		});
	});

	it("refuses to move a window when the driver cannot", async () => {
		const { run, sent } = await setup({ movable: false });
		await expect(run({ type: "set_window_frame", x: 0, y: 0, width: 10, height: 10 })).rejects.toMatchObject({
			code: "UNSUPPORTED_OPERATION",
		});
		expect(sent()).toEqual([]);
	});

	it("puts a file on the clipboard as a file list", async () => {
		const { run, sent } = await setup();
		await run({ type: "clipboard_write", file_path: "C:\\notes.txt" });
		expect(sent()).toEqual([["writeClipboard", { type: "file-url", paths: ["C:\\notes.txt"] }]]);
	});

	it.each<[string, RunStep]>([
		["two clipboard sources", { type: "clipboard_write", text: "a", file_path: "C:\\a" }],
		["open_url", { type: "open_url", url: "https://example.com" }],
		["wait_for", { type: "wait_for", window_title: "Saved" }],
		["a context click", { type: "click", element_index: "1", context: true }],
		["a selection outside the observation", { type: "select_text", element_index: "999", selection: "before" }],
	])("refuses %s before anything is sent", async (_name, step) => {
		const { run, sent } = await setup();
		await expect(run(step)).rejects.toMatchObject({ delivery: "not_sent" });
		expect(sent()).toEqual([]);
	});
});

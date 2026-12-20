import { describe, expect, it } from "bun:test";
import { withCursorIdentity } from "../../computer/cursor-scope.js";
import { runInInputScope } from "../../computer/input-scope.js";
import { PowerShellWindowsDriver } from "./windows-driver.js";
import { parseWindowsKeyChord } from "./windows-keycodes.js";
import { WindowsSurfaceInput } from "./windows-surface-input.js";

const pid = 123;
const bounds = { x: -300, y: 60, width: 600, height: 300, scale: 1.5 };
const from = { x: -270, y: 120 };
const to = { x: 0, y: 210 };
const waypoint = { x: -150, y: 180 };
const mouse = "Input.dispatchMouseEvent";
const touch = "Input.dispatchTouchEvent";
const key = "Input.dispatchKeyEvent";
type Params = Record<string, unknown>;
type Event = { name: string; args: Params };

// Intercept send itself: use the real argument builders and queue, never the PowerShell worker.
function surface(pointers: "single" | "multi" = "single", respond: (event: Event) => unknown = () => ({})) {
	const events: Event[] = [];
	const input = new WindowsSurfaceInput(async (method, params) => {
		if (method === "bounds") {
			expect(params).toEqual({});
			return bounds;
		}
		expect(method).toBe("cdp");
		const event = params as Event;
		events.push(event);
		return respond(event);
	}, pointers);
	const driver = new PowerShellWindowsDriver();
	Object.defineProperty(driver, "send", {
		value: (method: string, params: Params) => input.dispatch(method, params),
	});
	Object.defineProperty(driver, "ensureWorker", {
		value: () => {
			throw new Error("Native worker forbidden");
		},
	});
	return { driver, events, input };
}

describe("owned Windows surface", () => {
	it("maps the client origin and DPI, button masks, modifiers and consecutive click counts", async () => {
		const { driver, events } = surface();
		await driver.move(from, "background", pid);
		await driver.click(to, "right", 2, "background", pid, { modifiers: ["ctrl", "shift"] });
		expect(events[0]).toMatchObject({ name: mouse, args: { type: "mouseMoved", x: 20, y: 40 } });
		expect(events.slice(1)).toEqual(
			[1, 2].flatMap((clickCount) =>
				["mousePressed", "mouseReleased"].map((type) => ({
					name: mouse,
					args: {
						type,
						x: 200,
						y: 100,
						button: "right",
						buttons: type === "mousePressed" ? 2 : 0,
						clickCount,
						modifiers: 10,
					},
				})),
			),
		);
	});

	it("holds the requested button along every drag point and preflights the complete path", async () => {
		const { driver, events } = surface();
		const options = { from, to, waypoints: [waypoint], button: "middle", modifiers: ["alt"] } as const;
		await expect(driver.drag({ ...options, to: { x: 300, y: 60 } }, "background", pid)).rejects.toThrow();
		expect(events).toHaveLength(0);
		await driver.drag(options, "background", pid);
		expect(events.map(({ args: a }) => [a["type"], a["x"], a["y"], a["buttons"], a["modifiers"]])).toEqual([
			["mousePressed", 20, 40, 4, 1],
			["mouseMoved", 100, 80, 4, 1],
			["mouseMoved", 200, 100, 4, 1],
			["mouseReleased", 200, 100, 0, 1],
		]);
	});

	it("converts wheel axes, defaults to client center and carries Ctrl for zoom", async () => {
		const { driver, events } = surface();
		await driver.scroll({ direction: "left", amount: 2, position: from }, "background", pid);
		await runInInputScope({ target: { pid, windowId: 41 } }, () => driver.zoom(pid, 2));
		expect(events[0]).toMatchObject({
			name: mouse,
			args: { type: "mouseWheel", x: 20, y: 40, deltaX: -240, deltaY: 0 },
		});
		expect(events[1]).toMatchObject({ name: mouse, args: { x: 200, y: 100, deltaX: 0, deltaY: -480, modifiers: 2 } });
	});

	it("keeps stable, distinct touch ids across queued board gestures", async () => {
		const { driver, events } = surface("multi");
		await Promise.all([
			withCursorIdentity("a", () => driver.drag({ from, to }, "background", pid)),
			withCursorIdentity("b", () => driver.click(from, "left", 1, "background", pid)),
			withCursorIdentity("a", () => driver.click(to, "left", 1, "background", pid)),
		]);
		expect(events.every((e) => e.name === touch)).toBe(true);
		expect(events.map(({ args }) => args["type"])).toEqual([
			"touchStart",
			"touchMove",
			"touchEnd",
			"touchStart",
			"touchEnd",
			"touchStart",
			"touchEnd",
		]);
		const points = events.map(({ args }) => args["touchPoints"] as { id: number; x: number; y: number }[]);
		const id = points[0]?.[0]?.id;
		expect(id).toBeNumber();
		expect(points[1]).toMatchObject([{ id, x: 200, y: 100 }]);
		expect(points[2]).toEqual([]);
		expect(points[3]?.[0]?.id).not.toBe(id);
		expect(points[5]?.[0]?.id).toBe(id);
	});

	it("uses mouse semantics for board hover, secondary buttons and wheel", async () => {
		const { driver, events } = surface("multi");
		await driver.move(from, "background", pid);
		await driver.click(from, "right", 1, "background", pid);
		await driver.scroll({ direction: "down", amount: 1 }, "background", pid);
		expect(events.map((e) => e.name)).toEqual([mouse, mouse, mouse, mouse]);
		expect(events[1]?.args["button"]).toBe("right");
		expect(events[3]?.args["deltaY"]).toBe(120);
	});

	it("releases at the last delivered point on interruption and cancels an uncertain touch", async () => {
		let stopped = false;
		const { driver, events } = surface("single", ({ args }) => {
			if (args["type"] === "mouseMoved") stopped = true;
		});
		await expect(
			runInInputScope({ interruption: () => (stopped ? "stop" : undefined) }, () =>
				driver.drag({ from, to, waypoints: [waypoint] }, "background", pid),
			),
		).rejects.toThrow("stop");
		expect(events).toHaveLength(3);
		expect(events[2]?.args).toMatchObject({ type: "mouseReleased", x: 100, y: 80, buttons: 0 });
		const board = surface("multi", ({ args }) => {
			if (args["type"] === "touchStart") throw new Error("lost acknowledgement");
		});
		await expect(board.driver.drag({ from, to }, "background", pid)).rejects.toThrow("lost acknowledgement");
		expect(board.events[1]).toMatchObject({ name: touch, args: { type: "touchCancel", touchPoints: [] } });
	});

	it("translates Windows chords to DOM keys, releasing in reverse without typing shortcuts", async () => {
		const { driver, events } = surface();
		await driver.key(parseWindowsKeyChord("ctrl+shift+left"), "background", pid, 1);
		expect(events.every((e) => e.name === key)).toBe(true);
		expect(events.map(({ args: a }) => [a["key"], a["windowsVirtualKeyCode"], a["modifiers"], a["type"]])).toEqual([
			["Control", 17, 2, "rawKeyDown"],
			["Shift", 16, 10, "rawKeyDown"],
			["ArrowLeft", 37, 10, "rawKeyDown"],
			["ArrowLeft", 37, 10, "keyUp"],
			["Shift", 16, 2, "keyUp"],
			["Control", 17, 0, "keyUp"],
		]);
		await driver.key(parseWindowsKeyChord("ctrl+a"), "background", pid);
		expect(events[7]?.args).toMatchObject({ code: "KeyA", key: "a" });
		expect(events[7]?.args["text"]).toBeUndefined();
		await driver.key(parseWindowsKeyChord("shift+1"), "background", pid);
		expect(events[11]?.args).toMatchObject({ code: "Digit1", key: "!", type: "keyDown", text: "!" });
	});

	it("unwinds every held modifier even when a key dispatch fails", async () => {
		const { driver, events } = surface("single", ({ args }) => {
			if (args["key"] === "Tab" && args["type"] !== "keyUp") throw new Error("failed");
		});
		await expect(driver.key(parseWindowsKeyChord("alt+shift+tab"), "background", pid)).rejects.toThrow("failed");
		expect(events.slice(3).map(({ args }) => [args["type"], args["key"]])).toEqual([
			["keyUp", "Tab"],
			["keyUp", "Shift"],
			["keyUp", "Alt"],
		]);
	});

	it("defers focused insertion to one literal type call and refuses stopped input", async () => {
		const { driver, events, input } = surface();
		const text = "안녕+{🐈}\n";
		expect(await driver.typeIntoFocused(pid, text)).toBe(false);
		await driver.type(text, "background", pid);
		await expect(
			runInInputScope({ interruption: () => "stop" }, () => driver.type("no", "background", pid)),
		).rejects.toThrow("stop");
		await expect(input.dispatch("other", {})).rejects.toThrow();
		expect(events).toEqual([{ name: "Input.insertText", args: { text } }]);
	});

	it("returns PNG and JPEG pixel dimensions from bytes rather than bounds or target size", async () => {
		const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
		const jpeg = Buffer.from("ffd8ffe000040000ffc2000b080032006401011100ffd9", "hex").toString("base64");
		const { driver, events } = surface("single", ({ args }) => ({ data: args["format"] === "jpeg" ? jpeg : png }));
		expect(await driver.screenshot({ pid })).toEqual({
			data: Buffer.from(png, "base64"),
			mimeType: "image/png",
			width: 1,
			height: 1,
		});
		const region = { ...from, width: 300, height: 150 };
		const targetSize = { width: 150, height: 75 };
		const shot = await driver.screenshot({ pid, region, targetSize, format: "jpeg", quality: 81 });
		expect(events[1]).toMatchObject({
			name: "Page.captureScreenshot",
			args: { format: "jpeg", quality: 81, clip: { x: 20, y: 40, width: 200, height: 100, scale: 0.5 } },
		});
		expect(shot).toEqual({ data: Buffer.from(jpeg, "base64"), mimeType: "image/jpeg", width: 100, height: 50 });
	});
});

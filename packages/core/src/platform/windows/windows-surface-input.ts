import { setTimeout as delay } from "node:timers/promises";
import { currentCursorIdentity } from "../../computer/cursor-scope.js";
import { assertInputMayContinue, currentInputScope } from "../../computer/input-scope.js";
import type { DragOptions, Point, Rect, ScreenshotOptions, ScrollOptions } from "../../types/index.js";
import { parseImageDimensions, sniffImageMimeType } from "../image-format.js";
import { VK_CONTROL, VK_LWIN, VK_MENU, VK_SHIFT, type WindowsChordSpec } from "./windows-keycodes.js";

type Params = Record<string, unknown>;
type Bounds = Rect & { scale: number };
const mouse = "Input.dispatchMouseEvent";
const touch = "Input.dispatchTouchEvent";
const keyboard = "Input.dispatchKeyEvent";
type Command = typeof mouse | typeof touch | typeof keyboard | "Input.insertText" | "Page.captureScreenshot";

function cssPoint(bounds: Bounds, point: Point): Point {
	const x = point.x - bounds.x;
	const y = point.y - bounds.y;
	if (!(x >= 0 && x < bounds.width && y >= 0 && y < bounds.height)) {
		throw new RangeError("Point outside the WebView2 client");
	}
	return { x: x / bounds.scale, y: y / bounds.scale };
}

const modifierBits = new Map([
	[VK_MENU, 1],
	[VK_CONTROL, 2],
	[VK_LWIN, 4],
	[VK_SHIFT, 8],
]);

function modifierMask(modifiers: readonly number[]): number {
	let mask = 0;
	for (const vk of modifiers) {
		const bit = modifierBits.get(vk);
		if (!bit) throw new Error(`Unsupported Windows modifier: ${vk}`);
		mask |= bit;
	}
	return mask;
}

const namedKeys: Record<number, string> = {
	8: "Backspace",
	9: "Tab",
	13: "Enter",
	16: "Shift",
	17: "Control",
	18: "Alt",
	19: "Pause",
	20: "CapsLock",
	27: "Escape",
	33: "PageUp",
	34: "PageDown",
	35: "End",
	36: "Home",
	37: "ArrowLeft",
	38: "ArrowUp",
	39: "ArrowRight",
	40: "ArrowDown",
	44: "PrintScreen",
	45: "Insert",
	46: "Delete",
	91: "Meta",
};

// The driver's VKs identify physical keys, not layout-dependent text. Literal text uses insertText.
const printableKeys: Record<number, [string, string]> = {
	32: ["Space", "  "],
	186: ["Semicolon", ";:"],
	187: ["Equal", "=+"],
	188: ["Comma", ",<"],
	189: ["Minus", "-_"],
	190: ["Period", ".>"],
	191: ["Slash", "/?"],
	192: ["Backquote", "`~"],
	219: ["BracketLeft", "[{"],
	220: ["Backslash", "\\|"],
	221: ["BracketRight", "]}"],
	222: ["Quote", "'\""],
};

function domKey(vk: number, modifiers: number) {
	const shift = (modifiers & 8) !== 0;
	const char = String.fromCharCode(vk);
	if (vk >= 65 && vk <= 90) return { code: `Key${char}`, key: shift ? char : char.toLowerCase() };
	if (vk >= 48 && vk <= 57) return { code: `Digit${char}`, key: shift ? ")!@#$%^&*(".charAt(vk - 48) : char };
	const printable = printableKeys[vk];
	if (printable) return { code: printable[0], key: printable[1].charAt(shift ? 1 : 0) };
	const key = vk >= 0x70 && vk <= 0x87 ? `F${vk - 0x6f}` : namedKeys[vk];
	if (!key) throw new Error(`Unsupported Windows virtual key: ${vk}`);
	return { code: modifierBits.has(vk) ? `${key}Left` : key, key };
}

async function hold(ms: number): Promise<void> {
	if (!Number.isFinite(ms) || ms < 0) throw new RangeError("Invalid input duration");
	const end = Date.now() + ms;
	for (let remaining = ms; remaining > 0; remaining = end - Date.now()) {
		assertInputMayContinue(currentInputScope());
		await delay(Math.min(remaining, 25));
	}
}

/** One serialized, HWND-bound WebView2 connection. No desktop input or general-purpose CDP forwarding. */
export class WindowsSurfaceInput {
	private readonly touchIds = new Map<string | undefined, number>();

	constructor(
		private readonly request: (method: string, params: Params) => Promise<unknown>,
		private readonly pointers: "single" | "multi",
	) {}

	async dispatch(method: string, params: Params): Promise<unknown> {
		assertInputMayContinue(currentInputScope());
		switch (method) {
			case "screenshot":
				return this.screenshot(params);
			case "typeIntoFocused":
				return false;
			case "type":
				if (typeof params["text"] !== "string") throw new Error("Surface typing requires literal text");
				return this.cdp("Input.insertText", { text: params["text"] });
			case "key":
				return this.key(params["chord"] as WindowsChordSpec, (params["holdMs"] as number | undefined) ?? 0);
			case "move":
			case "click":
			case "drag":
			case "scroll":
				return this.pointer(method, params, await this.bounds());
			default:
				throw new Error(`Unsupported Windows surface method: ${method}`);
		}
	}

	private async bounds(): Promise<Bounds> {
		const bounds = (await this.request("bounds", {})) as Bounds;
		const { x, y, width, height, scale } = bounds;
		if (![x, y, width, height, scale].every(Number.isFinite) || width <= 0 || height <= 0 || scale <= 0) {
			throw new Error("Invalid WebView2 client bounds");
		}
		return bounds;
	}

	private cdp(name: Command, args: Params): Promise<unknown> {
		return this.request("cdp", { name, args });
	}

	private async screenshot({ format = "png", quality, region, targetSize }: ScreenshotOptions) {
		if (format !== "png" && format !== "jpeg") throw new Error("Unsupported screenshot format");
		const args: Params = { format, captureBeyondViewport: false };
		if (format === "jpeg" && quality !== undefined) args["quality"] = quality;
		if (region || targetSize) {
			const bounds = await this.bounds();
			const rect = region ?? bounds;
			const origin = cssPoint(bounds, rect);
			const { width, height } = rect;
			if (
				!(width > 0 && height > 0) ||
				rect.x + width > bounds.x + bounds.width ||
				rect.y + height > bounds.y + bounds.height
			) {
				throw new RangeError("Screenshot region outside the WebView2 client");
			}
			const scale = targetSize ? Math.min(targetSize.width / width, targetSize.height / height) : 1;
			if (!Number.isFinite(scale) || scale <= 0) throw new RangeError("Invalid screenshot target size");
			args["clip"] = { ...origin, width: width / bounds.scale, height: height / bounds.scale, scale };
		}
		assertInputMayContinue(currentInputScope());
		const result = (await this.cdp("Page.captureScreenshot", args)) as { data?: string };
		if (typeof result?.data !== "string") throw new Error("Missing WebView2 screenshot data");
		const data = Buffer.from(result.data, "base64");
		const { width, height } = parseImageDimensions(data);
		if (!width || !height) throw new Error("Empty WebView2 screenshot");
		return { dataBase64: result.data, mimeType: sniffImageMimeType(data), width, height };
	}

	private async key(chord: WindowsChordSpec, holdMs: number): Promise<void> {
		modifierMask(chord.modifiers);
		const keys = [...new Set([...chord.modifiers, chord.key.vk])];
		const press = async (index: number, previous: number): Promise<void> => {
			const vk = keys[index];
			if (vk === undefined) return hold(holdMs);
			const modifiers = previous | (modifierBits.get(vk) ?? 0);
			const fields = { ...domKey(vk, modifiers), windowsVirtualKeyCode: vk };
			const text = fields.key === "Enter" ? "\r" : fields.key;
			const printable = text.length === 1 && !(modifiers & 7);
			assertInputMayContinue(currentInputScope());
			try {
				await this.cdp(keyboard, {
					...fields,
					modifiers,
					...(printable ? { type: "keyDown", text } : { type: "rawKeyDown" }),
				});
				await press(index + 1, modifiers);
			} finally {
				// Also unwind outer modifiers if an inner release fails or a down acknowledgement is lost.
				await this.cdp(keyboard, { ...fields, type: "keyUp", modifiers: previous });
			}
		};
		await press(0, 0);
	}

	private async pointer(method: string, params: Params, bounds: Bounds): Promise<void> {
		const modifiers = modifierMask((params["modifiers"] as number[] | undefined) ?? []);
		assertInputMayContinue(currentInputScope());
		if (method === "move") {
			const point = cssPoint(bounds, params["position"] as Point);
			await this.cdp(mouse, { type: "mouseMoved", ...point, modifiers });
			return;
		}
		if (method === "scroll") {
			const { direction, amount, position } = params["options"] as ScrollOptions;
			const center = { x: bounds.x + bounds.width / 2, y: bounds.y + bounds.height / 2 };
			const point = cssPoint(bounds, position ?? center);
			const delta = 120 * amount;
			const deltaX = direction === "left" ? -delta : direction === "right" ? delta : 0;
			const deltaY = direction === "up" ? -delta : direction === "down" ? delta : 0;
			if (!Number.isFinite(delta) || (!deltaX && !deltaY)) throw new RangeError("Invalid wheel delta");
			await this.cdp(mouse, { type: "mouseWheel", ...point, modifiers, deltaX, deltaY });
			return;
		}

		const drag = method === "drag" ? (params["options"] as DragOptions) : undefined;
		const start = cssPoint(bounds, drag ? drag.from : (params["position"] as Point));
		const moves = drag ? [...(drag.waypoints ?? []), drag.to].map((p) => cssPoint(bounds, p)) : [];
		const button = drag ? (drag.button ?? "left") : params["button"];
		const buttons = button === "left" ? 1 : button === "right" ? 2 : button === "middle" ? 4 : 0;
		const count = drag ? 1 : (params["clickCount"] as number);
		if (!buttons || !Number.isSafeInteger(count) || count < 1) throw new Error("Invalid surface press");

		// Only primary contact has a touch equivalent. Hover, wheel and secondary buttons stay mouse events.
		const id = this.pointers === "multi" && button === "left" ? this.touchId() : undefined;
		for (let clickCount = 1; clickCount <= count; clickCount++) {
			const fields = { button, modifiers, clickCount };
			let last = start;
			let completed = false;
			assertInputMayContinue(currentInputScope());
			try {
				if (id === undefined) await this.cdp(mouse, { type: "mousePressed", ...start, ...fields, buttons });
				else await this.cdp(touch, { type: "touchStart", touchPoints: [{ ...start, id }], modifiers });
				for (const point of moves) {
					if (drag?.duration) await hold(drag.duration / moves.length);
					assertInputMayContinue(currentInputScope());
					if (id === undefined) {
						await this.cdp(mouse, { type: "mouseMoved", ...point, button, buttons, modifiers });
					} else {
						await this.cdp(touch, { type: "touchMove", touchPoints: [{ ...point, id }], modifiers });
					}
					last = point;
				}
				completed = true;
			} finally {
				if (id === undefined) await this.cdp(mouse, { type: "mouseReleased", ...last, ...fields, buttons: 0 });
				else await this.cdp(touch, { type: completed ? "touchEnd" : "touchCancel", touchPoints: [], modifiers });
			}
		}
	}

	private touchId(): number {
		const owner = currentCursorIdentity();
		const id = this.touchIds.get(owner) ?? this.touchIds.size + 1;
		this.touchIds.set(owner, id);
		return id;
	}
}

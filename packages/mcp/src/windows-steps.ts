import { AsyncLocalStorage } from "node:async_hooks";
import { setTimeout as delay } from "node:timers/promises";
import type {
	AXTreeElement,
	AppState,
	ClipboardWriteInput,
	InvokeMenuResult,
	KeyModifierName,
	Point,
	Rect,
} from "@opencua/core";
import { AX_PRESS_ACTION, ToolFailure, parseElementIndex, parseKeyChord, pressKeySequence } from "@opencua/core/light";
import {
	type WindowsDriver,
	type WindowsHeldKey,
	type WindowsHostComputer,
	parseWindowsKeyChord,
} from "@opencua/core/windows";
import { staleRef } from "./snapshot-refs.js";
import { type RunStep, keySequenceEntries } from "./tool-schemas.js";
import { editable } from "./windows-fields.js";

export interface WindowsStepOptions {
	readonly hoverFirst?: boolean;
	readonly press?: "pointer" | "accessibility" | "auto";
	readonly ocrClick?: boolean;
}

interface StepContext {
	readonly computer: WindowsHostComputer;
	readonly driver: WindowsDriver;
	readonly state: AppState;
	readonly guard: () => void;
}

interface Gesture {
	readonly button: "left" | "right" | "middle";
	readonly count: number;
	readonly modifiers: readonly KeyModifierName[];
}

type Step<Type extends RunStep["type"]> = Extract<RunStep, { type: Type }>;

/** Wheel notches a scroll sends when it names no amount: the legacy Windows `amount` default. */
const DEFAULT_SCROLL_NOTCHES = 3;
/** How far the window manager may place a window from the frame asked for and still count as there. */
const FRAME_TOLERANCE = 2;

function refuse(message: string, code = "INVALID_ARGUMENT"): ToolFailure {
	return new ToolFailure(message, {
		code,
		delivery: "not_sent",
		retry: "safe",
		hint: "Nothing was sent. Change the step, or observe the app again and use the fresh ids.",
	});
}

function unverified(message: string): ToolFailure {
	return new ToolFailure(message, {
		code: "POST_ACTION_ERROR",
		delivery: "sent",
		retry: "unsafe",
		hint: "The step was sent but its effect was not confirmed: observe the app again before retrying.",
	});
}

const unsupported = (message: string) => refuse(message, "UNSUPPORTED_OPERATION");

export function prepareWindowsUrl(driver: WindowsDriver, state: AppState, url: string) {
	if (!driver.surfaces || state.bundleId.toLowerCase() !== "opencuasurface" || !state.windowId)
		throw unsupported("open_url requires an owned WebView2 window; no default browser will be launched");
	try {
		return driver.surfaces.prepareNavigation(state.pid, state.windowId, url);
	} catch (error) {
		throw refuse(error instanceof Error ? error.message : "Invalid navigation target");
	}
}

const centre = (frame: Rect): Point => ({ x: frame.x + frame.width / 2, y: frame.y + frame.height / 2 });

function overlaps(frame: Rect, bounds: Rect | undefined): boolean {
	const sized = frame.width > 0 && frame.height > 0;
	return (
		sized &&
		bounds !== undefined &&
		frame.x < bounds.x + bounds.width &&
		frame.x + frame.width > bounds.x &&
		frame.y < bounds.y + bounds.height &&
		frame.y + frame.height > bounds.y
	);
}

function elementOf(ctx: StepContext, step: RunStep): AXTreeElement {
	const given = "element_index" in step ? step.element_index : undefined;
	if (typeof given !== "string" && typeof given !== "number") {
		throw refuse(`${step.type} needs a resolved element_index`);
	}
	const id = parseElementIndex(given);
	const element = ctx.state.elements.find((candidate) => candidate.id === id);
	if (element === undefined) throw staleRef(`element ${id} is not in the current observation; observe again`);
	return element;
}

/** The element's centre read live from its window: the observed frame of an element that is gone is never aimed at. */
async function liveCentre(ctx: StepContext, element: AXTreeElement, gesture: string): Promise<Point> {
	const frame = await ctx.computer.refreshElementFrame(ctx.state.pid, element.id);
	if (frame === undefined) throw staleRef(`cannot ${gesture}: element ${element.id} is gone; observe again`);
	if (!overlaps(frame, ctx.state.windowBounds)) {
		throw refuse(`cannot ${gesture}: element ${element.id} is not shown in the window; reveal it first`);
	}
	return centre(frame);
}

async function assertReaches(ctx: StepContext, element: AXTreeElement, point: Point): Promise<void> {
	const reached = await ctx.computer.elementHitAt(ctx.state.pid, element.id, point);
	if (reached.hit !== "covered") return;
	const label = reached.label === undefined ? "" : ` "${reached.label}"`;
	throw new ToolFailure(`element ${element.id} is covered by ${reached.role}${label}; nothing was sent`, {
		code: "TARGET_COVERED",
		delivery: "not_sent",
		retry: "safe",
		hint: "Something in the app covers the target: dismiss it or act on it first, then observe the app again.",
		evidence: { element: element.id, point, covering: { role: reached.role, label: reached.label } },
	});
}

function assertInWindow(ctx: StepContext, point: Point): void {
	if (!overlaps({ ...point, width: 1, height: 1 }, ctx.state.windowBounds)) {
		throw refuse(`point (${point.x}, ${point.y}) is outside the observed window`);
	}
}

function guardAfterHover(ctx: StepContext): void {
	try {
		ctx.guard();
	} catch (error) {
		throw unverified(`Hover sent, click withheld: ${error instanceof Error ? error.message : String(error)}`);
	}
}

async function hover(ctx: StepContext, point: Point): Promise<void> {
	ctx.guard();
	const observed = ctx.computer.getInputObservation(ctx.state.pid, ctx.state.windowId);
	if (!observed) throw staleRef("Missing window observation before hover");
	await ctx.computer.move(point);
	guardAfterHover(ctx);
	const check = await ctx.computer.preflightInput(observed);
	if (!check.ok) throw unverified(`Hover sent, click withheld: ${check.reason}; observe again`);
}

async function pointerClick(
	ctx: StepContext,
	point: Point,
	gesture: Gesture,
	{ hoverFirst, ocrClick }: WindowsStepOptions = {},
): Promise<void> {
	if (hoverFirst) guardAfterHover(ctx);
	else ctx.guard();
	const { windowBounds, windowTitle } = ctx.state;
	if (ocrClick && !windowBounds) throw staleRef("Missing OCR window bounds");
	ctx.computer.showPointerAt(point, true, ctx.state.pid);
	const options =
		ocrClick && windowBounds
			? { ocrWindow: { bounds: windowBounds, title: windowTitle ?? "" } }
			: gesture.modifiers.length === 0
				? undefined
				: { modifiers: gesture.modifiers };
	const { button, count } = gesture;
	await ctx.driver.click(point, button, count, ctx.computer.delivery, ctx.state.pid, options);
}

async function click(ctx: StepContext, step: Step<"click">, options: WindowsStepOptions): Promise<void> {
	if (step.context === true) throw unsupported("a context click (a tool pick kept per window) is macOS-only");
	const gesture = {
		button: step.mouse_button ?? "left",
		count: Math.max(1, Math.trunc(step.click_count ?? 1)),
		modifiers: step.modifiers ?? [],
	} as const;
	const press = options.press ?? "auto";
	const plain = gesture.button === "left" && gesture.modifiers.length === 0;
	if (press === "accessibility" && !plain) {
		throw unsupported("an accessibility press is a plain left press: no modifiers, no right or middle button");
	}
	if (step.element_index === undefined) {
		if (step.x === undefined || step.y === undefined) throw refuse("click needs element_index, or both x and y");
		if (press === "accessibility") throw unsupported("an accessibility press needs an element; a point has none");
		const point = { x: step.x, y: step.y };
		assertInWindow(ctx, point);
		if (options.hoverFirst === true) await hover(ctx, point);
		return await pointerClick(ctx, point, gesture, options);
	}
	if (step.x !== undefined || step.y !== undefined) throw refuse("click names an element, so it must not give x/y");
	const element = elementOf(ctx, step);
	const pressable = element.actions.includes(AX_PRESS_ACTION);
	const attended = ctx.computer.delivery === "attended";
	if (press === "accessibility" || (press === "auto" && plain && pressable && !attended)) {
		if (!pressable) throw unsupported(`element ${element.id} offers no accessibility press`);
		if (options.hoverFirst === true) await hover(ctx, await liveCentre(ctx, element, "hover"));
		// A failed press may still have landed, so it is never followed by a pointer click.
		for (let pressed = 0; pressed < gesture.count; pressed += 1) {
			ctx.guard();
			await ctx.computer.performAction(ctx.state.pid, element.id, AX_PRESS_ACTION);
		}
		return;
	}
	let point = await liveCentre(ctx, element, "click");
	await assertReaches(ctx, element, point);
	if (options.hoverFirst === true) {
		await hover(ctx, point);
		point = await liveCentre(ctx, element, "click");
		await assertReaches(ctx, element, point);
	}
	await pointerClick(ctx, point, gesture);
}

/** The global point the session may add to a scroll step; run_steps' own scroll schema carries none. */
function scrollPoint(step: Step<"scroll">): Point | undefined {
	const x = "x" in step ? step.x : undefined;
	const y = "y" in step ? step.y : undefined;
	if (x === undefined && y === undefined) return undefined;
	if (typeof x !== "number" || typeof y !== "number") throw refuse("scroll at a point needs both x and y");
	if (step.element_index !== undefined) throw refuse("scroll names an element, so it must not also give x/y");
	return { x, y };
}

async function scroll(ctx: StepContext, step: Step<"scroll">): Promise<void> {
	const point = scrollPoint(step);
	let position: Point;
	if (point !== undefined) {
		assertInWindow(ctx, point);
		position = point;
	} else if (step.element_index === undefined) {
		// With no point and no element the wheel goes to the window's centre, never to wherever the real cursor is.
		const bounds = ctx.state.windowBounds;
		if (bounds === undefined) throw refuse("scroll needs an element or an observed window");
		position = centre(bounds);
	} else {
		const element = elementOf(ctx, step);
		position = await liveCentre(ctx, element, "scroll");
		await assertReaches(ctx, element, position);
	}
	const modifiers = step.modifiers ?? [];
	ctx.guard();
	await ctx.computer.scroll({
		direction: step.direction,
		amount: Math.max(1, Math.round(step.pages ?? DEFAULT_SCROLL_NOTCHES)),
		position,
		...(modifiers.length === 0 ? {} : { modifiers }),
	});
}

async function reveal(ctx: StepContext, step: Step<"reveal">): Promise<void> {
	const { pid, windowBounds } = ctx.state;
	const element = elementOf(ctx, step);
	ctx.guard();
	const scrolled = await ctx.computer.scrollElementIntoView(pid, element.id);
	if (scrolled !== undefined) {
		if (!overlaps(scrolled, windowBounds)) throw unverified(`element ${element.id} is still outside the window`);
		return;
	}
	const frame = await ctx.computer.refreshElementFrame(pid, element.id);
	if (frame === undefined) throw staleRef(`element ${element.id} is gone; observe again`);
	if (!overlaps(frame, windowBounds)) {
		throw unsupported(`element ${element.id} is off screen and offers no scroll-into-view`);
	}
}

export function windowsKeyEntries(step: Step<"press_keys">) {
	try {
		return keySequenceEntries(step.keys).map((entry) => {
			const key = typeof entry === "string" ? entry : entry.key;
			const holdSeconds = (typeof entry === "string" ? undefined : entry.hold_seconds) ?? step.hold_seconds;
			const chord = parseKeyChord(key);
			const native = parseWindowsKeyChord(chord.key, chord.modifiers);
			return { key, native, ...(holdSeconds === undefined ? {} : { holdSeconds }) };
		});
	} catch (error) {
		if (error instanceof Error) throw refuse(`press_keys: ${error.message}`);
		throw error;
	}
}

async function pressKeys(ctx: StepContext, step: Step<"press_keys">): Promise<void> {
	const entries = windowsKeyEntries(step);
	const intervalMs = (step.interval_seconds ?? 0) * 1000;
	for (const [index, entry] of entries.entries()) {
		if (index > 0 && intervalMs > 0) await delay(intervalMs);
		ctx.guard();
		await pressKeySequence(ctx.computer, [entry]);
	}
}

async function typeText(ctx: StepContext, text: string): Promise<void> {
	if (text.length === 0) throw refuse("type_text needs text");
	ctx.guard();
	if (await ctx.computer.typeIntoFocused(ctx.state.pid, text)) return;
	ctx.guard();
	await ctx.computer.type(text);
}

async function selectText(ctx: StepContext, step: Step<"select_text">): Promise<void> {
	const { text, prefix, suffix } = step;
	const selection = step.selection ?? "text";
	const element = elementOf(ctx, step);
	if (element.secure) throw refuse("cannot select text in a protected field");
	ctx.guard();
	const selected = await ctx.computer.selectText(ctx.state.pid, element.id, {
		selection,
		...(text === undefined ? {} : { text }),
		...(prefix === undefined ? {} : { prefix }),
		...(suffix === undefined ? {} : { suffix }),
	});
	if (selected === undefined) throw unsupported(`element ${element.id} does not support text selection`);
	if (!selected.verified) throw refuse(`requested text was not found in element ${element.id}; nothing was selected`);
}

async function invokeMenu(ctx: StepContext, step: Step<"invoke_menu">): Promise<InvokeMenuResult> {
	if (step.path.some((segment) => segment.trim().length === 0)) throw refuse("menu path segments must be non-empty");
	ctx.guard();
	const index =
		ctx.state.appOnly || step.target_index !== undefined
			? {
					...(ctx.state.appOnly ? { menuOnly: true } : {}),
					...(step.target_index === undefined ? {} : { index: step.target_index }),
				}
			: undefined;
	const result = await ctx.driver.invokeMenu(ctx.state.pid, step.path, index);
	if (
		result.resolvedPath.length !== step.path.length ||
		result.resolvedPath.some((segment, i) => segment !== step.path[i])
	) {
		throw unverified(`menu resolved only ${result.resolvedPath.join(" > ")} of ${step.path.join(" > ")}`);
	}
	return result;
}

/** Scoped to the script's run_steps call, never accepted as input from the script or wire. */
export const frameReceipt = new AsyncLocalStorage<(pid: number, windowId: number, placed: Rect) => void>();

export function matchesWindowFrame(placed: Rect | undefined, asked: Rect, tolerance = FRAME_TOLERANCE): boolean {
	const near = (key: keyof Rect) => placed !== undefined && Math.abs(placed[key] - asked[key]) <= tolerance;
	return near("x") && near("y") && near("width") && near("height");
}

async function setWindowFrame(ctx: StepContext, step: Step<"set_window_frame">): Promise<void> {
	const { pid, windowId } = ctx.state;
	if (windowId === undefined) throw refuse("set_window_frame needs an observed window");
	if (ctx.driver.setWindowFrame === undefined) throw unsupported("this Windows driver cannot move windows");
	const asked = { x: step.x, y: step.y, width: step.width, height: step.height };
	const receipt = frameReceipt.getStore();
	let actual: Rect | undefined;
	ctx.guard();
	if (receipt) {
		await ctx.driver.setWindowFrame(pid, windowId, asked, (bounds) => {
			actual = bounds;
			receipt(pid, windowId, bounds);
		});
	} else {
		await ctx.driver.setWindowFrame(pid, windowId, asked);
	}
	// The window manager clamps sizes and positions without failing the call, so where it landed is read back.
	const placed = (await ctx.driver.listWindows()).find((w) => w.id === windowId && w.processId === pid)?.bounds;
	if (placed && !actual) receipt?.(pid, windowId, placed);
	if (actual && !matchesWindowFrame(placed, actual, 0)) throw unverified("Window moved again after placement");
	if (!matchesWindowFrame(placed, asked)) {
		throw unverified(`window ${windowId} is at ${JSON.stringify(placed)}, not ${JSON.stringify(asked)}`);
	}
}

async function writeClipboard(ctx: StepContext, step: Step<"clipboard_write">): Promise<void> {
	const inputs: ClipboardWriteInput[] = [
		...(step.text === undefined ? [] : [{ type: "text", text: step.text } as const]),
		...(step.image_path === undefined ? [] : [{ type: "image", path: step.image_path } as const]),
		...(step.file_path === undefined ? [] : [{ type: "file-url", paths: [step.file_path] } as const]),
	];
	const [input, ...extra] = inputs;
	if (input === undefined || extra.length > 0) {
		throw refuse("clipboard_write requires exactly one of text, image_path, or file_path");
	}
	ctx.guard();
	const written = await ctx.driver.writeClipboard(input);
	if (written.writtenType !== input.type) throw unverified(`clipboard took ${written.writtenType}, not ${input.type}`);
}

async function performAction(ctx: StepContext, step: Step<"perform_secondary_action">): Promise<void> {
	const element = elementOf(ctx, step);
	if (!element.actions.includes(step.action)) {
		const offered = element.actions.join(", ") || "none";
		throw unsupported(`element ${element.id} does not offer ${step.action} (it offers: ${offered})`);
	}
	ctx.guard();
	await ctx.computer.performAction(ctx.state.pid, element.id, step.action);
}

export async function dispatchHeldPress(ctx: StepContext, key: WindowsHeldKey, step: Step<"click" | "drag">) {
	const { driver, state, computer } = ctx;
	if (!driver.heldPress || computer.delivery !== "background")
		throw unsupported("Held input requires background delivery");
	const from = step.type === "drag" ? { x: step.from_x, y: step.from_y } : { x: step.x, y: step.y };
	if (from.x === undefined || from.y === undefined) throw refuse("Held input requires a coordinate");
	const start = { x: from.x, y: from.y };
	const path = [start];
	if (step.type === "drag") path.push(...(step.waypoints ?? []), { x: step.to_x, y: step.to_y });
	for (const point of path) assertInWindow(ctx, point);
	ctx.guard();
	computer.showPointerAt(start, true, state.pid);
	const duration = step.type === "drag" ? (step.duration_ms ?? 0) : 0;
	const elapsed = await driver.heldPress(state.pid, key, path, step.mouse_button ?? "left", duration);
	ctx.guard();
	if (step.type === "drag") computer.aimPointer(state.pid, { x: step.to_x, y: step.to_y });
	return elapsed;
}

async function drag(ctx: StepContext, step: Step<"drag">): Promise<void> {
	const from = { x: step.from_x, y: step.from_y };
	const to = { x: step.to_x, y: step.to_y };
	const waypoints = step.waypoints ?? [];
	for (const point of [from, ...waypoints, to]) assertInWindow(ctx, point);
	const modifiers = step.modifiers ?? [];
	ctx.guard();
	await ctx.computer.drag({
		from,
		to,
		...(waypoints.length === 0 ? {} : { waypoints }),
		...(step.mouse_button === undefined ? {} : { button: step.mouse_button }),
		...(step.duration_ms === undefined ? {} : { duration: step.duration_ms }),
		...(modifiers.length === 0 ? {} : { modifiers }),
	});
}

/**
 * Run one resolved run_steps step on an observed Windows window. The caller holds the window's input scope, has
 * resolved target and control to element_index, turned coordinates into global screen points and runs wait_for itself;
 * `guard` throws when the run must stop and is called before anything is sent. A step that cannot be done as asked is
 * refused before it is sent, and one whose effect reads back wrong fails instead of passing as done.
 */
export async function dispatchWindowsStep(
	computer: WindowsHostComputer,
	driver: WindowsDriver,
	state: AppState,
	step: RunStep,
	guard: () => void,
	options: WindowsStepOptions = {},
): Promise<InvokeMenuResult | undefined> {
	const ctx: StepContext = { computer, driver, state, guard };
	switch (step.type) {
		case "hover":
		case "pinch":
		case "window_state":
			throw unsupported(`Unsupported Windows step: ${step.type}`);
		case "click":
			await click(ctx, step, options);
			break;
		case "perform_secondary_action":
			await performAction(ctx, step);
			break;
		case "set_value": {
			const element = elementOf(ctx, step);
			if (!editable(element)) throw refuse("Cannot write a protected, disabled or read-only field");
			guard();
			await computer.setValue(state.pid, element.id, step.value);
			break;
		}
		case "select_text":
			await selectText(ctx, step);
			break;
		case "drag":
			await drag(ctx, step);
			break;
		case "scroll":
			await scroll(ctx, step);
			break;
		case "reveal":
			await reveal(ctx, step);
			break;
		case "type_text":
			await typeText(ctx, step.text);
			break;
		case "press_keys":
			await pressKeys(ctx, step);
			break;
		case "invoke_menu":
			return await invokeMenu(ctx, step);
		case "set_window_frame":
			await setWindowFrame(ctx, step);
			break;
		case "clipboard_write":
			await writeClipboard(ctx, step);
			break;
		case "wait_for":
			throw refuse("wait_for is run by the session, not dispatched as an input step");
		case "open_url": {
			const navigate = prepareWindowsUrl(driver, state, step.url);
			guard();
			await navigate();
			break;
		}
		default: {
			const unknown: never = step;
			throw refuse(`unknown step ${JSON.stringify(unknown)}`);
		}
	}
	return undefined;
}

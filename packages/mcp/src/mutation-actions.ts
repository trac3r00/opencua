import {
	AX_PRESS_ACTION,
	type ClipboardUse,
	InputInterrupted,
	ToolFailure,
	clickPoint,
	clipboardUseOfChord,
	currentInputScope,
	isAxMessagingTimeout,
	normalizeModifiers,
	parseElementIndex,
	parseKeyChord,
	pinchEventPlan,
	pressElement,
	pressKeySequence,
	runInInputScope,
	scrollElement,
	setElementValue,
	typingRhythm,
	withTargetedApp,
} from "@opencua/core";
import type {
	ComputerInterface,
	ComputerUseMouseButton,
	GuardedComputerInterface,
	InputObservation,
	KeyModifierName,
	KeySequenceEntry,
	KeySequenceOptions,
	Point,
	Rect,
	ScrollOptions,
} from "@opencua/core";
import { FINDER_BUNDLE_ID } from "./finder-items.js";
import { observedPointToScreen, validateElement, validatePoint } from "./guarded-session.js";
import type { ActionDelivery, ActionDispatch } from "./tool-result.js";
import { keySequenceEntries } from "./tool-schemas.js";
import type {
	ClickActionInput,
	DragActionInput,
	PinchActionInput,
	PressKeysActionInput,
	SelectTextActionInput,
} from "./tool-schemas.js";

export function validateClick(input: ClickActionInput, observation: InputObservation): void {
	if (
		observation.minimized &&
		(input.element_index === undefined ||
			input.hover_first ||
			(input.click_count ?? 1) !== 1 ||
			(input.mouse_button ?? "left") !== "left" ||
			(input.modifiers?.length ?? 0) !== 0)
	) {
		throw new Error("Minimized windows take only one plain press of an observed native button");
	}
	if (input.element_index !== undefined) {
		validateElement(observation, parseElementIndex(input.element_index));
		return;
	}
	validatePoint(observation, clickPointInput(input.x, input.y));
}

export async function click(
	computer: ComputerInterface,
	targetPid: number,
	observation: InputObservation,
	input: ClickActionInput,
	actions?: readonly string[],
): Promise<ActionDispatch> {
	const pressCount = Math.max(1, Math.trunc(input.click_count ?? 1));
	const button = input.mouse_button ?? "left";
	const modifiers = normalizeModifiers(input.modifiers);
	if (observation.minimized) {
		validateClick(input, observation);
		if (computer.delivery !== "background" || !input.element_index || !actions?.includes(AX_PRESS_ACTION)) {
			throw new Error("No background AXPress for this minimized control");
		}
		await computer.performAction(targetPid, parseElementIndex(input.element_index), AX_PRESS_ACTION);
		return { route: "accessibility", delivery: "background" };
	}
	if (input.element_index !== undefined) {
		const index = parseElementIndex(input.element_index);
		if (computer.delivery === "attended") {
			// Attended delivery drives the real pointer: the element's centre is clicked through the HID tap.
			const centre = await elementCentre(computer, targetPid, index, "click");
			return await clickScreenPoint(computer, targetPid, centre, button, pressCount, modifiers, false);
		}
		if (button === "right" && modifiers.length === 0 && pressCount === 1 && actions?.includes("AXShowMenu")) {
			await computer.performAction(targetPid, index, "AXShowMenu");
			return { route: "accessibility", delivery: "background" };
		}
		if (
			button === "left" &&
			pressCount === 1 &&
			modifiers.length === 1 &&
			modifiers[0] === "command" &&
			((await computer.filePanelRow?.(targetPid, index)) === true ||
				(observation.bundleId === FINDER_BUNDLE_ID && (await computer.rowTextField?.(targetPid, index)) === true))
		) {
			// An Open or Save panel's file list is drawn by the panel service in a window of its own: a command-click sent
			// to the app selects nothing there. A background Finder took one on a row's name as a plain click and replaced
			// its selection (read live). Either way the row joins the selection through the list's own accessibility.
			await computer.performAction(targetPid, index, "select_add");
			return { route: "accessibility", delivery: "background" };
		}
		if (modifiers.length > 0 || button !== "left") {
			// AXPress is a plain left press: it carries no modifiers and cannot be a right or middle click (pressing
			// a Delete button instead of opening its context menu). Without AXShowMenu, aim the pointer at its centre.
			const gesture = button === "left" ? "click with modifiers" : `${button}-click`;
			const centre = await elementCentre(computer, targetPid, index, gesture);
			await assertPointReachesElement(computer, targetPid, index, centre);
			return await clickScreenPoint(computer, targetPid, centre, button, pressCount, modifiers);
		}
		if (
			computer.delivery === "background" &&
			computer.isWebElement !== undefined &&
			(await computer.isWebElement(targetPid, index))
		) {
			const centre = await elementCentre(computer, targetPid, index, "click");
			await assertPointReachesElement(computer, targetPid, index, centre);
			// A background browser spends a click into a page that lacks keyboard focus on focusing it.
			await computer.focusWebPage?.(targetPid, index);
			return await clickScreenPoint(computer, targetPid, centre, button, pressCount, modifiers, false);
		}
		if (
			pressCount === 1 &&
			(await computer.rowTextField?.(targetPid, index)) === true &&
			(observation.bundleId === FINDER_BUNDLE_ID || (await computer.filePanelRow?.(targetPid, index)) === true)
		) {
			// A row's name field selects nothing when pressed (Finder's list, an Open panel's): a click on it selects the row.
			await computer.performAction(targetPid, index, "select");
			return { route: "accessibility", delivery: "background" };
		}
		if (pressCount === 1 && (await computer.filePanelDefaultButton?.(targetPid, index)) === true) {
			// The panel service draws the button: an accessibility press can leave the app waiting on that service past the
			// messaging timeout, while Return presses it with no reply to wait for.
			await withTargetedApp(computer, targetPid, async () => {
				await pressKeySequence(computer, [{ key: "return" }]);
			});
			return { route: "synthetic_events", delivery: syntheticDelivery(computer) };
		}
		if (input.hover_first === true) {
			const centre = await elementCentre(computer, targetPid, index, "hover");
			await withTargetedApp(computer, targetPid, async () => {
				await computer.move(centre);
			});
		}
		try {
			await pressElement(computer, targetPid, index);
		} catch (error: unknown) {
			// A control that lists AXPress and answers the press with -25205 may have been pressed all the same (a Save
			// sheet's Save button is, read live): a pointer click after it would press twice, so the read after it decides.
			if (actions?.includes(AX_PRESS_ACTION) === true && errorMessage(error).includes(PRESS_ANSWERED_UNSUPPORTED)) {
				throw error;
			}
			const centre = await unsupportedPressFallbackPoint(computer, targetPid, index, error);
			await assertPointReachesElement(computer, targetPid, index, centre);
			const dispatch = await clickScreenPoint(computer, targetPid, centre, button, pressCount, modifiers);
			return { ...dispatch, fallback: { from: "accessibility", reason: errorMessage(error) } };
		}
		for (let pressIndex = 1; pressIndex < pressCount; pressIndex += 1) {
			await pressElement(computer, targetPid, index);
		}
		return { route: "accessibility", delivery: "background" };
	}
	const point = observedPointToScreen(observation, clickPointInput(input.x, input.y));
	if (input.hover_first === true && computer.delivery !== "attended") {
		// A control an app shows only under the pointer (a row's details button) is not there to press until the pointer
		// is: it arrives first, as a person's does, and the press then takes what is at the point by then. Attended
		// delivery moves the real pointer there itself.
		await withTargetedApp(computer, targetPid, async () => {
			await computer.move(point);
		});
	}
	return await clickScreenPoint(computer, targetPid, point, button, pressCount, modifiers);
}

/**
 * The on-screen centre of an observed element, for gestures accessibility actions cannot perform
 * (they carry no modifier keys and no wheel). Refuses when the element has no frame to aim at.
 */
async function elementCentre(
	computer: ComputerInterface,
	targetPid: number,
	index: number,
	gesture: string,
): Promise<Point> {
	const frame = await elementFrame(computer, targetPid, index, gesture);
	return { x: frame.x + frame.width / 2, y: frame.y + frame.height / 2 };
}

async function elementFrame(
	computer: ComputerInterface,
	targetPid: number,
	index: number,
	gesture: string,
): Promise<Rect> {
	const frame = computer.elementFrame === undefined ? undefined : await computer.elementFrame(targetPid, index);
	if (
		frame === undefined ||
		!Number.isFinite(frame.x) ||
		!Number.isFinite(frame.y) ||
		!Number.isFinite(frame.width) ||
		!Number.isFinite(frame.height) ||
		frame.width <= 0 ||
		frame.height <= 0
	) {
		throw new Error(`cannot ${gesture}: element ${index} has no on-screen frame to aim the pointer at`);
	}
	return frame;
}

/**
 * A background click on an observed element is sent to a point; when the app shows something else of its own there
 * (a sheet, popover or overlay over the element), the click would land on that instead, so it is refused before
 * anything is sent. Attended clicks and coordinate clicks, which name no element, are not checked.
 */
async function assertPointReachesElement(
	computer: ComputerInterface,
	targetPid: number,
	index: number,
	point: Point,
	action = "clicked",
): Promise<void> {
	if (computer.delivery === "attended" || computer.elementHitAt === undefined) return;
	const reached = await computer.elementHitAt(targetPid, index, point);
	if (reached.hit !== "covered") return;
	const label = reached.label === undefined ? "" : ` "${reached.label}"`;
	const within = reached.within === undefined ? "" : ` in an ${reached.within}`;
	throw new ToolFailure(
		`element ${index} is covered at (${Math.round(point.x)}, ${Math.round(point.y)}) by ${reached.role}${label}${within}; nothing was ${action}`,
		{
			code: "TARGET_COVERED",
			delivery: "not_sent",
			retry: "safe",
			hint: "Nothing was sent. Something in the app covers the target (a sheet, popover or overlay): dismiss it or act on it first, then observe the app again and use the fresh element id.",
			evidence: {
				element: index,
				point,
				covering: {
					role: reached.role,
					...(reached.label === undefined ? {} : { label: reached.label }),
					...(reached.within === undefined ? {} : { within: reached.within }),
				},
			},
		},
	);
}

/** Accessibility refusals of the press itself (not identity or safety refusals) can fall back to a click. */
const AX_PRESS_FAILURE = /failed with AXError -?\d+/;
/** kAXErrorAttributeUnsupported, as an action's answer: what a panel service's button says after it was pressed. */
const PRESS_ANSWERED_UNSUPPORTED = "AXError -25205";

/**
 * The next rung when a control rejects AXPress: its on-screen centre, so the same element is
 * clicked through the pointer route instead of the action failing. Anything that is not an
 * accessibility refusal of the press — a recycled control, an unobserved id — is rethrown, because
 * falling back there would click something the caller never observed.
 */
async function unsupportedPressFallbackPoint(
	computer: ComputerInterface,
	targetPid: number,
	index: number,
	error: unknown,
): Promise<Point> {
	// A press the app answered after the messaging timeout may have landed; a pointer click would press it twice.
	if (
		!AX_PRESS_FAILURE.test(errorMessage(error)) ||
		isAxMessagingTimeout(error) ||
		computer.elementFrame === undefined
	) {
		throw error;
	}
	const frame = await computer.elementFrame(targetPid, index);
	if (frame === undefined || frame.width <= 0 || frame.height <= 0) {
		throw error;
	}
	return { x: frame.x + frame.width / 2, y: frame.y + frame.height / 2 };
}

async function clickScreenPoint(
	computer: ComputerInterface,
	targetPid: number,
	point: Point,
	button: ComputerUseMouseButton,
	pressCount: number,
	modifiers: ReadonlyArray<KeyModifierName>,
	allowAccessibilityHitTest = true,
): Promise<ActionDispatch> {
	// An accessibility press at the point cannot carry modifiers, so a modified click is always a pointer click.
	// Attended delivery always clicks with the real pointer.
	let remaining = pressCount;
	if (allowAccessibilityHitTest && computer.delivery !== "attended" && button === "left" && modifiers.length === 0) {
		while (remaining > 0 && (await computer.pressAtPosition(targetPid, point))) {
			remaining -= 1;
		}
		if (remaining === 0) {
			return { route: "synthetic_events", delivery: "background" };
		}
	}
	await withTargetedApp(computer, targetPid, async () => {
		await clickPoint(computer, point, button, remaining, modifiers);
	});
	return { route: "synthetic_events", delivery: syntheticDelivery(computer) };
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** One control a caller described instead of naming by id, with the traits the route decision needs. */
export interface ResolvedTargetClick {
	readonly elementIndex: number;
	readonly actions: readonly string[];
	readonly frame: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
	readonly press?: "auto" | "accessibility" | "pointer" | undefined;
	readonly hoverFirst?: boolean | undefined;
	readonly clickCount?: number | undefined;
	readonly mouseButton?: "left" | "right" | "middle" | undefined;
}

/**
 * Click a control the caller resolved by description rather than by id: hover to it first when
 * asked, then press it through its accessibility action when the control advertises one and the
 * caller did not ask for the pointer route, or click its centre otherwise. Coordinates are only
 * resolved on the routes that need them, so an offscreen but pressable control still works.
 */
export async function clickResolvedTarget(
	computer: ComputerInterface,
	targetPid: number,
	observation: InputObservation,
	target: ResolvedTargetClick,
): Promise<ActionDispatch> {
	const pressCount = Math.max(1, Math.trunc(target.clickCount ?? 1));
	const button: ComputerUseMouseButton = target.mouseButton ?? "left";
	if (observation.minimized) {
		if (target.press === "pointer") throw new Error("Pointer clicks require a non-minimized window");
		return click(
			computer,
			targetPid,
			observation,
			{
				element_index: String(target.elementIndex),
				click_count: pressCount,
				mouse_button: button,
				hover_first: target.hoverFirst ?? false,
			},
			target.actions,
		);
	}
	// Attended delivery clicks with the real pointer unless the caller explicitly asked for the accessibility press.
	const attendedPointer = computer.delivery === "attended" && target.press !== "accessibility";
	if (
		button === "right" &&
		pressCount === 1 &&
		target.press !== "pointer" &&
		!attendedPointer &&
		target.actions.includes("AXShowMenu")
	) {
		if (target.hoverFirst === true) {
			await computer.move(
				observedPointToScreen(observation, {
					x: target.frame.x + target.frame.width / 2,
					y: target.frame.y + target.frame.height / 2,
				}),
			);
		}
		await computer.performAction(targetPid, target.elementIndex, "AXShowMenu");
		return { route: "accessibility", delivery: "background" };
	}
	const webElementRoute =
		button === "left" &&
		(target.press === undefined || target.press === "auto") &&
		computer.delivery === "background" &&
		computer.isWebElement !== undefined &&
		(await computer.isWebElement(targetPid, target.elementIndex));
	const pointerRoute = target.press === "pointer" || button !== "left" || webElementRoute || attendedPointer;
	if (
		pointerRoute &&
		(!Number.isFinite(target.frame.x) ||
			!Number.isFinite(target.frame.y) ||
			!Number.isFinite(target.frame.width) ||
			!Number.isFinite(target.frame.height) ||
			target.frame.width <= 0 ||
			target.frame.height <= 0)
	) {
		throw new Error(`cannot click: element ${target.elementIndex} has no usable on-screen frame`);
	}
	const accessibilityRoute =
		button === "left" &&
		(target.press === "accessibility" || (!pointerRoute && target.actions.includes(AX_PRESS_ACTION)));
	const centre = {
		x: target.frame.x + target.frame.width / 2,
		y: target.frame.y + target.frame.height / 2,
	};
	if (accessibilityRoute) {
		if (target.hoverFirst === true) {
			await computer.move(observedPointToScreen(observation, centre));
		}
		for (let pressIndex = 0; pressIndex < pressCount; pressIndex += 1) {
			await pressElement(computer, targetPid, target.elementIndex);
		}
		return { route: "accessibility", delivery: "background" };
	}
	const centreScreen = webElementRoute
		? await elementCentre(computer, targetPid, target.elementIndex, "click")
		: observedPointToScreen(observation, centre);
	await assertPointReachesElement(computer, targetPid, target.elementIndex, centreScreen);
	if (webElementRoute) {
		// A background browser spends a click into a page that lacks keyboard focus on focusing it.
		await computer.focusWebPage?.(targetPid, target.elementIndex);
	}
	if (target.hoverFirst === true) {
		await computer.move(centreScreen);
	}
	return await clickScreenPoint(computer, targetPid, centreScreen, button, pressCount, [], !pointerRoute);
}

export function validateDrag(input: DragActionInput, observation: InputObservation): void {
	validatePoint(observation, { x: input.from_x, y: input.from_y });
	for (const waypoint of input.waypoints ?? []) {
		validatePoint(observation, waypoint);
	}
	validatePoint(observation, { x: input.to_x, y: input.to_y });
}

export async function drag(
	computer: ComputerInterface,
	targetPid: number,
	observation: InputObservation,
	input: DragActionInput,
): Promise<ActionDispatch> {
	const from = observedPointToScreen(observation, { x: input.from_x, y: input.from_y });
	const waypoints = input.waypoints?.map((point) => observedPointToScreen(observation, point));
	const to = observedPointToScreen(observation, { x: input.to_x, y: input.to_y });
	const modifiers = normalizeModifiers(input.modifiers);
	await withTargetedApp(computer, targetPid, async () => {
		await computer.drag({
			from,
			to,
			...(waypoints === undefined ? {} : { waypoints }),
			...(input.mouse_button === undefined ? {} : { button: input.mouse_button }),
			...(input.duration_ms === undefined ? {} : { duration: input.duration_ms }),
			...(modifiers.length === 0 ? {} : { modifiers }),
		});
	});
	return {
		route: "synthetic_events",
		delivery: syntheticDelivery(computer),
		...((waypoints?.length ?? 0) > 0 ? { stroke: true as const } : {}),
	};
}

/**
 * Why a scroll with modifier keys is refused. Verified live against a Finder list in the background: wheel
 * events posted to the app's process with modifier flags do not scroll it, yet the post itself reports
 * success, so sending them would claim a scroll that never happened.
 */
const SCROLL_MODIFIERS_REFUSAL =
	"scroll with modifiers is refused: wheel events with modifier keys do not scroll a background app's view (they are accepted and then ignored), so nothing was sent. Scroll without modifiers (a page-scroll accessibility action), or use `find` on a target to scroll until it is shown.";

/** Move without clicking. Resolve the live element frame; a screenshot point uses the observed viewport. */
export async function hover(
	computer: ComputerInterface,
	targetPid: number,
	observation: InputObservation,
	input: Pick<ClickActionInput, "element_index" | "x" | "y">,
): Promise<ActionDispatch> {
	requireHover(computer);
	return await dispatchGesture(computer, targetPid, observation, input, "hover", (point) => {
		if (point === undefined) throw new Error("hover needs an element or x and y");
		return computer.move(point);
	});
}

export function requireHover(computer: ComputerInterface): void {
	if (!computer.capabilities.supportsInput || typeof computer.move !== "function") {
		throw new ToolFailure("hover is not supported by this computer driver.", {
			code: "UNSUPPORTED_OPERATION",
			delivery: "not_sent",
			retry: "safe",
			hint: "Use a driver that supports targeted pointer movement.",
		});
	}
}

function gestureRefusal(reason: string): ToolFailure {
	return new ToolFailure(`Gesture refused: ${reason}. Nothing was sent.`, {
		code: "STALE_TARGET",
		delivery: "not_sent",
		retry: "safe",
		hint: "Observe the target window again before sending the gesture.",
	});
}

type GestureComputer = ComputerInterface &
	Partial<Pick<GuardedComputerInterface, "getInputObservation" | "preflightInput">>;

function sameBounds(a: Rect, b: Rect): boolean {
	return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

/** A step can resolve an id on a fresh chain read, but never on a different window or viewport. */
export function gestureObservation(computer: GestureComputer, observed: InputObservation): InputObservation {
	if (computer.getInputObservation === undefined) return observed;
	const current = computer.getInputObservation(observed.pid);
	if (
		current === undefined ||
		current.pid !== observed.pid ||
		current.bundleId !== observed.bundleId ||
		current.windowId !== observed.windowId ||
		!sameBounds(current.windowBounds, observed.windowBounds) ||
		!sameBounds(current.screenshotViewport.bounds, observed.screenshotViewport.bounds) ||
		current.screenshotViewport.width !== observed.screenshotViewport.width ||
		current.screenshotViewport.height !== observed.screenshotViewport.height
	) {
		throw gestureRefusal("the observed window or viewport changed");
	}
	return current;
}

async function dispatchGesture(
	computer: GestureComputer,
	targetPid: number,
	observation: InputObservation,
	input: Pick<ClickActionInput, "element_index" | "x" | "y">,
	gesture: "hover" | "pinch",
	send: (position: Point | undefined) => Promise<void>,
): Promise<ActionDispatch> {
	const outer = currentInputScope();
	const bound = outer?.target;
	const { windowId, windowBounds } = observation;
	if (
		!Number.isSafeInteger(targetPid) ||
		targetPid <= 0 ||
		targetPid !== observation.pid ||
		!(windowId > 0) ||
		(bound !== undefined &&
			(bound.pid !== targetPid || (bound.windowId !== undefined && bound.windowId !== windowId)))
	) {
		throw gestureRefusal("the app or window does not match the observation");
	}
	const index = input.element_index === undefined ? undefined : parseElementIndex(input.element_index);
	let position: Point | undefined;
	if (index !== undefined) {
		validateElement(observation, index);
		position = await elementCentre(computer, targetPid, index, gesture);
	} else if (gesture === "hover" || input.x !== undefined || input.y !== undefined) {
		position = observedPointToScreen(observation, clickPointInput(input.x, input.y));
	}
	if (
		position !== undefined &&
		!(
			position.x >= windowBounds.x &&
			position.y >= windowBounds.y &&
			position.x < windowBounds.x + windowBounds.width &&
			position.y < windowBounds.y + windowBounds.height
		)
	) {
		throw gestureRefusal(`the ${gesture} point lies outside window ${windowId}`);
	}
	// Frame resolution awaits the app. Preflight the same observation, then hit-test at the last possible point.
	if (computer.preflightInput !== undefined) {
		const result = await computer.preflightInput(observation, { requireSameBounds: true });
		if (!result.ok) {
			if (result.failure !== undefined) throw new ToolFailure(result.detail ?? result.reason, result.failure);
			throw gestureRefusal(result.detail ?? result.reason);
		}
	}
	if (index !== undefined && position !== undefined) {
		await assertPointReachesElement(computer, targetPid, index, position, "sent");
	}
	if (gestureObservation(computer, observation).generation !== observation.generation) {
		throw gestureRefusal("observation-replaced");
	}
	await runInInputScope({ ...outer, target: { pid: targetPid, windowId } }, async () => {
		const stopped = outer?.interruption?.();
		if (stopped !== undefined) throw new InputInterrupted(stopped);
		try {
			await send(position);
		} catch (error) {
			if (error instanceof InputInterrupted) throw error;
			if (error instanceof ToolFailure && error.delivery === "not_sent") throw error;
			if (
				error instanceof ToolFailure &&
				error.retry !== "safe" &&
				!error.message.includes("not the observed control")
			) {
				throw error;
			}
			// A stale-control message would trigger a named step's automatic retry. Only resolution, above,
			// can safely do that: once a driver starts sending, even a thrown post may have reached the app.
			throw new ToolFailure(`${gesture} delivery did not complete reliably. Check the app before repeating.`, {
				code: error instanceof ToolFailure ? error.code : "GESTURE_DELIVERY_FAILED",
				delivery: error instanceof ToolFailure ? error.delivery : "unknown",
				retry: error instanceof ToolFailure && error.retry === "never" ? "never" : "unsafe",
				hint: "Verify the app state before deciding whether to send another gesture.",
				evidence: { cause: errorMessage(error) },
			});
		}
	});
	return { route: "synthetic_events", delivery: syntheticDelivery(computer) };
}

export function validatePinch(input: PinchActionInput, observation: InputObservation): void {
	if (
		!Number.isFinite(input.scale) ||
		input.scale <= 0 ||
		input.scale > 10 ||
		pinchEventPlan(input.scale).length === 0
	) {
		throw new ToolFailure("pinch scale must be finite, in (0, 10], and far enough from 1 to magnify.", {
			code: "INVALID_ARGUMENT",
			delivery: "not_sent",
			retry: "safe",
			hint: "Use scale > 1 to zoom in (e.g. 1.5) or 0 < scale < 1 to zoom out (e.g. 0.5).",
		});
	}
	if (input.element_index !== undefined) {
		validateElement(observation, parseElementIndex(input.element_index));
		return;
	}
	if (input.x !== undefined || input.y !== undefined) {
		if (input.x === undefined || input.y === undefined) {
			throw new ToolFailure("pinch requires both x and y when coordinates are provided.", {
				code: "INVALID_ARGUMENT",
				delivery: "not_sent",
				retry: "safe",
				hint: "Provide both x and y, or omit both to pinch at the window centre.",
			});
		}
		validatePoint(observation, { x: input.x, y: input.y });
	}
}

export function requirePinch(computer: ComputerInterface): NonNullable<ComputerInterface["pinch"]> {
	if (!computer.capabilities.supportsInput || typeof computer.pinch !== "function") {
		throw new ToolFailure("pinch gesture is not supported by this computer driver.", {
			code: "UNSUPPORTED_OPERATION",
			delivery: "not_sent",
			retry: "safe",
			hint: "Use keyboard zoom shortcuts (cmd++ / cmd+-) on drivers without trackpad pinch support.",
		});
	}
	return computer.pinch;
}

export async function pinch(
	computer: ComputerInterface,
	targetPid: number,
	observation: InputObservation,
	input: PinchActionInput,
): Promise<ActionDispatch> {
	validatePinch(input, observation);
	const pinchFn = requirePinch(computer);
	const modifiers = normalizeModifiers(input.modifiers);
	return await dispatchGesture(computer, targetPid, observation, input, "pinch", (position) =>
		pinchFn.call(computer, {
			scale: input.scale,
			...(position === undefined ? {} : { position }),
			...(input.duration_ms === undefined ? {} : { duration: input.duration_ms }),
			...(modifiers.length === 0 ? {} : { modifiers }),
		}),
	);
}

/** Background page-scroll uses accessibility, which cannot deliver wheel modifiers. */
export async function scroll(
	computer: ComputerInterface,
	targetPid: number,
	elementIndex: number,
	input: {
		readonly direction: ScrollOptions["direction"];
		readonly pages?: number | undefined;
		readonly modifiers?: ReadonlyArray<KeyModifierName> | undefined;
	},
): Promise<ActionDispatch> {
	const modifiers = normalizeModifiers(input.modifiers);
	if (computer.delivery === "attended") {
		// Attended delivery scrolls with the real wheel: the pointer goes to the element's centre and each page is
		// nine tenths of the element's height, in pixels.
		const frame = await elementFrame(computer, targetPid, elementIndex, "scroll");
		const pages = Math.max(1, Math.trunc(input.pages ?? 1));
		await withTargetedApp(computer, targetPid, async () => {
			await computer.scroll({
				direction: input.direction,
				amount: Math.max(1, Math.round(frame.height * 0.9)) * pages,
				position: { x: frame.x + frame.width / 2, y: frame.y + frame.height / 2 },
				...(modifiers.length === 0 ? {} : { modifiers }),
			});
		});
		return { route: "synthetic_events", delivery: syntheticDelivery(computer) };
	}
	if (modifiers.length > 0) {
		throw new Error(SCROLL_MODIFIERS_REFUSAL);
	}
	await scrollElement(computer, targetPid, elementIndex, input.direction, input.pages ?? 1);
	return { route: "accessibility", delivery: "background" };
}

const CONFIRM_ACTIONS: ReadonlySet<string> = new Set(["AXConfirm", "Confirm"]);

/**
 * An element's secondary action. Confirm on the path field of Go to Folder is sent as Return to its sheet: the field's
 * own AXConfirm only ends its editing and leaves the sheet open, so the action a caller reaches for after writing the
 * path used to be refused, and now does what Return does there, which is go to the folder.
 */
export async function performSecondaryAction(
	computer: ComputerInterface,
	targetPid: number,
	elementIndex: number,
	action: string,
): Promise<ActionDispatch> {
	if (CONFIRM_ACTIONS.has(action) && (await computer.goToFolderPathField?.(targetPid, elementIndex)) === true) {
		await withTargetedApp(computer, targetPid, async () => {
			await pressKeySequence(computer, [{ key: "return" }]);
		});
		return { route: "synthetic_events", delivery: syntheticDelivery(computer) };
	}
	await computer.performAction(targetPid, elementIndex, action);
	return { route: "accessibility", delivery: "background" };
}

/**
 * Set an observed element's value. It is an accessibility write for every control but a date picker that takes no
 * value that way, whose value is typed to its app instead; the route in the answer says which was done.
 */
export async function setValue(
	computer: ComputerInterface,
	targetPid: number,
	elementIndex: number,
	value: string,
): Promise<ActionDispatch> {
	const written = await setElementValue(computer, targetPid, elementIndex, value);
	return written.typed
		? { route: "synthetic_events", delivery: syntheticDelivery(computer) }
		: { route: "accessibility", delivery: "background" };
}

export async function typeText(
	computer: ComputerInterface,
	targetPid: number,
	text: string,
	options?: { readonly settleWrite?: boolean },
): Promise<ActionDispatch> {
	// The published core declaration can lag the source during a workspace typecheck. The
	// implementation accepts the optional settle option; this adapter keeps that call typed
	// without depending on a rebuilt declaration file.
	const typeIntoFocused: (
		targetPid: number,
		text: string,
		options?: { readonly settleWrite?: boolean },
	) => Promise<boolean> = computer.typeIntoFocused.bind(computer);
	// Attended delivery types through the HID tap. Background delivery types key by key at the caret like a person;
	// only the constant rhythm writes the whole text into the focused element through accessibility at once.
	if (
		computer.delivery !== "attended" &&
		typingRhythm() === "constant" &&
		(await typeIntoFocused(targetPid, text, options))
	) {
		return { route: "accessibility", delivery: "background" };
	}
	await withTargetedApp(computer, targetPid, async () => {
		await computer.type(text);
	});
	return { route: "synthetic_events", delivery: syntheticDelivery(computer) };
}

export async function selectText(
	computer: ComputerInterface,
	targetPid: number,
	elementIndex: number,
	input: SelectTextActionInput,
): Promise<ActionDispatch> {
	const selected = await computer.selectText(targetPid, elementIndex, {
		selection: input.selection ?? "text",
		...(input.text !== undefined ? { text: input.text } : {}),
		...(input.prefix !== undefined ? { prefix: input.prefix } : {}),
		...(input.suffix !== undefined ? { suffix: input.suffix } : {}),
	});
	return {
		route: "accessibility",
		delivery: "background",
		...(selected?.verified === true ? { confirmed: "selection_readback" as const } : {}),
	};
}

export async function pressKeys(
	computer: ComputerInterface,
	targetPid: number,
	input: PressKeysActionInput,
): Promise<ActionDispatch> {
	const entries = keySequenceEntries(input.keys).map(keySequenceEntryFromInput);
	await withTargetedApp(computer, targetPid, async () => {
		await pressKeySequence(computer, entries, keySequenceOptions(input));
	});
	const pasted = entries.some((entry) => {
		const chord = parseKeyChord(entry.key);
		return clipboardUseOfChord(chord.key, chord.modifiers) === "paste";
	});
	return {
		route: "synthetic_events",
		delivery: syntheticDelivery(computer),
		...clipboardNote(computer, pasted ? "paste" : undefined),
	};
}

/**
 * The host computer refuses a paste of a clipboard another process changed since this session's copy; a paste it lets
 * through although this session never wrote the clipboard is named in the answer (the person's or another agent's).
 */
export function clipboardNote(computer: object, use: ClipboardUse | undefined): Pick<ActionDispatch, "clipboard"> {
	const session: { clipboardWrittenBySession?(): boolean } = computer;
	return use === "paste" && session.clipboardWrittenBySession?.() === false
		? { clipboard: "not_written_by_this_session" }
		: {};
}

/**
 * Delivery label for a synthetic-events action that travels through the input controller's
 * target routing: attended delivery leases the foreground for it, background delivery posts to
 * the target process without touching the frontmost app. Which route ran is decided above;
 * this only names how the input travelled.
 */
function syntheticDelivery(computer: ComputerInterface): ActionDelivery {
	return computer.delivery === "attended" ? "foreground" : "background";
}

function clickPointInput(x: number | undefined, y: number | undefined): Point {
	if (x === undefined || y === undefined) {
		throw new Error("click requires either element_index or x and y coordinates");
	}
	return { x, y };
}

function keySequenceEntryFromInput(input: PressKeysActionInput["keys"][number]): KeySequenceEntry {
	if (typeof input === "string") {
		return { key: input };
	}
	return input.hold_seconds === undefined ? { key: input.key } : { key: input.key, holdSeconds: input.hold_seconds };
}

function keySequenceOptions(input: PressKeysActionInput): KeySequenceOptions | undefined {
	const holdSeconds = input.hold_seconds;
	const intervalSeconds = input.interval_seconds;
	if (holdSeconds !== undefined && intervalSeconds !== undefined) {
		return { holdSeconds, intervalSeconds };
	}
	if (holdSeconds !== undefined) {
		return { holdSeconds };
	}
	return intervalSeconds === undefined ? undefined : { intervalSeconds };
}

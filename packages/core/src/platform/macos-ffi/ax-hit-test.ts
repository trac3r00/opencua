import type { KoffiFunc } from "koffi";
import type { ElementHit } from "../../computer/interface.js";
import type { Point } from "../../types/index.js";
import {
	type AXUIElementRef,
	copyOptionalAttributeValue,
	createApplicationElement,
	elementFrame,
	refetchElement,
	releaseAXElement,
	windowIdOf,
} from "./accessibility.js";
import { type CFTypeRef, cfRelease, cfRetain, fromCFString, isCFString } from "./corefoundation.js";
import { koffi } from "./koffi.js";
import { applicationIsHidden } from "./workspace.js";

const MAX_ANCESTORS = 64;
const AX_SUCCESS = 0;
const COVERING_ROLES = new Set(["AXSheet", "AXPopover", "AXDrawer"]);
/**
 * An app answers a point no window of its own is drawn at with its menu bar, which is never drawn over its windows
 * while it is behind the person's app.
 */
const MENU_BAR_ROLES = new Set(["AXMenuBar", "AXMenuBarItem"]);

interface HitTestBindings {
	readonly copyElementAtPosition: (
		application: AXUIElementRef,
		x: number,
		y: number,
		target: Array<AXUIElementRef | null>,
	) => number;
	readonly equal: (left: CFTypeRef, right: CFTypeRef) => boolean;
}

let bindings: HitTestBindings | undefined;

/** Bound on first use, so importing this module loads no native symbol. */
function hitTestBindings(): HitTestBindings {
	if (bindings !== undefined) return bindings;
	const applicationServices = koffi.load(
		"/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices",
	);
	const coreFoundation = koffi.load("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation");
	bindings = {
		copyElementAtPosition: applicationServices.func(
			"int32_t AXUIElementCopyElementAtPosition(void *element, float x, float y, _Out_ void **target)",
		) as KoffiFunc<HitTestBindings["copyElementAtPosition"]>,
		equal: coreFoundation.func("bool CFEqual(void *left, void *right)") as KoffiFunc<HitTestBindings["equal"]>,
	};
	return bindings;
}

/**
 * Whether the element an app hit-tests at a point is the intended element or part of the same control. `hitChain`
 * is the hit element followed by its ancestors, `targetChain` the target followed by its ancestors. The hit counts as
 * the target when it is the target or lies inside it (a button's own label or icon), or when it is one of the
 * target's ancestors (the control's container answered for it). Where the two chains first meet, a hit with no sheet
 * or popover of its own below that point, while the target has one, is content `beneath` the target's own overlay:
 * the hit test looked under the overlay (a Save panel's content under its Go to Folder sheet), so it does not say
 * what is on top. Anything else, a sheet, popover or overlay in another branch of the tree, covers the target.
 *
 * The two trees of a file panel (see sameSurface) hold one copy of each control: where they meet with no overlay on
 * either side, a hit that is the other tree's copy (`twin`) of the target or of one of its containers, or that lies
 * inside the other copy of the target, is the target as it would be in one tree.
 */
function hitRelation<T>(
	hitChain: readonly T[],
	targetChain: readonly T[],
	same: (left: T, right: T) => boolean,
	covering: (element: T) => boolean,
	twin: (left: T, right: T) => boolean,
): "target" | "covered" | "beneath" {
	if (hitChain.length === 0 || targetChain.length === 0) return "target";
	for (const [hitIndex, hit] of hitChain.entries()) {
		const targetIndex = targetChain.findIndex((element) => same(hit, element));
		if (targetIndex === -1) continue;
		if (hitIndex === 0 || targetIndex === 0) return "target";
		const hitBelow = hitChain.slice(0, hitIndex);
		const targetBelow = targetChain.slice(0, targetIndex);
		const hitOverlay = hitBelow.some(covering);
		const targetOverlay = targetBelow.some(covering);
		const [hitElement] = hitChain;
		const [targetElement] = targetChain;
		if (
			!hitOverlay &&
			!targetOverlay &&
			hitElement !== undefined &&
			targetElement !== undefined &&
			(targetBelow.some((element) => twin(hitElement, element)) ||
				hitBelow.some((element) => twin(element, targetElement)))
		) {
			return "target";
		}
		return !hitOverlay && targetOverlay ? "beneath" : "covered";
	}
	return "covered";
}

const SURFACE_ROLES = new Set(["AXSheet", "AXWindow"]);
/** The subrole of the window the panel service draws a Save or Open panel in. */
const SERVICE_PANEL_SUBROLE = "AXSystemDialog";

interface Surface {
	readonly role: string;
	readonly subrole: string | undefined;
	readonly windowId: number;
	readonly frame: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
}

function surfaceOf(element: AXUIElementRef): Surface | undefined {
	const role = stringAttribute(element, "AXRole");
	if (role === undefined || !SURFACE_ROLES.has(role)) return undefined;
	const windowId = windowIdOf(element);
	const frame = elementFrame(element);
	if (windowId === undefined || frame === undefined) return undefined;
	return { role, subrole: stringAttribute(element, "AXSubrole"), windowId, frame };
}

/**
 * A Save or Open panel is two accessibility trees over one picture: the app's own sheet or panel window, and the
 * panel service's window drawn exactly over it (the service's Go to Folder sheet over the app's). An app's hit test
 * answers from either, and their ancestors never meet. Two different windows with one frame are that pair when one of
 * them is a sheet or the service's panel window; two documents of one size are not.
 */
function sameSurface(left: AXUIElementRef, right: AXUIElementRef): boolean {
	const first = surfaceOf(left);
	if (first === undefined) return false;
	const second = surfaceOf(right);
	if (second === undefined || first.windowId === second.windowId) return false;
	const paired = [first, second].some(
		(surface) => surface.role === "AXSheet" || surface.subrole === SERVICE_PANEL_SUBROLE,
	);
	return (
		paired &&
		first.frame.x === second.frame.x &&
		first.frame.y === second.frame.y &&
		first.frame.width === second.frame.width &&
		first.frame.height === second.frame.height
	);
}

/** One control as the two trees of a file panel each hold it: the same role at the same frame. */
function sameControl(left: AXUIElementRef, right: AXUIElementRef): boolean {
	const role = stringAttribute(left, "AXRole");
	if (role === undefined || role !== stringAttribute(right, "AXRole")) return false;
	const first = elementFrame(left);
	const second = elementFrame(right);
	return (
		first !== undefined &&
		second !== undefined &&
		first.width > 0 &&
		first.height > 0 &&
		first.x === second.x &&
		first.y === second.y &&
		first.width === second.width &&
		first.height === second.height
	);
}

/**
 * One element of one window under two references: the same control (role and frame) in the same window. Accessibility
 * hands out a new reference for an item of a list on every query (a Finder row's cell), and the references of one
 * element then compare unequal: without this the target's own cell, answering the hit test, read as covering it.
 */
function sameElementOfWindow(left: AXUIElementRef, right: AXUIElementRef): boolean {
	if (!sameControl(left, right)) return false;
	const windowId = windowIdOf(left);
	return windowId !== undefined && windowId === windowIdOf(right);
}

/** The element followed by up to MAX_ANCESTORS ancestors, each retained; release with releaseChain. */
function ancestorChain(element: AXUIElementRef): AXUIElementRef[] {
	const chain: AXUIElementRef[] = [cfRetain(element)];
	let current = element;
	while (chain.length <= MAX_ANCESTORS) {
		const parent = copyOptionalAttributeValue(current, "AXParent");
		if (parent === null) break;
		chain.push(parent);
		current = parent;
	}
	return chain;
}

function releaseChain(chain: readonly AXUIElementRef[]): void {
	for (const element of chain) cfRelease(element);
}

function stringAttribute(element: AXUIElementRef, attribute: string): string | undefined {
	const value = copyOptionalAttributeValue(element, attribute);
	if (value === null) return undefined;
	try {
		if (!isCFString(value)) return undefined;
		const text = fromCFString(value).trim();
		return text.length > 0 ? text : undefined;
	} finally {
		cfRelease(value);
	}
}

/**
 * Hit-test `pid`'s own windows at `point` (global logical points) and say whether the observed element `elementIndex`
 * is what a click there would reach. The hit test is the app's, over its windows only, so another app's window in
 * front does not answer: only something of this app that covers the element does. `unknown` when accessibility
 * cannot answer at that point, when the app is hidden (none of its windows is drawn, so none covers another), when
 * only the app's menu bar answers there, and when the answer lies beneath the element's own sheet or popover.
 */
export function elementHitAtPoint(pid: number, elementIndex: number, point: Point): ElementHit {
	if (applicationIsHidden(pid)) return { hit: "unknown" };
	const { copyElementAtPosition, equal } = hitTestBindings();
	const target = refetchElement(pid, elementIndex);
	const app = createApplicationElement(pid);
	try {
		const out: Array<AXUIElementRef | null> = [null];
		const hit = copyElementAtPosition(app, point.x, point.y, out) === AX_SUCCESS ? out[0] : null;
		if (hit === null || hit === undefined) return { hit: "unknown" };
		const hitChain = ancestorChain(hit);
		const targetChain = ancestorChain(target);
		try {
			const roles = hitChain.map((element) => stringAttribute(element, "AXRole"));
			const relation = hitRelation(
				hitChain,
				targetChain,
				(left, right) => equal(left, right) || sameSurface(left, right) || sameElementOfWindow(left, right),
				(element) => COVERING_ROLES.has(stringAttribute(element, "AXRole") ?? ""),
				sameControl,
			);
			if (relation === "target") return { hit: "target" };
			if (relation === "beneath") return { hit: "unknown" };
			if (roles.some((candidate) => candidate !== undefined && MENU_BAR_ROLES.has(candidate)))
				return { hit: "unknown" };
			const role = roles[0] ?? "an element";
			const label = stringAttribute(hit, "AXTitle") ?? stringAttribute(hit, "AXDescription");
			const within = roles.find((candidate) => candidate !== undefined && COVERING_ROLES.has(candidate));
			return {
				hit: "covered",
				role,
				...(label === undefined ? {} : { label }),
				...(within === undefined ? {} : { within }),
			};
		} finally {
			releaseChain(hitChain);
			releaseChain(targetChain);
			releaseAXElement(hit);
		}
	} finally {
		releaseAXElement(app);
		releaseAXElement(target);
	}
}

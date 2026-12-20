import { setTimeout as sleep } from "node:timers/promises";
import type { KoffiFunc } from "koffi";
import { whileUserAway } from "../computer/host-interaction-policy.js";
import type { InputDelivery, Point } from "../types/index.js";
import {
	type AXUIElementRef,
	copyActionNames,
	copyElementChildren,
	copyOptionalAttributeValue,
	copyStringAttribute,
	createApplicationElement,
	elementFrame,
	performAction,
	releaseAXElement,
} from "./macos-ffi/accessibility.js";
import { isAxMessagingTimeout } from "./macos-ffi/ax-timeout.js";
import { cfRelease, fromCFBoolean, isCFBoolean } from "./macos-ffi/corefoundation.js";
import { getCurrentCursorPosition, postMouseEvent, warpCursorPosition } from "./macos-ffi/coregraphics.js";
import { koffi } from "./macos-ffi/koffi.js";
import { findRunningApplication, getRunningApplications, systemProcess } from "./macos-ffi/workspace.js";
import { frontmostPid } from "./macos-frontmost.js";
import {
	type SystemUiAccess,
	type SystemUiFacts,
	type SystemUiPart,
	type SystemUiSource,
	createSystemUiSource,
} from "./system-ui.js";
import { readUserPresence, userPresentWouldRaise } from "./user-presence.js";

const PART_ATTRIBUTES: Readonly<Record<Exclude<SystemUiPart, "children">, string>> = {
	extras: "AXExtrasMenuBar",
	menu_bar: "AXMenuBar",
};

function booleanAttribute(element: AXUIElementRef, attribute: string): boolean | undefined {
	const value = copyOptionalAttributeValue(element, attribute);
	if (value === null) {
		return undefined;
	}
	try {
		return isCFBoolean(value) ? fromCFBoolean(value) : undefined;
	} finally {
		cfRelease(value);
	}
}

function nonEmpty(text: string | null): string | undefined {
	return text === null || text.trim() === "" ? undefined : text;
}

/** A menu item of a closed menu has no frame and no value worth a request each: its title, state and actions are read. */
function menuItemFacts(element: AXUIElementRef): SystemUiFacts {
	const enabled = booleanAttribute(element, "AXEnabled");
	return {
		role: "AXMenuItem",
		label: nonEmpty(copyStringAttribute(element, "AXTitle")) ?? null,
		value: null,
		...(enabled === undefined ? {} : { enabled }),
		frame: { x: 0, y: 0, width: 0, height: 0 },
		actions: copyActionNames(element),
	};
}

function factsOf(element: AXUIElementRef): SystemUiFacts {
	const role = copyStringAttribute(element, "AXRole") ?? "";
	if (role === "AXMenuItem") {
		return menuItemFacts(element);
	}
	const subrole = nonEmpty(copyStringAttribute(element, "AXSubrole"));
	const identifier = nonEmpty(copyStringAttribute(element, "AXIdentifier"));
	const enabled = booleanAttribute(element, "AXEnabled");
	// Only a Dock item of an app says whether that app runs.
	const running = role === "AXDockItem" ? booleanAttribute(element, "AXIsApplicationRunning") : undefined;
	return {
		role,
		...(subrole === undefined ? {} : { subrole }),
		label:
			nonEmpty(copyStringAttribute(element, "AXTitle")) ??
			nonEmpty(copyStringAttribute(element, "AXDescription")) ??
			nonEmpty(copyStringAttribute(element, "AXHelp")) ??
			null,
		value: copyStringAttribute(element, "AXValue"),
		...(identifier === undefined ? {} : { identifier }),
		...(enabled === undefined ? {} : { enabled }),
		...(running === undefined ? {} : { running }),
		frame: elementFrame(element) ?? { x: 0, y: 0, width: 0, height: 0 },
		actions: copyActionNames(element),
	};
}

type AXEqual = (left: AXUIElementRef, right: AXUIElementRef) => boolean;
let equalAX: KoffiFunc<AXEqual> | undefined;

const nativeAccess: SystemUiAccess<AXUIElementRef> = {
	process: (bundleId) => {
		const process = systemProcess(bundleId);
		return process === undefined ? undefined : { ...process, bundleId };
	},
	apps: () => getRunningApplications().map(({ pid, name, bundleId }) => ({ pid, name, bundleId })),
	frontApp: () => {
		const pid = frontmostPid();
		const app = pid === undefined ? undefined : findRunningApplication(pid);
		return app === undefined ? undefined : { pid: app.pid, name: app.name, bundleId: app.bundleId };
	},
	roots: (pid, part) => {
		const application = createApplicationElement(pid);
		try {
			if (part === "children") {
				return copyElementChildren(application);
			}
			const bar = copyOptionalAttributeValue(application, PART_ATTRIBUTES[part]);
			return bar === null ? [] : [bar];
		} finally {
			releaseAXElement(application);
		}
	},
	facts: factsOf,
	children: copyElementChildren,
	equal: (left, right) => {
		equalAX ??= koffi
			.load("/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation")
			.func("bool CFEqual(void *left, void *right)") as KoffiFunc<AXEqual>;
		return equalAX(left, right);
	},
	perform: performAction,
	release: releaseAXElement,
	now: () => Date.now(),
	unanswered: isAxMessagingTimeout,
};

/**
 * The menu bar, the Dock and the system's panels of this Mac, read and acted on over accessibility alone: no pointer,
 * no key and no app is brought forward by a read. What an action shows on screen is for its caller to gate (see
 * systemUiActionShows).
 */
export function createNativeSystemUiSource(): SystemUiSource {
	return createSystemUiSource(nativeAccess);
}

/** How long the pointer stays where it clicked before it is put back: the press has to be taken first. */
const POINTER_RETURN_MILLISECONDS = 120;

function matchesPostedCoordinate(current: number, posted: number): boolean {
	return current === posted || current === Math.round(posted);
}

/**
 * One click of the real pointer at a screen point, the way a person clicks the menu bar or the Dock: the pointer goes
 * there, clicks, and returns unless the person takes over. It is global input, so background delivery sends it only while the
 * person is away (read here, right before it is sent) and refuses it otherwise with nothing sent; attended delivery
 * always may.
 */
export async function clickSystemUiPoint(
	point: Point,
	button: "left" | "right",
	delivery: InputDelivery,
): Promise<void> {
	if (delivery !== "attended") {
		const presence = readUserPresence();
		if (presence.present) {
			throw userPresentWouldRaise("A pointer click on system UI", presence, "pointer");
		}
	}
	const before = getCurrentCursorPosition();
	whileUserAway(() => {
		for (const kind of ["move", "down", "up"] as const) {
			postMouseEvent({
				kind,
				position: point,
				button,
				clickState: kind === "move" ? undefined : 1,
				targetPid: undefined,
			});
		}
	});
	await sleep(POINTER_RETURN_MILLISECONDS);
	// The click already happened. Leave a new pointer owner alone rather than failing and inviting a retry.
	if (delivery !== "attended" && readUserPresence().present) return;
	const current = getCurrentCursorPosition();
	if (!matchesPostedCoordinate(current.x, point.x) || !matchesPostedCoordinate(current.y, point.y)) return;
	whileUserAway(() => warpCursorPosition(before));
}

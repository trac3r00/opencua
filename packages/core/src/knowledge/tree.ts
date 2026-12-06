import { normalizeText } from "../accessibility/normalize-text.js";
import type { AXTreeElement } from "../accessibility/types.js";
import {
	type PrivacyScope,
	chromeTitle,
	isContentContainerRole,
	isControlRole,
	isSecureElement,
	scopedLabel,
} from "./privacy.js";
import { shortRole } from "./routes.js";
import { type KnownControl, type KnownWindowKind, type WindowKind, controlKey, windowKindKey } from "./types.js";

const MAX_PATH_ROLES = 4;
const POSITION_STEP = 0.05;
const TAB_GROUP_ROLE = "AXTabGroup";
const TOOLBAR_ROLE = "AXToolbar";

/** Roles that are a window kind of their own inside the tree they are read in. */
const OVERLAY_KINDS: Readonly<Record<string, WindowKind>> = { AXSheet: "sheet", AXPopover: "popover" };
const WINDOW_ROLES: ReadonlySet<string> = new Set(["AXWindow", "AXApplication"]);
const DIALOG_KINDS: ReadonlySet<WindowKind> = new Set(["sheet", "dialog", "panel", "popover"]);
const AX_NAME = /^AX[A-Za-z]+$/;

type Frame = AXTreeElement["frame"];

export type WindowKindFacts = Pick<KnownWindowKind, "kind" | "role" | "title" | "panel">;

export interface TreeContext extends PrivacyScope {
	/** What the read's window is. Its title is kept only for a sheet, dialog or panel, never for a document window. */
	readonly root: WindowKindFacts;
	/** The app's focused sheet or dialog when the read's window is not it: the overlay of that role in the tree. */
	readonly dialog?: WindowKindFacts | undefined;
	/** A browser shows a person's pages, tabs and bookmarks as controls: only its toolbar is learned. */
	readonly browser: boolean;
	/** The size element frames are measured in, for a root that has no frame of its own. */
	readonly size: { readonly width: number; readonly height: number };
}

export type SeenControlFields = Pick<KnownControl, "role" | "label" | "in" | "path" | "at" | "actions">;

export interface SeenControl {
	readonly elementId: number;
	readonly key: string;
	readonly control: SeenControlFields;
}

export interface TreeReading {
	readonly controls: readonly SeenControl[];
	readonly kinds: readonly WindowKindFacts[];
	/** The secure fields of the read: no action on one is ever learned. */
	readonly secure: ReadonlySet<number>;
	readonly byElement: ReadonlyMap<number, SeenControl>;
}

interface Place {
	readonly kindKey: string;
	readonly frame: Frame;
	readonly path: readonly string[];
	readonly content: boolean;
	readonly tabs: boolean;
	readonly toolbar: boolean;
}

function usable(frame: Frame): boolean {
	return frame.width > 0 && frame.height > 0;
}

function step(value: number): number {
	const clamped = Math.min(1, Math.max(0, value));
	return Math.round(Math.round(clamped / POSITION_STEP) * POSITION_STEP * 100) / 100;
}

function relativeCentre(frame: Frame, within: Frame): [number, number] {
	return [
		step((frame.x + frame.width / 2 - within.x) / within.width),
		step((frame.y + frame.height / 2 - within.y) / within.height),
	];
}

function pathOf(roles: readonly string[]): string {
	const collapsed: string[] = [];
	for (const role of roles) {
		const name = role.replace(/^AX/, "");
		if (collapsed.at(-1) !== name) {
			collapsed.push(name);
		}
	}
	return collapsed.slice(-MAX_PATH_ROLES).join(">");
}

/**
 * The app's own controls in a read, each with the window kind it is in, and the secure fields among its elements.
 * Works on a whole tree and on the elements a diff added, whose roots are then whatever was added first. Rows, cells,
 * web pages, text bodies and menus are never descended into for controls, a document window's tabs are skipped, and
 * every label goes through the privacy filter of `context`.
 */
export function readTree(elements: readonly AXTreeElement[], context: TreeContext): TreeReading {
	const byId = new Map(elements.map((element) => [element.id, element] as const));
	const childIds = new Set(elements.flatMap((element) => element.children));
	const controls = new Map<string, SeenControl>();
	const byElement = new Map<number, SeenControl>();
	const kinds = new Map<string, WindowKindFacts>();
	const secure = new Set<number>();
	const visited = new Set<number>();
	const windowFrame: Frame = { x: 0, y: 0, width: context.size.width, height: context.size.height };

	const enter = (facts: WindowKindFacts, frame: Frame): Place => {
		const key = windowKindKey(facts.kind, facts.title);
		if (!kinds.has(key)) {
			kinds.set(key, facts);
		}
		return {
			kindKey: key,
			frame: usable(frame) ? frame : windowFrame,
			path: [],
			content: false,
			tabs: false,
			toolbar: false,
		};
	};

	const rootFacts = (): WindowKindFacts => {
		const title = context.root.kind === "document" ? undefined : chromeTitle(context.root.title);
		return {
			kind: context.root.kind,
			role: context.root.role,
			...(title === undefined ? {} : { title }),
			...(context.root.panel === undefined ? {} : { panel: context.root.panel }),
		};
	};

	/** A sheet or popover inside the tree: the app's focused dialog when it is that one, else what its own label says. */
	const overlayFacts = (element: AXTreeElement, kind: WindowKind): WindowKindFacts => {
		const dialog = context.dialog?.role === element.role ? context.dialog : undefined;
		const title =
			dialog === undefined
				? scopedLabel(element.label, context) === undefined
					? undefined
					: chromeTitle(element.label)
				: chromeTitle(dialog.title);
		return {
			kind: dialog?.panel === undefined ? kind : "panel",
			role: element.role,
			...(title === undefined ? {} : { title }),
			...(dialog?.panel === undefined ? {} : { panel: dialog.panel }),
		};
	};

	const learn = (element: AXTreeElement, place: Place): void => {
		if (isSecureElement(element)) {
			secure.add(element.id);
			return;
		}
		const inDocument = place.kindKey === "document";
		if (
			!isControlRole(element.role) ||
			place.content ||
			(inDocument && place.tabs) ||
			(inDocument && context.browser && !place.toolbar)
		) {
			return;
		}
		const label = scopedLabel(element.label, context, element.value);
		if (label === undefined) {
			return;
		}
		const control: SeenControlFields = {
			role: element.role,
			label,
			in: place.kindKey,
			path: pathOf(place.path),
			at: usable(element.frame) ? relativeCentre(element.frame, place.frame) : [0, 0],
			actions: element.actions.filter((action) => AX_NAME.test(action)),
		};
		const seen: SeenControl = { elementId: element.id, key: controlKey(control), control };
		byElement.set(element.id, seen);
		if (!controls.has(seen.key)) {
			controls.set(seen.key, seen);
		}
	};

	const descend = (element: AXTreeElement, place: Place): void => {
		for (const id of element.children) {
			const child = byId.get(id);
			if (child === undefined || visited.has(child.id)) {
				continue;
			}
			visited.add(child.id);
			const overlay = OVERLAY_KINDS[child.role];
			if (overlay !== undefined) {
				descend(child, enter(overlayFacts(child, overlay), child.frame));
				continue;
			}
			learn(child, place);
			descend(child, {
				...place,
				path: [...place.path, child.role],
				content: place.content || isContentContainerRole(child.role),
				tabs: place.tabs || child.role === TAB_GROUP_ROLE,
				toolbar: place.toolbar || child.role === TOOLBAR_ROLE,
			});
		}
	};

	for (const element of elements) {
		if (childIds.has(element.id) || visited.has(element.id)) {
			continue;
		}
		visited.add(element.id);
		const overlay = OVERLAY_KINDS[element.role];
		const ownRoot = WINDOW_ROLES.has(element.role) || element.role === context.root.role;
		if (ownRoot || (overlay !== undefined && DIALOG_KINDS.has(context.root.kind))) {
			descend(element, enter(rootFacts(), element.frame));
		} else if (overlay !== undefined) {
			descend(element, enter(overlayFacts(element, overlay), element.frame));
		} else {
			// What a diff added is a root without being a window: it is itself read, in the window the read is of.
			const place = enter(rootFacts(), windowFrame);
			learn(element, place);
			descend(element, {
				...place,
				path: [element.role],
				content: isContentContainerRole(element.role),
				tabs: element.role === TAB_GROUP_ROLE,
				toolbar: element.role === TOOLBAR_ROLE,
			});
		}
	}
	return { controls: [...controls.values()], kinds: [...kinds.values()], secure, byElement };
}

function readingOrder(left: AXTreeElement, right: AXTreeElement): number {
	return left.frame.y - right.frame.y || left.frame.x - right.frame.x || left.id - right.id;
}

/**
 * The live element a known control is now, or undefined when the live elements have none: the same role and the same
 * label, nothing looser. When several match, the one inside the control's window kind (a sheet's Cancel over the
 * window's) wins, then the first in reading order, so the same screen always resolves the same element.
 */
export function locateControl(
	elements: readonly AXTreeElement[] | Iterable<AXTreeElement>,
	candidates: readonly Pick<KnownControl, "role" | "label" | "in">[],
): AXTreeElement | undefined {
	const live = Array.isArray(elements) ? (elements as readonly AXTreeElement[]) : [...elements];
	for (const candidate of candidates) {
		const label = normalizeText(candidate.label);
		const matches = live.filter(
			(element) =>
				element.role === candidate.role && normalizeText(element.label) === label && !isSecureElement(element),
		);
		if (matches.length <= 1) {
			if (matches[0] !== undefined) {
				return matches[0];
			}
			continue;
		}
		const wanted = Object.entries(OVERLAY_KINDS).find(([, kind]) => candidate.in.split(":")[0] === kind)?.[0];
		const parentOf = new Map<number, AXTreeElement>();
		for (const element of live) {
			for (const child of element.children) {
				parentOf.set(child, element);
			}
		}
		const overlayOf = (element: AXTreeElement): string | undefined => {
			const seen = new Set<number>();
			for (let at = parentOf.get(element.id); at !== undefined && !seen.has(at.id); at = parentOf.get(at.id)) {
				seen.add(at.id);
				if (OVERLAY_KINDS[at.role] !== undefined) {
					return at.role;
				}
			}
			return undefined;
		};
		const placed = matches.filter((element) => overlayOf(element) === wanted);
		return [...(placed.length > 0 ? placed : matches)].sort(readingOrder)[0];
	}
	return undefined;
}

/** A known control's role as a step names it ("textfield"), for telling apart controls that share a label. */
export function roleMatches(role: string, wanted: string): boolean {
	return shortRole(role) === wanted.replace(/^ax/i, "").toLowerCase();
}

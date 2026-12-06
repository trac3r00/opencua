/**
 * What OpenCUA keeps about an app between sessions: where its controls are and what using them did. Nothing a person
 * wrote, opened or named is in here: every string is a role, an action name, a label that passed the privacy filter
 * (see privacy.ts), or a slot standing where the person's text was.
 */
export const KNOWLEDGE_SCHEMA = 1;

/** Stands where typed text, a written value or clipboard text was. */
export const TEXT_SLOT = "<text>";
/** Stands where a key that types a character was (a letter with no Command, Control or Option). */
export const KEY_SLOT = "<key>";

export const MAX_CONTROLS = 200;
export const MAX_MENUS = 60;
export const MAX_ROUTES = 24;
export const MAX_WINDOW_KINDS = 24;
export const MAX_ROUTE_STEPS = 12;
export const MAX_EFFECTS = 4;
/** One app's file, whatever it holds: past this the least useful controls go until it fits. */
export const MAX_RECORD_BYTES = 64 * 1024;
/** A control a step named and the live tree did not have this many times in a row is forgotten. */
export const CONTROL_DROP_MISSES = 3;
/** A route that failed this many times in a row is forgotten. */
export const ROUTE_DROP_STREAK = 3;

/**
 * What a window is to the app: its document or main window, a sheet on one, a dialog, AppKit's Open or Save panel, a
 * popover, or the app with no window (its menu bar).
 */
export type WindowKind = "document" | "sheet" | "dialog" | "panel" | "popover" | "app";

export interface KnownWindowKind {
	kind: WindowKind;
	/** The accessibility role or dialog subrole it was read under: AXWindow, AXSheet, AXDialog, AXPopover. */
	role: string;
	/** A sheet's, dialog's or panel's own title. A document window's title is never kept. */
	title?: string;
	panel?: "open" | "save";
	seen: number;
	lastSeen: number;
	/** How long after the action that opened it this kind was read as open, over `n` openings. */
	appearMs?: { n: number; avg: number; max: number };
}

export interface KnownControl {
	role: string;
	label: string;
	/** Key of the window kind it is in (see {@link windowKindKey}). */
	in: string;
	/** The roles from that window kind's root down to the control's parent, without the AX prefix. */
	path: string;
	/** The centre of its frame as fractions of the window kind's frame, in steps of 0.05. */
	at: [number, number];
	actions: string[];
	/**
	 * In how many sessions a read showed it, under the app version the record is for. 0 holds it back: it was learned
	 * under an earlier version and no read of this one has shown it yet.
	 */
	seen: number;
	lastSeen: number;
	uses: number;
	/** How many times in a row a step named it and the live tree did not have it. */
	misses: number;
	/** What using it did (see effects.ts), with how often. */
	effects: Record<string, number>;
}

export interface KnownMenu {
	path: string[];
	/** Its key equivalent as the app publishes it, e.g. "cmd+shift+e". */
	keys?: string;
	uses: number;
	lastUsed: number;
	effects: Record<string, number>;
}

/** One step of a route: a run_steps step with its element named as a known control and its literals as slots. */
export type RouteStep =
	| {
			type: "click";
			control: string;
			mouse_button?: "right" | "middle";
			click_count?: number;
			modifiers?: string[];
	  }
	| { type: "set_value"; control: string; value: typeof TEXT_SLOT }
	| { type: "perform_secondary_action"; control: string; action: string }
	| { type: "type_text"; text: typeof TEXT_SLOT }
	| { type: "press_keys"; keys: string[] }
	| { type: "invoke_menu"; path: string[] }
	| { type: "clipboard_write"; text: typeof TEXT_SLOT };

export interface KnownRoute {
	id: string;
	steps: RouteStep[];
	/** The effect its last step had, or "verified" when only its expect said so. */
	ends: string;
	ok: number;
	fail: number;
	/** Failures in a row; a success resets it. */
	streak: number;
	lastUsed: number;
}

export interface AppKnowledgeRecord {
	schema: typeof KNOWLEDGE_SCHEMA;
	bundleId: string;
	app: string;
	/** The app version the facts were read under; undefined when it could not be read. */
	version?: string;
	updatedAt: number;
	windows: Record<string, KnownWindowKind>;
	controls: Record<string, KnownControl>;
	menus: Record<string, KnownMenu>;
	routes: KnownRoute[];
}

export interface KnowledgeAppIdentity {
	readonly bundleId: string;
	readonly app: string;
	readonly version?: string | undefined;
}

export function windowKindKey(kind: WindowKind, title?: string): string {
	return title === undefined ? kind : `${kind}:${title}`;
}

export function controlKey(control: Pick<KnownControl, "in" | "role" | "label">): string {
	return `${control.in}|${control.role}|${control.label}`;
}

export function menuKey(path: readonly string[]): string {
	return path.join(" > ");
}

export function emptyRecord(app: KnowledgeAppIdentity, now: number): AppKnowledgeRecord {
	return {
		schema: KNOWLEDGE_SCHEMA,
		bundleId: app.bundleId,
		app: app.app,
		...(app.version === undefined ? {} : { version: app.version }),
		updatedAt: now,
		windows: {},
		controls: {},
		menus: {},
		routes: [],
	};
}

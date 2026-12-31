import { normalizeText } from "../accessibility/normalize-text.js";
import { describeEffect, openedKind } from "./effects.js";
import { controlName, parseControlName, routeScore, routeSpent } from "./routes.js";
import { roleMatches } from "./tree.js";
import {
	type AppKnowledgeRecord,
	type KnownControl,
	type KnownMenu,
	type KnownRoute,
	type RouteStep,
	controlKey,
	windowKindKey,
} from "./types.js";

/** The most a `known` section may weigh in a reply: it rides on an observation that is already the costly call. */
export const KNOWN_MAX_BYTES = 1536;
const MAX_KNOWN_CONTROLS = 16;
const MAX_KNOWN_MENUS = 5;
const MAX_KNOWN_ROUTES = 3;
const MAX_EFFECTS_TOLD = 2;

const USE_NOTE =
	"Learned in earlier runs of this app; the live tree wins. A run_steps step may name one of these: {type, control}. <text> and <key> stand for your input.";

export interface KnownSection {
	/** The app version this was learned under. */
	v?: string;
	routes?: { steps: RouteStep[]; ends?: string; ok: number }[];
	controls?: { control: string; in?: string; does?: string }[];
	menus?: { path: string[]; keys?: string; does?: string }[];
	use: string;
}

/** What the read the section rides on shows: the controls and window kinds in it, and whether it read all of them. */
export interface LiveView {
	readonly present: ReadonlySet<string>;
	readonly kinds: ReadonlySet<string>;
	readonly complete: boolean;
}

/** Controls a read of the record's app version has shown: the only ones offered, named or resolved. */
export function activeControls(record: AppKnowledgeRecord): KnownControl[] {
	return Object.values(record.controls).filter((control) => control.seen > 0);
}

export function indexControls(record: AppKnowledgeRecord) {
	const active = activeControls(record);
	const byLabel = new Map<string, KnownControl[]>();
	for (const control of active) {
		const label = normalizeText(control.label);
		const bucket = byLabel.get(label);
		if (bucket === undefined) {
			byLabel.set(label, [control]);
		} else {
			bucket.push(control);
		}
	}
	return {
		active,
		name: (control: KnownControl): string => {
			const label = normalizeText(control.label);
			const shared = byLabel.get(label)?.some((other) => other.role !== control.role) ?? false;
			return controlName(control, shared);
		},
		someNamed: (name: string, accept: (control: KnownControl) => boolean): boolean => {
			const parsed = parseControlName(name);
			const label = normalizeText(parsed.label);
			if (label.length === 0) {
				return false;
			}
			return (
				byLabel
					.get(label)
					?.some(
						(control) => (parsed.role === undefined || roleMatches(control.role, parsed.role)) && accept(control),
					) ?? false
			);
		},
	};
}

/** The active controls a step's `control` names: by label whatever its case, and by role when the name gives one. */
export function controlsNamed(record: AppKnowledgeRecord, name: string): KnownControl[] {
	const parsed = parseControlName(name);
	const label = normalizeText(parsed.label);
	if (label.length === 0) {
		return [];
	}
	return activeControls(record)
		.filter(
			(control) =>
				normalizeText(control.label) === label &&
				(parsed.role === undefined || roleMatches(control.role, parsed.role)),
		)
		.sort((left, right) => right.uses - left.uses || right.lastSeen - left.lastSeen);
}

/** How a step names `control`: its label, with its role when another active control shares the label under another role. */
export function nameOfControl(
	record: AppKnowledgeRecord | undefined,
	control: Pick<KnownControl, "label" | "role">,
): string {
	const label = normalizeText(control.label);
	const shared =
		record !== undefined &&
		activeControls(record).some((other) => normalizeText(other.label) === label && other.role !== control.role);
	return controlName(control, shared);
}

/** An effect worth a line: what opened, closed or was written. That something changed says too little to tell. */
function telling(effect: string): boolean {
	return effect !== "none" && effect !== "changes";
}

function told(effects: Readonly<Record<string, number>>, record: AppKnowledgeRecord): string | undefined {
	const ranked = Object.entries(effects)
		.filter(([effect]) => telling(effect))
		.sort((left, right) => right[1] - left[1])
		.slice(0, MAX_EFFECTS_TOLD)
		.map(([effect]) => {
			const opened = openedKind(effect);
			const timing =
				opened === undefined ? undefined : record.windows[windowKindKey(opened.kind, opened.title)]?.appearMs;
			return describeEffect(effect, timing?.avg);
		});
	return ranked.length === 0 ? undefined : ranked.join("; ");
}

function controlWorth(control: KnownControl, shown: boolean): number {
	const effects = Object.keys(control.effects).filter(telling).length;
	return control.uses * 5 + effects * 3 + (shown ? 0 : 2) + Math.min(control.seen, 5);
}

/** Whether the read leaves room for a control to be there: it shows it, or did not read all of the control's window. */
function offerable(control: KnownControl, live: LiveView): boolean {
	return live.present.has(controlKey(control)) || !(live.kinds.has(control.in) && live.complete);
}

function usable(route: KnownRoute, index: ReturnType<typeof indexControls>, live: LiveView): boolean {
	return (
		!routeSpent(route) &&
		route.steps.every((step) => {
			if (!("control" in step)) return true;
			return index.someNamed(step.control, (control) => offerable(control, live));
		})
	);
}

type KnownRouteEntry = NonNullable<KnownSection["routes"]>[number];
type KnownControlEntry = NonNullable<KnownSection["controls"]>[number];
type KnownMenuEntry = NonNullable<KnownSection["menus"]>[number];
type Entry =
	| { readonly list: "routes"; readonly value: KnownRouteEntry }
	| { readonly list: "controls"; readonly value: KnownControlEntry }
	| { readonly list: "menus"; readonly value: KnownMenuEntry };

function menuEntry(menu: KnownMenu, record: AppKnowledgeRecord): Entry {
	const does = told(menu.effects, record);
	return {
		list: "menus",
		value: {
			path: menu.path,
			...(menu.keys === undefined ? {} : { keys: menu.keys }),
			...(does === undefined ? {} : { does }),
		},
	};
}

/**
 * The `known` section for an app's first observation in a session: proven routes, what controls did when used, the
 * controls of windows not open now, and menu paths with their keys, best first, within `maxBytes`. Left out: a control
 * the read already lists and nothing more is known about, and a control whose own window kind is shown, was read
 * whole and does not have it, since the live tree is right and the knowledge is not. Undefined when nothing is left.
 */
export function buildKnown(
	record: AppKnowledgeRecord,
	live: LiveView,
	maxBytes: number = KNOWN_MAX_BYTES,
): KnownSection | undefined {
	const index = indexControls(record);
	const { active } = index;
	const routes: Entry[] = record.routes
		.filter((route) => usable(route, index, live))
		.sort((left, right) => routeScore(right) - routeScore(left) || right.lastUsed - left.lastUsed)
		.slice(0, MAX_KNOWN_ROUTES)
		.map((route) => ({
			list: "routes",
			value: {
				steps: route.steps,
				...(route.ends === "verified" ? {} : { ends: describeEffect(route.ends) }),
				ok: route.ok,
			},
		}));
	const controls: Entry[] = active
		.filter((control) => {
			if (live.present.has(controlKey(control))) {
				return Object.keys(control.effects).some(telling);
			}
			return offerable(control, live);
		})
		.map((control) => ({ control, worth: controlWorth(control, live.kinds.has(control.in)) }))
		.sort(
			(left, right) =>
				right.worth - left.worth ||
				right.control.lastSeen - left.control.lastSeen ||
				left.control.label.localeCompare(right.control.label),
		)
		.slice(0, MAX_KNOWN_CONTROLS)
		.map(({ control }) => {
			const does = told(control.effects, record);
			return {
				list: "controls",
				value: {
					control: index.name(control),
					...(control.in === "document" ? {} : { in: control.in.replace(":", " ") }),
					...(does === undefined ? {} : { does }),
				},
			};
		});
	const menus: Entry[] = Object.values(record.menus)
		.filter((menu) => menu.uses > 0)
		.sort((left, right) => right.uses - left.uses || right.lastUsed - left.lastUsed)
		.slice(0, MAX_KNOWN_MENUS)
		.map((menu) => menuEntry(menu, record));

	// The best of each kind first, so a tight cap still leaves a route, a few controls and a menu.
	const queue: Entry[] = [
		...routes.slice(0, 1),
		...controls.slice(0, 4),
		...menus.slice(0, 2),
		...routes.slice(1, 2),
		...controls.slice(4, 10),
		...menus.slice(2),
		...routes.slice(2),
		...controls.slice(10),
	];
	const kept: { routes: KnownRouteEntry[]; controls: KnownControlEntry[]; menus: KnownMenuEntry[] } = {
		routes: [],
		controls: [],
		menus: [],
	};
	const assembled = (): KnownSection => ({
		...(record.version === undefined ? {} : { v: record.version }),
		...(kept.routes.length === 0 ? {} : { routes: kept.routes }),
		...(kept.controls.length === 0 ? {} : { controls: kept.controls }),
		...(kept.menus.length === 0 ? {} : { menus: kept.menus }),
		use: USE_NOTE,
	});
	for (const entry of queue) {
		// An entry that does not fit is left out and the next, smaller one still gets its chance.
		const list: unknown[] = kept[entry.list];
		list.push(entry.value);
		if (Buffer.byteLength(JSON.stringify(assembled())) > maxBytes) {
			list.pop();
		}
	}
	return kept.routes.length + kept.controls.length + kept.menus.length === 0 ? undefined : assembled();
}

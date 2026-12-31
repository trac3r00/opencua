import { normalizeText } from "../accessibility/normalize-text.js";
import type { AXTreeElement, AppState } from "../accessibility/types.js";
import { type ActionOutcome, dialogKind, effectsOf, openedKind } from "./effects.js";
import { type KnownSection, activeControls, buildKnown, controlsNamed, indexControls, nameOfControl } from "./known.js";
import {
	type PrivacyScope,
	Taint,
	chromeTitle,
	isSecureElement,
	looksLikeBrowser,
	safeMenuPath,
	scopedLabel,
} from "./privacy.js";
import { type LearnableStep, generalizeStep, routeId, routeSpent, stepLiterals } from "./routes.js";
import { type ResolvedSpot, SpotCache, type SpotCacheStats, type SpotQuery } from "./spot-cache.js";
import { KnowledgeStore } from "./store.js";
import {
	type SeenControl,
	type TreeContext,
	type TreeReading,
	type WindowKindFacts,
	readTree,
	roleMatches,
} from "./tree.js";
import {
	type AppKnowledgeRecord,
	CONTROL_DROP_MISSES,
	type KnowledgeAppIdentity,
	type KnownControl,
	type KnownWindowKind,
	MAX_ROUTE_STEPS,
	type RouteStep,
	type WindowKind,
	controlKey,
	menuKey,
	windowKindKey,
} from "./types.js";

const LEARNING_ENV = "OPENCUA_LEARNING";
const OFF_VALUES: ReadonlySet<string> = new Set(["off", "0", "false", "no"]);
const KEY_EQUIVALENT = /^(?:(?:cmd|ctrl|option|shift)\+){0,4}\S{1,12}$/;

/** How long a step waits for a control of a window that has to open first, when no opening of it was timed yet. */
const DEFAULT_PATIENCE_MS = 1_000;
const MIN_PATIENCE_MS = 400;
const MAX_PATIENCE_MS = 3_000;

/** Learning is on unless OPENCUA_LEARNING says off (off, 0, false, no): then nothing is read, written or surfaced. */
export function learningEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return !OFF_VALUES.has(env[LEARNING_ENV]?.trim().toLowerCase() ?? "");
}

export interface KnowledgeApp {
	readonly bundleId: string;
	readonly pid: number;
	readonly name: string;
}

/** One step of a call as it went: the step, the known control its element is, and whether its input went out. */
export interface ActedStep {
	readonly step: LearnableStep;
	/** The control the step's element was read as; "secure" for a secure field, which is never learned from. */
	readonly control?: SeenControl | "secure" | undefined;
	/** `missing`: the step named a control the live tree did not have, so nothing was sent. */
	readonly status: "dispatched" | "satisfied" | "failed" | "missing" | "skipped";
	/** The key equivalent the app publishes for an invoked menu item. */
	readonly shortcut?: string | undefined;
}

/** What a step's `control` resolves to: the known controls of that name, and how long one may take to show. */
export interface KnownTarget {
	readonly name: string;
	readonly candidates: readonly KnownControl[];
	readonly patienceMs: number;
}

export interface AppKnowledgeOptions {
	readonly stateDir?: string | (() => string);
	/** The running app's version; undefined when it cannot be read, which never counts as a change of version. */
	readonly versionOf?: (app: { readonly pid: number; readonly bundleId: string }) => string | undefined;
	readonly enabled?: () => boolean;
	readonly now?: () => number;
	readonly isBrowser?: (bundleId: string) => boolean;
	/** False for an app nothing is learned about or known of (a window OpenCUA itself owns shows any page). */
	readonly learns?: (bundleId: string) => boolean;
	/** Where a failure to read or write knowledge is told. Learning never fails the call it rides on. */
	readonly report?: (error: unknown) => void;
	readonly spotCacheTtlMs?: number | undefined;
	readonly persistSpotCache?: boolean | undefined;
}

/** The most live menu paths one recall names: a menu bar read holds hundreds of items. */
const MAX_RECALLED_MENUS = 40;
const MENU_ITEM_ROLE = "AXMenuItem";
const MENU_BAR_ITEM_ROLE = "AXMenuBarItem";
const MAX_MENU_DEPTH = 8;

/**
 * What one read shows, through the same privacy filter learning uses: the controls whose labels may be named, by
 * element id, the secure fields (never named), the window kinds in the read, and the menu bar items with a safe path.
 */
export interface RecalledLive {
	readonly controls: ReadonlyMap<
		number,
		{ readonly key: string; readonly role: string; readonly label: string; readonly in: string }
	>;
	readonly secure: ReadonlySet<number>;
	readonly kinds: readonly string[];
	readonly menus: readonly { readonly elementId: number; readonly path: readonly string[] }[];
}

/** What earlier runs learned about the app, as copies: hints only, never proof that anything is there now. */
export interface RecalledHistory {
	readonly version?: string;
	readonly controls: readonly {
		readonly key: string;
		/** How a step names it (see nameOfControl). */
		readonly name: string;
		readonly role: string;
		readonly label: string;
		readonly in: string;
		readonly uses: number;
		readonly misses: number;
		readonly effects: Readonly<Record<string, number>>;
	}[];
	readonly menus: readonly {
		readonly path: readonly string[];
		readonly keys?: string;
		readonly uses: number;
		readonly effects: Readonly<Record<string, number>>;
	}[];
	readonly routes: readonly {
		readonly steps: readonly RouteStep[];
		readonly ends: string;
		readonly ok: number;
		readonly fail: number;
	}[];
	readonly windows: readonly { readonly key: string; readonly kind: WindowKind; readonly appearMs?: number }[];
}

/** A read's live facts and, apart from them, what was learned before (only while learning is on). */
export interface KnowledgeRecall {
	readonly live?: RecalledLive;
	readonly history?: RecalledHistory;
}

interface AppMemory {
	readonly identity: KnowledgeAppIdentity;
	record: AppKnowledgeRecord | undefined;
	surfaced: boolean;
	/** Controls and window kinds already counted as seen in this session. */
	readonly sighted: Set<string>;
	readonly kinds: Set<string>;
	/** Titles of the app's document windows in this session: never stored, and no label may repeat one. */
	readonly titles: Set<string>;
	context: TreeContext | undefined;
	/** The latest reading of each window, by its id: what a later diff of that window is a change to. */
	readonly readByWindow: Map<number | undefined, TreeReading>;
	/** The steps since the last verified outcome or closed dialog: a route in the making. */
	trail: RouteStep[];
	/**
	 * The trail's last step closed a dialog or window, which puts the app back where a task starts: a verification
	 * right after it makes the trail a route, and any step after it starts a new one. A sheet that was opened and
	 * cancelled on the way is then no part of the route that follows.
	 */
	sealed: boolean;
}

type Mutation = (record: AppKnowledgeRecord, now: number) => void;

function learnable(state: AppState): boolean {
	return (
		state.axAvailable &&
		state.treeSkipped !== true &&
		state.masked !== true &&
		state.windowContentUnavailable !== true
	);
}

function dialogFactsOf(state: AppState): WindowKindFacts | undefined {
	const dialog = state.focusedDialog;
	return dialog === undefined
		? undefined
		: {
				kind: dialogKind(dialog.role, dialog.filePanel),
				role: dialog.role,
				...(dialog.title === undefined ? {} : { title: dialog.title }),
				...(dialog.filePanel === undefined ? {} : { panel: dialog.filePanel }),
			};
}

function ownsDialog(state: AppState): boolean {
	return state.focusedDialog !== undefined && state.focusedDialog.windowId === state.windowId;
}

function rootOf(state: AppState): WindowKindFacts {
	const dialogFacts = dialogFactsOf(state);
	return state.windowless === true || state.appOnly === true
		? { kind: "app", role: "AXApplication" }
		: ownsDialog(state) && dialogFacts !== undefined
			? dialogFacts
			: { kind: "document", role: "AXWindow" };
}

/** The titles of a read's document windows: never stored, and no label may repeat one. */
function documentTitles(state: AppState): string[] {
	const dialog = state.focusedDialog;
	const titles: string[] = [];
	if (rootOf(state).kind === "document" && state.windowTitle !== undefined) {
		titles.push(state.windowTitle);
	}
	for (const window of state.windowCandidates ?? []) {
		if (window.id !== dialog?.windowId && window.title !== dialog?.title) {
			titles.push(window.title);
		}
	}
	return titles;
}

function treeContextOf(state: AppState, scope: PrivacyScope, browser: boolean): TreeContext {
	const dialogFacts = dialogFactsOf(state);
	const ownDialog = ownsDialog(state);
	return {
		appName: scope.appName,
		titles: [...scope.titles],
		taint: scope.taint,
		root: rootOf(state),
		...(ownDialog || dialogFacts === undefined ? {} : { dialog: dialogFacts }),
		browser,
		size: { width: state.screenshotWidth, height: state.screenshotHeight },
	};
}

/** The read's menu bar items, by the path from their menu bar title down, when every title passes the filter. */
function liveMenus(
	elements: readonly AXTreeElement[],
	scope: PrivacyScope,
): { readonly elementId: number; readonly path: readonly string[] }[] {
	const parentOf = new Map<number, AXTreeElement>();
	for (const element of elements) {
		for (const child of element.children) {
			parentOf.set(child, element);
		}
	}
	const menus: { elementId: number; path: readonly string[] }[] = [];
	for (const element of elements) {
		if (menus.length >= MAX_RECALLED_MENUS) {
			break;
		}
		if (element.role !== MENU_ITEM_ROLE || element.children.length > 0) {
			continue;
		}
		const titles: (string | null)[] = [element.label];
		let barred = false;
		let at = parentOf.get(element.id);
		for (let depth = 0; at !== undefined && depth < MAX_MENU_DEPTH; depth += 1) {
			if (at.role === MENU_ITEM_ROLE || at.role === MENU_BAR_ITEM_ROLE) {
				titles.unshift(at.label);
			}
			if (at.role === MENU_BAR_ITEM_ROLE) {
				barred = true;
				break;
			}
			at = parentOf.get(at.id);
		}
		if (!barred || titles.some((title) => title === null)) {
			continue;
		}
		const path = safeMenuPath(titles as string[]);
		if (path?.every((title) => scopedLabel(title, scope) !== undefined)) {
			menus.push({ elementId: element.id, path });
		}
	}
	return menus;
}

function patienceFor(kind: KnownWindowKind | undefined): number {
	if (kind === undefined || kind.kind === "document" || kind.kind === "app") {
		return 0;
	}
	return kind.appearMs === undefined
		? DEFAULT_PATIENCE_MS
		: Math.min(MAX_PATIENCE_MS, Math.max(MIN_PATIENCE_MS, kind.appearMs.max * 2 + 200));
}

function bump(counts: Record<string, number>, key: string): void {
	counts[key] = (counts[key] ?? 0) + 1;
}

function upsertKind(
	record: AppKnowledgeRecord,
	facts: WindowKindFacts,
	counted: boolean,
	now: number,
): KnownWindowKind {
	const key = windowKindKey(facts.kind, facts.title);
	const kind = record.windows[key] ?? { ...facts, seen: 0, lastSeen: now };
	record.windows[key] = kind;
	if (!counted) {
		kind.seen += 1;
	}
	kind.lastSeen = now;
	return kind;
}

function upsertControl(record: AppKnowledgeRecord, seen: SeenControl, counted: boolean, now: number): KnownControl {
	const control = record.controls[seen.key] ?? {
		...seen.control,
		seen: 0,
		lastSeen: now,
		uses: 0,
		misses: 0,
		effects: {},
	};
	record.controls[seen.key] = control;
	control.path = seen.control.path;
	control.at = seen.control.at;
	control.actions = seen.control.actions;
	if (!counted || control.seen === 0) {
		control.seen += 1;
	}
	control.lastSeen = now;
	control.misses = 0;
	return control;
}

/**
 * What one server session knows and learns about the apps it drives. It reads each app's record once, learns from
 * every read (the controls a session has not counted yet) and from every action's outcome (which control did what),
 * keeps the steps since the last verified outcome as a route in the making, and answers the `known` section for an
 * app's first observation. Every method is safe to call with learning off: it then does nothing and knows nothing.
 */
export class AppKnowledge {
	private readonly store: KnowledgeStore;
	readonly spots: SpotCache;
	private readonly taint = new Taint();
	private readonly apps = new Map<string, AppMemory>();
	private readonly readings = new WeakMap<object, TreeReading>();
	private readonly now: () => number;

	constructor(private readonly options: AppKnowledgeOptions = {}) {
		this.now = options.now ?? Date.now;
		this.store = new KnowledgeStore({
			...(options.stateDir === undefined ? {} : { stateDir: options.stateDir }),
			now: this.now,
		});
		this.spots = new SpotCache({
			...(options.stateDir === undefined ? {} : { stateDir: options.stateDir }),
			...(options.spotCacheTtlMs === undefined ? {} : { ttlMs: options.spotCacheTtlMs }),
			...(options.persistSpotCache === undefined ? {} : { persist: options.persistSpotCache }),
			now: this.now,
		});
	}

	get enabled(): boolean {
		return this.options.enabled?.() ?? learningEnabled();
	}

	private on(bundleId: string): boolean {
		return bundleId.length > 0 && this.enabled && this.options.learns?.(bundleId) !== false;
	}

	/** Text the agent is about to type, write or paste: never stored, and no label that repeats it is learned. */
	taintStep(step: LearnableStep): void {
		const literals = stepLiterals(step);
		for (const text of literals.texts) {
			this.taint.add(text);
		}
		for (const path of literals.paths) {
			this.taint.addPath(path);
		}
	}

	taintText(text: string | null | undefined): void {
		this.taint.add(text);
	}

	taintPath(path: string | null | undefined): void {
		this.taint.addPath(path);
	}

	/**
	 * Learn what a read shows: its tree, or the elements its diff added. `tree` is the whole tree of a read that answers
	 * with a diff although it walked everything.
	 */
	sight(state: AppState, observation?: object, tree?: readonly AXTreeElement[]): void {
		this.guarded(undefined, () => {
			this.learn(state, observation, tree);
			if (this.on(state.bundleId)) {
				const memory = this.memory({ bundleId: state.bundleId, pid: state.pid, name: state.app });
				const sourceState = tree !== undefined && tree.length > 0 ? { ...state, elements: [...tree] } : state;
				this.spots.rememberFromState(sourceState, memory.identity.version);
			}
		});
	}

	lookupSpot(
		app: KnowledgeApp,
		query: SpotQuery,
		windowFrame?: { x: number; y: number; width: number; height: number },
	): ResolvedSpot | undefined {
		return this.guarded(undefined, () => {
			if (!this.on(app.bundleId)) return undefined;
			const version = this.memory(app).identity.version;
			return this.spots.lookup(app.bundleId, query, { windowFrame, version });
		});
	}

	recordSpotMiss(bundleId: string, key: string): boolean {
		return this.guarded(false, () => this.spots.recordMiss(bundleId, key));
	}

	spotStats(): SpotCacheStats {
		return this.spots.stats();
	}

	/** As {@link sight}; answers the `known` section when this is the app's first observation in the session. */
	observe(state: AppState, observation?: object): KnownSection | undefined {
		return this.guarded(undefined, () => {
			if (!this.on(state.bundleId)) {
				return undefined;
			}
			const reading = this.learn(state, observation);
			const memory = this.memory({ bundleId: state.bundleId, pid: state.pid, name: state.app });
			if (memory.surfaced) {
				return undefined;
			}
			memory.surfaced = true;
			if (memory.record === undefined) {
				return undefined;
			}
			return buildKnown(memory.record, {
				present: new Set(reading?.controls.map((seen) => seen.key)),
				kinds: new Set(reading?.kinds.map((kind) => windowKindKey(kind.kind, kind.title))),
				complete: reading !== undefined && state.treeOmitted !== true && state.elementsTruncated !== true,
			});
		});
	}

	/**
	 * What a read shows and, apart from it, what was learned before, without learning anything: no record is written,
	 * no control counted, and the `known` section of the app's first observation is still to come. `observation` is the
	 * one the read was learned from, when it was. The live part goes through the same filter learning does, and is
	 * answered with learning off too; the history only with learning on.
	 */
	recall(state: AppState, observation?: object): KnowledgeRecall | undefined {
		return this.guarded(undefined, () => {
			if (state.bundleId.length === 0 || this.options.learns?.(state.bundleId) === false) {
				return undefined;
			}
			const memory = this.on(state.bundleId)
				? this.memory({ bundleId: state.bundleId, pid: state.pid, name: state.app })
				: undefined;
			const scope: PrivacyScope = {
				appName: memory?.identity.app ?? state.app,
				titles: [...new Set([...(memory?.titles ?? []), ...documentTitles(state)])],
				taint: this.taint,
			};
			const live =
				learnable(state) && state.treeOmitted !== true ? this.liveOf(state, observation, scope) : undefined;
			const record = memory?.record;
			const history = record === undefined ? undefined : historyOf(record, scope);
			return {
				...(live === undefined ? {} : { live }),
				...(history === undefined ? {} : { history }),
			};
		});
	}

	private liveOf(state: AppState, observation: object | undefined, scope: PrivacyScope): RecalledLive {
		const cached = observation === undefined ? undefined : this.readings.get(observation);
		const reading =
			cached ??
			readTree(
				state.elements,
				treeContextOf(state, scope, (this.options.isBrowser ?? looksLikeBrowser)(state.bundleId)),
			);
		const passesTaintNow = (label: string): boolean => scopedLabel(label, scope) !== undefined;
		const controls = new Map<number, { key: string; role: string; label: string; in: string }>();
		for (const [elementId, seen] of reading.byElement) {
			if (passesTaintNow(seen.control.label)) {
				controls.set(elementId, {
					key: seen.key,
					role: seen.control.role,
					label: seen.control.label,
					in: seen.control.in,
				});
			}
		}
		return {
			controls,
			secure: new Set(reading.secure),
			kinds: reading.kinds.map((facts) => windowKindKey(facts.kind, facts.title)),
			menus: liveMenus(state.elements, scope),
		};
	}

	/** The control an element was read as in `source`: an observation or a tree a read was learned from. */
	controlOf(source: object, elementId: number): SeenControl | "secure" | undefined {
		const reading = this.readings.get(source);
		return reading?.secure.has(elementId) === true ? "secure" : reading?.byElement.get(elementId);
	}

	/**
	 * The control an element of a tree read mid-call is (the fresh read before a step, with no state of its own). The
	 * tree is learned from on the way, in the window the app's latest read was of.
	 */
	controlIn(
		app: KnowledgeApp,
		elements: ReadonlyMap<number, AXTreeElement>,
		elementId: number,
	): SeenControl | "secure" | undefined {
		return this.guarded(undefined, () => {
			if (!this.on(app.bundleId)) {
				return undefined;
			}
			if (!this.readings.has(elements)) {
				const memory = this.memory(app);
				const context = memory.context;
				if (context === undefined) {
					return undefined;
				}
				const reading = readTree([...elements.values()], { ...context, titles: [...memory.titles] });
				this.readings.set(elements, reading);
				this.absorb(memory, reading);
			}
			return this.controlOf(elements, elementId);
		});
	}

	/** The known controls a step's `control` names; undefined when none is known, which leaves the name a plain label. */
	target(app: KnowledgeApp, name: string): KnownTarget | undefined {
		return this.guarded(undefined, () => {
			const record = this.on(app.bundleId) ? this.memory(app).record : undefined;
			if (record === undefined) {
				return undefined;
			}
			const candidates = controlsNamed(record, name);
			if (candidates.length === 0) {
				return undefined;
			}
			return {
				name,
				candidates,
				patienceMs: Math.max(...candidates.map((control) => patienceFor(record.windows[control.in]))),
			};
		});
	}

	/** Whether a described element is a control the app is known to keep: seen, never missed, the role asked for. */
	stable(
		app: KnowledgeApp,
		query: { readonly label?: string | undefined; readonly role?: string | undefined },
	): boolean {
		return this.guarded(false, () => {
			const record = this.on(app.bundleId) && query.label !== undefined ? this.memory(app).record : undefined;
			if (record === undefined || query.label === undefined) {
				return false;
			}
			const label = normalizeText(query.label);
			const role = query.role;
			return activeControls(record).some(
				(control) =>
					control.misses === 0 &&
					normalizeText(control.label) === label &&
					(role === undefined || roleMatches(control.role, role)),
			);
		});
	}

	/** A verify_state that held: the steps since the last verified outcome are a route. */
	verified(app: KnowledgeApp): void {
		this.guarded(undefined, () => {
			if (!this.on(app.bundleId)) {
				return;
			}
			const memory = this.memory(app);
			const steps = memory.trail;
			memory.trail = [];
			memory.sealed = false;
			if (steps.length >= 2) {
				this.write(memory, [(record, now) => this.keepRoute(record, steps, "verified", now)]);
			}
		});
	}

	/**
	 * Learn from a call's steps and the outcome read after them: each control's use, what the last step did, how long a
	 * dialog took to show, a menu path and its keys, a named control the live tree did not have, and, when the outcome
	 * was verified, the route the steps make.
	 */
	act(app: KnowledgeApp, steps: readonly ActedStep[], outcome: ActionOutcome): void {
		this.guarded(undefined, () => {
			for (const acted of steps) {
				this.taintStep(acted.step);
			}
			if (!this.on(app.bundleId)) {
				return;
			}
			const memory = this.memory(app);
			const record = memory.record;
			const effects = effectsOf(outcome, (title) => this.dialogTitle(title, memory));
			const general = steps.map((acted) =>
				acted.control === "secure" ? undefined : generalizeStep(acted.step, this.nameIn(record, acted)),
			);
			const whole = general.every((step) => step !== undefined)
				? general.filter((step): step is RouteStep => step !== "omit" && step !== undefined)
				: undefined;
			const sent = steps.filter((acted) => acted.status === "dispatched");
			const clean = steps.every((acted) => acted.status === "dispatched" || acted.status === "satisfied");
			const failed = !clean || outcome.verified === false;
			const proven =
				!failed &&
				sent.length > 0 &&
				(outcome.verified === true || outcome.confirmed === true) &&
				whole !== undefined;
			const wholeId = whole !== undefined && whole.length >= 2 ? routeId(whole) : undefined;
			const replayed = record?.routes.find((route) => route.id === wholeId);

			const told = effects.filter((effect) => effect !== "none");
			if (failed || whole === undefined) {
				memory.trail = [];
				memory.sealed = false;
			} else {
				memory.trail = [...(memory.sealed ? [] : memory.trail), ...whole];
				memory.sealed = told.some((effect) => effect.startsWith("closes:"));
				if (memory.trail.length > MAX_ROUTE_STEPS) {
					memory.trail = [];
				}
			}
			let finished: readonly RouteStep[] | undefined;
			if (proven) {
				finished = replayed === undefined ? memory.trail : whole;
				memory.trail = [];
				memory.sealed = false;
			}

			const last = sent.at(-1);
			const mutations: Mutation[] = [];
			for (const acted of sent) {
				const did = acted === last ? told : [];
				const seen = acted.control;
				const named = acted.step.control;
				if (seen !== undefined && seen !== "secure") {
					mutations.push((written, now) => {
						const control = upsertControl(written, seen, memory.sighted.has(seen.key), now);
						memory.sighted.add(seen.key);
						control.uses += 1;
						for (const effect of did) {
							bump(control.effects, effect);
						}
					});
				} else if (seen === undefined && named !== undefined) {
					mutations.push((written) => {
						const control = controlsNamed(written, named)[0];
						if (control !== undefined) {
							control.uses += 1;
							for (const effect of did) {
								bump(control.effects, effect);
							}
						}
					});
				}
				const path = acted.step.type === "invoke_menu" ? safeMenuPath(acted.step.path ?? []) : undefined;
				if (path !== undefined) {
					const shortcut = acted.shortcut;
					mutations.push((written, now) => {
						const menu = written.menus[menuKey(path)] ?? { path, uses: 0, lastUsed: now, effects: {} };
						written.menus[menuKey(path)] = menu;
						menu.uses += 1;
						menu.lastUsed = now;
						if (shortcut !== undefined && KEY_EQUIVALENT.test(shortcut)) {
							menu.keys = shortcut;
						}
						for (const effect of did) {
							bump(menu.effects, effect);
						}
					});
				}
			}
			for (const acted of steps) {
				const named = acted.step.control;
				if (acted.status === "missing" && named !== undefined) {
					mutations.push((written) => this.miss(written, named));
				}
			}
			for (const effect of told) {
				const opened = openedKind(effect);
				if (opened === undefined) {
					continue;
				}
				const facts: WindowKindFacts = {
					kind: opened.kind,
					role: opened.kind === "popover" ? "AXPopover" : (outcome.followed?.role ?? "AXWindow"),
					...(opened.title === undefined ? {} : { title: opened.title }),
					...(outcome.followed?.panel === undefined || opened.kind !== "panel"
						? {}
						: { panel: outcome.followed.panel }),
				};
				const key = windowKindKey(facts.kind, facts.title);
				const elapsed = outcome.elapsedMs;
				mutations.push((written, now) => {
					const kind = upsertKind(written, facts, memory.kinds.has(key), now);
					memory.kinds.add(key);
					if (elapsed !== undefined && Number.isFinite(elapsed) && elapsed >= 0) {
						const timing = kind.appearMs ?? { n: 0, avg: 0, max: 0 };
						kind.appearMs = {
							n: timing.n + 1,
							avg: Math.round((timing.avg * timing.n + elapsed) / (timing.n + 1)),
							max: Math.max(timing.max, Math.round(elapsed)),
						};
					}
				});
			}
			if (replayed !== undefined && failed) {
				const id = replayed.id;
				mutations.push((written) => {
					const route = written.routes.find((kept) => kept.id === id);
					if (route !== undefined) {
						route.fail += 1;
						route.streak += 1;
						if (routeSpent(route)) {
							written.routes = written.routes.filter((kept) => kept.id !== id);
						}
					}
				});
			}
			if (finished !== undefined && finished.length >= 2) {
				const route = finished;
				const ends = told[0] === undefined || told[0] === "changes" ? "verified" : told[0];
				mutations.push((written, now) => this.keepRoute(written, route, ends, now));
			}
			this.write(memory, mutations);
		});
	}

	private keepRoute(record: AppKnowledgeRecord, steps: readonly RouteStep[], ends: string, now: number): void {
		const id = routeId(steps);
		const known = record.routes.find((route) => route.id === id);
		if (known === undefined) {
			record.routes.push({ id, steps: [...steps], ends, ok: 1, fail: 0, streak: 0, lastUsed: now });
			return;
		}
		known.ok += 1;
		known.streak = 0;
		known.lastUsed = now;
	}

	/** A step named a control and the live tree had none: after enough of those in a row it, and routes naming it, go. */
	private miss(record: AppKnowledgeRecord, name: string): void {
		for (const control of controlsNamed(record, name)) {
			control.misses += 1;
			if (control.misses < CONTROL_DROP_MISSES) {
				continue;
			}
			Reflect.deleteProperty(record.controls, controlKey(control));
			record.routes = record.routes.filter((route) =>
				route.steps.every((step) => !("control" in step) || controlsNamed(record, step.control).length > 0),
			);
		}
	}

	/** How a step names its element: the control it was read as, else the name the step itself gave. */
	private nameIn(record: AppKnowledgeRecord | undefined, acted: ActedStep): string | undefined {
		const seen = acted.control;
		if (seen !== undefined && seen !== "secure") {
			return nameOfControl(record, seen.control);
		}
		const named = acted.step.control;
		if (named === undefined) {
			return undefined;
		}
		const known = record === undefined ? undefined : controlsNamed(record, named)[0];
		return known === undefined ? named.trim() : nameOfControl(record, known);
	}

	private dialogTitle(title: string, memory: AppMemory): string | undefined {
		const scope = { appName: memory.identity.app, titles: [...memory.titles], taint: this.taint };
		return scopedLabel(title, scope) === undefined ? undefined : chromeTitle(title);
	}

	private learn(
		state: AppState,
		observation: object | undefined,
		tree?: readonly AXTreeElement[],
	): TreeReading | undefined {
		if (!this.on(state.bundleId) || !learnable(state)) {
			return undefined;
		}
		const memory = this.memory({ bundleId: state.bundleId, pid: state.pid, name: state.app });
		const context = this.contextOf(state, memory);
		memory.context = context;
		const whole =
			tree !== undefined && tree.length > 0 ? tree : state.treeOmitted === true ? undefined : state.elements;
		const reading =
			whole === undefined ? this.readDiff(state, memory, context) : this.readWhole(whole, memory, context);
		if (reading === undefined) {
			memory.readByWindow.delete(state.windowId);
			return undefined;
		}
		memory.readByWindow.set(state.windowId, reading);
		if (observation !== undefined) {
			this.readings.set(observation, reading);
		}
		return reading;
	}

	private readWhole(
		elements: readonly AXTreeElement[],
		memory: AppMemory,
		context: TreeContext,
	): TreeReading | undefined {
		if (elements.length === 0) {
			return undefined;
		}
		const known = this.readings.get(elements);
		if (known !== undefined) {
			return known;
		}
		const reading = readTree(elements, context);
		this.readings.set(elements, reading);
		this.absorb(memory, reading);
		return reading;
	}

	/**
	 * A read that answers with what changed. What it added, and what took another label, is read like a tree of its
	 * own. The window's reading before it carries over only when nothing was added or removed: an element id is a place
	 * in one walk, so an insertion moves every id after it and the earlier ids then name no control for certain.
	 */
	private readDiff(state: AppState, memory: AppMemory, context: TreeContext): TreeReading | undefined {
		const changes = state.axChanges;
		const renamed = (changes?.changed ?? []).filter(
			(entry) => entry.before.role !== entry.after.role || entry.before.label !== entry.after.label,
		);
		const fresh = [...(changes?.added ?? []), ...renamed.map((entry) => entry.after)];
		const read = fresh.length === 0 ? undefined : readTree(fresh, context);
		if (read !== undefined) {
			this.absorb(memory, read);
		}
		const before = memory.readByWindow.get(state.windowId);
		if (before === undefined || (changes?.added.length ?? 0) > 0 || (changes?.removed.length ?? 0) > 0) {
			return read;
		}
		const moved = new Set(renamed.flatMap((entry) => [entry.before.id, entry.after.id]));
		return {
			controls: [...before.controls, ...(read?.controls ?? [])],
			kinds: [...before.kinds, ...(read?.kinds ?? [])],
			secure: new Set([...[...before.secure].filter((id) => !moved.has(id)), ...(read?.secure ?? [])]),
			byElement: new Map([...[...before.byElement].filter(([id]) => !moved.has(id)), ...(read?.byElement ?? [])]),
		};
	}

	/** Write the part of a reading this session has not counted yet; a reading that shows nothing new writes nothing. */
	private absorb(memory: AppMemory, reading: TreeReading): void {
		const record = memory.record;
		const controls = reading.controls.filter((seen) => {
			const known = record?.controls[seen.key];
			return known === undefined || known.seen === 0 || known.misses > 0 || !memory.sighted.has(seen.key);
		});
		const kinds = reading.kinds.filter((facts) => {
			const key = windowKindKey(facts.kind, facts.title);
			return record?.windows[key] === undefined || !memory.kinds.has(key);
		});
		if (controls.length === 0 && kinds.length === 0) {
			return;
		}
		this.write(memory, [
			(written, now) => {
				for (const facts of kinds) {
					const key = windowKindKey(facts.kind, facts.title);
					upsertKind(written, facts, memory.kinds.has(key), now);
					memory.kinds.add(key);
				}
				for (const seen of controls) {
					upsertControl(written, seen, memory.sighted.has(seen.key), now);
					memory.sighted.add(seen.key);
				}
			},
		]);
	}

	private contextOf(state: AppState, memory: AppMemory): TreeContext {
		for (const title of documentTitles(state)) {
			memory.titles.add(title);
		}
		return treeContextOf(
			state,
			{ appName: memory.identity.app, titles: [...memory.titles], taint: this.taint },
			(this.options.isBrowser ?? looksLikeBrowser)(state.bundleId),
		);
	}

	private memory(app: KnowledgeApp): AppMemory {
		const known = this.apps.get(app.bundleId);
		if (known !== undefined) {
			return known;
		}
		const version = this.options.versionOf?.({ pid: app.pid, bundleId: app.bundleId });
		const memory: AppMemory = {
			identity: { bundleId: app.bundleId, app: app.name, ...(version === undefined ? {} : { version }) },
			record: this.store.read(app.bundleId, version),
			surfaced: false,
			sighted: new Set(),
			kinds: new Set(),
			titles: new Set(),
			context: undefined,
			readByWindow: new Map(),
			trail: [],
			sealed: false,
		};
		this.apps.set(app.bundleId, memory);
		return memory;
	}

	private write(memory: AppMemory, mutations: readonly Mutation[]): void {
		if (mutations.length === 0) {
			return;
		}
		const written = this.store.update(memory.identity, (record) => {
			const now = this.now();
			for (const mutate of mutations) {
				mutate(record, now);
			}
		});
		if (written !== undefined) {
			memory.record = written;
		}
	}

	private guarded<T>(fallback: T, run: () => T): T {
		try {
			return run();
		} catch (error: unknown) {
			(this.options.report ?? reportToStderr)(error);
			return fallback;
		}
	}
}

/**
 * Copies of what the record holds that still passes the filter in this session's scope: active controls, used menus,
 * routes not spent whose every control survives, and the window kinds with how long each took to open.
 */
function historyOf(record: AppKnowledgeRecord, scope: PrivacyScope): RecalledHistory {
	const byKey = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);
	const index = indexControls(record);
	const controls = index.active
		.filter((control) => !isSecureElement(control) && scopedLabel(control.label, scope) !== undefined)
		.sort((left, right) => byKey(controlKey(left), controlKey(right)));
	const kept = new Set(controls.map(controlKey));
	const named = (step: RouteStep): boolean =>
		!("control" in step) || index.someNamed(step.control, (control) => kept.has(controlKey(control)));
	const safePath = (path: readonly string[]): boolean =>
		path.every((title) => scopedLabel(title, scope) !== undefined);
	const safeTitle = (code: string): boolean => {
		const title = code.split(":").slice(2).join(":");
		return title.length === 0 || scopedLabel(title, scope) !== undefined;
	};
	const safeEffects = (effects: Readonly<Record<string, number>>): Record<string, number> =>
		Object.fromEntries(Object.entries(effects).filter(([effect]) => safeTitle(effect)));
	return {
		...(record.version === undefined ? {} : { version: record.version }),
		controls: controls.map((control) => ({
			key: controlKey(control),
			name: index.name(control),
			role: control.role,
			label: control.label,
			in: control.in,
			uses: control.uses,
			misses: control.misses,
			effects: safeEffects(control.effects),
		})),
		menus: Object.entries(record.menus)
			.sort(([left], [right]) => byKey(left, right))
			.map(([, menu]) => menu)
			.filter((menu) => menu.uses > 0 && safePath(menu.path))
			.map((menu) => ({
				path: [...menu.path],
				...(menu.keys === undefined ? {} : { keys: menu.keys }),
				uses: menu.uses,
				effects: safeEffects(menu.effects),
			})),
		routes: record.routes
			.filter(
				(route) =>
					!routeSpent(route) &&
					route.steps.every((step) => named(step) && (step.type !== "invoke_menu" || safePath(step.path))),
			)
			.map((route) => ({
				steps: structuredClone(route.steps),
				ends: safeTitle(route.ends) ? route.ends : "verified",
				ok: route.ok,
				fail: route.fail,
			})),
		windows: Object.entries(record.windows)
			.sort(([left], [right]) => byKey(left, right))
			.filter(([key]) => safeTitle(`opens:${key}`))
			.map(([key, window]) => ({
				key,
				kind: window.kind,
				...(window.appearMs === undefined ? {} : { appearMs: window.appearMs.avg }),
			})),
	};
}

function reportToStderr(error: unknown): void {
	process.stderr.write(`[opencua] app knowledge: ${error instanceof Error ? error.message : String(error)}\n`);
}

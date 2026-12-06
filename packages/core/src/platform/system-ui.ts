import type { AXTreeElement } from "../accessibility/types.js";
import { ToolFailure } from "../computer/tool-failure.js";

/**
 * The parts of the screen no app window holds, addressed like apps: the menu bar (the front app's menus and every menu
 * extra), the Dock, and the panels the system opens over the screen.
 */
export const SYSTEM_UI_TARGETS = ["menubar", "dock", "controlcenter", "notificationcenter", "spotlight"] as const;
export type SystemUiTarget = (typeof SYSTEM_UI_TARGETS)[number];

/**
 * The system UI target an `app` argument names, or undefined when it names an app. Only the five target names count,
 * in any case: "Control Center" and "Notification Center" stay the names of their processes, which other flows observe
 * as apps (call banners), and no running app is named "Dock" or "Spotlight" (the app lookup took "Dock" for Docker).
 */
export function systemUiTargetOf(app: string): SystemUiTarget | undefined {
	const name = app.trim().toLowerCase();
	return SYSTEM_UI_TARGETS.find((target) => target === name);
}

/** What an element is: a menu of the front app, a menu extra, an item of an extra's or the Dock's menu, a Dock item, or a control of a panel. */
export type SystemUiKind = "app_menu" | "extra" | "menu_item" | "dock_item" | "control";

export interface SystemUiElement extends AXTreeElement {
	readonly kind: SystemUiKind;
	/** The process that draws it, by the name it shows: an extra's app, "Dock", "Control Center". */
	readonly owner: string;
	readonly pid: number;
	readonly subrole?: string;
	/** The identifier the element gives itself: "com.apple.menuextra.wifi", "controlcenter-volume-slider". */
	readonly identifier?: string;
	/** The id of the element it sits in: an extra for its menu items, a window for its controls. */
	readonly parent?: number;
	/** A Dock item of an app: whether that app runs (the dot under its icon). */
	readonly running?: boolean;
	readonly disabled?: true;
}

export interface SystemUiSnapshot {
	readonly target: SystemUiTarget;
	readonly elements: readonly SystemUiElement[];
	/** The read stopped at its element or time limit: more is there than is listed. */
	readonly truncated: boolean;
	/** A panel target: whether its panel is shown now. Absent for the menu bar and the Dock. */
	readonly open?: boolean;
	/** Apps that did not answer accessibility in time: their menu extras are not listed. */
	readonly unanswered: readonly string[];
	/** The app whose menus the menu bar shows. */
	readonly frontApp?: string;
}

export interface SystemUiSource {
	read(target: SystemUiTarget, options?: { readonly maxElements?: number }): Promise<SystemUiSnapshot>;
	/** Performs `action` on an element of the newest observation of its target; refuses when it no longer stands. */
	act(snapshot: SystemUiSnapshot, elementId: number, action: string): Promise<void>;
	close(): void;
}

export interface SystemUiProcess {
	readonly pid: number;
	readonly name: string;
	readonly bundleId?: string;
}

export interface SystemUiFacts {
	readonly role: string;
	readonly subrole?: string;
	/** Its title, else its description, else its help text. */
	readonly label: string | null;
	readonly value: string | null;
	readonly identifier?: string;
	readonly enabled?: boolean;
	readonly running?: boolean;
	readonly frame: AXTreeElement["frame"];
	readonly actions: readonly string[];
}

/** The top-level elements of a process a read starts from: its menu extras, its own menu bar, or its children. */
export type SystemUiPart = "extras" | "menu_bar" | "children";

/**
 * What the reads and actions need from accessibility, injected so that tests run on a tree of plain objects. `roots`
 * and `children` hand over elements the caller releases; a process that does not answer in time makes them throw the
 * error `unanswered` recognises.
 */
export interface SystemUiAccess<Ref> {
	/** A running system process by bundle id, whether or not it counts as an app. */
	process(bundleId: string): SystemUiProcess | undefined;
	apps(): readonly SystemUiProcess[];
	frontApp(): SystemUiProcess | undefined;
	roots(pid: number, part: SystemUiPart): readonly Ref[];
	facts(ref: Ref): SystemUiFacts;
	children(ref: Ref): readonly Ref[];
	perform(ref: Ref, action: string): void;
	release(ref: Ref): void;
	now(): number;
	unanswered(error: unknown): boolean;
}

/**
 * Whether an action on a system UI element puts something on the person's screen or changes what is shown there: a
 * menu or panel opens, an app comes forward, a control of an open panel is worked. A press of a menu item does not (the
 * item's command runs with its menu closed, as an app's menu command does), nor does a cancel, which only closes.
 */
export function systemUiActionShows(element: Pick<SystemUiElement, "kind">, action: string): boolean {
	return action !== "AXCancel" && !(element.kind === "menu_item" && action === "AXPress");
}

const DOCK_BUNDLE_ID = "com.apple.dock";
/**
 * The processes that host Apple's own menu extras. macOS 26 moved them from Control Center to MenuBarAgent (read live
 * on 27.2: Control Center exposes nothing while its panel is closed); SystemUIServer hosted the older ones.
 */
const EXTRAS_HOSTS: readonly string[] = [
	"com.apple.MenuBarAgent",
	"com.apple.controlcenter",
	"com.apple.systemuiserver",
	"com.apple.TextInputMenuAgent",
	"com.apple.Spotlight",
];

interface PanelTarget {
	readonly bundleId: string;
	readonly name: string;
	/** The menu extra that opens the panel, by its identifier. */
	readonly opener: string;
	/** Whether any window of the process is the panel; else only a system dialog is (the process keeps other windows). */
	readonly anyWindowIsPanel: boolean;
}

const PANELS: Readonly<Record<Exclude<SystemUiTarget, "menubar" | "dock">, PanelTarget>> = {
	controlcenter: {
		bundleId: "com.apple.controlcenter",
		name: "Control Center",
		opener: "com.apple.menuextra.controlcenter",
		anyWindowIsPanel: true,
	},
	// Notification Center keeps the desktop widgets as its windows the whole time.
	notificationcenter: {
		bundleId: "com.apple.notificationcenterui",
		name: "Notification Center",
		opener: "com.apple.menuextra.clock",
		anyWindowIsPanel: false,
	},
	spotlight: {
		bundleId: "com.apple.Spotlight",
		name: "Spotlight",
		opener: "com.apple.menuextra.spotlight",
		anyWindowIsPanel: true,
	},
};

const DEFAULT_MAX_ELEMENTS = 400;
/** Menu bar: bar > hosting view > item > menu > item > submenu > item. */
const MENU_DEPTH = 6;
const PANEL_DEPTH = 14;
/** How long the apps are asked for their extras' menus; past it each app's extra is still listed, without its menu. */
const EXTRAS_SCAN_BUDGET_MILLISECONDS = 3_000;
/** How long an app that did not answer is left alone: each such request holds the read for the messaging timeout. */
export const SYSTEM_UI_UNANSWERED_COOLDOWN_MILLISECONDS = 30_000;

type Walked = { readonly kind?: SystemUiKind; readonly descend: boolean };
/** Says what an element is (when it is listed at all) and whether its children are walked, given what it sits in. */
type Classify = (facts: SystemUiFacts, within: SystemUiFacts | undefined) => Walked;

const MENU_CONTAINERS: ReadonlySet<string> = new Set(["AXMenuBar", "AXGroup", "AXMenu", "AXList"]);

function classifyMenuItem(facts: SystemUiFacts): Walked {
	// A separator is an item with no title.
	return facts.label === null || facts.label.trim() === "" ? { descend: false } : { kind: "menu_item", descend: true };
}

const classifyExtras: Classify = (facts, within) => {
	// A live activity keeps views in its item; only a menu holds what a press of the item would list.
	if (within?.role === "AXMenuBarItem" && facts.role !== "AXMenu") return { descend: false };
	if (facts.role === "AXMenuBarItem") return { kind: "extra", descend: true };
	if (facts.role === "AXMenuItem") return classifyMenuItem(facts);
	return { descend: MENU_CONTAINERS.has(facts.role) };
};

/** The extras without their menus: what a scan past its time budget still lists, so that no extra goes missing. */
const classifyExtrasOnly: Classify = (facts, within) => {
	const walked = classifyExtras(facts, within);
	if (walked.kind === "extra") return { kind: "extra", descend: false };
	return walked.kind === "menu_item" ? { descend: false } : walked;
};

const classifyAppMenus: Classify = (facts) =>
	facts.role === "AXMenuBarItem" ? { kind: "app_menu", descend: false } : { descend: facts.role === "AXMenuBar" };

const classifyDock: Classify = (facts) => {
	if (facts.role === "AXDockItem") {
		return facts.subrole === "AXSeparatorDockItem" ? { descend: false } : { kind: "dock_item", descend: true };
	}
	if (facts.role === "AXMenuItem") return classifyMenuItem(facts);
	return { descend: MENU_CONTAINERS.has(facts.role) };
};

const classifyPanel: Classify = (facts) => {
	// The process's own menu bar is not part of its panel.
	if (facts.role === "AXMenuBar" || facts.role === "AXApplication") return { descend: false };
	const says = (text: string | null) => text !== null && text.trim() !== "";
	return says(facts.label) || says(facts.value) || facts.actions.length > 0
		? { kind: "control", descend: true }
		: { descend: true };
};

export function createSystemUiSource<Ref>(access: SystemUiAccess<Ref>): SystemUiSource {
	const latest = new Map<SystemUiTarget, SystemUiSnapshot>();
	const held = new WeakMap<SystemUiSnapshot, ReadonlyMap<number, Ref>>();
	const unansweredAt = new Map<number, number>();

	function release(snapshot: SystemUiSnapshot | undefined): void {
		if (snapshot === undefined) return;
		for (const ref of held.get(snapshot)?.values() ?? []) access.release(ref);
		held.delete(snapshot);
	}

	/** One read in progress: the elements listed so far and the accessibility elements kept for acting on them. */
	class Read {
		readonly elements: SystemUiElement[] = [];
		readonly refs = new Map<number, Ref>();
		readonly unanswered: string[] = [];
		truncated = false;

		constructor(private readonly maxElements: number) {}

		/** Walks `roots`, which it takes over: an element listed is kept, every other one is released. */
		collect(process: SystemUiProcess, roots: readonly Ref[], classify: Classify, maxDepth: number): void {
			for (const root of roots) this.walk(process, root, classify, maxDepth, undefined, undefined);
		}

		private walk(
			process: SystemUiProcess,
			ref: Ref,
			classify: Classify,
			depthLeft: number,
			within: SystemUiFacts | undefined,
			parent: SystemUiElement | undefined,
		): void {
			let kept = false;
			try {
				if (this.elements.length >= this.maxElements) {
					this.truncated = true;
					return;
				}
				const facts = access.facts(ref);
				const walked = classify(facts, within);
				let element = parent;
				if (walked.kind !== undefined) {
					element = this.list(process, facts, walked.kind, parent);
					this.refs.set(element.id, ref);
					kept = true;
				}
				if (!walked.descend) return;
				if (depthLeft === 0) {
					this.truncated = true;
					return;
				}
				for (const child of access.children(ref)) {
					this.walk(process, child, classify, depthLeft - 1, facts, element);
				}
			} finally {
				if (!kept) access.release(ref);
			}
		}

		private list(
			process: SystemUiProcess,
			facts: SystemUiFacts,
			kind: SystemUiKind,
			parent: SystemUiElement | undefined,
		): SystemUiElement {
			const element: SystemUiElement = {
				id: this.elements.length,
				role: facts.role,
				// An item that names nothing itself (most third-party extras) is known by its app.
				label:
					facts.label === null || facts.label.trim() === ""
						? kind === "extra"
							? process.name
							: null
						: facts.label,
				value: facts.value,
				frame: facts.frame,
				// Apps add actions of their own under made-up names ("Name:Remove from Menu Bar…"): only AX ones are offered.
				actions: facts.actions.filter((action) => action.startsWith("AX")),
				children: [],
				kind,
				owner: process.name,
				pid: process.pid,
				...(facts.subrole === undefined ? {} : { subrole: facts.subrole }),
				...(facts.identifier === undefined ? {} : { identifier: facts.identifier }),
				...(parent === undefined ? {} : { parent: parent.id }),
				...(facts.running === undefined ? {} : { running: facts.running }),
				...(facts.enabled === false ? { disabled: true as const } : {}),
			};
			parent?.children.push(element.id);
			this.elements.push(element);
			return element;
		}

		/** A process's roots, or none when it does not answer: it is then named and left alone for the cooldown. */
		rootsOf(process: SystemUiProcess, part: SystemUiPart): readonly Ref[] {
			const since = unansweredAt.get(process.pid);
			if (since !== undefined) {
				if (access.now() - since < SYSTEM_UI_UNANSWERED_COOLDOWN_MILLISECONDS) {
					this.unanswered.push(process.name);
					return [];
				}
				unansweredAt.delete(process.pid);
			}
			try {
				return access.roots(process.pid, part);
			} catch (error) {
				if (!access.unanswered(error)) throw error;
				unansweredAt.set(process.pid, access.now());
				this.unanswered.push(process.name);
				return [];
			}
		}
	}

	function extrasHosts(): readonly SystemUiProcess[] {
		return EXTRAS_HOSTS.flatMap((bundleId) => access.process(bundleId) ?? []);
	}

	function readMenuBar(read: Read): Pick<SystemUiSnapshot, "frontApp"> {
		const front = access.frontApp();
		if (front !== undefined) {
			read.collect(front, read.rootsOf(front, "menu_bar"), classifyAppMenus, 1);
		}
		const hosts = extrasHosts();
		const hostPids = new Set(hosts.map((host) => host.pid));
		const started = access.now();
		for (const process of [...hosts, ...access.apps().filter((app) => !hostPids.has(app.pid))]) {
			const late = access.now() - started > EXTRAS_SCAN_BUDGET_MILLISECONDS;
			if (late) read.truncated = true;
			read.collect(process, read.rootsOf(process, "extras"), late ? classifyExtrasOnly : classifyExtras, MENU_DEPTH);
		}
		return front === undefined ? {} : { frontApp: front.name };
	}

	function readDock(read: Read): void {
		const dock = access.process(DOCK_BUNDLE_ID);
		if (dock === undefined) throw new Error("the Dock is not running");
		read.collect(dock, read.rootsOf(dock, "children"), classifyDock, MENU_DEPTH);
	}

	function readPanel(read: Read, panel: PanelTarget): Pick<SystemUiSnapshot, "open"> {
		// The opener first, so that it is listed however much the panel holds.
		const opener = new Read(Number.POSITIVE_INFINITY);
		for (const host of extrasHosts()) {
			opener.collect(host, read.rootsOf(host, "extras"), classifyExtras, MENU_DEPTH);
		}
		for (const element of opener.elements) {
			const ref = opener.refs.get(element.id);
			if (ref === undefined) continue;
			if (element.identifier === panel.opener && read.elements.length === 0) {
				const listed: SystemUiElement = { ...element, id: 0, children: [] };
				read.elements.push(listed);
				read.refs.set(listed.id, ref);
			} else {
				access.release(ref);
			}
		}
		const process = access.process(panel.bundleId);
		if (process === undefined) return { open: false };
		const before = read.elements.length;
		read.collect({ ...process, name: panel.name }, read.rootsOf(process, "children"), classifyPanel, PANEL_DEPTH);
		const windows = read.elements.slice(before).filter((element) => element.parent === undefined);
		return {
			open: windows.some(
				(window) => window.role === "AXWindow" && (panel.anyWindowIsPanel || window.subrole === "AXSystemDialog"),
			),
		};
	}

	return {
		async read(target, options = {}): Promise<SystemUiSnapshot> {
			const read = new Read(options.maxElements ?? DEFAULT_MAX_ELEMENTS);
			let extra: Pick<SystemUiSnapshot, "frontApp" | "open"> = {};
			try {
				if (target === "menubar") extra = readMenuBar(read);
				else if (target === "dock") readDock(read);
				else extra = readPanel(read, PANELS[target]);
			} catch (error) {
				for (const ref of read.refs.values()) access.release(ref);
				throw error;
			}
			const snapshot: SystemUiSnapshot = {
				target,
				elements: read.elements,
				truncated: read.truncated,
				unanswered: [...new Set(read.unanswered)],
				...extra,
			};
			release(latest.get(target));
			latest.set(target, snapshot);
			held.set(snapshot, read.refs);
			return snapshot;
		},

		async act(snapshot, elementId, action): Promise<void> {
			const refs = held.get(snapshot);
			if (latest.get(snapshot.target) !== snapshot || refs === undefined) {
				throw changed(`the ${snapshot.target} observation is stale: a newer one replaced it`);
			}
			const observed = snapshot.elements.find((element) => element.id === elementId);
			const ref = refs.get(elementId);
			if (observed === undefined || ref === undefined) {
				throw changed(`element ${elementId} was not observed in ${snapshot.target}`);
			}
			if (!observed.actions.includes(action)) {
				throw changed(`${describe(observed)} does not advertise ${action}`);
			}
			const live = access.facts(ref);
			const label = live.label === null || live.label.trim() === "" ? null : live.label;
			if (
				live.role !== observed.role ||
				(label !== null && label !== observed.label) ||
				!live.actions.includes(action)
			) {
				throw changed(`${describe(observed)} no longer matches the element observed`);
			}
			if (live.enabled === false) {
				throw changed(`${describe(observed)} is disabled`);
			}
			access.perform(ref, action);
		},

		close(): void {
			for (const snapshot of latest.values()) release(snapshot);
			latest.clear();
		},
	};
}

/** An action refused before it was sent: what was observed is not what is there now. */
function changed(message: string): ToolFailure {
	return new ToolFailure(`${message}. Nothing was sent.`, {
		code: "STALE_REF",
		delivery: "not_sent",
		retry: "safe",
		hint: "Nothing was sent. Observe the target again and use that observation's ids and token.",
	});
}

function describe(element: SystemUiElement): string {
	return `${element.role}${element.label === null ? "" : ` "${element.label}"`} of ${element.owner}`;
}

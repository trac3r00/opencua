import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withFileLock } from "../platform/file-lock.js";
import { resolveStateDir } from "../platform/stop-switch.js";
import { sanitizeEffect } from "./effects.js";
import { chromeLabel, chromeTitle, isControlRole, safeMenuPath } from "./privacy.js";
import { routeScore, sanitizeRouteStep } from "./routes.js";
import {
	type AppKnowledgeRecord,
	KNOWLEDGE_SCHEMA,
	type KnowledgeAppIdentity,
	type KnownControl,
	type KnownMenu,
	type KnownRoute,
	type KnownWindowKind,
	MAX_CONTROLS,
	MAX_EFFECTS,
	MAX_MENUS,
	MAX_RECORD_BYTES,
	MAX_ROUTES,
	MAX_ROUTE_STEPS,
	MAX_WINDOW_KINDS,
	type RouteStep,
	type WindowKind,
	controlKey,
	emptyRecord,
	menuKey,
	windowKindKey,
} from "./types.js";

const KNOWLEDGE_DIR = "knowledge";
const FILE_SUFFIX = ".json";
const WINDOW_KINDS: ReadonlySet<string> = new Set(["document", "sheet", "dialog", "panel", "popover", "app"]);
const ROLE = /^AX[A-Za-z]{1,40}$/;
const ROLE_PATH = /^[A-Za-z>]{0,160}$/;
const KEY_EQUIVALENT = /^(?:(?:cmd|ctrl|option|shift)\+){0,4}\S{1,12}$/;
const ROUTE_ID = /^[a-z0-9]{1,16}$/;

export interface KnowledgeStoreOptions {
	/** Defaults to the state directory every opencua process shares (OPENCUA_STATE_DIR, else ~/.opencua). */
	readonly stateDir?: string | (() => string);
	readonly now?: () => number;
}

export interface KnowledgeListing {
	readonly bundleId: string;
	readonly app: string;
	readonly version?: string;
	readonly controls: number;
	readonly menus: number;
	readonly routes: number;
	readonly windows: number;
	readonly updatedAt: number;
	readonly bytes: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function count(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

function fraction(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
}

/** A bundle id as a file name that cannot leave the knowledge directory. */
function fileNameOf(bundleId: string): string {
	const name = bundleId
		.replace(/[^A-Za-z0-9._-]/g, "_")
		.replace(/\.{2,}/g, "_")
		.replace(/^\.+/, "_")
		.slice(0, 200);
	return `${name.length === 0 ? "_" : name}${FILE_SUFFIX}`;
}

function sanitizeEffects(value: unknown): Record<string, number> {
	if (!isRecord(value)) {
		return {};
	}
	const kept: [string, number][] = [];
	for (const [effect, times] of Object.entries(value)) {
		const safe = sanitizeEffect(effect);
		if (safe !== undefined && count(times) > 0) {
			kept.push([safe, count(times)]);
		}
	}
	return Object.fromEntries(kept.sort((left, right) => right[1] - left[1]).slice(0, MAX_EFFECTS));
}

/** The key of a window kind as it may be stored: a known kind, with a title only when the title filter keeps it. */
function sanitizeKindKey(key: unknown): string | undefined {
	if (typeof key !== "string") {
		return undefined;
	}
	const [kind, ...rest] = key.split(":");
	if (kind === undefined || !WINDOW_KINDS.has(kind)) {
		return undefined;
	}
	if (rest.length === 0) {
		return kind;
	}
	const title = chromeTitle(rest.join(":"));
	return title === undefined ? undefined : windowKindKey(kind as WindowKind, title);
}

function sanitizeWindowKind(value: unknown): KnownWindowKind | undefined {
	if (!isRecord(value) || typeof value["kind"] !== "string" || !WINDOW_KINDS.has(value["kind"])) {
		return undefined;
	}
	const role = value["role"];
	const rawTitle = value["title"];
	const title = rawTitle === undefined ? undefined : chromeTitle(typeof rawTitle === "string" ? rawTitle : null);
	if (typeof role !== "string" || !ROLE.test(role) || (rawTitle !== undefined && title === undefined)) {
		return undefined;
	}
	const timing = value["appearMs"];
	const panel = value["panel"];
	return {
		kind: value["kind"] as WindowKind,
		role,
		...(title === undefined ? {} : { title }),
		...(panel === "open" || panel === "save" ? { panel } : {}),
		seen: count(value["seen"]),
		lastSeen: count(value["lastSeen"]),
		...(isRecord(timing) && count(timing["n"]) > 0
			? { appearMs: { n: count(timing["n"]), avg: count(timing["avg"]), max: count(timing["max"]) } }
			: {}),
	};
}

function sanitizeControl(value: unknown): KnownControl | undefined {
	if (!isRecord(value)) {
		return undefined;
	}
	const role = value["role"];
	const label = chromeLabel(typeof value["label"] === "string" ? value["label"] : null);
	const kind = sanitizeKindKey(value["in"]);
	const path = value["path"];
	const at = value["at"];
	if (
		typeof role !== "string" ||
		!isControlRole(role) ||
		label === undefined ||
		kind === undefined ||
		typeof path !== "string" ||
		!ROLE_PATH.test(path)
	) {
		return undefined;
	}
	const actions = Array.isArray(value["actions"])
		? value["actions"].filter((action): action is string => typeof action === "string" && ROLE.test(action))
		: [];
	return {
		role,
		label,
		in: kind,
		path,
		at: Array.isArray(at) ? [fraction(at[0]), fraction(at[1])] : [0, 0],
		actions: actions.slice(0, 8),
		seen: count(value["seen"]),
		lastSeen: count(value["lastSeen"]),
		uses: count(value["uses"]),
		misses: count(value["misses"]),
		effects: sanitizeEffects(value["effects"]),
	};
}

function sanitizeMenu(value: unknown): KnownMenu | undefined {
	if (!isRecord(value) || !Array.isArray(value["path"])) {
		return undefined;
	}
	const titles = value["path"];
	const path = titles.every((title) => typeof title === "string") ? safeMenuPath(titles) : undefined;
	if (path === undefined) {
		return undefined;
	}
	const keys = value["keys"];
	return {
		path,
		...(typeof keys === "string" && KEY_EQUIVALENT.test(keys) ? { keys } : {}),
		uses: count(value["uses"]),
		lastUsed: count(value["lastUsed"]),
		effects: sanitizeEffects(value["effects"]),
	};
}

function sanitizeRoute(value: unknown): KnownRoute | undefined {
	if (!isRecord(value) || typeof value["id"] !== "string" || !ROUTE_ID.test(value["id"])) {
		return undefined;
	}
	const raw = value["steps"];
	if (!Array.isArray(raw) || raw.length < 2 || raw.length > MAX_ROUTE_STEPS) {
		return undefined;
	}
	const steps: RouteStep[] = [];
	for (const step of raw) {
		const safe = sanitizeRouteStep(step);
		if (safe === undefined) {
			return undefined;
		}
		steps.push(safe);
	}
	const ends = value["ends"];
	return {
		id: value["id"],
		steps,
		ends: typeof ends === "string" && (ends === "verified" || sanitizeEffect(ends) !== undefined) ? ends : "verified",
		ok: count(value["ok"]),
		fail: count(value["fail"]),
		streak: count(value["streak"]),
		lastUsed: count(value["lastUsed"]),
	};
}

/**
 * The record as it may be on disk, rebuilt field by field: every label, title and menu path goes through the privacy
 * filter again here, and every route step must be made of slots. Whatever a caller put into a record, only what
 * survives this is written, and a file edited by hand is read the same way.
 */
export function sanitizeRecord(value: unknown, bundleId: string): AppKnowledgeRecord | undefined {
	if (!isRecord(value) || value["schema"] !== KNOWLEDGE_SCHEMA || value["bundleId"] !== bundleId) {
		return undefined;
	}
	const record: AppKnowledgeRecord = {
		schema: KNOWLEDGE_SCHEMA,
		bundleId,
		app: chromeLabel(typeof value["app"] === "string" ? value["app"] : null) ?? bundleId,
		...(typeof value["version"] === "string" && value["version"].length <= 64 ? { version: value["version"] } : {}),
		updatedAt: count(value["updatedAt"]),
		windows: {},
		controls: {},
		menus: {},
		routes: [],
	};
	for (const entry of Object.values(isRecord(value["windows"]) ? value["windows"] : {})) {
		const kind = sanitizeWindowKind(entry);
		if (kind !== undefined) {
			record.windows[windowKindKey(kind.kind, kind.title)] = kind;
		}
	}
	for (const entry of Object.values(isRecord(value["controls"]) ? value["controls"] : {})) {
		const control = sanitizeControl(entry);
		if (control !== undefined) {
			record.controls[controlKey(control)] = control;
		}
	}
	for (const entry of Object.values(isRecord(value["menus"]) ? value["menus"] : {})) {
		const menu = sanitizeMenu(entry);
		if (menu !== undefined) {
			record.menus[menuKey(menu.path)] = menu;
		}
	}
	for (const entry of Array.isArray(value["routes"]) ? value["routes"] : []) {
		const route = sanitizeRoute(entry);
		if (route !== undefined && !record.routes.some((kept) => kept.id === route.id)) {
			record.routes.push(route);
		}
	}
	return record;
}

/** How much a control is worth keeping: what was used and what it did outweigh having merely been seen. */
function controlWorth(control: KnownControl): number {
	return control.uses * 8 + Object.keys(control.effects).length * 2 + Math.min(control.seen, 8);
}

function keepBest<T>(
	entries: readonly [string, T][],
	limit: number,
	worth: (value: T) => number,
	at: (value: T) => number,
) {
	return Object.fromEntries(
		[...entries]
			.sort((left, right) => worth(right[1]) - worth(left[1]) || at(right[1]) - at(left[1]))
			.slice(0, limit),
	);
}

function boundRecord(record: AppKnowledgeRecord): void {
	let controlLimit = MAX_CONTROLS;
	const trim = (): void => {
		record.controls = keepBest(
			Object.entries(record.controls),
			controlLimit,
			controlWorth,
			(control) => control.lastSeen,
		);
	};
	trim();
	record.windows = keepBest(
		Object.entries(record.windows),
		MAX_WINDOW_KINDS,
		(kind) => kind.seen,
		(kind) => kind.lastSeen,
	);
	record.menus = keepBest(
		Object.entries(record.menus),
		MAX_MENUS,
		(menu) => menu.uses,
		(menu) => menu.lastUsed,
	);
	record.routes = [...record.routes]
		.sort((left, right) => routeScore(right) - routeScore(left) || right.lastUsed - left.lastUsed)
		.slice(0, MAX_ROUTES);
	while (Buffer.byteLength(JSON.stringify(record)) > MAX_RECORD_BYTES && controlLimit > 0) {
		controlLimit = Math.floor(controlLimit * 0.75);
		trim();
	}
}

/**
 * What a new app version can have changed is dropped: routes, menu paths and timings. Controls and window kinds stay
 * but count as unseen, so nothing offers or resolves them until a read of the new version shows them again. A version
 * that cannot be read changes nothing, and a record that had none takes the first one read.
 */
function applyVersion(record: AppKnowledgeRecord, version: string | undefined): void {
	if (version === undefined || record.version === version) {
		return;
	}
	if (record.version !== undefined) {
		record.routes = [];
		record.menus = {};
		for (const kind of Object.values(record.windows)) {
			kind.seen = 0;
			Reflect.deleteProperty(kind, "appearMs");
		}
		for (const control of Object.values(record.controls)) {
			control.seen = 0;
			control.misses = 0;
		}
	}
	record.version = version;
}

/**
 * One JSON file per app under `<state dir>/knowledge`, mode 0600, shared by every opencua process. A write reads the
 * file again under its lock and applies the change to that, so two sessions learning the same app keep each other's
 * facts. Learning is never worth holding an action for: a lock not taken in time skips the write.
 */
export class KnowledgeStore {
	private readonly stateDir: () => string;
	private readonly now: () => number;

	constructor(options: KnowledgeStoreOptions = {}) {
		const dir = options.stateDir;
		this.stateDir = typeof dir === "function" ? dir : () => dir ?? resolveStateDir();
		this.now = options.now ?? Date.now;
	}

	private get directory(): string {
		return join(this.stateDir(), KNOWLEDGE_DIR);
	}

	private pathOf(bundleId: string): string {
		return join(this.directory, fileNameOf(bundleId));
	}

	private readFile(path: string, bundleId: string): AppKnowledgeRecord | undefined {
		let text: string;
		try {
			text = readFileSync(path, "utf8");
		} catch {
			return undefined;
		}
		try {
			return sanitizeRecord(JSON.parse(text), bundleId);
		} catch {
			return undefined;
		}
	}

	/** What is known about the app, as it holds for `version` when one is given; undefined when nothing is. */
	read(bundleId: string, version?: string): AppKnowledgeRecord | undefined {
		const record = this.readFile(this.pathOf(bundleId), bundleId);
		if (record !== undefined) {
			applyVersion(record, version);
		}
		return record;
	}

	/**
	 * Apply `mutate` to the app's record as it is on disk now and write it back. Answers the record written, or
	 * undefined when the lock was not taken and nothing was written.
	 */
	update(app: KnowledgeAppIdentity, mutate: (record: AppKnowledgeRecord) => void): AppKnowledgeRecord | undefined {
		const path = this.pathOf(app.bundleId);
		mkdirSync(this.directory, { recursive: true, mode: 0o700 });
		let written: AppKnowledgeRecord | undefined;
		withFileLock(path, () => {
			const now = this.now();
			const record = this.readFile(path, app.bundleId) ?? emptyRecord(app, now);
			applyVersion(record, app.version);
			record.app = app.app;
			mutate(record);
			record.updatedAt = now;
			const safe = sanitizeRecord(record, app.bundleId);
			if (safe === undefined) {
				return;
			}
			boundRecord(safe);
			const temporary = `${path}.${process.pid}.tmp`;
			writeFileSync(temporary, `${JSON.stringify(safe)}\n`, { mode: 0o600 });
			renameSync(temporary, path);
			written = safe;
		});
		return written;
	}

	list(): KnowledgeListing[] {
		const directory = this.directory;
		if (!existsSync(directory)) {
			return [];
		}
		const listed: KnowledgeListing[] = [];
		for (const name of readdirSync(directory)) {
			if (!name.endsWith(FILE_SUFFIX)) {
				continue;
			}
			const path = join(directory, name);
			let parsed: unknown;
			try {
				parsed = JSON.parse(readFileSync(path, "utf8"));
			} catch {
				continue;
			}
			const bundleId = isRecord(parsed) ? parsed["bundleId"] : undefined;
			const record = typeof bundleId === "string" ? sanitizeRecord(parsed, bundleId) : undefined;
			if (record === undefined || fileNameOf(record.bundleId) !== name) {
				continue;
			}
			listed.push({
				bundleId: record.bundleId,
				app: record.app,
				...(record.version === undefined ? {} : { version: record.version }),
				controls: Object.keys(record.controls).length,
				menus: Object.keys(record.menus).length,
				routes: record.routes.length,
				windows: Object.keys(record.windows).length,
				updatedAt: record.updatedAt,
				bytes: statSync(path).size,
			});
		}
		return listed.sort((left, right) => left.bundleId.localeCompare(right.bundleId));
	}

	/** The learned app a person names: by bundle id, or by app name whatever its case. */
	find(app: string): KnowledgeListing | undefined {
		const wanted = app.trim().toLowerCase();
		const listed = this.list();
		return (
			listed.find((entry) => entry.bundleId.toLowerCase() === wanted) ??
			listed.find((entry) => entry.app.toLowerCase() === wanted)
		);
	}

	forget(bundleId: string): boolean {
		const path = this.pathOf(bundleId);
		if (!existsSync(path)) {
			return false;
		}
		rmSync(path, { force: true });
		return true;
	}

	forgetAll(): number {
		const directory = this.directory;
		if (!existsSync(directory)) {
			return 0;
		}
		let forgotten = 0;
		for (const name of readdirSync(directory)) {
			rmSync(join(directory, name), { recursive: true, force: true });
			if (name.endsWith(FILE_SUFFIX)) {
				forgotten += 1;
			}
		}
		return forgotten;
	}
}

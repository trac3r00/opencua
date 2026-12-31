import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { normalizeText } from "../accessibility/normalize-text.js";
import type { AXTreeElement, AppState } from "../accessibility/types.js";
import { withFileLock } from "../platform/file-lock.js";
import { resolveStateDir } from "../platform/stop-switch.js";
import type { Point, Rect } from "../types/index.js";
import { chromeLabel, isControlRole, isSecureElement } from "./privacy.js";

export const SPOT_CACHE_SCHEMA = 1;
export const SPOT_CACHE_TTL_MS = 60 * 60 * 1_000;
export const SPOT_CACHE_TTL_ENV = "OPENCUA_SPOT_CACHE_TTL_MS";
export const MAX_SPOTS_PER_APP = 256;
export const MAX_SPOT_APPS = 64;
export const SPOT_MISS_EVICT_THRESHOLD = 2;

const SPOT_CACHE_FILE = "spot-cache.json";

export interface SpotQuery {
	readonly role?: string | undefined;
	readonly label?: string | undefined;
	readonly labelContains?: string | undefined;
	readonly text?: string | undefined;
}

export interface RelativeRect {
	readonly rx: number;
	readonly ry: number;
	readonly rw: number;
	readonly rh: number;
}

export interface CachedSpot {
	readonly key: string;
	readonly bundleId: string;
	readonly role: string;
	readonly label: string;
	readonly normalizedLabel: string;
	readonly frame: Rect;
	readonly center: Point;
	readonly relative?: RelativeRect | undefined;
	readonly windowId?: number | undefined;
	readonly windowFrame?: Rect | undefined;
	readonly elementId?: number | undefined;
	readonly actions: readonly string[];
	readonly version?: string | undefined;
	readonly cachedAt: number;
	readonly expiresAt: number;
	lastHitAt: number;
	hits: number;
	misses: number;
}

export interface ResolvedSpot {
	readonly spot: CachedSpot;
	readonly frame: Rect;
	readonly center: Point;
	readonly remapped: boolean;
	readonly ageMs: number;
	readonly remainingTtlMs: number;
}

export interface SpotCacheStats {
	readonly apps: number;
	readonly spots: number;
	readonly hits: number;
	readonly misses: number;
	readonly expired: number;
	readonly evicted: number;
	readonly ttlMs: number;
}

export interface SpotCacheOptions {
	readonly stateDir?: string | (() => string) | undefined;
	readonly ttlMs?: number | undefined;
	readonly now?: (() => number) | undefined;
	readonly persist?: boolean | undefined;
}

export function resolveSpotCacheTtlMs(env: NodeJS.ProcessEnv = process.env): number {
	const raw = env[SPOT_CACHE_TTL_ENV]?.trim();
	if (raw === undefined || raw.length === 0) {
		return SPOT_CACHE_TTL_MS;
	}
	const parsed = Number(raw);
	return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : SPOT_CACHE_TTL_MS;
}

function isFiniteRect(rect: Rect | undefined): rect is Rect {
	return (
		rect !== undefined &&
		Number.isFinite(rect.x) &&
		Number.isFinite(rect.y) &&
		Number.isFinite(rect.width) &&
		Number.isFinite(rect.height) &&
		rect.width > 0 &&
		rect.height > 0
	);
}

function centerOf(rect: Rect): Point {
	return {
		x: Math.round(rect.x + rect.width / 2),
		y: Math.round(rect.y + rect.height / 2),
	};
}

function toRelative(frame: Rect, windowFrame: Rect | undefined): RelativeRect | undefined {
	if (!isFiniteRect(windowFrame)) {
		return undefined;
	}
	return {
		rx: (frame.x - windowFrame.x) / windowFrame.width,
		ry: (frame.y - windowFrame.y) / windowFrame.height,
		rw: frame.width / windowFrame.width,
		rh: frame.height / windowFrame.height,
	};
}

function remapFrame(spot: CachedSpot, currentWindowFrame: Rect | undefined): { frame: Rect; remapped: boolean } {
	if (
		currentWindowFrame === undefined ||
		!isFiniteRect(currentWindowFrame) ||
		spot.relative === undefined ||
		(spot.windowFrame !== undefined &&
			spot.windowFrame.x === currentWindowFrame.x &&
			spot.windowFrame.y === currentWindowFrame.y &&
			spot.windowFrame.width === currentWindowFrame.width &&
			spot.windowFrame.height === currentWindowFrame.height)
	) {
		return { frame: spot.frame, remapped: false };
	}
	const frame: Rect = {
		x: Math.round(currentWindowFrame.x + spot.relative.rx * currentWindowFrame.width),
		y: Math.round(currentWindowFrame.y + spot.relative.ry * currentWindowFrame.height),
		width: Math.max(1, Math.round(spot.relative.rw * currentWindowFrame.width)),
		height: Math.max(1, Math.round(spot.relative.rh * currentWindowFrame.height)),
	};
	return { frame, remapped: true };
}

function normalizeRole(role: string): string {
	const trimmed = role.trim();
	if (trimmed.length === 0) return "";
	return trimmed.startsWith("AX") ? trimmed : `AX${trimmed}`;
}

export function spotKey(role: string, label: string): string {
	return `${normalizeRole(role)}|${normalizeText(label)}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readRect(value: unknown): Rect | undefined {
	if (!isRecord(value)) return undefined;
	const { x, y, width, height } = value;
	if (
		typeof x === "number" &&
		typeof y === "number" &&
		typeof width === "number" &&
		typeof height === "number" &&
		Number.isFinite(x) &&
		Number.isFinite(y) &&
		Number.isFinite(width) &&
		Number.isFinite(height) &&
		width > 0 &&
		height > 0
	) {
		return { x, y, width, height };
	}
	return undefined;
}

function sanitizeCachedSpot(value: unknown, bundleId: string, now: number): CachedSpot | undefined {
	if (!isRecord(value)) return undefined;
	const role = typeof value["role"] === "string" ? normalizeRole(value["role"]) : "";
	const rawLabel = typeof value["label"] === "string" ? value["label"] : null;
	const label = chromeLabel(rawLabel);
	if (label === undefined || !isControlRole(role)) return undefined;
	const frame = readRect(value["frame"]);
	if (frame === undefined) return undefined;
	const expiresAt =
		typeof value["expiresAt"] === "number" && Number.isFinite(value["expiresAt"]) ? value["expiresAt"] : 0;
	if (expiresAt <= now) return undefined;
	const cachedAt =
		typeof value["cachedAt"] === "number" && Number.isFinite(value["cachedAt"]) ? value["cachedAt"] : now;
	const windowFrame = readRect(value["windowFrame"]);
	const rel = value["relative"];
	const relative: RelativeRect | undefined =
		isRecord(rel) &&
		typeof rel["rx"] === "number" &&
		typeof rel["ry"] === "number" &&
		typeof rel["rw"] === "number" &&
		typeof rel["rh"] === "number" &&
		Number.isFinite(rel["rx"]) &&
		Number.isFinite(rel["ry"]) &&
		Number.isFinite(rel["rw"]) &&
		Number.isFinite(rel["rh"])
			? { rx: rel["rx"], ry: rel["ry"], rw: rel["rw"], rh: rel["rh"] }
			: toRelative(frame, windowFrame);
	const actions = Array.isArray(value["actions"])
		? value["actions"].filter((a): a is string => typeof a === "string").slice(0, 8)
		: [];
	return {
		key: spotKey(role, label),
		bundleId,
		role,
		label,
		normalizedLabel: normalizeText(label),
		frame: { x: frame.x, y: frame.y, width: frame.width, height: frame.height },
		center: centerOf(frame),
		...(relative === undefined ? {} : { relative }),
		...(typeof value["windowId"] === "number" && Number.isFinite(value["windowId"])
			? { windowId: value["windowId"] }
			: {}),
		...(windowFrame === undefined ? {} : { windowFrame }),
		...(typeof value["elementId"] === "number" && Number.isFinite(value["elementId"])
			? { elementId: value["elementId"] }
			: {}),
		actions,
		...(typeof value["version"] === "string" ? { version: value["version"] } : {}),
		cachedAt,
		expiresAt,
		lastHitAt:
			typeof value["lastHitAt"] === "number" && Number.isFinite(value["lastHitAt"]) ? value["lastHitAt"] : cachedAt,
		hits:
			typeof value["hits"] === "number" && Number.isFinite(value["hits"]) && value["hits"] >= 0 ? value["hits"] : 0,
		misses:
			typeof value["misses"] === "number" && Number.isFinite(value["misses"]) && value["misses"] >= 0
				? value["misses"]
				: 0,
	};
}

interface AppSpotBucket {
	version?: string | undefined;
	readonly byKey: Map<string, CachedSpot>;
	readonly byLabel: Map<string, Set<string>>;
	readonly byRawLookup: Map<string, CachedSpot>;
	updatedAt: number;
	snapshot?: { bytes: Buffer; since: number; until: number } | undefined;
}

export class SpotCache {
	private readonly stateDir: () => string;
	private readonly ttlMs: number;
	private readonly now: () => number;
	private readonly persist: boolean;
	private readonly apps = new Map<string, AppSpotBucket>();
	private readonly unexposed = new WeakSet<CachedSpot>();
	private loaded = false;
	private hitCount = 0;
	private missCount = 0;
	private expiredCount = 0;
	private evictedCount = 0;

	constructor(options: SpotCacheOptions = {}) {
		const dir = options.stateDir;
		this.stateDir = typeof dir === "function" ? dir : () => dir ?? resolveStateDir();
		this.ttlMs =
			options.ttlMs !== undefined && Number.isFinite(options.ttlMs) && options.ttlMs > 0
				? Math.floor(options.ttlMs)
				: resolveSpotCacheTtlMs();
		this.now = options.now ?? Date.now;
		this.persist = options.persist ?? true;
	}

	private get filePath(): string {
		return join(this.stateDir(), SPOT_CACHE_FILE);
	}

	private ensureLoaded(): void {
		if (this.loaded) return;
		this.loaded = true;
		if (!this.persist) return;
		const path = this.filePath;
		if (!existsSync(path)) return;
		try {
			const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
			if (!isRecord(raw) || raw["schema"] !== SPOT_CACHE_SCHEMA || !isRecord(raw["apps"])) {
				return;
			}
			const now = this.now();
			for (const [bundleId, bucketRaw] of Object.entries(raw["apps"])) {
				if (!isRecord(bucketRaw) || !isRecord(bucketRaw["spots"])) continue;
				const version = typeof bucketRaw["version"] === "string" ? bucketRaw["version"] : undefined;
				const bucket = this.bucketFor(bundleId, version);
				for (const spotRaw of Object.values(bucketRaw["spots"])) {
					const spot = sanitizeCachedSpot(spotRaw, bundleId, now);
					if (spot !== undefined) {
						this.insertSpot(bucket, spot);
						this.unexposed.add(spot);
					}
				}
			}
		} catch {
			return;
		}
	}

	private bucketFor(bundleId: string, version?: string): AppSpotBucket {
		let bucket = this.apps.get(bundleId);
		if (bucket === undefined) {
			bucket = { version, byKey: new Map(), byLabel: new Map(), byRawLookup: new Map(), updatedAt: this.now() };
			this.apps.set(bundleId, bucket);
			this.evictOldApps();
		} else if (version !== undefined && bucket.version !== undefined && bucket.version !== version) {
			this.evictedCount += bucket.byKey.size;
			bucket.byKey.clear();
			bucket.byLabel.clear();
			bucket.byRawLookup.clear();
			bucket.snapshot = undefined;
			bucket.version = version;
		} else if (version !== undefined && bucket.version === undefined) {
			bucket.version = version;
		}
		return bucket;
	}

	private insertSpot(bucket: AppSpotBucket, spot: CachedSpot): void {
		bucket.snapshot = undefined;
		const existing = bucket.byKey.get(spot.key);
		if (existing !== undefined && existing.normalizedLabel !== spot.normalizedLabel) {
			bucket.byLabel.get(existing.normalizedLabel)?.delete(existing.key);
		}
		bucket.byKey.set(spot.key, spot);
		let keys = bucket.byLabel.get(spot.normalizedLabel);
		if (keys === undefined) {
			keys = new Set();
			bucket.byLabel.set(spot.normalizedLabel, keys);
		}
		keys.add(spot.key);
		bucket.byRawLookup.clear();
		bucket.updatedAt = Math.max(bucket.updatedAt, spot.cachedAt);
		if (bucket.byKey.size > MAX_SPOTS_PER_APP) {
			this.evictSpotsInBucket(bucket);
		}
	}

	private deleteSpot(bucket: AppSpotBucket, key: string): boolean {
		const existing = bucket.byKey.get(key);
		if (existing === undefined) return false;
		bucket.snapshot = undefined;
		bucket.byKey.delete(key);
		bucket.byRawLookup.clear();
		const labelKeys = bucket.byLabel.get(existing.normalizedLabel);
		if (labelKeys !== undefined) {
			labelKeys.delete(key);
			if (labelKeys.size === 0) bucket.byLabel.delete(existing.normalizedLabel);
		}
		return true;
	}

	private evictSpotsInBucket(bucket: AppSpotBucket): void {
		const now = this.now();
		let victim: CachedSpot | undefined;
		for (const [key, spot] of bucket.byKey) {
			if (now >= spot.expiresAt) {
				this.deleteSpot(bucket, key);
				this.expiredCount += 1;
				continue;
			}
			if (
				victim === undefined ||
				spot.hits < victim.hits ||
				(spot.hits === victim.hits && spot.lastHitAt < victim.lastHitAt) ||
				(spot.hits === victim.hits && spot.lastHitAt === victim.lastHitAt && spot.cachedAt < victim.cachedAt)
			) {
				victim = spot;
			}
		}
		if (bucket.byKey.size > MAX_SPOTS_PER_APP && victim !== undefined && this.deleteSpot(bucket, victim.key)) {
			this.evictedCount += 1;
		}
	}

	private evictOldApps(): void {
		if (this.apps.size <= MAX_SPOT_APPS) return;
		const oldest = [...this.apps.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt);
		while (this.apps.size > MAX_SPOT_APPS) {
			const victim = oldest.shift();
			if (victim === undefined) break;
			this.evictedCount += victim[1].byKey.size;
			this.apps.delete(victim[0]);
		}
	}

	remember(input: {
		readonly bundleId: string;
		readonly role: string;
		readonly label: string;
		readonly frame: Rect;
		readonly windowId?: number | undefined;
		readonly windowFrame?: Rect | undefined;
		readonly elementId?: number | undefined;
		readonly actions?: readonly string[] | undefined;
		readonly version?: string | undefined;
	}): CachedSpot | undefined {
		this.ensureLoaded();
		if (input.bundleId.length === 0 || !isFiniteRect(input.frame)) return undefined;
		const role = normalizeRole(input.role);
		if (!isControlRole(role)) return undefined;
		const safeLabel = chromeLabel(input.label);
		if (safeLabel === undefined) return undefined;
		const now = this.now();
		const bucket = this.bucketFor(input.bundleId, input.version);
		const key = spotKey(role, safeLabel);
		const previous = bucket.byKey.get(key);
		const spot: CachedSpot = {
			key,
			bundleId: input.bundleId,
			role,
			label: safeLabel,
			normalizedLabel: normalizeText(safeLabel),
			frame: { x: input.frame.x, y: input.frame.y, width: input.frame.width, height: input.frame.height },
			center: centerOf(input.frame),
			relative: toRelative(input.frame, input.windowFrame),
			windowId: input.windowId,
			windowFrame: isFiniteRect(input.windowFrame) ? { ...input.windowFrame } : undefined,
			elementId: input.elementId,
			actions: (input.actions ?? []).slice(0, 8),
			version: input.version,
			cachedAt: now,
			expiresAt: now + this.ttlMs,
			lastHitAt: previous?.lastHitAt ?? now,
			hits: previous?.hits ?? 0,
			misses: 0,
		};
		this.insertSpot(bucket, spot);
		return spot;
	}

	rememberFromState(state: AppState, version?: string): number {
		this.ensureLoaded();
		if (!state.axAvailable || state.treeSkipped === true || state.masked === true || state.bundleId.length === 0) {
			return 0;
		}
		const windowFrame = state.windowBounds ?? state.elements.find((e) => e.role === "AXWindow")?.frame;
		const windowId = state.windowId;
		let count = 0;
		for (const element of state.elements) {
			const spot = this.rememberElement(state.bundleId, element, windowId, windowFrame, version);
			if (spot !== undefined) {
				if (this.persist) this.unexposed.add(spot);
				count += 1;
			}
		}
		if (count > 0) {
			this.flush();
		}
		return count;
	}

	rememberElement(
		bundleId: string,
		element: AXTreeElement,
		windowId?: number,
		windowFrame?: Rect,
		version?: string,
	): CachedSpot | undefined {
		if (isSecureElement(element) || !isFiniteRect(element.frame)) return undefined;
		const label = element.label;
		if (label === null || label.trim().length === 0) return undefined;
		return this.remember({
			bundleId,
			role: element.role,
			label,
			frame: element.frame,
			windowId,
			windowFrame,
			elementId: element.id,
			actions: element.actions,
			version,
		});
	}

	lookup(
		bundleId: string,
		query: SpotQuery,
		options?: { readonly windowFrame?: Rect | undefined; readonly version?: string | undefined },
	): ResolvedSpot | undefined {
		this.ensureLoaded();
		const bucket = this.apps.get(bundleId);
		if (bucket === undefined) {
			this.missCount += 1;
			return undefined;
		}
		if (options?.version !== undefined && bucket.version !== undefined && bucket.version !== options.version) {
			this.missCount += 1;
			return undefined;
		}
		const now = this.now();
		const exactLabel = query.label ?? query.text;
		let best: CachedSpot | undefined;

		if (exactLabel !== undefined) {
			const rawKey = query.role !== undefined ? `${query.role}\0${exactLabel}` : `\0${exactLabel}`;
			const rawHit = bucket.byRawLookup.get(rawKey);
			if (rawHit !== undefined) {
				best = this.checkFresh(bucket, rawHit, now);
			} else {
				const wantedRole = query.role !== undefined ? normalizeRole(query.role) : undefined;
				const normLabel = normalizeText(exactLabel);
				if (wantedRole !== undefined) {
					const candidate = bucket.byKey.get(`${wantedRole}|${normLabel}`);
					best = this.checkFresh(bucket, candidate, now);
				} else {
					const keys = bucket.byLabel.get(normLabel);
					if (keys !== undefined) {
						for (const key of keys) {
							const candidate = this.checkFresh(bucket, bucket.byKey.get(key), now);
							if (
								candidate !== undefined &&
								(best === undefined || candidate.hits > best.hits || candidate.cachedAt > best.cachedAt)
							) {
								best = candidate;
							}
						}
					}
				}
				if (best !== undefined && bucket.byRawLookup.size < MAX_SPOTS_PER_APP * 2) {
					bucket.byRawLookup.set(rawKey, best);
				}
			}
		} else if (query.labelContains !== undefined) {
			const wantedRole = query.role !== undefined ? normalizeRole(query.role) : undefined;
			const needle = normalizeText(query.labelContains);
			if (needle.length > 0) {
				for (const [key, spot] of bucket.byKey) {
					if (wantedRole !== undefined && spot.role !== wantedRole) continue;
					if (!spot.normalizedLabel.includes(needle)) continue;
					const fresh = this.checkFresh(bucket, bucket.byKey.get(key), now);
					if (
						fresh !== undefined &&
						(best === undefined || fresh.hits > best.hits || fresh.cachedAt > best.cachedAt)
					) {
						best = fresh;
					}
				}
			}
		}

		if (best === undefined) {
			this.missCount += 1;
			return undefined;
		}

		best.hits += 1;
		best.lastHitAt = now;
		bucket.snapshot = undefined;
		this.unexposed.delete(best);
		this.hitCount += 1;
		if (options?.windowFrame === undefined) {
			return {
				spot: best,
				frame: best.frame,
				center: best.center,
				remapped: false,
				ageMs: now > best.cachedAt ? now - best.cachedAt : 0,
				remainingTtlMs: best.expiresAt > now ? best.expiresAt - now : 0,
			};
		}
		const { frame, remapped } = remapFrame(best, options.windowFrame);
		return {
			spot: best,
			frame,
			center: remapped ? centerOf(frame) : best.center,
			remapped,
			ageMs: now > best.cachedAt ? now - best.cachedAt : 0,
			remainingTtlMs: best.expiresAt > now ? best.expiresAt - now : 0,
		};
	}

	private checkFresh(bucket: AppSpotBucket, spot: CachedSpot | undefined, now: number): CachedSpot | undefined {
		if (spot === undefined) return undefined;
		if (now >= spot.expiresAt) {
			this.deleteSpot(bucket, spot.key);
			this.expiredCount += 1;
			return undefined;
		}
		return spot;
	}

	private encodeBucket(bucket: AppSpotBucket, now: number): Buffer | undefined {
		if (bucket.snapshot !== undefined && bucket.snapshot.since <= now && now < bucket.snapshot.until) {
			return bucket.snapshot.bytes;
		}
		const spots: Record<string, CachedSpot> = {};
		let until = Number.POSITIVE_INFINITY;
		let allOwned = true;
		for (const [key, spot] of bucket.byKey) {
			if (!(now < spot.expiresAt)) continue;
			spots[key] = spot;
			until = Math.min(until, spot.expiresAt);
			if (!this.unexposed.has(spot)) allOwned = false;
		}
		if (Object.keys(spots).length === 0) return undefined;
		const bytes = Buffer.from(JSON.stringify({ version: bucket.version, spots }));
		if (allOwned) bucket.snapshot = { bytes, since: now, until };
		return bytes;
	}

	recordMiss(bundleId: string, key: string): boolean {
		this.ensureLoaded();
		const bucket = this.apps.get(bundleId);
		const spot = bucket?.byKey.get(key);
		if (bucket === undefined || spot === undefined) return false;
		bucket.snapshot = undefined;
		spot.misses += 1;
		if (spot.misses >= SPOT_MISS_EVICT_THRESHOLD) {
			this.deleteSpot(bucket, key);
			this.evictedCount += 1;
			return true;
		}
		return false;
	}

	invalidate(bundleId: string, key?: string): number {
		this.ensureLoaded();
		const bucket = this.apps.get(bundleId);
		if (bucket === undefined) return 0;
		if (key !== undefined) {
			const removed = this.deleteSpot(bucket, key) ? 1 : 0;
			if (removed > 0) this.flush();
			return removed;
		}
		const removed = bucket.byKey.size;
		this.apps.delete(bundleId);
		if (removed > 0) this.flush();
		return removed;
	}

	prune(): number {
		this.ensureLoaded();
		const now = this.now();
		let pruned = 0;
		for (const [bundleId, bucket] of this.apps) {
			for (const [key, spot] of bucket.byKey) {
				if (now >= spot.expiresAt) {
					this.deleteSpot(bucket, key);
					pruned += 1;
					this.expiredCount += 1;
				}
			}
			if (bucket.byKey.size === 0) {
				this.apps.delete(bundleId);
			}
		}
		if (pruned > 0) this.flush();
		return pruned;
	}

	clear(): void {
		this.loaded = true;
		this.apps.clear();
		if (this.persist && existsSync(this.filePath)) {
			rmSync(this.filePath, { force: true });
		}
	}

	flush(): void {
		if (!this.persist) return;
		const now = this.now();
		const dir = this.stateDir();
		const path = this.filePath;
		try {
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			withFileLock(path, () => {
				const apps: Record<string, Buffer> = {};
				for (const [bundleId, bucket] of this.apps) {
					const encoded = this.encodeBucket(bucket, now);
					if (encoded !== undefined) apps[bundleId] = encoded;
				}
				const header = `{"schema":${SPOT_CACHE_SCHEMA},"updatedAt":${JSON.stringify(now)},"apps":{`;
				const pieces: Buffer[] = [Buffer.from(header)];
				for (const [bundleId, encoded] of Object.entries(apps)) {
					pieces.push(Buffer.from(`${pieces.length === 1 ? "" : ","}${JSON.stringify(bundleId)}:`), encoded);
				}
				pieces.push(Buffer.from("}}\n"));
				const temporary = `${path}.${process.pid}.tmp`;
				writeFileSync(temporary, Buffer.concat(pieces), { mode: 0o600 });
				renameSync(temporary, path);
			});
		} catch {
			return;
		}
	}

	stats(): SpotCacheStats {
		this.ensureLoaded();
		let spots = 0;
		for (const bucket of this.apps.values()) {
			spots += bucket.byKey.size;
		}
		return {
			apps: this.apps.size,
			spots,
			hits: this.hitCount,
			misses: this.missCount,
			expired: this.expiredCount,
			evicted: this.evictedCount,
			ttlMs: this.ttlMs,
		};
	}
}

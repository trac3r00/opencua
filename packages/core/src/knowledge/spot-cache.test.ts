import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AppState } from "../accessibility/types.js";
import {
	MAX_SPOTS_PER_APP,
	SPOT_CACHE_TTL_ENV,
	SPOT_CACHE_TTL_MS,
	SPOT_MISS_EVICT_THRESHOLD,
	SpotCache,
	resolveSpotCacheTtlMs,
	spotKey,
} from "./spot-cache.js";

const dirs: string[] = [];
function tempDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "opencua-spot-cache-"));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	while (dirs.length > 0) {
		const dir = dirs.pop();
		if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
	}
});

describe("SpotCache", () => {
	it("#given default config #when checking TTL #then it defaults to 1 hour (3,600,000 ms)", () => {
		expect(SPOT_CACHE_TTL_MS).toBe(3_600_000);
		expect(resolveSpotCacheTtlMs({})).toBe(3_600_000);
		expect(resolveSpotCacheTtlMs({ [SPOT_CACHE_TTL_ENV]: "120000" })).toBe(120_000);
		expect(resolveSpotCacheTtlMs({ [SPOT_CACHE_TTL_ENV]: "-5" })).toBe(3_600_000);
		expect(resolveSpotCacheTtlMs({ [SPOT_CACHE_TTL_ENV]: "not-a-number" })).toBe(3_600_000);
	});

	it("#given a remembered spot #when queried before and at 1h boundary #then hits before 1h and expires at 1h", () => {
		let clock = 1_700_000_000_000;
		const cache = new SpotCache({ stateDir: tempDir(), now: () => clock, persist: false });

		const saved = cache.remember({
			bundleId: "com.apple.TextEdit",
			role: "AXButton",
			label: "Save",
			frame: { x: 100, y: 200, width: 80, height: 24 },
			windowFrame: { x: 50, y: 50, width: 800, height: 600 },
			elementId: 12,
			actions: ["AXPress"],
		});
		expect(saved).toBeDefined();
		expect(saved?.expiresAt).toBe(clock + SPOT_CACHE_TTL_MS);

		clock += SPOT_CACHE_TTL_MS - 1;
		const hit = cache.lookup("com.apple.TextEdit", { role: "Button", label: "save" });
		expect(hit).toBeDefined();
		expect(hit?.center).toEqual({ x: 140, y: 212 });
		expect(hit?.remapped).toBe(false);
		expect(hit?.remainingTtlMs).toBe(1);

		clock += 1;
		const expired = cache.lookup("com.apple.TextEdit", { role: "AXButton", label: "Save" });
		expect(expired).toBeUndefined();
		expect(cache.stats().expired).toBe(1);
	});

	it("#given a moved or resized window #when looking up a spot #then coordinates remap proportionally", () => {
		const cache = new SpotCache({ stateDir: tempDir(), now: () => 1_000, persist: false });
		cache.remember({
			bundleId: "com.apple.Notes",
			role: "AXButton",
			label: "New Note",
			frame: { x: 150, y: 100, width: 100, height: 50 },
			windowFrame: { x: 100, y: 50, width: 500, height: 500 },
		});

		const moved = cache.lookup(
			"com.apple.Notes",
			{ label: "New Note" },
			{ windowFrame: { x: 300, y: 200, width: 1000, height: 500 } },
		);
		expect(moved).toBeDefined();
		expect(moved?.remapped).toBe(true);
		expect(moved?.frame).toEqual({ x: 400, y: 250, width: 200, height: 50 });
		expect(moved?.center).toEqual({ x: 500, y: 275 });
	});

	it("#given consecutive misses on a cached spot #when reaching threshold #then it self-heals by evicting", () => {
		const cache = new SpotCache({ stateDir: tempDir(), now: () => 1_000, persist: false });
		cache.remember({
			bundleId: "com.apple.Finder",
			role: "AXButton",
			label: "Back",
			frame: { x: 10, y: 10, width: 30, height: 20 },
		});
		const key = spotKey("AXButton", "Back");
		for (let i = 1; i < SPOT_MISS_EVICT_THRESHOLD; i += 1) {
			expect(cache.recordMiss("com.apple.Finder", key)).toBe(false);
			expect(cache.lookup("com.apple.Finder", { label: "Back" })).toBeDefined();
		}
		expect(cache.recordMiss("com.apple.Finder", key)).toBe(true);
		expect(cache.lookup("com.apple.Finder", { label: "Back" })).toBeUndefined();
	});

	it("#given an app version change #when remembering or looking up #then stale version spots are invalidated", () => {
		const cache = new SpotCache({ stateDir: tempDir(), now: () => 1_000, persist: false });
		cache.remember({
			bundleId: "com.apple.Safari",
			role: "AXButton",
			label: "Reload",
			frame: { x: 40, y: 40, width: 24, height: 24 },
			version: "17.0",
		});
		expect(cache.lookup("com.apple.Safari", { label: "Reload" }, { version: "18.0" })).toBeUndefined();
		cache.remember({
			bundleId: "com.apple.Safari",
			role: "AXButton",
			label: "Share",
			frame: { x: 80, y: 40, width: 24, height: 24 },
			version: "18.0",
		});
		expect(cache.lookup("com.apple.Safari", { label: "Reload" })).toBeUndefined();
		expect(cache.lookup("com.apple.Safari", { label: "Share" }, { version: "18.0" })).toBeDefined();
	});

	it("#given disk persistence #when reloading within 1h vs after 1h #then fresh spots survive and expired drop", () => {
		const dir = tempDir();
		let clock = 2_000_000;
		const writer = new SpotCache({ stateDir: dir, now: () => clock, persist: true });
		writer.remember({
			bundleId: "com.apple.Calculator",
			role: "AXButton",
			label: "Clear",
			frame: { x: 20, y: 80, width: 50, height: 40 },
		});
		writer.flush();
		expect(existsSync(join(dir, "spot-cache.json"))).toBe(true);

		clock += 30 * 60 * 1_000;
		const readerWarm = new SpotCache({ stateDir: dir, now: () => clock, persist: true });
		const hit = readerWarm.lookup("com.apple.Calculator", { label: "Clear" });
		expect(hit?.center).toEqual({ x: 45, y: 100 });

		clock += 31 * 60 * 1_000;
		const readerExpired = new SpotCache({ stateDir: dir, now: () => clock, persist: true });
		expect(readerExpired.lookup("com.apple.Calculator", { label: "Clear" })).toBeUndefined();
	});

	it("#given a corrupt cache file #when loading #then it recovers cleanly without throwing", () => {
		const dir = tempDir();
		writeFileSync(join(dir, "spot-cache.json"), "{corrupt-json", "utf8");
		const cache = new SpotCache({ stateDir: dir, now: () => 5_000, persist: true });
		expect(cache.lookup("com.apple.Calculator", { label: "Clear" })).toBeUndefined();
		expect(
			cache.remember({
				bundleId: "com.apple.Calculator",
				role: "AXButton",
				label: "Clear",
				frame: { x: 1, y: 2, width: 30, height: 20 },
			}),
		).toBeDefined();
	});

	it("persists refreshes and excludes expired spots even when only a different app was observed", () => {
		const dir = tempDir();
		let time = 100;
		const options = { stateDir: dir, now: () => time, ttlMs: 20 };
		const setup = new SpotCache(options);
		const field = { role: "AXButton", label: "Back", frame: { x: 0, y: 2, width: 10, height: 8 } };
		setup.remember({ ...field, bundleId: "first" });
		time = 110;
		setup.remember({ ...field, bundleId: 'other"app' });
		setup.flush();
		const cache = new SpotCache(options);
		cache.stats();
		cache.flush();
		time = 120;
		cache.remember({ ...field, bundleId: "third" });
		cache.flush();
		const raw = () => JSON.parse(readFileSync(join(dir, "spot-cache.json"), "utf8"));
		expect(Object.keys(raw().apps)).toEqual(['other"app', "third"]);
		const reader = new SpotCache(options);
		expect(reader.lookup('other"app', { label: "Back" })?.remainingTtlMs).toBe(10);
		time = 119;
		cache.flush();
		expect(new SpotCache(options).lookup("first", { label: "Back" })?.remainingTtlMs).toBe(1);
	});

	it("preserves externally held spot changes, misses, deletion and version replacement across flushes", () => {
		const options = { stateDir: tempDir(), now: () => 100 };
		const input = {
			bundleId: "app",
			role: "AXButton",
			label: "Back",
			version: "1",
			frame: { x: 1, y: 2, width: 12, height: 8 },
		};
		const setup = new SpotCache(options);
		setup.remember(input);
		setup.flush();
		const cache = new SpotCache(options);
		cache.stats();
		cache.flush();
		const hit = cache.lookup("app", { label: "Back" });
		if (!hit) throw new Error("expected a loaded spot");
		cache.flush();
		hit.spot.frame.x = 42;
		cache.recordMiss("app", hit.spot.key);
		cache.flush();
		const reloaded = new SpotCache(options).lookup("app", { label: "Back" });
		expect(reloaded?.spot).toMatchObject({ hits: 2, misses: 1, frame: { x: 42 } });
		hit.spot.hits = 10;
		cache.flush();
		expect(new SpotCache(options).lookup("app", { label: "Back" })?.spot.hits).toBe(11);
		cache.remember({ ...input, version: "2", label: "Next" });
		cache.flush();
		const current = new SpotCache(options);
		expect(current.lookup("app", { label: "Back" })).toBeUndefined();
		expect(current.lookup("app", { label: "Next" }, { version: "2" })?.spot.hits).toBe(1);
		expect(cache.invalidate("app", spotKey("AXButton", "Next"))).toBe(1);
		expect(new SpotCache(options).stats().spots).toBe(0);
	});

	it("evicts the earliest tied low-use spot and removes expired spots before a fresh victim", () => {
		let clock = 100;
		const cache = new SpotCache({ persist: false, now: () => clock, ttlMs: 20 });
		const add = (id: number) =>
			cache.remember({
				bundleId: "app",
				role: "AXButton",
				label: `Item ${id}`,
				frame: { x: id, y: 2, width: 12, height: 8 },
			});
		for (let i = 0; i < MAX_SPOTS_PER_APP; i++) add(i);
		expect(cache.lookup("app", { label: "Item 0" })?.spot.hits).toBe(1);
		clock = 110;
		add(MAX_SPOTS_PER_APP);
		expect(cache.lookup("app", { label: "Item 1" })).toBeUndefined();
		expect(cache.lookup("app", { label: "Item 2" })?.spot.hits).toBe(1);
		clock = 120;
		add(MAX_SPOTS_PER_APP + 1);
		expect(cache.stats()).toMatchObject({ spots: 2, evicted: 1, expired: MAX_SPOTS_PER_APP - 1 });
	});

	it("#given an AppState #when rememberFromState runs #then secure fields are skipped and controls are cached", () => {
		const dir = tempDir();
		const cache = new SpotCache({ stateDir: dir, now: () => 10_000, persist: true });
		const state: AppState = {
			app: "Notes",
			bundleId: "com.apple.Notes",
			pid: 99,
			frontmost: false,
			axAvailable: true,
			windowId: 500,
			windowBounds: { x: 0, y: 0, width: 1000, height: 800 },
			elements: [
				{
					id: 1,
					role: "AXButton",
					label: "Compose",
					value: null,
					frame: { x: 100, y: 20, width: 60, height: 30 },
					actions: ["AXPress"],
					children: [],
				},
				{
					id: 2,
					role: "AXTextField",
					label: "Password",
					value: null,
					frame: { x: 100, y: 80, width: 200, height: 30 },
					actions: [],
					children: [],
					secure: true,
				},
			],
			screenshotBase64: "",
			screenshotWidth: 1000,
			screenshotHeight: 800,
			display: { width: 1440, height: 900, scaleFactor: 2 },
		};
		expect(cache.rememberFromState(state)).toBe(1);
		expect(cache.lookup("com.apple.Notes", { label: "Compose" })?.spot.elementId).toBe(1);
		expect(cache.lookup("com.apple.Notes", { label: "Password" })).toBeUndefined();
	});

	it("#given more than MAX_SPOTS_PER_APP #when inserting #then capacity stays bounded", () => {
		const cache = new SpotCache({ stateDir: tempDir(), now: () => 1_000, persist: false });
		for (let i = 0; i < MAX_SPOTS_PER_APP + 40; i += 1) {
			cache.remember({
				bundleId: "com.example.BigApp",
				role: "AXButton",
				label: `Action ${i}`,
				frame: { x: i, y: 10, width: 20, height: 20 },
			});
		}
		expect(cache.stats().spots).toBeLessThanOrEqual(MAX_SPOTS_PER_APP);
		expect(cache.stats().evicted).toBeGreaterThanOrEqual(40);
	});
});

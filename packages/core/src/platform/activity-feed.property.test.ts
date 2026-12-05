import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exhaustive, forAll, gen } from "@opencua/test-support";
import { type ActivityEntry, ActivityFeed, type ActivityState, composeActivity } from "./activity-feed.js";

const NOW = 1_000_000;
const alive = (_pid: number): boolean => true;
const STATES: readonly string[] = ["idle", "listening", "hearing", "thinking", "working", "speaking", "done", "error"];
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const made: string[] = [];
function freshDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "activity-prop-"));
	made.push(dir);
	return dir;
}

afterEach(() => {
	for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function diskEntries(dir: string): ActivityEntry[] {
	const out: ActivityEntry[] = [];
	for (const name of readdirSync(dir)) {
		if (!name.endsWith(".json") || name === "current.json") continue;
		const parsed: unknown = JSON.parse(readFileSync(join(dir, name), "utf8"));
		out.push(parsed as ActivityEntry);
	}
	return out;
}

describe("activity-feed properties", () => {
	it.failing(
		"#given two distinct sources #when both write to one feed #then two separate entry files exist (invariant inv-378)",
		() => {
			const source = gen.string({ chars: "ab/_: .", min: 1, max: 4 });
			const run = forAll(
				gen.tuple<[string, string]>(source, source),
				([a, b]) => {
					if (a === b) return true;
					const dir = join(freshDir(), "hud");
					const feed = new ActivityFeed(dir, { now: () => NOW, isAlive: alive });
					feed.write({ source: a, agent: "A", state: "working" });
					feed.write({ source: b, agent: "B", state: "working" });
					const files = readdirSync(dir).filter((name) => name.endsWith(".json") && name !== "current.json");
					expect(files.length).toBe(2);
					return true;
				},
				{ cases: 100 },
			);
			expect(run.cases).toBe(100);
		},
	);

	it.failing("#given any source name #when a live entry is written #then read returns it (invariant inv-379)", () => {
		const run = exhaustive<[string]>([["current", "buddy", "", ".", "..", "a"]], (source) => {
			const dir = join(freshDir(), "hud");
			const feed = new ActivityFeed(dir, { now: () => NOW, isAlive: alive });
			feed.write({ source, agent: "X", state: "working", text: "t" });
			expect(feed.read()).toEqual({ state: "working", text: "X · t" });
			return true;
		});
		expect(run.cases).toBe(6);
	});

	it.failing(
		"#given a foreign entry file passing isEntry #when the feed is read #then a well formed composed activity comes back (invariant inv-380)",
		() => {
			const dir = freshDir();
			const feed = new ActivityFeed(dir, { now: () => NOW, isAlive: alive });
			const loose: readonly unknown[] = [5, null, {}, "hi", true, undefined, []];
			const run = forAll(
				gen.record({
					state: gen.pick(["working", "bogus", "idle", ""]),
					text: gen.pick(loose),
					detail: gen.pick(loose),
					ttl: gen.pick<unknown>([null, "x", 5, undefined, -1]),
					pid: gen.pick<unknown>([undefined, "p", null, 1]),
				}),
				(fields) => {
					writeFileSync(
						join(dir, "buddy.json"),
						JSON.stringify({ source: "buddy", agent: "a", updatedAt: NOW, ...fields }),
					);
					const result = feed.read();
					expect(STATES.includes(result.state)).toBe(true);
					expect(result.text === undefined || typeof result.text === "string").toBe(true);
					expect(result.detail === undefined || typeof result.detail === "string").toBe(true);
					expect(result.ttl === undefined || Number.isFinite(result.ttl)).toBe(true);
					return true;
				},
			);
			expect(run.cases).toBe(200);
		},
	);

	it.failing(
		"#given entries with extreme ttl and updatedAt #when composed #then a present ttl is finite and at least 0.1 (invariant inv-381)",
		() => {
			const run = forAll(
				gen.array(
					gen.record({
						ttl: gen.pick<number | undefined>([
							Number.NaN,
							Number.POSITIVE_INFINITY,
							-1,
							0,
							1e-9,
							1e308,
							5,
							undefined,
						]),
						updatedAt: gen.pick([Number.NaN, Number.POSITIVE_INFINITY, NOW + 5000, NOW - 5000, NOW]),
					}),
					{ min: 1, max: 3 },
				),
				(raw) => {
					const entries: ActivityEntry[] = raw.map((item, index) => ({
						source: `s${index}`,
						agent: "A",
						state: "working",
						updatedAt: item.updatedAt,
						...(item.ttl === undefined ? {} : { ttl: item.ttl }),
					}));
					const result = composeActivity(entries, NOW, alive);
					if (result.ttl !== undefined) {
						expect(Number.isFinite(result.ttl)).toBe(true);
						expect(result.ttl).toBeGreaterThanOrEqual(0.1);
					}
					return true;
				},
			);
			expect(run.cases).toBe(200);
		},
	);

	it.failing(
		"#given long text with emoji near the cut #when composed #then text and detail are bounded trimmed and well formed (invariant inv-383)",
		() => {
			const run = forAll(
				gen.tuple<[number, string, string]>(
					gen.int(140, 170),
					gen.string({ chars: "x 😀\t\né", max: 40 }),
					gen.pick(["A", "Claude Code"]),
				),
				([count, tail, agent]) => {
					const text = `${"x".repeat(count)}😀${tail}`;
					const result = composeActivity(
						[{ source: "s", agent, state: "working", text, detail: text, updatedAt: NOW }],
						NOW,
						alive,
					);
					for (const value of [result.text, result.detail]) {
						expect(typeof value).toBe("string");
						const s = value ?? "";
						expect(s.length).toBeGreaterThan(0);
						expect(s.length).toBeLessThanOrEqual(160);
						expect(/\s\s/.test(s)).toBe(false);
						expect(s).toBe(s.trim());
						expect(LONE_SURROGATE.test(s)).toBe(false);
					}
					return true;
				},
			);
			expect(run.cases).toBe(200);
		},
	);

	it.failing(
		"#given random write and clear sequences #when each returns #then current.json and the disk entries agree with the result (invariant inv-384)",
		() => {
			const run = forAll(
				gen.array(
					gen.record({
						kind: gen.pick(["write", "clear"]),
						source: gen.pick(["a", "b", "c"]),
						state: gen.pick<ActivityState>(["working", "idle", "thinking"]),
						ttl: gen.pick<number | undefined>([5, undefined, 1e308, 0.001]),
						updatedAt: gen.pick([NOW, NOW - 1000, NOW + 1000]),
					}),
					{ min: 1, max: 6 },
				),
				(ops) => {
					const dir = join(freshDir(), "hud");
					const feed = new ActivityFeed(dir, { now: () => NOW, isAlive: alive });
					for (const op of ops) {
						const result =
							op.kind === "write"
								? feed.write({
										source: op.source,
										agent: op.source,
										state: op.state,
										updatedAt: op.updatedAt,
										...(op.ttl === undefined ? {} : { ttl: op.ttl }),
									})
								: feed.clear(op.source);
						if (!existsSync(dir)) {
							expect(result).toEqual({ state: "idle" });
							continue;
						}
						expect(JSON.parse(readFileSync(join(dir, "current.json"), "utf8"))).toEqual(result);
						expect(composeActivity(diskEntries(dir), NOW, alive)).toEqual(result);
						if (op.kind === "clear") expect(feed.clear(op.source)).toEqual(result);
					}
					return true;
				},
				{ cases: 100 },
			);
			expect(run.cases).toBe(100);
		},
	);
});

import { describe, expect, it } from "bun:test";
import type { HostCapabilities, MenuExtraSnapshot, StopStatusSource } from "@opencua/core";
import { exhaustive, forAllAsync, gen } from "@opencua/test-support";
import type { ExtrasGuardOptions, ExtrasSource } from "./extras-session.js";
import { ExtrasGuardSession } from "./extras-session.js";

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/;

function snapshot(): MenuExtraSnapshot {
	return {
		pid: 1,
		items: [{ id: 1, role: "AXMenuBarItem", actions: ["AXPress"] }],
		truncated: false,
	} as unknown as MenuExtraSnapshot;
}

function host(onConsole: boolean | undefined, accessibility: boolean, screenLocked: boolean): HostCapabilities {
	return { permissions: { accessibility }, session: { onConsole, screenLocked } } as unknown as HostCapabilities;
}

interface Counting {
	readonly source: ExtrasSource;
	readonly counts: { reads: number; acts: number };
}

function countingSource(): Counting {
	const counts = { reads: 0, acts: 0 };
	return {
		counts,
		source: {
			read: async () => {
				counts.reads += 1;
				return snapshot();
			},
			act: async () => {
				counts.acts += 1;
			},
		},
	};
}

function tokenOf(result: unknown): string | undefined {
	return UUID.exec(JSON.stringify(result))?.[0];
}

function isRefusal(result: unknown): boolean {
	if (typeof result !== "object" || result === null) return false;
	const flagged = "isError" in result && result.isError === true;
	return flagged && !JSON.stringify(result).includes("observation_token");
}

describe("ExtrasGuardSession properties", () => {
	it.failing(
		"#given any throwing or malformed injected collaborators #when observe then act run #then neither promise rejects (invariant inv-1293)",
		async () => {
			const run = await forAllAsync(
				gen.record({
					probe: gen.pick(["ok", "throw", "malformed"] as const),
					stop: gen.pick(["none", "ok", "throw", "malformed"] as const),
					now: gen.pick(["ok", "throw", "nan"] as const),
					read: gen.pick(["resolve", "reject", "undefinedItems"] as const),
				}),
				async (c) => {
					const source: ExtrasSource = {
						read: async () => {
							if (c.read === "reject") throw new Error("read failed");
							if (c.read === "undefinedItems")
								return { pid: 1, truncated: false } as unknown as MenuExtraSnapshot;
							return snapshot();
						},
						act: async () => undefined,
					};
					const base: ExtrasGuardOptions = {
						allowedBundleIds: undefined,
						delivery: "attended",
						probeHost: () => {
							if (c.probe === "throw") throw new Error("probe failed");
							if (c.probe === "malformed") return {} as unknown as HostCapabilities;
							return host(true, true, false);
						},
						now: () => {
							if (c.now === "throw") throw new Error("clock failed");
							return c.now === "nan" ? Number.NaN : 1000;
						},
						source,
					};
					const options: ExtrasGuardOptions =
						c.stop === "none"
							? base
							: {
									...base,
									stopSwitch: {
										status: () => {
											if (c.stop === "throw") throw new Error("stop failed");
											if (c.stop === "malformed") return undefined;
											return { stopped: false };
										},
									} as unknown as StopStatusSource,
								};
					const session = new ExtrasGuardSession(undefined, options);
					const observed = await session.observe();
					await session.act(tokenOf(observed) ?? "missing", 1);
				},
				{ cases: 120 },
			);
			expect(run.cases).toBe(120);
		},
	);

	it("#given operations queued or in flight #when close is called #then source is not touched again and all later results are refusals (invariant inv-1296)", async () => {
		const run = await forAllAsync(
			gen.record({
				ops: gen.array(gen.pick(["observe", "act", "actBad"] as const), { max: 6 }),
				pendingRead: gen.bool(),
			}),
			async (c) => {
				const { source, counts } = countingSource();
				let release: () => void = () => undefined;
				const gate = new Promise<void>((resolve) => {
					release = resolve;
				});
				let started: () => void = () => undefined;
				const readStarted = new Promise<void>((resolve) => {
					started = resolve;
				});
				const gated: ExtrasSource = {
					read: async () => {
						const value = await source.read();
						started();
						if (c.pendingRead) await gate;
						return value;
					},
					act: source.act,
				};
				const session = new ExtrasGuardSession(gated, {
					allowedBundleIds: undefined,
					delivery: "attended",
					probeHost: () => host(true, true, false),
				});
				let token = "missing";
				if (!c.pendingRead) token = tokenOf(await session.observe()) ?? "missing";
				const pending: Promise<unknown>[] = [];
				if (c.pendingRead) {
					pending.push(session.observe());
					await readStarted;
				}
				for (const op of c.ops) {
					if (op === "observe") pending.push(session.observe());
					else pending.push(session.act(op === "act" ? token : "bad", 1));
				}
				const readsAtClose = counts.reads;
				session.close();
				release();
				pending.push(session.observe(), session.act(token, 1));
				const results = await Promise.all(pending);
				if (counts.acts !== 0) throw new Error(`act dispatched ${counts.acts} times after close`);
				if (counts.reads !== readsAtClose) throw new Error("read invoked after close");
				for (const result of results)
					if (!isRefusal(result)) throw new Error(`not a refusal: ${JSON.stringify(result)}`);
			},
			{ cases: 100 },
		);
		expect(run.cases).toBe(100);
	});

	it.failing(
		"#given any ttlMs and clock reading #when act runs on an observed token #then it dispatches only if 0 <= age < ttlMs (invariant inv-1297)",
		async () => {
			const run = await forAllAsync(
				gen.record({
					ttl: gen.pick([Number.NaN, -1, 0, 1000, Number.POSITIVE_INFINITY]),
					issued: gen.pick([0, 100, 1e12]),
					age: gen.pick([Number.NaN, -50, -1, 0, 1, 999, 1000, 5000]),
				}),
				async (c) => {
					const { source, counts } = countingSource();
					const times = [c.issued, c.issued + c.age];
					let index = 0;
					const session = new ExtrasGuardSession(source, {
						allowedBundleIds: undefined,
						delivery: "attended",
						probeHost: () => host(true, true, false),
						ttlMs: c.ttl,
						now: () => times[Math.min(index++, 1)] ?? Number.NaN,
					});
					const token = tokenOf(await session.observe()) ?? "missing";
					await session.act(token, 1);
					const age = (times[1] ?? Number.NaN) - c.issued;
					if (counts.acts > 0 && !(age >= 0 && age < c.ttl))
						throw new Error(`dispatched with age ${age} and ttl ${c.ttl}`);
				},
				{ cases: 150 },
			);
			expect(run.cases).toBe(150);
		},
	);

	it("#given every policy combination #when act runs on a valid token #then mutation dispatches only when all policy conditions hold (invariant inv-1299)", async () => {
		const deliveries = ["background", "attended"] as const;
		const consoles = [true, false, undefined] as const;
		const access = [true, false] as const;
		const locks = [true, false] as const;
		const stops = [true, false] as const;
		const bundles: readonly (readonly string[] | undefined)[] = [
			undefined,
			[],
			["com.apple.controlcenter"],
			["COM.APPLE.CONTROLCENTER"],
			["com.example.other"],
			[" com.apple.controlcenter "],
		];
		const bundleIndexes = [0, 1, 2, 3, 4, 5] as const;
		const presences = [true, false] as const;
		const outcomes = new Map<string, boolean>();
		const key = (...parts: readonly unknown[]): string =>
			JSON.stringify(parts.map((p) => (p === undefined ? "u" : p)));
		for (const d of deliveries)
			for (const o of consoles)
				for (const a of access)
					for (const l of locks)
						for (const s of stops)
							for (const b of bundleIndexes)
								for (const p of presences) {
									const { source, counts } = countingSource();
									let probing = 0;
									const session = new ExtrasGuardSession(source, {
										allowedBundleIds: bundles[b],
										delivery: d,
										probeHost: () => (probing++ === 0 ? host(true, true, false) : host(o, a, l)),
										stopSwitch: {
											status: () => ({ stopped: probing > 0 && s }),
										} as unknown as StopStatusSource,
										presence: () =>
											p
												? { present: true, reason: "input", idleSeconds: 1, thresholdSeconds: 60 }
												: { present: false, idleSeconds: 600, thresholdSeconds: 60, away: "idle" },
									});
									const token = tokenOf(await session.observe());
									if (token !== undefined) await session.act(token, 1);
									outcomes.set(key(d, o, a, l, s, b, p), counts.acts > 0);
								}
		const run = exhaustive(
			[deliveries, consoles, access, locks, stops, bundleIndexes, presences],
			(d, o, a, l, s, b, p) => {
				const list = bundles[b];
				const approved = list === undefined || list.some((id) => id.toLowerCase() === "com.apple.controlcenter");
				// A press shows the extra's menu on screen: attended delivery may, background only while the person is away.
				const allowed = (d === "attended" || !p) && o === true && a && !l && !s && approved;
				const dispatched = outcomes.get(key(d, o, a, l, s, b, p)) ?? false;
				return dispatched === allowed;
			},
		);
		expect(run.cases).toBe(576);
	});
});

import { describe, expect, it } from "bun:test";
import {
	type GoalNode,
	type GoalOutcome,
	type GoalRunResult,
	type RouteCandidate,
	chooseRoute,
	scheduleGoals,
} from "./goal-scheduler.js";

class Deferred<T> {
	readonly promise: Promise<T>;
	resolve!: (value: T) => void;
	reject!: (reason: unknown) => void;
	constructor() {
		this.promise = new Promise<T>((resolve, reject) => {
			this.resolve = resolve;
			this.reject = reject;
		});
	}
}

const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const OK: GoalRunResult = { success: true };

function node(id: string, pid: number, dependsOn: string[] = [], resources: string[] = []): GoalNode {
	return { id, pid, dependsOn, resources };
}

function gated(ids: readonly string[]) {
	const gates = new Map(ids.map((id) => [id, new Deferred<GoalRunResult>()] as const));
	const started: string[] = [];
	const run = (n: GoalNode): Promise<GoalRunResult> => {
		started.push(n.id);
		return (gates.get(n.id) as Deferred<GoalRunResult>).promise;
	};
	const finish = async (id: string, result: GoalRunResult = OK): Promise<void> => {
		(gates.get(id) as Deferred<GoalRunResult>).resolve(result);
		await flush();
	};
	return { started, run, finish, gates };
}

function states(outcomes: readonly GoalOutcome[]): Record<string, string> {
	return Object.fromEntries(outcomes.map((o) => [o.id, o.state]));
}

describe("scheduleGoals overlap and serialization", () => {
	it("starts independent goals on different pids together before either finishes", async () => {
		const h = gated(["a", "b"]);
		const done = scheduleGoals([node("a", 1), node("b", 2)], h.run, { concurrency: 2 });
		await flush();
		expect(h.started).toEqual(["a", "b"]);
		await h.finish("a");
		await h.finish("b");
		expect(states(await done)).toEqual({ a: "succeeded", b: "succeeded" });
	});

	it("serializes goals that share a pid, in input order", async () => {
		const h = gated(["a", "b", "c"]);
		const done = scheduleGoals([node("a", 7), node("b", 7), node("c", 7)], h.run, { concurrency: 6 });
		await flush();
		expect(h.started).toEqual(["a"]);
		await h.finish("a");
		expect(h.started).toEqual(["a", "b"]);
		await h.finish("b");
		await h.finish("c");
		expect(states(await done)).toEqual({ a: "succeeded", b: "succeeded", c: "succeeded" });
	});

	it("serializes goals that share a resource even on different pids, while an unrelated goal still overlaps", async () => {
		const h = gated(["a", "b", "c"]);
		const nodes = [node("a", 1, [], ["clipboard"]), node("b", 2, [], ["clipboard"]), node("c", 3)];
		const done = scheduleGoals(nodes, h.run, { concurrency: 3 });
		await flush();
		expect(h.started).toEqual(["a", "c"]);
		await h.finish("a");
		expect(h.started).toEqual(["a", "c", "b"]);
		await h.finish("b");
		await h.finish("c");
		await done;
	});

	it("starts newly ready work the moment capacity frees, without waiting for an unrelated slow goal", async () => {
		const h = gated(["slow", "fast", "child", "late"]);
		const nodes = [node("slow", 1), node("fast", 2), node("child", 3, ["fast"]), node("late", 4)];
		const done = scheduleGoals(nodes, h.run, { concurrency: 2 });
		await flush();
		expect(h.started).toEqual(["slow", "fast"]);
		await h.finish("fast");
		expect(h.started).toEqual(["slow", "fast", "child"]);
		await h.finish("child");
		expect(h.started).toEqual(["slow", "fast", "child", "late"]);
		await h.finish("late");
		await h.finish("slow");
		expect(states(await done)).toEqual({
			slow: "succeeded",
			fast: "succeeded",
			child: "succeeded",
			late: "succeeded",
		});
	});

	it("never exceeds the concurrency bound and breaks ties in input order", async () => {
		const h = gated(["a", "b", "c", "d"]);
		const nodes = [node("a", 1), node("b", 2), node("c", 3), node("d", 4)];
		const done = scheduleGoals(nodes, h.run, { concurrency: 1 });
		await flush();
		expect(h.started).toEqual(["a"]);
		for (const id of ["a", "b", "c", "d"]) await h.finish(id);
		expect(h.started).toEqual(["a", "b", "c", "d"]);
		await done;
	});

	it("lets a later goal take a free slot when an earlier ready goal is blocked by a conflict", async () => {
		const h = gated(["a", "b", "c"]);
		const done = scheduleGoals([node("a", 1), node("b", 1), node("c", 2)], h.run, { concurrency: 2 });
		await flush();
		expect(h.started).toEqual(["a", "c"]);
		for (const id of ["a", "b", "c"]) await h.finish(id);
		await done;
	});
});

describe("scheduleGoals invalid input", () => {
	const cases: [string, GoalNode[], number | undefined, string][] = [
		["duplicate ids", [node("a", 1), node("a", 2)], undefined, "duplicate_id"],
		["unknown dependency", [node("a", 1, ["ghost"])], undefined, "unknown_dependency"],
		["self dependency", [node("a", 1, ["a"])], undefined, "self_dependency"],
		["two-node cycle", [node("a", 1, ["b"]), node("b", 2, ["a"])], undefined, "cycle"],
		[
			"three-node cycle behind a valid goal",
			[node("z", 9), node("a", 1, ["c"]), node("b", 2, ["a"]), node("c", 3, ["b"])],
			undefined,
			"cycle",
		],
		["concurrency zero", [node("a", 1)], 0, "invalid_concurrency"],
		["concurrency seven", [node("a", 1)], 7, "invalid_concurrency"],
		["fractional concurrency", [node("a", 1)], 1.5, "invalid_concurrency"],
		["NaN concurrency", [node("a", 1)], Number.NaN, "invalid_concurrency"],
		["unresolved pid", [node("a", 0)], undefined, "invalid_pid"],
		["fractional pid", [node("a", 1.5)], undefined, "invalid_pid"],
		["empty resource", [node("a", 1, [], [""])], undefined, "invalid_resource"],
		["empty id", [node("", 1)], undefined, "empty_id"],
		["twenty-one goals", Array.from({ length: 21 }, (_, i) => node(`g${i}`, i + 1)), undefined, "too_many_goals"],
	];
	for (const [name, nodes, concurrency, code] of cases) {
		it(`rejects ${name} with zero callbacks`, async () => {
			let calls = 0;
			const run = (): GoalRunResult => {
				calls++;
				return OK;
			};
			const error = await scheduleGoals(nodes, run, concurrency === undefined ? {} : { concurrency }).then(
				() => undefined,
				(e: unknown) => e,
			);
			expect(error).toBeInstanceOf(Error);
			expect((error as { issues: { code: string }[] }).issues.map((i) => i.code)).toContain(code);
			expect(calls).toBe(0);
		});
	}

	it("accepts exactly twenty goals and an empty list", async () => {
		const twenty = Array.from({ length: 20 }, (_, i) => node(`g${i}`, i + 1));
		const out = await scheduleGoals(twenty, () => OK, { concurrency: 6 });
		expect(out.map((o) => o.id)).toEqual(twenty.map((n) => n.id));
		expect(out.every((o) => o.state === "succeeded")).toBe(true);
		expect(await scheduleGoals([], () => OK)).toEqual([]);
	});
});

describe("scheduleGoals failures and blocking", () => {
	it("blocks only descendants of a failed goal, transitively, and reports why", async () => {
		const nodes = [
			node("a", 1),
			node("b", 2),
			node("c", 3, ["a"]),
			node("d", 4, ["c"]),
			node("e", 5, ["b"]),
			node("f", 6, ["d", "e"]),
		];
		const calls: string[] = [];
		const out = await scheduleGoals(
			nodes,
			(n) => {
				calls.push(n.id);
				return n.id === "a" ? { success: false } : OK;
			},
			{ concurrency: 6 },
		);
		expect(states(out)).toEqual({
			a: "failed",
			b: "succeeded",
			c: "blocked",
			d: "blocked",
			e: "succeeded",
			f: "blocked",
		});
		expect(calls.sort()).toEqual(["a", "b", "e"]);
		expect(out[2]).toEqual({ id: "c", state: "blocked", reason: "dependency_not_succeeded", blockedBy: ["a"] });
		expect(out[3]).toEqual({ id: "d", state: "blocked", reason: "dependency_not_succeeded", blockedBy: ["c"] });
		expect(out[5]).toEqual({ id: "f", state: "blocked", reason: "dependency_not_succeeded", blockedBy: ["d"] });
	});

	it("treats verified and already_satisfied as success and every other status as failure", async () => {
		const nodes = [node("v", 1), node("s", 2), node("p", 3), node("x", 4, ["v", "s"]), node("y", 5, ["p"])];
		const statusOf: Record<string, string> = { v: "verified", s: "already_satisfied", p: "partial" };
		const out = await scheduleGoals(
			nodes,
			(n) => {
				const status = statusOf[n.id];
				return status === undefined ? OK : { status };
			},
			{ concurrency: 6 },
		);
		expect(states(out)).toEqual({ v: "succeeded", s: "succeeded", p: "failed", x: "succeeded", y: "blocked" });
	});

	it("does not let success:true override a failing status, and treats an empty result as failure", async () => {
		const out = await scheduleGoals(
			[node("a", 1), node("b", 2), node("c", 3, ["a"]), node("d", 4, ["b"])],
			(n) => (n.id === "a" ? { success: true, status: "unverified" } : n.id === "b" ? {} : OK),
			{ concurrency: 6 },
		);
		expect(states(out)).toEqual({ a: "failed", b: "failed", c: "blocked", d: "blocked" });
	});

	it("isolates a throwing and a rejecting callback, never retries, and raises no unhandled rejection", async () => {
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown): void => {
			unhandled.push(reason);
		};
		process.on("unhandledRejection", onUnhandled);
		try {
			const counts = new Map<string, number>();
			const out = await scheduleGoals(
				[node("sync", 1), node("async", 2), node("after", 3, ["sync"]), node("ok", 4)],
				(n) => {
					counts.set(n.id, (counts.get(n.id) ?? 0) + 1);
					if (n.id === "sync") throw new Error("sync boom");
					if (n.id === "async") return Promise.reject(new Error("async boom"));
					return OK;
				},
				{ concurrency: 4 },
			);
			await flush();
			expect(out[0]).toEqual({ id: "sync", state: "failed", error: "sync boom" });
			expect(out[1]).toEqual({ id: "async", state: "failed", error: "async boom" });
			expect(states(out)).toMatchObject({ after: "blocked", ok: "succeeded" });
			expect([...counts.values()].every((c) => c === 1)).toBe(true);
			expect(unhandled).toEqual([]);
		} finally {
			process.off("unhandledRejection", onUnhandled);
		}
	});

	it("requires every dependency to succeed: a diamond with one failed parent stays blocked", async () => {
		const out = await scheduleGoals(
			[node("root", 1), node("l", 2, ["root"]), node("r", 3, ["root"]), node("join", 4, ["l", "r"])],
			(n) => (n.id === "r" ? { success: false } : OK),
			{ concurrency: 3 },
		);
		expect(states(out)).toEqual({ root: "succeeded", l: "succeeded", r: "failed", join: "blocked" });
		expect(out[3]).toMatchObject({ blockedBy: ["r"] });
	});

	it("runs transitive prerequisites strictly in dependency order", async () => {
		const order: string[] = [];
		await scheduleGoals(
			[node("c", 3, ["b"]), node("b", 2, ["a"]), node("a", 1)],
			(n) => {
				order.push(n.id);
				return OK;
			},
			{ concurrency: 6 },
		);
		expect(order).toEqual(["a", "b", "c"]);
	});
});

describe("scheduleGoals cancellation", () => {
	it("starts nothing after the signal aborts, drains the running goal and reports the rest cancelled", async () => {
		const h = gated(["a", "b", "c"]);
		const controller = new AbortController();
		let settled = false;
		const done = scheduleGoals([node("a", 1), node("b", 2), node("c", 3, ["a"])], h.run, {
			concurrency: 1,
			signal: controller.signal,
		}).then((o) => {
			settled = true;
			return o;
		});
		await flush();
		expect(h.started).toEqual(["a"]);
		controller.abort();
		await flush();
		expect(settled).toBe(false);
		await h.finish("a");
		const out = await done;
		expect(h.started).toEqual(["a"]);
		expect(states(out)).toEqual({ a: "succeeded", b: "cancelled", c: "cancelled" });
		expect(out[1]).toEqual({ id: "b", state: "cancelled", reason: "cancelled" });
	});

	it("drains every started goal and does not dispatch a descendant that became ready after the abort", async () => {
		const h = gated(["a", "b", "c"]);
		const controller = new AbortController();
		const done = scheduleGoals([node("a", 1), node("b", 2), node("c", 3, ["a"])], h.run, {
			concurrency: 2,
			signal: controller.signal,
		});
		await flush();
		controller.abort();
		await h.finish("a");
		await h.finish("b", { success: false });
		const out = await done;
		expect(h.started).toEqual(["a", "b"]);
		expect(states(out)).toEqual({ a: "succeeded", b: "failed", c: "cancelled" });
	});

	it("runs nothing when the signal is already aborted", async () => {
		const controller = new AbortController();
		controller.abort();
		let calls = 0;
		const out = await scheduleGoals(
			[node("a", 1), node("b", 2)],
			() => {
				calls++;
				return OK;
			},
			{ signal: controller.signal },
		);
		expect(calls).toBe(0);
		expect(states(out)).toEqual({ a: "cancelled", b: "cancelled" });
	});

	it("passes the signal to the callback so a started goal can stop itself", async () => {
		const controller = new AbortController();
		const seen: (AbortSignal | undefined)[] = [];
		await scheduleGoals(
			[node("a", 1)],
			(_n, signal) => {
				seen.push(signal);
				return OK;
			},
			{ signal: controller.signal },
		);
		expect(seen).toEqual([controller.signal]);
	});

	it("keeps a goal blocked by an earlier failure as blocked, not cancelled, when the abort comes later", async () => {
		const h = gated(["a", "slow", "dep"]);
		const controller = new AbortController();
		const done = scheduleGoals([node("a", 1), node("slow", 2), node("dep", 3, ["a"])], h.run, {
			concurrency: 2,
			signal: controller.signal,
		});
		await flush();
		await h.finish("a", { success: false });
		controller.abort();
		await h.finish("slow");
		expect(states(await done)).toEqual({ a: "failed", slow: "succeeded", dep: "blocked" });
	});
});

describe("scheduleGoals exhaustive small graphs", () => {
	const N = 4;
	const pairs: [number, number][] = [];
	for (let i = 0; i < N; i++) for (let j = i + 1; j < N; j++) pairs.push([i, j]);
	const pidPatterns = [
		[1, 2, 3, 4],
		[1, 1, 2, 2],
		[1, 2, 1, 2],
		[1, 1, 1, 1],
	];
	const limits = [1, 2, 6];
	const graphsPerTest = 4;

	async function checkGraphs(first: number): Promise<void> {
		let cases = 0;
		const violations: string[] = [];
		for (let edgeMask = first; edgeMask < first + graphsPerTest; edgeMask++) {
			const deps: string[][] = Array.from({ length: N }, () => []);
			pairs.forEach(([from, to], bit) => {
				if (edgeMask & (1 << bit)) (deps[to] as string[]).push(`n${from}`);
			});
			for (const pids of pidPatterns) {
				for (let resMask = 0; resMask < 1 << N; resMask++) {
					const nodes = Array.from({ length: N }, (_, i) =>
						node(`n${i}`, pids[i] as number, deps[i], resMask & (1 << i) ? ["r"] : []),
					);
					for (let failMask = 0; failMask < 1 << N; failMask++) {
						for (const concurrency of limits) {
							cases++;
							const tag = `edges=${edgeMask} pids=${pids} res=${resMask} fail=${failMask} limit=${concurrency}`;
							const finished = new Set<string>();
							const started = new Set<string>();
							const active = new Set<string>();
							let peak = 0;
							const out = await scheduleGoals(
								nodes,
								async (n) => {
									if (started.has(n.id)) violations.push(`${tag}: ${n.id} started twice`);
									started.add(n.id);
									for (const d of n.dependsOn)
										if (!finished.has(d)) violations.push(`${tag}: ${n.id} before ${d}`);
									for (const other of active) {
										const o = nodes.find((x) => x.id === other) as GoalNode;
										if (o.pid === n.pid) violations.push(`${tag}: pid overlap ${other}/${n.id}`);
										if (o.resources.some((r) => n.resources.includes(r))) {
											violations.push(`${tag}: resource overlap ${other}/${n.id}`);
										}
									}
									active.add(n.id);
									peak = Math.max(peak, active.size);
									await Promise.resolve();
									await Promise.resolve();
									active.delete(n.id);
									finished.add(n.id);
									const index = Number(n.id.slice(1));
									return failMask & (1 << index) ? { status: "failed" } : { status: "verified" };
								},
								{ concurrency },
							);
							if (peak > concurrency) violations.push(`${tag}: peak ${peak}`);
							const expected: string[] = [];
							for (let i = 0; i < N; i++) {
								const blocked = (deps[i] as string[]).some((d) => expected[Number(d.slice(1))] !== "succeeded");
								expected.push(blocked ? "blocked" : failMask & (1 << i) ? "failed" : "succeeded");
							}
							if (out.map((o) => o.state).join() !== expected.join()) {
								violations.push(`${tag}: got ${out.map((o) => o.state).join()} want ${expected.join()}`);
							}
							if (out.map((o) => o.id).join() !== nodes.map((x) => x.id).join())
								violations.push(`${tag}: order`);
							if (violations.length > 5) break;
						}
					}
				}
			}
		}
		expect(violations.slice(0, 5)).toEqual([]);
		expect(cases).toBe(graphsPerTest * 4 * 16 * 16 * 3);
	}

	for (let first = 0; first < 1 << pairs.length; first += graphsPerTest) {
		it(`checks DAG masks ${first} to ${first + graphsPerTest - 1} against the oracle`, () => checkGraphs(first));
	}
});

function route(id: string, patch: Partial<RouteCandidate> = {}): RouteCandidate {
	return {
		id,
		availability: "available",
		prerequisitesMet: true,
		supported: true,
		actionCount: 3,
		conflicts: 0,
		sideEffectScope: "window",
		...patch,
	};
}

describe("chooseRoute", () => {
	it("prefers a safer route over a faster risky one", () => {
		const choice = chooseRoute([
			route("fast-risky", { actionCount: 1, sideEffectScope: "cross_app" }),
			route("slow-safe", { actionCount: 9, sideEffectScope: "window" }),
		]);
		expect(choice.selected).toBe("slow-safe");
		expect(choice.ranked.map((r) => r.id)).toEqual(["slow-safe", "fast-risky"]);
	});

	it("prefers fewer conflicts before cost within the same scope", () => {
		const choice = chooseRoute([
			route("conflicted", { actionCount: 1, conflicts: 2 }),
			route("clear", { actionCount: 8 }),
		]);
		expect(choice.selected).toBe("clear");
	});

	it("prefers fewer actions when risk is equal", () => {
		expect(chooseRoute([route("long", { actionCount: 6 }), route("short", { actionCount: 2 })]).selected).toBe(
			"short",
		);
	});

	it("rejects unmet prerequisites, unsupported, unavailable and unknown routes before ranking, even when cheapest", () => {
		const choice = chooseRoute([
			route("no-prereq", { actionCount: 0, sideEffectScope: "none", prerequisitesMet: false }),
			route("unsupported", { actionCount: 0, sideEffectScope: "none", supported: false }),
			route("down", { actionCount: 0, sideEffectScope: "none", availability: "unavailable" }),
			route("maybe", { actionCount: 0, sideEffectScope: "none", availability: "unknown" }),
			route("ok", { actionCount: 9, sideEffectScope: "system" }),
		]);
		expect(choice.selected).toBe("ok");
		expect(choice.rejected).toEqual([
			{ id: "no-prereq", reasons: ["prerequisites_unmet"] },
			{ id: "unsupported", reasons: ["unsupported"] },
			{ id: "down", reasons: ["unavailable"] },
			{ id: "maybe", reasons: ["availability_unknown"] },
		]);
		expect(choice.ranked.map((r) => r.id)).toEqual(["ok"]);
	});

	it("reports no feasible route with structured reasons", () => {
		const choice = chooseRoute([
			route("a", { supported: false, prerequisitesMet: false }),
			route("b", { availability: "unknown" }),
		]);
		expect(choice).toEqual({
			selected: null,
			outcome: "no_feasible_route",
			ranked: [],
			rejected: [
				{ id: "a", reasons: ["prerequisites_unmet", "unsupported"] },
				{ id: "b", reasons: ["availability_unknown"] },
			],
		});
		expect(chooseRoute([]).outcome).toBe("no_feasible_route");
	});

	it("rewards reliable verified evidence but ignores thin or inconsistent history", () => {
		const verified = route("verified", {
			actionCount: 4,
			evidence: { runs: 10, successes: 10, verifiedSuccesses: 10, medianCostMs: 1000 },
		});
		const unproven = route("unproven", { actionCount: 3 });
		expect(chooseRoute([unproven, verified]).selected).toBe("verified");
		const thin = route("thin", { actionCount: 4, evidence: { runs: 1, successes: 1, verifiedSuccesses: 1 } });
		const thinChoice = chooseRoute([unproven, thin]);
		expect(thinChoice.selected).toBe("unproven");
		expect(thinChoice.ranked[1]?.reasons).toContain("evidence_ignored");
		const broken = route("broken", { actionCount: 1, evidence: { runs: 5, successes: 9 } });
		expect(chooseRoute([unproven, broken]).ranked.find((r) => r.id === "broken")?.reasons).toContain(
			"evidence_ignored",
		);
	});

	it("penalizes a route whose reliable history mostly fails", () => {
		const flaky = route("flaky", { actionCount: 2, evidence: { runs: 10, successes: 2 } });
		const steady = route("steady", { actionCount: 3, evidence: { runs: 10, successes: 10 } });
		expect(chooseRoute([flaky, steady]).selected).toBe("steady");
	});

	it("breaks exact ties by input order and does not mutate the input", () => {
		const input = [route("first"), route("second"), route("third")];
		const snapshot = JSON.stringify(input);
		expect(chooseRoute(input).ranked.map((r) => r.id)).toEqual(["first", "second", "third"]);
		expect(chooseRoute([...input].reverse()).selected).toBe("third");
		expect(JSON.stringify(input)).toBe(snapshot);
	});

	it("rejects a duplicate id and malformed facts instead of ranking them", () => {
		const choice = chooseRoute([
			route("a"),
			route("a", { actionCount: 0 }),
			route("bad", { actionCount: -1 }),
			route("frac", { conflicts: 0.5 }),
		]);
		expect(choice.selected).toBe("a");
		expect(choice.rejected).toEqual([
			{ id: "a", reasons: ["duplicate_id"] },
			{ id: "bad", reasons: ["invalid_facts"] },
			{ id: "frac", reasons: ["invalid_facts"] },
		]);
	});

	it("rejects an inherited property name as a side-effect scope", () => {
		const inherited = route("inherited", {
			sideEffectScope: "constructor" as unknown as RouteCandidate["sideEffectScope"],
		});
		const choice = chooseRoute([inherited, route("ok")]);
		expect(choice.selected).toBe("ok");
		expect(choice.rejected).toEqual([{ id: "inherited", reasons: ["invalid_facts"] }]);
	});
});

import { describe, expect, it } from "bun:test";
import type { KnowledgeRecall } from "./action-map.js";
import {
	type GoalPlan,
	type GoalRunDeps,
	type GoalSpec,
	assessChecks,
	assessRoutes,
	runGoals,
} from "./goal-execution.js";
import { Deferred, FakeGuardedComputer } from "./protocol-test-harness.js";
import { createRunStepDriver } from "./step-actions.js";

const goal: GoalSpec = {
	id: "g",
	target: "Finder",
	dependsOn: [],
	resources: [],
	checks: [{ target: { label: "Status" }, value: "x" }],
	routes: [
		{ id: "note", steps: [{ type: "set_value", target: { label: "Note" }, value: "x" }] },
		{ id: "status", steps: [{ type: "set_value", target: { label: "Status" }, value: "x" }] },
	],
};

function learned(ok: number, fail: number): KnowledgeRecall {
	return {
		history: {
			controls: [],
			menus: [],
			windows: [],
			routes: [{ steps: [{ type: "set_value", control: "Status", value: "<text>" }], ends: "verified", ok, fail }],
		},
	};
}

describe("assessRoutes #given equal live routes #when earlier runs proved one #then that evidence decides the choice", () => {
	it("keeps input order without reliable history and prefers the route a verified history backs", async () => {
		const state = await new FakeGuardedComputer().getAppState(1234);

		const plain = assessRoutes(goal, state, undefined, []);
		const thin = assessRoutes(goal, state, learned(1, 0), []);
		const proven = assessRoutes(goal, state, learned(5, 0), []);
		const failing = assessRoutes(goal, state, learned(1, 4), []);

		expect(plain.choice.selected).toBe("note");
		expect(thin.choice.selected).toBe("note");
		expect(thin.choice.ranked.find((route) => route.id === "status")?.reasons).toContain("evidence_ignored");
		expect(proven.choice.selected).toBe("status");
		expect(proven.routes.find((route) => route.id === "status")?.candidate.evidence).toEqual({
			runs: 5,
			successes: 5,
			verifiedSuccesses: 5,
		});
		expect(failing.choice.selected).toBe("note");
	});

	it("counts a step that would rewrite another goal's checked control as a conflict", async () => {
		const state = await new FakeGuardedComputer().getAppState(1234);

		const { routes, choice } = assessRoutes(goal, state, undefined, [{ target: { label: "Note" }, value: "keep" }]);

		expect(routes.find((route) => route.id === "note")?.candidate.conflicts).toBe(1);
		expect(routes.find((route) => route.id === "note")?.reasons).toContain("touches_other_goal");
		expect(choice.selected).toBe("status");
	});
});

describe("assessRoutes #given two one-click routes #when earlier runs saw one of them open a window #then the direct one ranks first", () => {
	const clicks: GoalSpec = {
		...goal,
		routes: [
			{ id: "open", steps: [{ type: "click", target: { label: "Open" } }] },
			{ id: "apply", steps: [{ type: "click", target: { label: "Apply" } }] },
		],
	};

	function observed(effects: Readonly<Record<string, number>>): KnowledgeRecall {
		const control = (key: string, label: string) => ({ key, role: "AXButton", label, in: "document" });
		return {
			live: {
				controls: new Map([
					[9, control("open", "Open")],
					[30, control("apply", "Apply")],
				]),
				secure: new Set<number>(),
				kinds: ["document"],
				menus: [],
			},
			history: {
				controls: [
					{
						key: "open",
						name: "Open",
						role: "AXButton",
						label: "Open",
						in: "document",
						uses: 4,
						misses: 0,
						effects,
					},
				],
				menus: [],
				windows: [],
				routes: [],
			},
		};
	}

	async function stateWithApply() {
		const computer = new FakeGuardedComputer();
		computer.extraElements.push({
			id: 30,
			role: "AXButton",
			label: "Apply",
			value: null,
			frame: { x: 10, y: 160, width: 60, height: 24 },
			actions: ["AXPress"],
			children: [],
		});
		return await computer.getAppState(1234);
	}

	it("ranks a click seen to open or close a window below a click with no such effect, and keeps input order without that evidence", async () => {
		const state = await stateWithApply();

		const opens = assessRoutes(clicks, state, observed({ "opens:sheet": 3 }), []);
		const closes = assessRoutes(clicks, state, observed({ "closes:document": 2 }), []);
		const unknown = assessRoutes(clicks, state, undefined, []);
		const quiet = assessRoutes(clicks, state, observed({ changes: 5 }), []);

		expect(opens.choice.selected).toBe("apply");
		expect(opens.routes.find((route) => route.id === "open")).toMatchObject({
			candidate: { sideEffectScope: "app", actionCount: 1 },
			risk: ["opens_window"],
		});
		expect(opens.routes.find((route) => route.id === "apply")?.candidate.sideEffectScope).toBe("window");
		expect(closes.choice.selected).toBe("apply");
		expect(unknown.choice.selected).toBe("open");
		expect(quiet.choice.selected).toBe("open");
	});
});

describe("runGoals #given a session whose reads and batches are held at chosen moments #when goals run #then no stale read or lost input is reported", () => {
	const text = (payload: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(payload) }] });
	const note = (value: string) => [{ target: { label: "Note", role: "textfield" }, value }];
	const write = (id: string, label: string, value: string) => ({
		id,
		steps: [{ type: "set_value" as const, target: { label }, value }],
	});
	const press = { id: "press", steps: [{ type: "click" as const, target: { label: "Open" } }] };
	const spec = (id: string, target: string, value: string, more: Partial<GoalSpec>): GoalSpec => ({
		id,
		target,
		dependsOn: [],
		resources: [],
		checks: note(value),
		routes: [write("w", "Note", value)],
		...more,
	});

	async function run(
		goals: readonly GoalSpec[],
		hooks: {
			readonly read?: (app: string, count: number) => Promise<void>;
			readonly batch: (app: string, control: Parameters<GoalRunDeps["session"]["runSteps"]>[6]) => Promise<unknown>;
		},
		computer = new FakeGuardedComputer(),
	) {
		let issued = 0;
		const reads = new Map<string, number>();
		const next = () => `t${++issued}`;
		const apps = [...new Set(goals.map((entry) => entry.target))];
		const plan: GoalPlan = {
			targets: apps.map((app) => ({ app, token: next() })),
			goals,
			execute: true,
			fallback: true,
			concurrency: 2,
			pids: new Map(apps.map((app, index) => [app, 1234 + index])),
		};
		const report = await runGoals(plan, {
			driver: createRunStepDriver(computer),
			inCursorLane: (_pid, lane) => lane(),
			session: {
				taintExpect: () => undefined,
				verify: async (_token, app, request, onFreshState) => {
					const state = await computer.getAppState(1234);
					const count = (reads.get(app) ?? 0) + 1;
					reads.set(app, count);
					await hooks.read?.(app, count);
					onFreshState?.(state);
					const value = state.elements.find((element) => element.id === 20)?.value;
					const checks = request.checks ?? [];
					return text({
						observation_token: next(),
						checks,
						verified: checks.every((check) => check.value === value),
					});
				},
				runSteps: async (_token, app, steps, _expect, _driver, _options, control) => {
					const reply = await hooks.batch(app, control);
					return text(
						reply ?? {
							observation_token: next(),
							runSteps: { requested: steps.length, completed: steps.length, steps: steps.map(() => ({})) },
							verification: { verified: computer.fieldValues.get(20) === "new", checks: [] },
						},
					);
				},
			},
		});
		return { byId: new Map(report.goals.map((entry) => [entry.id, entry])), reads };
	}

	it("does not reuse a read that began while another app's batch ran and answered after it", async () => {
		const computer = new FakeGuardedComputer();
		const batchBegan = new Deferred<void>();
		const readBegan = new Deferred<void>();
		const batchDone = new Deferred<void>();
		const { byId, reads } = await run(
			[
				spec("b", "B", "new", {}),
				spec("a0", "A", "draft", {}),
				spec("a1", "A", "draft", { dependsOn: ["a0"] }),
				spec("a2", "A", "draft", { dependsOn: ["a1", "b"], routes: [write("w", "Missing", "x")] }),
			],
			{
				read: async (app, count) => {
					if (app !== "A" || count > 2) return;
					if (count === 1) return batchBegan.promise;
					readBegan.resolve();
					await batchDone.promise;
					await new Promise((resolve) => setImmediate(resolve));
				},
				batch: async () => {
					batchBegan.resolve();
					await readBegan.promise;
					computer.fieldValues.set(20, "new");
					batchDone.resolve();
					return undefined;
				},
			},
			computer,
		);
		expect(byId.get("b")?.status).toBe("verified");
		expect(reads.get("A")).toBe(3);
		expect(byId.get("a2")?.status).toBe("blocked");
	});

	it("plans a fallback only on a read that itself shows nothing changed", async () => {
		const computer = new FakeGuardedComputer();
		const batches: string[] = [];
		const { byId } = await run(
			[spec("g", "A", "new", { routes: [write("w", "Note", "new"), press] })],
			{
				batch: async (app) => {
					batches.push(app);
					computer.fieldValues.set(21, "changed by the write");
					return undefined;
				},
			},
			computer,
		);
		expect(batches).toEqual(["A"]);
		expect(byId.get("g")).toMatchObject({ status: "unverified", route: "w", sent: 1 });
	});

	it("counts an input a fallback sent before the batch was refused", async () => {
		let batches = 0;
		const longer = { id: "longer", steps: [...press.steps, ...write("s", "Status", "a").steps] };
		const { byId } = await run([spec("g", "A", "new", { routes: [write("w", "Note", "new"), longer] })], {
			batch: async (_app, control) => {
				batches += 1;
				control?.onProgress?.(1, 1, "dispatched");
				return batches === 1 ? undefined : { paused: true, reason: "screen-locked" };
			},
		});
		expect(byId.get("g")).toMatchObject({ status: "failed", route: "longer", tried: ["w"], sent: 2 });
	});
});

describe("assessChecks #given a read that cannot decide #when checked #then it refuses rather than guessing", () => {
	it("refuses a truncated tree even when the named control is present", async () => {
		const computer = new FakeGuardedComputer();
		computer.elementsTruncated = true;
		const state = await computer.getAppState(1234);

		expect(assessChecks(state, undefined, goal.checks)).toEqual({ ok: false, reason: "incomplete_read" });
	});
});

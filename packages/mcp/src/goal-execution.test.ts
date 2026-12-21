import { describe, expect, it } from "bun:test";
import type { KnowledgeRecall } from "./action-map.js";
import { type GoalSpec, assessChecks, assessRoutes } from "./goal-execution.js";
import { FakeGuardedComputer } from "./protocol-test-harness.js";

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

describe("assessChecks #given a read that cannot decide #when checked #then it refuses rather than guessing", () => {
	it("refuses a truncated tree even when the named control is present", async () => {
		const computer = new FakeGuardedComputer();
		computer.elementsTruncated = true;
		const state = await computer.getAppState(1234);

		expect(assessChecks(state, undefined, goal.checks)).toEqual({ ok: false, reason: "incomplete_read" });
	});
});

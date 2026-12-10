import { describe, expect, it } from "bun:test";
import { forAll, gen } from "@opencua/test-support";
import type { Gen } from "@opencua/test-support";

import { MacroExecutor, shouldCompileProcedure, synthesizeSoftProcedure } from "./macro-executor.js";
import type { CompiledMacro, MacroStep, ProcedureStats, RecordedStep, SlotType, StepEffect } from "./macro-executor.js";

describe("shouldCompileProcedure", () => {
	const stats: ProcedureStats = {
		agentRuns: 40,
		agentCostPerRun: 10,
		compileCost: 100,
		macroCostPerRun: 1,
		macroFailureRate: 0.1,
	};

	it("#given enough agent spend to cover the compile cost within epsilon #when gating #then it compiles", () => {
		expect(shouldCompileProcedure(stats)).toEqual({
			compile: true,
			reason: "pays-back",
			agentSpend: 400,
			expectedSavingsPerRun: 8,
			breakEvenRuns: 12.5,
			worstCaseRatio: 1.25,
		});
	});

	it("#given too little history #when gating #then it waits", () => {
		const decision = shouldCompileProcedure({ ...stats, agentRuns: 39 });
		expect(decision).toMatchObject({ compile: false, reason: "awaiting-history", worstCaseRatio: 1 });
	});

	it("#given a macro that fails often enough to cost more than the agent #when gating #then it never compiles", () => {
		const decision = shouldCompileProcedure({
			...stats,
			agentRuns: 10_000,
			macroCostPerRun: 9,
			macroFailureRate: 0.2,
		});
		expect(decision).toMatchObject({
			compile: false,
			reason: "no-savings-per-run",
			breakEvenRuns: Number.POSITIVE_INFINITY,
		});
	});

	it("#given a free compile and a cheaper macro #when gating with no history #then it compiles at once", () => {
		expect(shouldCompileProcedure({ ...stats, agentRuns: 0, compileCost: 0 })).toMatchObject({
			compile: true,
			worstCaseRatio: 1,
		});
	});

	it("#given a larger epsilon #when gating #then it compiles sooner", () => {
		expect(shouldCompileProcedure({ ...stats, agentRuns: 10 }, 1).compile).toBe(true);
		expect(shouldCompileProcedure({ ...stats, agentRuns: 10 }, 0.5).compile).toBe(false);
	});

	it.each([
		["fractional runs", { ...stats, agentRuns: 1.5 }, 0.25],
		["a negative cost", { ...stats, compileCost: -1 }, 0.25],
		["an infinite cost", { ...stats, agentCostPerRun: Number.POSITIVE_INFINITY }, 0.25],
		["a failure rate above 1", { ...stats, macroFailureRate: 1.2 }, 0.25],
		["zero epsilon", stats, 0],
	])("#given %s #when gating #then it throws a RangeError", (_name, input, epsilon) => {
		expect(() => shouldCompileProcedure(input, epsilon)).toThrow(RangeError);
	});

	interface Economy {
		readonly agentCostPerRun: number;
		readonly compileCost: number;
		readonly macroCostPerRun: number;
		readonly macroFailureRate: number;
		readonly epsilon: number;
		readonly horizon: number;
	}
	const economy: Gen<Economy> = gen.record({
		agentCostPerRun: gen.oneOf(gen.constant(0), gen.float(0, 50)),
		compileCost: gen.oneOf(gen.constant(0), gen.float(0, 2000)),
		macroCostPerRun: gen.float(0, 60),
		macroFailureRate: gen.oneOf(gen.constant(0), gen.constant(1), gen.float(0, 1)),
		epsilon: gen.pick([0.01, 0.1, 0.25, 1, 3]),
		horizon: gen.int(0, 400),
	});

	it("#given any economy and any number of runs #when the gate decides online #then total cost stays within (1 + epsilon) of pure agent runs", () => {
		forAll(economy, ({ horizon, epsilon, ...costs }) => {
			const expectedMacroCost = costs.macroCostPerRun + costs.macroFailureRate * costs.agentCostPerRun;
			let compiled = false;
			let total = 0;
			for (let run = 0; run < horizon; run++) {
				if (!compiled && shouldCompileProcedure({ ...costs, agentRuns: run }, epsilon).compile) {
					compiled = true;
					total += costs.compileCost;
				}
				total += compiled ? expectedMacroCost : costs.agentCostPerRun;
			}
			const pureAgent = horizon * costs.agentCostPerRun;
			expect(total).toBeLessThanOrEqual((1 + epsilon) * pureAgent + 1e-9 * Math.max(1, pureAgent));
		});
	});

	it("#given any economy #when the gate compiles #then more history never revokes it and its ratio is within the bound", () => {
		forAll(economy, ({ horizon, epsilon, ...costs }) => {
			const decision = shouldCompileProcedure({ ...costs, agentRuns: horizon }, epsilon);
			if (!decision.compile) return;
			expect(decision.expectedSavingsPerRun).toBeGreaterThan(0);
			expect(decision.worstCaseRatio).toBeLessThanOrEqual(1 + epsilon + 1e-12);
			expect(shouldCompileProcedure({ ...costs, agentRuns: horizon + 1 }, epsilon).compile).toBe(true);
		});
	});
});

describe("synthesizeSoftProcedure", () => {
	const compose: RecordedStep[] = [
		{ kind: "click", target: { role: "AXButton", label: "New Message" } },
		{ kind: "set_value", target: { role: "AXTextField", label: "To" }, value: "alice@example.com" },
		{ kind: "set_value", target: { role: "AXTextField", label: "Subject" }, value: "Quarterly report" },
		{ kind: "type_text", text: "Hi Alice" },
		{ kind: "press_keys", keys: ["cmd", "shift", "d"], expect: { role: "AXButton", label: "New Message" } },
	];

	it("#given a recorded compose run #when synthesizing #then values become typed slots guarded by AX assertions", () => {
		expect(synthesizeSoftProcedure(compose)).toEqual({
			slots: [
				{ name: "to", type: "email", usedBy: [1] },
				{ name: "subject", type: "text", usedBy: [2] },
				{ name: "text", type: "text", usedBy: [3] },
			],
			steps: [
				{
					action: { kind: "click", target: { role: "AXButton", label: "New Message" } },
					assertions: [{ phase: "before", element: { role: "AXButton", label: "New Message" } }],
				},
				{
					action: { kind: "set_value", target: { role: "AXTextField", label: "To" }, value: { $slot: "to" } },
					assertions: [{ phase: "before", element: { role: "AXTextField", label: "To" } }],
				},
				{
					action: {
						kind: "set_value",
						target: { role: "AXTextField", label: "Subject" },
						value: { $slot: "subject" },
					},
					assertions: [{ phase: "before", element: { role: "AXTextField", label: "Subject" } }],
				},
				{ action: { kind: "type_text", text: { $slot: "text" } }, assertions: [] },
				{
					action: { kind: "press_keys", keys: ["cmd", "shift", "d"] },
					assertions: [{ phase: "after", element: { role: "AXButton", label: "New Message" } }],
				},
			],
			breakpoints: [],
		});
	});

	it("#given a typed search and a click on the matching result #when synthesizing #then the click target is the slot", () => {
		const procedure = synthesizeSoftProcedure([
			{ kind: "set_value", target: { role: "AXSearchField", label: "Search" }, value: "Budget 2026" },
			{ kind: "click", target: { role: "AXCell", label: "Budget 2026" } },
		]);
		expect(procedure.steps[1]?.action).toEqual({
			kind: "click",
			target: { role: "AXCell", label: { $slot: "search" } },
		});
		expect(procedure.slots).toEqual([{ name: "search", type: "text", usedBy: [0, 1] }]);
	});

	it("#given one value typed twice #when synthesizing #then both steps share one slot", () => {
		const procedure = synthesizeSoftProcedure([
			{ kind: "set_value", target: { role: "AXTextField", label: "Password" }, value: "x" },
			{ kind: "set_value", target: { role: "AXTextField", label: "Confirm" }, value: "x" },
		]);
		expect(procedure.slots).toEqual([{ name: "password", type: "text", usedBy: [0, 1] }]);
	});

	it("#given a click with only a coordinate #when synthesizing #then the agent grounds it at a breakpoint", () => {
		const procedure = synthesizeSoftProcedure([
			{ kind: "type_text", text: "a" },
			{ kind: "click", point: { x: 10, y: 20 } },
		]);
		expect(procedure.breakpoints).toEqual([{ step: 1, reason: "unanchored-target" }]);
		expect(procedure.steps[1]).toEqual({ action: { kind: "click", point: { x: 10, y: 20 } }, assertions: [] });
	});

	it("#given a value named as a literal #when synthesizing #then it stays in the step", () => {
		const procedure = synthesizeSoftProcedure(
			[
				{ kind: "type_text", text: "Re: " },
				{ kind: "type_text", text: "thanks" },
			],
			{
				literals: ["Re: "],
			},
		);
		expect(procedure.steps.map((step) => step.action)).toEqual([
			{ kind: "type_text", text: "Re: " },
			{ kind: "type_text", text: { $slot: "text" } },
		]);
	});

	it.each<[string, SlotType]>([
		["42", "number"],
		["-3.5", "number"],
		["2026-12-09", "date"],
		["12/9/26", "date"],
		["bob@example.org", "email"],
		["https://example.com/a?b=c", "url"],
		["hello world", "text"],
	])("#given the value %s #when synthesizing #then its slot is typed %s", (value, type) => {
		const procedure = synthesizeSoftProcedure([
			{ kind: "set_value", target: { role: "AXTextField", label: "Field" }, value },
		]);
		expect(procedure.slots[0]?.type).toBe(type);
	});

	it("#given two fields with one label #when synthesizing #then their slot names stay distinct", () => {
		const procedure = synthesizeSoftProcedure([
			{ kind: "set_value", target: { role: "AXTextField", label: "Name" }, value: "Ada" },
			{ kind: "set_value", target: { role: "AXTextField", label: "Name" }, value: "Grace" },
			{ kind: "set_value", target: { role: "AXTextField", label: "…" }, value: "Lin" },
		]);
		expect(procedure.slots.map((slot) => slot.name)).toEqual(["name", "name_2", "text"]);
	});

	it("#given any recorded run #when synthesizing #then no typed value survives in the procedure", () => {
		const secret: Gen<string> = gen.map(gen.string({ chars: "qwxz019@.:/ ", min: 1, max: 12 }), (text) => `§${text}`);
		const step: Gen<RecordedStep> = gen.oneOf<RecordedStep>(
			gen.map(
				secret,
				(value): RecordedStep => ({ kind: "set_value", target: { role: "AXTextField", label: "Field" }, value }),
			),
			gen.map(secret, (text): RecordedStep => ({ kind: "type_text", text })),
			gen.constant<RecordedStep>({ kind: "press_keys", keys: ["enter"] }),
			gen.constant<RecordedStep>({ kind: "click", target: { role: "AXButton", label: "OK" } }),
		);
		forAll(gen.array(step, { max: 12 }), (steps) => {
			const procedure = synthesizeSoftProcedure(steps);
			expect(JSON.stringify(procedure)).not.toContain("§");
			expect(procedure.steps.length).toBe(steps.length);
			for (const slot of procedure.slots) for (const index of slot.usedBy) expect(index).toBeLessThan(steps.length);
		});
	});
});

describe("MacroExecutor", () => {
	const compose: CompiledMacro = {
		id: "compose",
		anchor: { tool: "click", args: { element_label: "New Message" } },
		suffix: [
			{ tool: "get_app_state", args: {}, effect: "read-only" },
			{ tool: "set_value", args: { label: "To", value: { $slot: "to" } }, effect: "reversible" },
			{ tool: "click", args: { element_label: "Send" }, effect: "irreversible" },
		],
	};
	const newNote: CompiledMacro = {
		id: "new-note",
		anchor: { tool: "open_app", args: { app: { $slot: "app" } } },
		suffix: [
			{ tool: "get_app_state", args: { app: { $slot: "app" } }, effect: "read-only" },
			{ tool: "press_keys", args: { app: { $slot: "app" }, keys: ["cmd", "n"] }, effect: "reversible" },
			{ tool: "run_script", args: { source: "save()" }, effect: "irreversible" },
		],
	};

	function executor(...macros: CompiledMacro[]): MacroExecutor {
		const result = new MacroExecutor();
		for (const macro of macros) result.register(macro);
		return result;
	}

	it("#given an anchor call with extra arguments #when matching #then the safe start of the suffix is offered up to an unbound slot", () => {
		expect(executor(compose).matchAnchor({ tool: "click", args: { element_label: "New Message", pid: 42 } })).toEqual(
			{
				macroId: "compose",
				bindings: {},
				speculativeSuffix: [{ tool: "get_app_state", args: {}, effect: "read-only" }],
				stop: "unbound-slot",
				remainingSteps: 2,
			},
		);
	});

	it("#given an anchor that captures an argument #when matching #then the suffix is filled and stops before the irreversible step", () => {
		expect(executor(newNote).matchAnchor({ tool: "open_app", args: { app: "Notes" } })).toEqual({
			macroId: "new-note",
			bindings: { app: "Notes" },
			speculativeSuffix: [
				{ tool: "get_app_state", args: { app: "Notes" }, effect: "read-only" },
				{ tool: "press_keys", args: { app: "Notes", keys: ["cmd", "n"] }, effect: "reversible" },
			],
			stop: "irreversible-step",
			remainingSteps: 1,
		});
	});

	it("#given a wholly safe suffix #when matching #then all of it is offered", () => {
		const peek: CompiledMacro = {
			id: "peek",
			anchor: { tool: "scroll", args: {} },
			suffix: [{ tool: "get_app_state", args: {}, effect: "read-only" }],
		};
		expect(executor(peek).matchAnchor({ tool: "scroll", args: { dy: 3 } })).toMatchObject({
			stop: "suffix-complete",
			remainingSteps: 0,
		});
	});

	it.each([
		["another tool", { tool: "double_click", args: { element_label: "New Message" } }],
		["another literal", { tool: "click", args: { element_label: "Reply" } }],
		["a missing argument", { tool: "click", args: {} }],
	])("#given %s #when matching #then nothing matches", (_name, call) => {
		expect(executor(compose).matchAnchor(call)).toBeUndefined();
	});

	it("#given a general and a specific macro on one tool #when matching #then the specific one wins, and ties go to the first registered", () => {
		const general: CompiledMacro = {
			id: "general",
			anchor: { tool: "click", args: { element_label: { $slot: "label" } } },
			suffix: [],
		};
		const twin: CompiledMacro = { ...compose, id: "twin" };
		const macros = executor(general, compose, twin);
		expect(macros.matchAnchor({ tool: "click", args: { element_label: "New Message" } })?.macroId).toBe("compose");
		expect(macros.matchAnchor({ tool: "click", args: { element_label: "Reply" } })?.macroId).toBe("general");
	});

	it("#given a slot used twice in the anchor #when matching #then both arguments must agree", () => {
		const same: CompiledMacro = {
			id: "same",
			anchor: { tool: "drag", args: { from: { $slot: "w" }, to: { $slot: "w" } } },
			suffix: [],
		};
		const macros = executor(same);
		expect(macros.matchAnchor({ tool: "drag", args: { from: [1, { a: 2 }], to: [1, { a: 2 }] } })?.bindings).toEqual({
			w: [1, { a: 2 }],
		});
		expect(macros.matchAnchor({ tool: "drag", args: { from: "a", to: "b" } })).toBeUndefined();
	});

	it("#given a nested literal argument #when matching #then it must be equal in full", () => {
		const save: CompiledMacro = {
			id: "save",
			anchor: { tool: "press_keys", args: { keys: ["cmd", "s"] } },
			suffix: [],
		};
		const macros = executor(save);
		expect(macros.matchAnchor({ tool: "press_keys", args: { keys: ["cmd", "s"] } })?.macroId).toBe("save");
		expect(macros.matchAnchor({ tool: "press_keys", args: { keys: ["cmd", "s", "shift"] } })).toBeUndefined();
		expect(macros.matchAnchor({ tool: "press_keys", args: { keys: "cmd+s" } })).toBeUndefined();
	});

	it("#given a macro id already registered #when registering again #then it throws", () => {
		expect(() => executor(compose, compose)).toThrow("already registered");
	});

	const effect: Gen<StepEffect> = gen.pick(["read-only", "reversible", "irreversible"]);
	const suffixStep: Gen<MacroStep> = (random, size) => ({
		tool: random.pick(["click", "get_app_state", "set_value"]),
		args: random.bool() ? { value: { $slot: random.pick(["a", "b"]) } } : { value: random.int(0, 9) },
		effect: effect(random, size),
	});

	it("#given any macro #when its anchor matches #then the offer is a filled, reversible prefix of the suffix", () => {
		forAll(gen.array(suffixStep, { max: 10 }), (suffix) => {
			const macro: CompiledMacro = { id: "m", anchor: { tool: "t", args: { a: { $slot: "a" } } }, suffix };
			const match = executor(macro).matchAnchor({ tool: "t", args: { a: "bound" } });
			expect(match).toBeDefined();
			if (match === undefined) return;
			expect(match.speculativeSuffix.length + match.remainingSteps).toBe(suffix.length);
			match.speculativeSuffix.forEach((step, index) => {
				expect(step.tool).toBe(suffix[index]?.tool ?? "");
				expect(step.effect).not.toBe("irreversible");
				expect(JSON.stringify(step.args)).not.toContain("$slot");
			});
			const next = suffix[match.speculativeSuffix.length];
			if (next === undefined) expect(match.stop).toBe("suffix-complete");
			else if (next.effect === "irreversible") expect(match.stop).toBe("irreversible-step");
			else expect(match.stop).toBe("unbound-slot");
		});
	});
});

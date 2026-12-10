import { describe, expect, it } from "bun:test";
import { ToolFailure } from "@opencua/core";
import {
	type CompensationStep,
	type GovernedAction,
	type PloverRepairInput,
	REPAIR_POINT_TOLERANCE_PX,
	type RepairablePlanStep,
	applyRepairToPlan,
	classifyActionReversibility,
	createPloverRepairPatch,
} from "./task-governance.js";

describe("classifyActionReversibility #given an action that changes nothing the person keeps", () => {
	const actions: readonly GovernedAction[] = [
		{ kind: "type_text", text: "draft" },
		{ kind: "focus" },
		{ kind: "scroll" },
		{ kind: "press_keys", keys: ["cmd", "z"] },
		{ kind: "press_keys", keys: ["cmd", "delete"] },
		{ kind: "press", label: "Cancel" },
		{ kind: "press", label: "Sender details" },
	];
	for (const action of actions) {
		it(`classifies ${JSON.stringify(action)} reversible with no confirmation`, () => {
			expect(classifyActionReversibility(action)).toMatchObject({ tier: "reversible", requiresConfirmation: false });
		});
	}
});

describe("classifyActionReversibility #given an action a derived patch can undo", () => {
	const frame = { x: 0, y: 0, width: 800, height: 600 };
	const moved = { x: 400, y: 100, width: 800, height: 600 };
	const cases: readonly { readonly action: GovernedAction; readonly steps: readonly CompensationStep[] }[] = [
		{
			action: { kind: "rename_file", path: "/tmp/a", from: "draft.txt", to: "final.txt" },
			steps: [{ kind: "rename_file", path: "/tmp/a", from: "final.txt", to: "draft.txt" }],
		},
		{ action: { kind: "launch_app", app: "TextEdit" }, steps: [{ kind: "quit_app", app: "TextEdit" }] },
		{
			action: { kind: "move_window", app: "Notes", windowId: 9, from: frame, to: moved },
			steps: [{ kind: "move_window", app: "Notes", windowId: 9, from: moved, to: frame }],
		},
		{
			action: { kind: "toggle_checkbox", label: "Remember me", wasChecked: false },
			steps: [{ kind: "toggle_checkbox", label: "Remember me", wasChecked: true }],
		},
		{
			action: { kind: "delete_file", path: "/tmp/a/old.txt", permanently: false },
			steps: [{ kind: "restore_from_trash", path: "/tmp/a/old.txt" }],
		},
	];
	for (const { action, steps } of cases) {
		it(`classifies ${action.kind} compensatable with the inverse steps`, () => {
			expect(classifyActionReversibility(action)).toEqual({
				tier: "compensatable",
				reason: expect.any(String),
				requiresConfirmation: false,
				compensationPatch: { undoes: action.kind, steps },
			});
		});
	}

	it("undoes a toggle back to the state it had, whichever that was", () => {
		const verdict = classifyActionReversibility({ kind: "toggle_checkbox", label: "Sync", wasChecked: true });
		if (verdict.tier !== "compensatable") throw new Error("expected compensatable");
		expect(verdict.compensationPatch.steps).toEqual([{ kind: "toggle_checkbox", label: "Sync", wasChecked: false }]);
	});
});

describe("classifyActionReversibility #given an action nothing can take back", () => {
	const actions: readonly GovernedAction[] = [
		{ kind: "send_message", channel: "email", recipients: ["boss@example.com"] },
		{ kind: "delete_file", path: "/tmp/a/old.txt", permanently: true },
		{ kind: "submit_payment", amount: "$40.00", payee: "ACME" },
		{ kind: "purchase", item: "Headphones", amount: "$199" },
		{ kind: "press", label: "Send" },
		{ kind: "press", label: "Delete Permanently" },
		{ kind: "press", label: "Pay now" },
		{ kind: "press", label: "Place order" },
		{ kind: "press", label: "Empty Trash" },
		{ kind: "press_keys", keys: ["Command", "Alt", "Backspace"] },
		{ kind: "press_keys", keys: ["cmd", "shift", "delete"] },
	];
	for (const action of actions) {
		it(`requires sign-off with a consequence for ${JSON.stringify(action)}`, () => {
			const verdict = classifyActionReversibility(action);
			expect(verdict).toMatchObject({ tier: "irreversible", requiresConfirmation: true });
			if (verdict.tier !== "irreversible") throw new Error("expected irreversible");
			expect(verdict.consequence.length).toBeGreaterThan(0);
		});
	}
});

type Step = RepairablePlanStep & { readonly action: string };

const plan: readonly Step[] = [
	{ action: "click", point: { x: 10, y: 10 }, expectedTarget: "File" },
	{ action: "click", point: { x: 300, y: 220 }, expectedTarget: "Save" },
	{ action: "type_text" },
];

function repair(input: Partial<PloverRepairInput> = {}) {
	return createPloverRepairPatch({
		stepIndex: 1,
		wrongPoint: { x: 300, y: 220 },
		correctedPoint: { x: 340, y: 220 },
		note: "click here, not there",
		...input,
	});
}

describe("applyRepairToPlan #given the person corrects one step", () => {
	it("re-aims only that step and keeps every other step as it was", () => {
		const outcome = applyRepairToPlan(plan, repair({ expectedTarget: "Save As…" }));
		if (!outcome.ok) throw new Error(outcome.detail);
		expect(outcome.steps[1]).toEqual({
			action: "click",
			point: { x: 340, y: 220 },
			expectedTarget: "Save As…",
			repair: { note: "click here, not there", replacedPoint: { x: 300, y: 220 } },
		});
		expect(outcome.steps[0]).toBe(plan[0]);
		expect(outcome.steps[2]).toBe(plan[2]);
		expect(plan[1]?.point).toEqual({ x: 300, y: 220 });
	});

	it("keeps the step's expected target when the correction names none", () => {
		const outcome = applyRepairToPlan(plan, repair());
		if (!outcome.ok) throw new Error(outcome.detail);
		expect(outcome.steps[1]?.expectedTarget).toBe("Save");
	});

	it("aims a step that had no point at the corrected one", () => {
		const outcome = applyRepairToPlan(plan, repair({ stepIndex: 2 }));
		if (!outcome.ok) throw new Error(outcome.detail);
		expect(outcome.steps[2]).toEqual({
			action: "type_text",
			point: { x: 340, y: 220 },
			repair: { note: "click here, not there" },
		});
	});

	it("accepts a rejected point within the tolerance of the step's aim", () => {
		const near = { x: 300 + REPAIR_POINT_TOLERANCE_PX, y: 220 };
		expect(applyRepairToPlan(plan, repair({ wrongPoint: near })).ok).toBe(true);
	});

	it("refuses a correction whose rejected point is not where the step aims", () => {
		const outcome = applyRepairToPlan(plan, repair({ wrongPoint: { x: 10, y: 10 } }));
		expect(outcome).toMatchObject({ ok: false, reason: "wrong-point-mismatch" });
	});

	it("refuses a step index past the end of the plan", () => {
		expect(applyRepairToPlan(plan, repair({ stepIndex: 3 }))).toMatchObject({
			ok: false,
			reason: "step-out-of-range",
		});
	});
});

describe("createPloverRepairPatch #given a malformed correction", () => {
	const malformed: readonly { readonly name: string; readonly input: Partial<PloverRepairInput> }[] = [
		{ name: "a negative step index", input: { stepIndex: -1 } },
		{ name: "a fractional step index", input: { stepIndex: 1.5 } },
		{ name: "a non-finite corrected point", input: { correctedPoint: { x: Number.NaN, y: 1 } } },
		{ name: "a non-finite rejected point", input: { wrongPoint: { x: 1, y: Number.POSITIVE_INFINITY } } },
		{ name: "a blank note", input: { note: "   " } },
	];
	for (const { name, input } of malformed) {
		it(`refuses ${name} with REPAIR_INVALID`, () => {
			let failure: unknown;
			try {
				repair(input);
			} catch (error: unknown) {
				failure = error;
			}
			expect(failure).toBeInstanceOf(ToolFailure);
			expect(failure).toMatchObject({ code: "REPAIR_INVALID", delivery: "not_sent" });
		});
	}

	it("trims the note it keeps", () => {
		expect(repair({ note: "  not there  " }).note).toBe("not there");
	});
});

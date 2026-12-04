import { describe, expect, it } from "bun:test";
import type { AppState } from "@opencua/core";
import { exhaustive, forAll, gen } from "@opencua/test-support";
import type { Gen } from "@opencua/test-support";
import {
	observedActionResult,
	observedHandsResult,
	observedRunStepsResult,
	observedSetFieldsResult,
	refusalResult,
} from "./tool-result.js";
import type {
	RunHandsLaneReport,
	RunHandsReport,
	RunStepReport,
	RunStepsReport,
	SetFieldsReport,
	ToolResult,
	Verification,
	WindowEvent,
} from "./tool-result.js";

type Summary = { added: number; removed: number; changed: number };

const base: AppState = {
	app: "Fixture",
	bundleId: "test.fixture",
	pid: 1234,
	frontmost: true,
	axAvailable: true,
	elements: [],
	screenshotBase64: "",
	screenshotWidth: 100,
	screenshotHeight: 100,
	display: { width: 100, height: 100, scaleFactor: 1 },
};

function payloadOf(result: ToolResult): Record<string, unknown> {
	const text = result.content.flatMap((item) => (item.type === "text" ? [item.text] : [])).join("");
	const parsed: unknown = JSON.parse(text);
	if (typeof parsed !== "object" || parsed === null) throw new Error("payload is not an object");
	return parsed as Record<string, unknown>;
}

function textOf(result: ToolResult): string {
	return result.content.flatMap((item) => (item.type === "text" ? [item.text] : [])).join("");
}

function evidenceKinds(payload: Record<string, unknown>): string[] {
	const evidence: unknown = payload["evidence"];
	if (!Array.isArray(evidence)) return [];
	return evidence.map((entry: unknown) =>
		typeof entry === "object" && entry !== null && "kind" in entry ? String(entry.kind) : "",
	);
}

function escalationReason(payload: Record<string, unknown>): string | undefined {
	const escalation: unknown = payload["escalation"];
	if (typeof escalation !== "object" || escalation === null) return undefined;
	return "reason" in escalation ? String(escalation.reason) : undefined;
}

function withSummary(summary: Summary | undefined, omitted = false): AppState {
	return {
		...base,
		...(summary === undefined ? {} : { axChangeSummary: summary }),
		...(omitted ? { treeOmitted: true } : {}),
	};
}

const count: Gen<number> = gen.oneOf(gen.constant(0), gen.constant(0), gen.int(0, 3));
const summaryGen: Gen<Summary | undefined> = gen.oneOf<Summary | undefined>(
	gen.constant(undefined),
	gen.record<Summary>({ added: count, removed: count, changed: count }),
);
const windowEventGen: Gen<WindowEvent> = gen.record<{ id: number; ownerPid: number; ownerName: string; title: string }>(
	{
		id: gen.int(0, 99999),
		ownerPid: gen.int(-1, 99999),
		ownerName: gen.string(),
		title: gen.string(),
	},
);

describe("#given tool results #when built from generated inputs #then their contracts hold", () => {
	it("#given non-empty window events without readback #when an action or run_steps result is built #then the effect is observed_change with window evidence (fix 96e3919)", () => {
		const run = forAll(
			gen.tuple<[Summary | undefined, boolean, string, WindowEvent[], boolean, number]>(
				summaryGen,
				gen.bool(),
				gen.string(),
				gen.array(windowEventGen, { min: 1, max: 4 }),
				gen.bool(),
				gen.int(1, 4),
			),
			([summary, omitted, token, events, runSteps, steps]) => {
				const state = withSummary(summary, omitted);
				const stepReports: RunStepReport[] = Array.from({ length: steps }, (_, index) => ({
					step: index + 1,
					type: "press_keys",
					input_dispatched: true,
					status: "dispatched",
				}));
				const report: RunStepsReport = {
					requested: steps,
					completed: steps,
					stoppedEarly: false,
					steps: stepReports,
				};
				const payload = payloadOf(
					runSteps
						? observedRunStepsResult(state, report, undefined, true, token, events)
						: observedActionResult(state, true, token, events),
				);
				const kinds = evidenceKinds(payload);
				expect(payload["effect"]).toBe("observed_change");
				expect(kinds).toContain("window_change");
				expect(payload["escalation"]).toBeUndefined();
				expect(kinds.includes("ax_change")).toBe(payload["observationStatus"] === "changed");
			},
			{ cases: 200 },
		);
		expect(run.cases).toBe(200);
	});

	it("#given any AX change summary #when an observed action result is built #then observationStatus is neutral and no success verdict is given (fix 415ded2)", () => {
		const run = forAll(
			summaryGen,
			(summary) => {
				const result = observedActionResult(withSummary(summary), true);
				const payload = payloadOf(result);
				const expected =
					summary === undefined
						? "unavailable"
						: summary.added === 0 && summary.removed === 0 && summary.changed === 0
							? "unchanged"
							: "changed";
				expect(payload["observationStatus"]).toBe(expected);
				expect(payload).not.toHaveProperty("actionSucceeded");
				const text = textOf(result);
				expect(text.includes("the action registered")).toBe(false);
				expect(text.includes("most likely missed")).toBe(false);
			},
			{ cases: 200 },
		);
		expect(run.cases).toBe(200);
	});

	it.failing(
		"#given every action result shape #when effect evidence and escalation are emitted #then they are mutually consistent (invariant inv-1613)",
		() => {
			const scenarios = [
				"action",
				"setFields-v0",
				"setFields-v2",
				"setFields-v2-outcome",
				"hands-none",
				"hands-ok",
				"hands-failed",
				"steps-dispatched",
				"steps-waited",
				"steps-stopped",
				"steps-none",
			] as const;
			const statuses = ["changed", "unchanged", "unavailable", "context"] as const;
			const verifications = ["none", "true", "false"] as const;
			const event: WindowEvent = { id: 2, ownerPid: 1234, ownerName: "Fixture", title: "New" };
			const run = exhaustive<
				[(typeof scenarios)[number], (typeof statuses)[number], boolean, (typeof verifications)[number]]
			>([scenarios, statuses, [false, true], verifications], (scenario, status, windows, verify) => {
				const summary: Summary | undefined =
					status === "changed"
						? { added: 1, removed: 0, changed: 0 }
						: status === "unchanged"
							? { added: 0, removed: 0, changed: 0 }
							: undefined;
				const state = withSummary(summary);
				const unchangedContext = status !== "context";
				const events: WindowEvent[] = windows ? [event] : [];
				const verification: Verification | undefined =
					verify === "none" ? undefined : { verified: verify === "true", checks: [] };
				const lane = (laneStatus: RunHandsLaneReport["status"], dispatched: boolean): RunHandsLaneReport => ({
					hand: "left",
					lane: "keyboard",
					status: laneStatus,
					resources: [],
					steps: [
						{
							step: 1,
							type: "press_keys",
							input_dispatched: dispatched,
							status: dispatched ? "dispatched" : "skipped",
						},
					],
					started_ms: null,
					finished_ms: null,
					wait_ms: 0,
					duration_ms: 0,
				});
				const hands = (lanes: RunHandsLaneReport[]): RunHandsReport => ({
					policy: "auto",
					overlap_ms: 0,
					sequential_estimate_ms: 0,
					aborted: false,
					lanes,
				});
				const fields = (verified: number, outcome: boolean): SetFieldsReport => ({
					requested: 2,
					inputDispatched: 2,
					verified,
					outcomeVerified: outcome,
					stoppedEarly: false,
					steps: [],
				});
				const steps = (
					stepStatus: RunStepReport["status"],
					dispatched: boolean,
					stopped: boolean,
				): RunStepsReport => ({
					requested: 1,
					completed: 1,
					stoppedEarly: stopped,
					steps: [{ step: 1, type: "press_keys", input_dispatched: dispatched, status: stepStatus }],
				});
				const result =
					scenario === "action"
						? observedActionResult(state, unchangedContext, "t", events)
						: scenario === "setFields-v0"
							? observedSetFieldsResult(state, fields(0, false), unchangedContext, "t")
							: scenario === "setFields-v2"
								? observedSetFieldsResult(state, fields(1, false), unchangedContext, "t")
								: scenario === "setFields-v2-outcome"
									? observedSetFieldsResult(state, fields(2, true), unchangedContext, "t")
									: scenario === "hands-none"
										? observedHandsResult(
												state,
												hands([lane("completed", false)]),
												verification,
												unchangedContext,
												"t",
												events,
											)
										: scenario === "hands-ok"
											? observedHandsResult(
													state,
													hands([lane("completed", true)]),
													verification,
													unchangedContext,
													"t",
													events,
												)
											: scenario === "hands-failed"
												? observedHandsResult(
														state,
														hands([lane("failed", true)]),
														verification,
														unchangedContext,
														"t",
														events,
													)
												: scenario === "steps-dispatched"
													? observedRunStepsResult(
															state,
															steps("dispatched", true, false),
															verification,
															unchangedContext,
															"t",
															events,
														)
													: scenario === "steps-waited"
														? observedRunStepsResult(
																state,
																steps("satisfied", false, false),
																verification,
																unchangedContext,
																"t",
																events,
															)
														: scenario === "steps-stopped"
															? observedRunStepsResult(
																	state,
																	steps("dispatched", true, true),
																	verification,
																	unchangedContext,
																	"t",
																	events,
																)
															: observedRunStepsResult(
																	state,
																	steps("skipped", false, false),
																	verification,
																	unchangedContext,
																	"t",
																	events,
																);
				const payload = payloadOf(result);
				const effect = payload["effect"];
				const reason = escalationReason(payload);
				if (evidenceKinds(payload).includes("value_readback")) expect(effect).toBe("confirmed");
				expect(reason === "suspected_noop").toBe(effect === "suspected_noop");
				expect(reason === "effect_unconfirmed").toBe(effect === "unverifiable");
			});
			expect(run.cases).toBe(264);
		},
	);

	it.failing(
		"#given any reason string #when refusalResult is built #then the escalation is a valid target and reason pair (invariant inv-1616)",
		() => {
			const known = ["window-missing", "screen-locked", "user-stopped", "lease-expired"];
			const protoNames = ["constructor", "toString", "valueOf", "__proto__", "hasOwnProperty", "isPrototypeOf"];
			const targets = ["pixel", "foreground", "page", "session", "human"];
			const reasons = [
				"route_unavailable",
				"delivery_failed",
				"effect_unconfirmed",
				"suspected_noop",
				"permission_required",
				"no_window_target",
				"stale_observation",
				"screen_locked",
				"user_stopped",
				"needs_user",
			];
			const run = forAll(
				gen.oneOf(gen.pick(known), gen.pick(protoNames), gen.string()),
				(reason) => {
					const payload = payloadOf(refusalResult(reason));
					const escalation: unknown = payload["escalation"];
					expect(typeof escalation === "object" && escalation !== null).toBe(true);
					if (typeof escalation !== "object" || escalation === null) return;
					const target = "target" in escalation ? escalation.target : undefined;
					const why = "reason" in escalation ? escalation.reason : undefined;
					expect(targets.includes(String(target))).toBe(true);
					expect(reasons.includes(String(why))).toBe(true);
				},
				{ cases: 200 },
			);
			expect(run.cases).toBe(200);
		},
	);

	it.failing(
		"#given any set_fields report #when observedSetFieldsResult is built #then an unverifiable effect carries no value_readback evidence (invariant inv-1614)",
		() => {
			const run = forAll(
				gen.record<{ requested: number; verified: number; outcomeVerified: boolean; summary: Summary | undefined }>(
					{
						requested: gen.int(0, 5),
						verified: gen.int(0, 5),
						outcomeVerified: gen.bool(),
						summary: summaryGen,
					},
				),
				({ requested, verified, outcomeVerified, summary }) => {
					const report: SetFieldsReport = {
						requested,
						inputDispatched: requested,
						verified,
						outcomeVerified,
						stoppedEarly: false,
						steps: [],
					};
					const payload = payloadOf(observedSetFieldsResult(withSummary(summary), report, true, "t"));
					if (payload["effect"] === "unverifiable") {
						expect(evidenceKinds(payload)).not.toContain("value_readback");
					}
				},
				{ cases: 200 },
			);
			expect(run.cases).toBe(200);
		},
	);
});

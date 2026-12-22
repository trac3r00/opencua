import {
	type AXTreeElement,
	type AppState,
	type ElementQuery,
	incompleteWindowTree,
	isSecureElement,
	matchElements,
	normalizeText,
	parseControlName,
} from "@opencua/core";
import { type ActionMapControl, type KnowledgeRecall, buildActionMap } from "./action-map.js";
import {
	type GoalNode,
	type GoalOutcome,
	type GoalRunResult,
	type RouteCandidate,
	type RouteChoice,
	type RouteEvidence,
	type SideEffectScope,
	chooseRoute,
	scheduleGoals,
} from "./goal-scheduler.js";
import type {
	FreshStateCallback,
	GuardedSession,
	RunStepDriver,
	StepAdmission,
	StepAdmissionRead,
	VerifyCheckRequest,
	VerifyRequest,
} from "./guarded-session.js";
import type { ToolResult } from "./tool-result.js";
import type { RunStep } from "./tool-schemas.js";

/**
 * A control named exactly: the whole label (whitespace collapsed), and the role when given. Without a label it is the
 * only control of that role in the window, which parseGoalsInput allows for text fields alone (TextEdit's body).
 */
export interface NamedTarget {
	readonly label?: string | undefined;
	readonly role?: string | undefined;
}

export interface GoalCheck {
	readonly target: NamedTarget;
	readonly exists?: boolean;
	readonly value?: string;
	readonly label?: string;
}

/** The step types a goal route may hold, each naming its control so it is re-resolved on every read. */
export type GoalStep =
	| { readonly type: "set_value"; readonly target: NamedTarget; readonly value: string; readonly control?: string }
	| { readonly type: "click"; readonly target: NamedTarget; readonly control?: string }
	| {
			readonly type: "perform_secondary_action";
			readonly target: NamedTarget;
			readonly action: string;
			readonly control?: string;
	  }
	| { readonly type: "wait_for"; readonly target: NamedTarget; readonly gone?: boolean; readonly timeout_ms?: number };

export interface GoalRoute {
	readonly id: string;
	readonly steps: readonly GoalStep[];
}

export interface GoalSpec {
	readonly id: string;
	/** The targets[].app this goal acts in. */
	readonly target: string;
	readonly dependsOn: readonly string[];
	readonly resources: readonly string[];
	readonly checks: readonly GoalCheck[];
	readonly timeoutMs?: number;
	readonly routes: readonly GoalRoute[];
}

export interface GoalPlan {
	readonly targets: readonly { readonly app: string; readonly token: string }[];
	readonly goals: readonly GoalSpec[];
	readonly execute: boolean;
	/** After a route of value writes that changed nothing, run the goal's next best route (see {@link leftNoTrace}). */
	readonly fallback?: boolean;
	readonly concurrency: number;
	readonly pids: ReadonlyMap<string, number>;
}

export interface GoalRunDeps {
	readonly session: Pick<GuardedSession, "verify" | "runSteps" | "taintExpect">;
	readonly driver: RunStepDriver;
	/** Runs one goal in its app's own cursor lane (see withCursorIdentity). */
	readonly inCursorLane: <T>(pid: number, run: () => Promise<T>) => Promise<T>;
	readonly signal?: AbortSignal;
}

/**
 * - satisfied: the fresh read already met every check; nothing was sent.
 * - planned: preview only; the route that would run, nothing sent.
 * - pending: preview only; waits for goals that are planned, not yet met.
 * - verified: a route ran and a fresh read met every check.
 * - unverified: a route ran (input may have gone out) but the checks did not hold.
 * - failed: the route stopped part-way or was refused; see sent and error.
 * - blocked: not attempted: unsafe evidence, no live route, no token, or a dependency did not succeed.
 * - cancelled: the request was cancelled before or while this goal ran.
 */
export type GoalStatus =
	| "satisfied"
	| "planned"
	| "pending"
	| "verified"
	| "unverified"
	| "failed"
	| "blocked"
	| "cancelled";

export interface GoalRouteSummary {
	readonly id: string;
	readonly reasons: readonly string[];
}

export interface GoalReport {
	readonly id: string;
	readonly status: GoalStatus;
	/** Why it is blocked, failed or unverified, as a code. */
	readonly reason?: string;
	readonly route?: string;
	readonly why?: readonly string[];
	readonly impact?: { readonly actions: number; readonly scope: SideEffectScope; readonly risk?: readonly string[] };
	readonly rejected?: readonly GoalRouteSummary[];
	/** Routes that ran before `route` and changed nothing, in order. `sent` counts their steps too. */
	readonly tried?: readonly string[];
	/** The last check read: whether it held and how many checks it ran; never the values it read. */
	readonly checks?: { readonly verified: boolean; readonly count: number };
	/** Steps that reported input dispatched (an unknown dispatch counts as sent). */
	readonly sent?: number;
	readonly after?: readonly string[];
	readonly error?: { readonly code?: string; readonly message: string };
}

export interface GoalsReport {
	readonly mode: "preview" | "execute";
	readonly goals: readonly GoalReport[];
	/** The newest live token per target; a target without one needs a fresh get_app_state. */
	readonly tokens: Readonly<Record<string, string>>;
	readonly stale?: readonly string[];
}

function queryOf(target: NamedTarget): ElementQuery {
	return {
		...(target.label === undefined ? {} : { label: target.label }),
		...(target.role === undefined ? {} : { role: target.role }),
	};
}

function checkRequest(check: GoalCheck): VerifyCheckRequest {
	return {
		target: queryOf(check.target),
		...(check.exists === undefined ? {} : { exists: check.exists }),
		...(check.value === undefined ? {} : { value: check.value }),
		...(check.label === undefined ? {} : { label: check.label }),
	};
}

function verifyRequest(goal: GoalSpec, timeoutMs: number): VerifyRequest {
	return {
		checks: goal.checks.map(checkRequest),
		timeoutMs,
		undecidable: (state) => matchesSecure(state, undefined, goal.checks),
	};
}

/** The step as run_steps takes it: the control by its exact label and role, or its role alone, as a target query. */
export function toRunStep(step: GoalStep): RunStep {
	switch (step.type) {
		case "set_value":
			return { type: "set_value", target: queryOf(step.target), value: step.value };
		case "click":
			return { type: "click", target: queryOf(step.target) };
		case "perform_secondary_action":
			return { type: "perform_secondary_action", target: queryOf(step.target), action: step.action };
		case "wait_for":
			return {
				type: "wait_for",
				target: queryOf(step.target),
				...(step.gone === undefined ? {} : { gone: step.gone }),
				...(step.timeout_ms === undefined ? {} : { timeout_ms: step.timeout_ms }),
			};
	}
}

function isSecure(
	element: AXTreeElement,
	elements: readonly AXTreeElement[],
	recall: KnowledgeRecall | undefined,
	control?: ActionMapControl,
): boolean {
	return (
		isSecureElement(element) ||
		recall?.live?.secure.has(element.id) === true ||
		control?.status === "secure" ||
		mayHoldCaptionedSecret(element, elements)
	);
}

/**
 * Whether a field without a label of its own shares the window with a text that would mark it secret as its label. The
 * tree does not say which field a loose caption belongs to, so any such text counts.
 */
function mayHoldCaptionedSecret(element: AXTreeElement, elements: readonly AXTreeElement[]): boolean {
	return (
		normalizeText(element.label).length === 0 &&
		elements.some(
			(other) =>
				other.role === "AXStaticText" &&
				[other.label, other.value].some((label) => isSecureElement({ role: element.role, label })),
		)
	);
}

type CheckAssessment = { readonly ok: true } | { readonly ok: false; readonly reason: string };

/** Whether any control a check may mean is secure, also one of several. */
function matchesSecure(state: AppState, recall: KnowledgeRecall | undefined, checks: readonly GoalCheck[]): boolean {
	return checks
		.flatMap((check) => matchElements(state.elements, queryOf(check.target)))
		.some(({ element }) => isSecure(element, state.elements, recall));
}

/**
 * Whether the read can decide the goal's checks: a whole window tree, and each check naming at most one element and
 * no secure field. A best match is not enough, since verify picks the best of several and a title can name another
 * window; anything less certain blocks the goal instead of reporting it met. A secure match is told first, so no other
 * reason depends on what that field holds.
 */
export function assessChecks(
	state: AppState,
	recall: KnowledgeRecall | undefined,
	checks: readonly GoalCheck[],
): CheckAssessment {
	if (matchesSecure(state, recall, checks)) {
		return { ok: false, reason: "secure_check" };
	}
	if (incompleteWindowTree(state) !== undefined) {
		return { ok: false, reason: "incomplete_read" };
	}
	if (checks.some((check) => matchElements(state.elements, queryOf(check.target)).length > 1)) {
		return { ok: false, reason: "ambiguous_check" };
	}
	return { ok: true };
}

/** A value asked of a field named by role alone that this read does not show: one that shows up later may be another. */
function isUnseenField(check: GoalCheck, state: AppState): boolean {
	return (
		check.target.label === undefined &&
		check.exists !== false &&
		matchElements(state.elements, queryOf(check.target)).length === 0
	);
}

/** What the read says of one route: the scheduler's candidate facts and the codes behind them. */
export interface RouteAssessment {
	readonly id: string;
	readonly candidate: RouteCandidate;
	readonly reasons: readonly string[];
	readonly risk: readonly string[];
}

type ActionStep = Exclude<GoalStep, { readonly type: "wait_for" }>;

/** The entry of the action map's confirmed `can` a step needs: AXPress, AXSetValue, or that very secondary action. */
function neededCan(step: ActionStep): string {
	return step.type === "perform_secondary_action" ? `secondary:${step.action}` : step.type;
}

/** A read of one element, so the action map judges it alone: no other control can crowd it out of the map's caps. */
function readOfOnly(element: AXTreeElement): AppState {
	return {
		app: "",
		bundleId: "",
		pid: 0,
		frontmost: false,
		axAvailable: true,
		elements: [element],
		screenshotBase64: "",
		screenshotWidth: 0,
		screenshotHeight: 0,
		display: { width: 0, height: 0, scaleFactor: 1 },
	};
}

/** The element's own entry, also for a field the window's map leaves out because it has no name to list. */
function mappedAlone(element: AXTreeElement): ActionMapControl | undefined {
	return buildActionMap({ goal: "", state: readOfOnly(element) }).controls[0];
}

/**
 * Why `step` may not act on `element`, or undefined when it may: the action map must confirm the exact action (a
 * click needs AXPress, so no pointer stands in; a secondary action must be one the map lists, so AXRaise is never
 * one), and the element must not be secure by flag, role or a credential label.
 */
function refusalFor(
	step: ActionStep,
	element: AXTreeElement,
	elements: readonly AXTreeElement[],
	recall?: KnowledgeRecall,
	mapped?: ActionMapControl,
): string | undefined {
	if (isSecure(element, elements, recall, mapped)) return "secure_target";
	const alone = mappedAlone(element);
	if (alone?.status === "secure") {
		return "secure_target";
	}
	const need = neededCan(step);
	if (alone?.can.includes(need) === true) {
		return undefined;
	}
	return alone?.unconfirmed?.includes(need) === true ? "set_value_unconfirmed" : "action_not_advertised";
}

/**
 * The judge run_steps calls for a goal route right before each step's input, on the read that step resolved in: one
 * exact match in a whole window tree, which {@link refusalFor} allows. It reports each verdict to `onVerdict`.
 */
export function goalStepAdmission(
	steps: readonly GoalStep[],
	onVerdict: (refused: string | undefined) => void,
): StepAdmission {
	return (runStep, position, read) => {
		const verdict = admitGoalStep(steps[position], runStep.type, read);
		onVerdict("refused" in verdict ? verdict.refused : undefined);
		return verdict;
	};
}

function admitGoalStep(
	step: GoalStep | undefined,
	sentType: string,
	read: StepAdmissionRead,
): { readonly element: AXTreeElement } | { readonly refused: string } {
	if (step === undefined || step.type === "wait_for" || step.type !== sentType) {
		return { refused: "step_not_in_route" };
	}
	if (!read.whole) {
		return { refused: "incomplete_read" };
	}
	const matches = matchElements(read.elements, queryOf(step.target));
	const element = matches[0]?.element;
	if (element === undefined) {
		return { refused: "target_not_live" };
	}
	if (matches.length > 1) {
		return { refused: "ambiguous_target" };
	}
	const refused = refusalFor(step, element, read.elements);
	return refused === undefined ? { element } : { refused };
}

/**
 * How far a route reaches past the goal's control: a menu command is app-wide, and a control earlier runs saw open or
 * close a window reaches past the observed window, so a route without such observed effects ranks first.
 */
function scopeOf(risk: ReadonlySet<string>): SideEffectScope {
	return risk.has("app_wide") || risk.has("opens_window") || risk.has("closes_window") ? "app" : "window";
}

/** Learned routes keep their steps as known control names: compare the action sequence by type, label and action. */
function stepSignature(type: string, label: string | undefined, action?: string): string {
	return `${type}|${normalizeText(label)}|${action ?? ""}`;
}

/** What earlier runs proved of this sequence. They are kept by control name, so a step without a label has none. */
function evidenceFor(steps: readonly GoalStep[], recall: KnowledgeRecall | undefined): RouteEvidence | undefined {
	if (steps.some((step) => step.target.label === undefined)) return undefined;
	const wanted = steps
		.filter((step) => step.type !== "wait_for")
		.map((step) => stepSignature(step.type, step.target.label, "action" in step ? step.action : undefined))
		.join(">");
	for (const route of recall?.history?.routes ?? []) {
		const learned = route.steps
			.map((step) =>
				"control" in step
					? stepSignature(
							step.type,
							parseControlName(step.control).label,
							"action" in step ? step.action : undefined,
						)
					: `${step.type}|menu|`,
			)
			.join(">");
		if (learned === wanted) {
			const runs = route.ok + route.fail;
			return { runs, successes: route.ok, verifiedSuccesses: route.ends === "verified" ? route.ok : 0 };
		}
	}
	return undefined;
}

/**
 * The live facts of each caller route, from the same read the checks ran on: whether its first action's control is
 * there once and advertises that action (the action map's confirmed `can`, never a role's guess), whether later
 * controls already shown are unambiguous and supported, which other goal's checked control it would touch, and what
 * earlier runs proved of the same sequence. Nothing is inferred beyond the routes given.
 */
export function assessRoutes(
	goal: GoalSpec,
	state: AppState,
	recall: KnowledgeRecall | undefined,
	otherChecks: readonly GoalCheck[],
): { readonly routes: readonly RouteAssessment[]; readonly choice: RouteChoice } {
	const otherIds = new Set(
		otherChecks.flatMap((check) => {
			const matches = matchElements(state.elements, queryOf(check.target));
			return matches.length === 1 && matches[0] !== undefined ? [matches[0].element.id] : [];
		}),
	);
	const routes = goal.routes.map((route): RouteAssessment => {
		const labels = route.steps.map((step) => step.target.label ?? step.target.role).join(" ");
		const map = buildActionMap({ goal: labels, state, recall });
		const reasons: string[] = [];
		const risk = new Set<string>();
		let availability: RouteCandidate["availability"] = "available";
		let supported = true;
		let conflicts = 0;
		let mayOpen = false;
		for (const [position, step] of route.steps.entries()) {
			const matches = matchElements(state.elements, queryOf(step.target));
			if (step.type === "wait_for") {
				continue;
			}
			const first = position === 0;
			if (matches.length === 0) {
				if (first || !mayOpen) {
					availability = "unavailable";
					reasons.push(first ? "target_not_live" : "later_target_not_live");
				} else {
					reasons.push("resolved_at_dispatch");
				}
				mayOpen = true;
				continue;
			}
			if (matches.length > 1) {
				supported = false;
				reasons.push("ambiguous_target");
				continue;
			}
			const element = matches[0]?.element;
			if (element === undefined) {
				continue;
			}
			const control =
				map.controls.find((entry) => entry.id === element.id) ??
				(step.target.label === undefined ? mappedAlone(element) : undefined);
			if (isSecure(element, state.elements, recall, control)) {
				supported = false;
				reasons.push("secure_target");
				continue;
			}
			if (control === undefined) {
				if (availability === "available") availability = "unknown";
				reasons.push("facts_unavailable");
				continue;
			}
			const refused = refusalFor(step, element, state.elements, recall, control);
			if (refused !== undefined) {
				supported = false;
				reasons.push(refused);
				continue;
			}
			for (const entry of control.risk ?? []) risk.add(entry);
			if (otherIds.has(element.id)) {
				conflicts += 1;
				reasons.push("touches_other_goal");
			}
			if (step.type !== "set_value") mayOpen = true;
		}
		const evidence = evidenceFor(route.steps, recall);
		return {
			id: route.id,
			candidate: {
				id: route.id,
				availability,
				prerequisitesMet: true,
				supported,
				actionCount: route.steps.filter((step) => step.type !== "wait_for").length,
				conflicts,
				sideEffectScope: scopeOf(risk),
				...(evidence === undefined ? {} : { evidence }),
			},
			reasons,
			risk: [...risk].sort(),
		};
	});
	return { routes, choice: chooseRoute(routes.map((route) => route.candidate)) };
}

function parsedJson(text: string): unknown {
	try {
		return JSON.parse(text);
	} catch (error: unknown) {
		if (error instanceof SyntaxError) return undefined;
		throw error;
	}
}

function payloadOf(result: ToolResult): Record<string, unknown> {
	for (const item of [...result.content].reverse()) {
		const parsed = item.type === "text" ? record(parsedJson(item.text)) : undefined;
		if (parsed !== undefined) return parsed;
	}
	return {};
}

function isAborted(signal: AbortSignal | undefined): boolean {
	return signal?.aborted === true;
}

function record(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? Object.fromEntries(Object.entries(value))
		: undefined;
}

type GoalError = { readonly code?: string; readonly message: string };

/**
 * What a goal may say of a failure: a fixed message per reason, never an exception's or refusal's own text, which can
 * hold labels and values the app showed, quoted or not.
 */
const ERROR_MESSAGES = {
	stale_token: "The observation token is spent or stale; observe the app again.",
	context_changed: "The app's window or identity changed since the observation; observe it again.",
	refused: "The guarded read refused this goal; nothing was sent.",
	verify_refused: "The guarded read refused this goal; nothing was sent.",
	run_failed: "The guarded run stopped with an error; observe the app before trying again.",
	run_refused: "run_steps refused the route; nothing further was sent.",
	admission:
		"A step's control was not one exact, supported, non-secure match on the read before its input; nothing was sent for that step or after it.",
} as const;

/** A code is relayed only when it is an identifier (STALE_REF, APP_OWNED_BY_WORKER), never free text. */
const CODE = /^[A-Za-z][A-Za-z0-9_.:-]{0,63}$/;

function goalError(code: unknown, message: keyof typeof ERROR_MESSAGES): GoalError {
	return {
		...(typeof code === "string" && CODE.test(code) ? { code } : {}),
		message: ERROR_MESSAGES[message],
	};
}

function codeOf(error: unknown): unknown {
	return record(error)?.["code"];
}

function refusalReason(error: unknown): "stale_token" | "context_changed" | "refused" {
	if (codeOf(error) === "STALE_REF") return "stale_token";
	return error instanceof Error && error.message.includes("context changed") ? "context_changed" : "refused";
}

function resultCode(payload: Record<string, unknown>): unknown {
	return (record(payload["error"]) ?? payload)["code"];
}

interface FreshRead {
	readonly state: AppState;
	readonly recall: KnowledgeRecall | undefined;
}

/** How long one goal's planning read may answer the next goal on that app, while nothing was sent in between. */
const PLAN_READ_REUSE_MILLISECONDS = 300;

/** Whether every check holds on a read {@link assessChecks} accepted, compared as verify_state compares them. */
function checksHold(state: AppState, checks: readonly GoalCheck[]): boolean {
	return checks.every((check) => {
		const element = matchElements(state.elements, queryOf(check.target))[0]?.element;
		if (check.exists === false) return element === undefined;
		return (
			element !== undefined &&
			(check.value === undefined || element.value === check.value) &&
			(check.label === undefined || element.label === check.label)
		);
	});
}

/** How many entries verify_state reports for these checks: a value and a label asked of one control are two. */
function checkCount(checks: readonly GoalCheck[]): number {
	return checks.reduce(
		(count, check) => count + Math.max(1, Number(check.value !== undefined) + Number(check.label !== undefined)),
		0,
	);
}

/**
 * Whether a route that ran left the window as it was, so the next route starts from the state it was planned on. Only
 * value writes can be judged this way: a press may have worked where the window does not show it (a message sent), and
 * another route after it could do the same thing twice.
 */
export function leftNoTrace(steps: readonly GoalStep[], before: AppState, after: AppState): boolean {
	const facts = (state: AppState): string =>
		JSON.stringify(
			state.elements.map(({ role, label, value, selected, actions, valueSettable, frame }) => [
				role,
				label,
				value,
				selected === true,
				actions,
				valueSettable,
				frame,
			]),
		);
	return (
		steps.every((step) => step.type === "set_value" || step.type === "wait_for") &&
		before.windowId === after.windowId &&
		facts(before) === facts(after)
	);
}

/**
 * Whether two steps may be one input: the same action with the same text on the same name, so one that was already sent
 * is never sent again by another route. The role is left out, since a route that names it and one that does not reach the
 * same control, and a step without a label may be on the control the other one names.
 */
function mayRepeat(left: ActionStep, right: ActionStep): boolean {
	const detail = (step: ActionStep): string =>
		step.type === "set_value" ? step.value : step.type === "click" ? "" : step.action;
	return (
		left.type === right.type &&
		detail(left) === detail(right) &&
		(left.target.label === undefined ||
			right.target.label === undefined ||
			normalizeText(left.target.label) === normalizeText(right.target.label))
	);
}

function actionsOf(steps: readonly GoalStep[]): ActionStep[] {
	return steps.filter((step) => step.type !== "wait_for");
}

/**
 * Plans and, with execute, runs the goals: each goal is read fresh through the guarded verify on its target's newest
 * token, skipped when met, given the best live caller route, run through run_steps with its expect and every
 * ordinary guard, and verified on the read after it before a dependent may start. The scheduler orders dependencies and keeps goals on
 * one process or one named resource apart; nothing here sends input except run_steps.
 */
export async function runGoals(plan: GoalPlan, deps: GoalRunDeps): Promise<GoalsReport> {
	const tokens = new Map<string, string>(plan.targets.map((entry) => [entry.app, entry.token]));
	const reports = new Map<string, GoalReport>();
	const byId = new Map(plan.goals.map((goal) => [goal.id, goal]));
	const planned = new Map<string, { readonly read: FreshRead; readonly at: number }>();
	/** Batches started or ended, and those running, on any app: apps can show the same data, so a write to one ends all reads. */
	let batches = 0;
	let running = 0;
	const writes = new Set(
		plan.goals
			.filter((goal) => goal.routes.some((route) => route.steps.some((step) => step.type === "set_value")))
			.map((goal) => goal.target),
	);
	const takeToken = (app: string): string | undefined => {
		const token = tokens.get(app);
		tokens.delete(app);
		return token;
	};
	const keepToken = (app: string, payload: Record<string, unknown>): void => {
		const next = payload["observation_token"];
		if (typeof next === "string" && next.length > 0) tokens.set(app, next);
	};

	/**
	 * One guarded read of the goal's checks on the target's newest token; the token it issues replaces the old. Goals
	 * planned one after another on an app, with nothing sent to any app in between, share one planning read. Input never
	 * relies on it: run_steps resolves each control on a read of its own.
	 */
	const freshCheck = async (
		goal: GoalSpec,
		phase: "plan" | "confirm",
	): Promise<
		| { readonly read: FreshRead; readonly verified: boolean; readonly count: number }
		| { readonly blocked: string; readonly error?: { readonly code?: string; readonly message: string } }
	> => {
		const recent = planned.get(goal.target);
		planned.delete(goal.target);
		if (
			phase === "plan" &&
			recent !== undefined &&
			tokens.has(goal.target) &&
			Date.now() - recent.at <= PLAN_READ_REUSE_MILLISECONDS
		) {
			planned.set(goal.target, recent);
			deps.session.taintExpect(verifyRequest(goal, 0));
			const { read } = recent;
			return { read, verified: checksHold(read.state, goal.checks), count: checkCount(goal.checks) };
		}
		const token = takeToken(goal.target);
		if (token === undefined) {
			return { blocked: "no_current_token" };
		}
		const batchesBefore = batches;
		let read: FreshRead | undefined;
		let result: ToolResult;
		try {
			const request = {
				...verifyRequest(goal, 0),
				probeValueSettable: phase === "plan" && writes.has(goal.target),
			};
			result = await deps.session.verify(token, goal.target, request, (state, recall) => {
				read = { state, recall };
			});
		} catch (error: unknown) {
			const reason = refusalReason(error);
			return { blocked: reason, error: goalError(codeOf(error), reason) };
		}
		const payload = payloadOf(result);
		keepToken(goal.target, payload);
		if (result.isError === true) {
			return { blocked: "verify_refused", error: goalError(resultCode(payload), "verify_refused") };
		}
		if (read === undefined) {
			return { blocked: "no_fresh_evidence" };
		}
		if (phase === "plan" && running === 0 && batches === batchesBefore) {
			planned.set(goal.target, { read, at: Date.now() });
		}
		const checks = Array.isArray(payload["checks"]) ? payload["checks"].length : 0;
		return { read, verified: payload["verified"] === true, count: checks };
	};

	/**
	 * One pass over a goal: its checks on a fresh read, then its best route. `ran` is told a route whose checks failed,
	 * and `mayFollow` judges, on the very read a next pass plans with, whether that pass may send anything.
	 */
	const attempt = async (
		goal: GoalSpec,
		signal: AbortSignal | undefined,
		ran: (steps: readonly GoalStep[], before: AppState) => void,
		mayFollow: (now: AppState) => boolean,
	): Promise<GoalReport> => {
		if (isAborted(signal)) return { id: goal.id, status: "cancelled" };
		const before = await freshCheck(goal, "plan");
		if ("blocked" in before) {
			return {
				id: goal.id,
				status: "blocked",
				reason: before.blocked,
				...(before.error ? { error: before.error } : {}),
			};
		}
		if (!mayFollow(before.read.state)) return { id: goal.id, status: "blocked", reason: "context_changed" };
		const assessed = assessChecks(before.read.state, before.read.recall, goal.checks);
		if (!assessed.ok) {
			return { id: goal.id, status: "blocked", reason: assessed.reason };
		}
		if (goal.checks.some((check) => isUnseenField(check, before.read.state))) {
			return { id: goal.id, status: "blocked", reason: "target_not_live" };
		}
		const checks = { verified: before.verified, count: before.count };
		if (before.verified) {
			return { id: goal.id, status: "satisfied", checks };
		}
		const siblings = plan.goals
			.filter((other) => other.id !== goal.id && other.target === goal.target)
			.flatMap((other) => other.checks);
		const { routes, choice } = assessRoutes(goal, before.read.state, before.read.recall, siblings);
		const rejected = routes
			.filter((route) => route.id !== choice.selected)
			.map((route) => ({
				id: route.id,
				reasons: [
					...new Set([
						...route.reasons,
						...(choice.rejected.find((entry) => entry.id === route.id)?.reasons ?? ["ranked_lower"]),
					]),
				],
			}));
		const selected = routes.find((route) => route.id === choice.selected);
		if (selected === undefined) {
			return { id: goal.id, status: "blocked", reason: "no_live_route", checks, rejected };
		}
		const ranked = choice.ranked.find((entry) => entry.id === selected.id);
		const shown = {
			route: selected.id,
			why: [...new Set([...(ranked?.reasons ?? []), ...selected.reasons])],
			impact: {
				actions: selected.candidate.actionCount,
				scope: selected.candidate.sideEffectScope,
				...(selected.risk.length === 0 ? {} : { risk: selected.risk }),
			},
			...(rejected.length === 0 ? {} : { rejected }),
		};
		if (!plan.execute) {
			return { id: goal.id, status: "planned", checks, ...shown };
		}
		if (isAborted(signal)) {
			return { id: goal.id, status: "cancelled", checks, ...shown };
		}
		const token = takeToken(goal.target);
		if (token === undefined) {
			return { id: goal.id, status: "blocked", reason: "no_current_token", ...shown };
		}
		const route = goal.routes.find((entry) => entry.id === selected.id);
		const goalSteps = route?.steps ?? [];
		planned.clear();
		batches += 1;
		running += 1;
		let inputs = 0;
		const onProgress = (completed: number): void => {
			if (goalSteps[completed - 1]?.type !== "wait_for") inputs += 1;
		};
		let refusedAtDispatch: string | undefined;
		let outcome: FreshRead | undefined;
		const onOutcome: FreshStateCallback = (state, recall) => {
			outcome = { state, recall };
		};
		const expected = verifyRequest(goal, goal.timeoutMs ?? 0);
		let metSecure = false;
		const undecidable = (state: AppState): boolean => {
			metSecure ||= expected.undecidable?.(state) === true;
			return metSecure;
		};
		const admit = goalStepAdmission(goalSteps, (refused) => {
			refusedAtDispatch = refused;
		});
		let result: ToolResult;
		try {
			result = await deps.session.runSteps(
				token,
				goal.target,
				goalSteps.map(toRunStep),
				{ ...expected, undecidable },
				deps.driver,
				{},
				{ admit, onOutcome, onProgress, ...(signal === undefined ? {} : { signal }) },
			);
		} catch (error: unknown) {
			return {
				id: goal.id,
				status: "failed",
				reason: "run_failed",
				sent: inputs,
				error:
					refusedAtDispatch === undefined
						? goalError(codeOf(error), "run_failed")
						: goalError(refusedAtDispatch, "admission"),
				...shown,
			};
		} finally {
			batches += 1;
			running -= 1;
		}
		const payload = payloadOf(result);
		keepToken(goal.target, payload);
		const report = record(payload["runSteps"]);
		const stepReports = Array.isArray(report?.["steps"]) ? report["steps"].map(record) : [];
		const reported = stepReports.filter(
			(step) =>
				step?.["input_dispatched"] !== false && step?.["status"] !== "skipped" && step?.["status"] !== "satisfied",
		).length;
		const sent = Math.max(reported, inputs);
		if (result.isError === true || report === undefined) {
			return {
				id: goal.id,
				status: "failed",
				reason: "run_refused",
				sent,
				error: goalError(resultCode(payload), "run_refused"),
				...shown,
			};
		}
		const complete = report["stoppedEarly"] !== true && report["completed"] === report["requested"];
		if (!complete) {
			return {
				id: goal.id,
				status: isAborted(signal) ? "cancelled" : "failed",
				reason: "partial_run",
				sent,
				...(refusedAtDispatch === undefined ? {} : { error: goalError(refusedAtDispatch, "admission") }),
				...shown,
			};
		}
		if (metSecure) {
			return {
				id: goal.id,
				status: "unverified",
				reason: "secure_check",
				sent,
				checks: { verified: false, count: checkCount(goal.checks) },
				...shown,
			};
		}
		const verification = record(payload["verification"]);
		if (verification?.["verified"] !== true) {
			ran(goalSteps, before.read.state);
			return {
				id: goal.id,
				status: "unverified",
				reason: "outcome_not_met",
				sent,
				checks: {
					verified: false,
					count: Array.isArray(verification?.["checks"]) ? verification["checks"].length : 0,
				},
				...shown,
			};
		}
		const after =
			outcome === undefined
				? await freshCheck(goal, "confirm")
				: { read: outcome, verified: true, count: checkCount(goal.checks) };
		if ("blocked" in after) {
			return {
				id: goal.id,
				status: "unverified",
				reason: after.blocked,
				sent,
				...(after.error ? { error: after.error } : {}),
				...shown,
			};
		}
		const recheck = assessChecks(after.read.state, after.read.recall, goal.checks);
		const confirmed = after.verified && recheck.ok;
		return {
			id: goal.id,
			status: confirmed ? "verified" : "unverified",
			...(confirmed ? {} : { reason: recheck.ok ? "outcome_not_met" : recheck.reason }),
			sent,
			checks: { verified: confirmed, count: after.count },
			...shown,
		};
	};

	/**
	 * Runs a goal and, when the plan allows a fallback, its next listed route after one that a fresh read shows changed
	 * nothing. A route holding an input already sent is dropped. When no later route sends anything, the report stays the
	 * one of the route that did, so `blocked` keeps meaning that nothing went out.
	 */
	const runOne = async (goal: GoalSpec, signal: AbortSignal | undefined): Promise<GoalReport> => {
		const tried: string[] = [];
		const sentInputs: ActionStep[] = [];
		let routes = goal.routes;
		let last: GoalReport | undefined;
		let mayFollow = (_now: AppState): boolean => true;
		for (;;) {
			const trace: { ran?: { readonly steps: readonly GoalStep[]; readonly before: AppState } } = {};
			const report = await attempt(
				{ ...goal, routes },
				signal,
				(steps, before) => {
					trace.ran = { steps, before };
				},
				mayFollow,
			);
			if (last !== undefined && (report.sent ?? 0) === 0) return last;
			const shown: GoalReport =
				last === undefined ? report : { ...report, sent: (last.sent ?? 0) + (report.sent ?? 0), tried: [...tried] };
			const { ran } = trace;
			if (plan.fallback !== true || ran === undefined || report.route === undefined || isAborted(signal))
				return shown;
			sentInputs.push(...actionsOf(ran.steps));
			routes = routes.filter(
				(route) => !actionsOf(route.steps).some((step) => sentInputs.some((input) => mayRepeat(input, step))),
			);
			if (routes.length === 0) return shown;
			mayFollow = (now) => leftNoTrace(ran.steps, ran.before, now);
			tried.push(report.route);
			last = shown;
		}
	};

	const nodes: GoalNode[] = plan.goals.map((goal) => ({
		id: goal.id,
		pid: plan.pids.get(goal.target) ?? 0,
		dependsOn: goal.dependsOn,
		resources: goal.resources,
	}));
	const outcomes = await scheduleGoals(
		nodes,
		async (node, signal): Promise<GoalRunResult> => {
			const goal = byId.get(node.id);
			if (goal === undefined) return { success: false };
			const report = await deps.inCursorLane(node.pid, () => runOne(goal, signal));
			reports.set(goal.id, report);
			return {
				status:
					report.status === "satisfied"
						? "already_satisfied"
						: report.status === "verified"
							? "verified"
							: report.status,
			};
		},
		{ concurrency: plan.concurrency, ...(deps.signal === undefined ? {} : { signal: deps.signal }) },
	);

	const waitsOnPlanOnly = previewPendingIds(outcomes, reports, plan.execute);
	const goals = outcomes.map((outcome): GoalReport => {
		const known = reports.get(outcome.id);
		if (known !== undefined) return known;
		if (outcome.state === "cancelled") return { id: outcome.id, status: "cancelled" };
		if (outcome.state === "blocked") {
			return waitsOnPlanOnly.has(outcome.id)
				? { id: outcome.id, status: "pending", after: outcome.blockedBy }
				: { id: outcome.id, status: "blocked", reason: "dependency_not_succeeded", after: outcome.blockedBy };
		}
		if (outcome.state === "failed") {
			return {
				id: outcome.id,
				status: "failed",
				reason: "run_failed",
				...(outcome.error === undefined ? {} : { error: goalError(undefined, "run_failed") }),
			};
		}
		return { id: outcome.id, status: "failed", reason: "no_report" };
	});
	const live = Object.fromEntries([...tokens.entries()].filter(([app]) => plan.pids.has(app)));
	const stale = plan.targets.map((entry) => entry.app).filter((app) => !tokens.has(app));
	return {
		mode: plan.execute ? "execute" : "preview",
		goals,
		tokens: live,
		...(stale.length === 0 ? {} : { stale }),
	};
}

/**
 * In a preview, the goals the scheduler held back only because what they depend on is planned (or itself pending),
 * never because a dependency was blocked or failed: those stay blocked.
 */
function previewPendingIds(
	outcomes: readonly GoalOutcome[],
	reports: ReadonlyMap<string, GoalReport>,
	execute: boolean,
): ReadonlySet<string> {
	const pending = new Set<string>();
	if (execute) return pending;
	let grew = true;
	while (grew) {
		grew = false;
		for (const outcome of outcomes) {
			if (outcome.state !== "blocked" || pending.has(outcome.id)) continue;
			const onPlanOnly = outcome.blockedBy.every((id) => pending.has(id) || reports.get(id)?.status === "planned");
			if (onPlanOnly) {
				pending.add(outcome.id);
				grew = true;
			}
		}
	}
	return pending;
}

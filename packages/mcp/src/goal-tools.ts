import { randomUUID } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import {
	type GuardedComputerInterface,
	parseControlName,
	resolveAppPid,
	systemUiTargetOf,
	withCursorIdentity,
} from "@opencua/core";
import { z } from "zod/v4";
import { shortRole } from "./action-map.js";
import { type GoalPlan, type GoalSpec, type GoalStep, runGoals } from "./goal-execution.js";
import { DEFAULT_CONCURRENCY, GoalGraphError, MAX_CONCURRENCY, validateGoalGraph } from "./goal-scheduler.js";
import type { GuardedSession } from "./guarded-session.js";
import { screenTargetOf } from "./screen-session.js";
import { createRunStepDriver } from "./step-actions.js";
import type { ToolResult } from "./tool-result.js";
import { type RunStep, parseRunSteps } from "./tool-schemas.js";

const MAX_TARGETS = 6;
const MAX_GOALS = 20;
const MAX_ROUTES = 4;
const MAX_ROUTE_STEPS = 20;
const MAX_CHECKS = 10;
const MAX_RESOURCES = 8;
const MAX_OUTCOME_WAIT_MS = 10_000;

/** Goal and route ids: short, printable, and never a prototype name on a plain object. */
const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,63}$/;
/** Caller-named exclusive resources ("clipboard", "doc:report"). */
const RESOURCE = /^[a-z][a-z0-9_.:-]{0,31}$/;
/** A secondary action is an accessibility action name; AXPress is a click and is named as one. */
const SECONDARY_ACTION = /^AX[A-Za-z]{2,40}$/;

/**
 * The published shape: field names and bounds only. Every goal, check, route and step is checked strictly by
 * {@link parseGoalsInput} before any token is spent, so the list a model carries each turn does not repeat the
 * step schema run_steps already publishes.
 */
export const runGoalsSchema = z.strictObject({
	targets: z.array(z.strictObject({ app: z.string(), observation_token: z.string() }).partial()),
	goals: z.array(
		z
			.strictObject({
				id: z.string(),
				target: z.string(),
				depends_on: z.array(z.string()),
				resources: z.array(z.string()),
				expect: z.unknown().describe("{checks, timeout_ms?}"),
				routes: z.array(z.strictObject({ id: z.string(), steps: z.array(z.unknown()) }).partial()),
			})
			.partial(),
	),
	execute: z.boolean().optional(),
	fallback: z.boolean().optional(),
	max_parallel: z.number().optional(),
});

const maxParallelSchema = z.number().int().min(1).max(MAX_CONCURRENCY).optional();

const goalTargetSchema = z.strictObject({ app: z.string().trim().min(1), observation_token: z.string().min(1) });

const goalRouteSchema = z.strictObject({
	id: z.string().regex(ID, "use 1-64 letters, digits, _ . : -"),
	steps: z.array(z.unknown()).min(1).max(MAX_ROUTE_STEPS),
});

const goalEntrySchema = z.strictObject({
	id: z.string().regex(ID, "use 1-64 letters, digits, _ . : -"),
	target: z.string().trim().min(1),
	depends_on: z.array(z.string()).max(MAX_GOALS).optional(),
	resources: z.array(z.string().regex(RESOURCE, "lowercase a-z0-9_.:- (max 32)")).max(MAX_RESOURCES).optional(),
	expect: z.unknown(),
	routes: z.array(goalRouteSchema).min(1).max(MAX_ROUTES),
});

export type RunGoalsInput = z.infer<typeof runGoalsSchema>;

/** A control named exactly: its whole label, and its role when the label alone could name two. */
const namedTargetSchema = z.strictObject({
	label: z.string().trim().min(1).max(200),
	role: z.string().trim().min(1).max(64).optional(),
});

/** The text field roles a target may name without a label: the value a field takes says what it is, a button's does not. */
const FIELD_ROLES: ReadonlySet<string> = new Set(["textfield", "textarea", "combobox", "searchfield"]);

/** A control named exactly, or the window's only text field of a role, for the fields apps leave without a label. */
const fieldTargetSchema = namedTargetSchema
	.partial({ label: true })
	.refine((target) => target.label !== undefined || FIELD_ROLES.has(shortRole(target.role ?? "")), {
		message: `without a label, role must be one of ${[...FIELD_ROLES].join(", ")}`,
	});

const goalCheckSchema = z
	.strictObject({
		target: fieldTargetSchema,
		exists: z.boolean().optional(),
		value: z.string().max(10_000).optional(),
		label: z.string().max(200).optional(),
	})
	.refine((check) => !(check.exists === false && (check.value !== undefined || check.label !== undefined)), {
		message: "a check with exists=false cannot also expect a value or label",
	});

const goalExpectSchema = z.strictObject({
	checks: z.array(goalCheckSchema).min(1).max(MAX_CHECKS),
	timeout_ms: z.number().int().positive().max(MAX_OUTCOME_WAIT_MS).optional(),
});

function invalid(message: string): McpError {
	return new McpError(
		ErrorCode.InvalidParams,
		`Input validation error: Invalid arguments for tool run_goals: ${message}`,
	);
}

function zodIssues(error: z.ZodError): string {
	return error.issues
		.map((issue) => `${issue.path.length === 0 ? "" : `${issue.path.join(".")}: `}${issue.message}`)
		.join("; ");
}

function strictly<T>(schema: z.ZodType<T>, value: unknown, where: string): T {
	const parsed = schema.safeParse(value);
	if (!parsed.success) {
		throw invalid(`${where}: ${zodIssues(parsed.error)}`);
	}
	return parsed.data;
}

/** Fields each allowed step type may carry; anything else (coordinates, ids, modifiers, find) is refused by name. */
const STEP_FIELDS: Readonly<Record<GoalStep["type"], ReadonlySet<string>>> = {
	set_value: new Set(["type", "target", "control", "value"]),
	click: new Set(["type", "target", "control"]),
	perform_secondary_action: new Set(["type", "target", "control", "action"]),
	wait_for: new Set(["type", "target", "gone", "timeout_ms"]),
};

function isGoalStepType(type: string): type is GoalStep["type"] {
	return Object.hasOwn(STEP_FIELDS, type);
}

/**
 * One route step, strictly: the shared run_steps parser first, then the narrower goal rules. A step names its control
 * by exact label (target {label, role?}) or a known control name, and set_value also by the role of the window's only
 * such text field (target {role}), never by an element id, a point or a substring, so
 * every step can be re-resolved against each fresh read; no typing, keys, clipboard, menus, scripts or URLs.
 */
function parseGoalStep(step: RunStep, where: string): GoalStep {
	const type = step.type;
	if (!isGoalStepType(type)) {
		throw invalid(
			`${where} (${type}): run_goals routes take set_value, click, perform_secondary_action and wait_for steps only`,
		);
	}
	const allowed = STEP_FIELDS[type];
	const extra = Object.entries(step)
		.filter(([key, value]) => value !== undefined && !allowed.has(key))
		.map(([key]) => key);
	if (extra.length > 0) {
		throw invalid(
			`${where} (${type}): ${extra.join(", ")} not allowed; name the control by target {label, role?} or control`,
		);
	}
	const target =
		"target" in step && step.target !== undefined
			? strictly(type === "set_value" ? fieldTargetSchema : namedTargetSchema, step.target, `${where}.target`)
			: undefined;
	const control = "control" in step ? step.control : undefined;
	if (type === "wait_for") {
		if (target === undefined) {
			throw invalid(`${where} (wait_for): needs target {label, role?}; window titles are not goal evidence`);
		}
		return {
			type,
			target,
			...(step.type === "wait_for" && step.gone !== undefined ? { gone: step.gone } : {}),
			...(step.type === "wait_for" && step.timeout_ms !== undefined ? { timeout_ms: step.timeout_ms } : {}),
		};
	}
	if ((target === undefined) === (control === undefined)) {
		throw invalid(`${where} (${type}): name the control by exactly one of target {label, role?} or control`);
	}
	const named = target ?? strictly(namedTargetSchema, parseControlName(control ?? ""), `${where}.control`);
	if (step.type === "set_value") {
		return { type: "set_value", target: named, value: step.value, ...(control === undefined ? {} : { control }) };
	}
	if (step.type === "perform_secondary_action") {
		if (!SECONDARY_ACTION.test(step.action) || step.action === "AXPress") {
			throw invalid(`${where} (perform_secondary_action): action must be an AX action name other than AXPress`);
		}
		return {
			type: "perform_secondary_action",
			target: named,
			action: step.action,
			...(control === undefined ? {} : { control }),
		};
	}
	return { type: "click", target: named, ...(control === undefined ? {} : { control }) };
}

function uniqueOrThrow(values: readonly string[], where: string): void {
	const seen = new Set<string>();
	for (const value of values) {
		if (seen.has(value)) {
			throw invalid(`${where}: ${JSON.stringify(value)} is listed twice`);
		}
		seen.add(value);
	}
}

/**
 * The whole request checked before anything is read or sent: ids, references, resources, checks and every step of
 * every route, so a malformed later route refuses the call instead of failing after earlier goals acted.
 */
export function parseGoalsInput(input: RunGoalsInput): Omit<GoalPlan, "pids"> {
	if (input.targets.length === 0 || input.targets.length > MAX_TARGETS) {
		throw invalid(`targets: 1 to ${MAX_TARGETS}`);
	}
	if (input.goals.length === 0 || input.goals.length > MAX_GOALS) {
		throw invalid(`goals: 1 to ${MAX_GOALS}`);
	}
	const targets = input.targets.map((given, index) => strictly(goalTargetSchema, given, `targets[${index}]`));
	const apps = targets.map((target) => target.app);
	uniqueOrThrow(apps, "targets");
	for (const [index, app] of apps.entries()) {
		if (systemUiTargetOf(app) !== undefined || screenTargetOf(app) !== undefined) {
			throw invalid(`targets[${index}].app: system UI and screen targets are not goal targets`);
		}
	}
	const goals: GoalSpec[] = input.goals.map((given, goalIndex) => {
		const at = `goals[${goalIndex}]`;
		const goal = strictly(goalEntrySchema, given, at);
		if (!apps.includes(goal.target)) {
			throw invalid(`${at}.target: names no targets[].app exactly`);
		}
		const dependsOn = goal.depends_on ?? [];
		uniqueOrThrow(dependsOn, `${at}.depends_on`);
		const resources = goal.resources ?? [];
		uniqueOrThrow(resources, `${at}.resources`);
		const expect = strictly(goalExpectSchema, goal.expect, `${at}.expect`);
		uniqueOrThrow(
			goal.routes.map((route) => route.id),
			`${at}.routes`,
		);
		const routes = goal.routes.map((route, routeIndex) => {
			const where = `${at}.routes[${routeIndex}]`;
			const steps = parseRunSteps(route.steps, "run_goals", `${where}.steps`).map((step, stepIndex) =>
				parseGoalStep(step, `${where}.steps[${stepIndex}]`),
			);
			if (steps[0]?.type === "wait_for") {
				throw invalid(`${where}.steps[0]: a route starts with an action on a live control, not a wait`);
			}
			const opens = steps.findIndex((step) => step.type === "click" || step.type === "perform_secondary_action");
			if (opens >= 0 && steps.slice(opens).some((step) => step.target.label === undefined)) {
				throw invalid(
					`${where}: after a click or secondary action, name a field by label; the window may show another by then`,
				);
			}
			return { id: route.id, steps };
		});
		return {
			id: goal.id,
			target: goal.target,
			dependsOn,
			resources,
			checks: expect.checks.map((check) => ({
				target: check.target,
				...(check.exists === undefined ? {} : { exists: check.exists }),
				...(check.value === undefined ? {} : { value: check.value }),
				...(check.label === undefined ? {} : { label: check.label }),
			})),
			...(expect.timeout_ms === undefined ? {} : { timeoutMs: expect.timeout_ms }),
			routes,
		};
	});
	const concurrency = strictly(maxParallelSchema, input.max_parallel, "max_parallel") ?? DEFAULT_CONCURRENCY;
	const anyPid = 1;
	const issues = validateGoalGraph(
		goals.map((goal) => ({ id: goal.id, pid: anyPid, dependsOn: goal.dependsOn, resources: goal.resources })),
		concurrency,
	);
	if (issues.length > 0) {
		throw invalid(
			`goals: ${issues.map((issue) => `${issue.code}${issue.id === undefined ? "" : ` (${issue.id})`}`).join(", ")}`,
		);
	}
	return {
		targets: targets.map((target) => ({ app: target.app, token: target.observation_token })),
		goals,
		execute: input.execute === true,
		fallback: input.fallback === true,
		concurrency,
	};
}

const RUN_GOALS_DESCRIPTION =
	"goal.target: targets[].app; checks, steps take target {label, role?} (set/check a lone text field: {role}); steps: set_value, click, perform_secondary_action, wait_for. Met goals send nothing; else the least-impact live route runs under run_steps guards, verified; dependents wait. Preview unless execute=true. fallback=true: if a write changed nothing, tries next. Returns tokens.";

/** run_goals: opt-in, verified goal execution over the guarded batch. Registered for standard and full. */
export function registerGoalTools(
	server: McpServer,
	session: GuardedSession,
	computer: GuardedComputerInterface,
): void {
	const cursors = new Map<number, string>();
	const cursorFor = (pid: number): string => {
		let cursor = cursors.get(pid);
		if (cursor === undefined) {
			cursor = randomUUID();
			cursors.set(pid, cursor);
			if (cursors.size > 64) {
				const oldest = cursors.keys().next().value;
				if (oldest !== undefined) cursors.delete(oldest);
			}
		}
		return cursor;
	};

	server.registerTool(
		"run_goals",
		{
			description: RUN_GOALS_DESCRIPTION,
			inputSchema: runGoalsSchema,
			annotations: { readOnlyHint: false, destructiveHint: true },
		},
		async (input, extra): Promise<ToolResult> => {
			const plan = parseGoalsInput(input);
			const pids = await resolveTargetPids(computer, plan.targets);
			const concurrency = computer.delivery === "background" ? plan.concurrency : 1;
			try {
				const report = await runGoals(
					{ ...plan, pids, concurrency },
					{
						session,
						driver: createRunStepDriver(computer),
						inCursorLane: (pid, run) => withCursorIdentity(cursorFor(pid), run),
						...(extra.signal === undefined ? {} : { signal: extra.signal }),
					},
				);
				return { content: [{ type: "text", text: JSON.stringify(report) }] };
			} catch (error: unknown) {
				if (error instanceof GoalGraphError) {
					throw invalid(`goals: ${error.issues.map((issue) => issue.code).join(", ")}`);
				}
				if (error instanceof McpError) {
					throw error;
				}
				throw new McpError(
					ErrorCode.InternalError,
					"run_goals stopped with an internal error; observe each target again before trying again",
				);
			}
		},
	);
}

/** Each target's process, looked up once; two targets naming one process (an alias) refuse the call. */
async function resolveTargetPids(
	computer: GuardedComputerInterface,
	targets: GoalPlan["targets"],
): Promise<ReadonlyMap<string, number>> {
	const enumerate = async () => computer.listAppIdentities?.() ?? computer.listApps();
	let snapshot: ReturnType<typeof enumerate> | undefined;
	const identities = {
		listApps() {
			snapshot ??= enumerate();
			return snapshot;
		},
	};
	const pids = new Map<string, number>();
	for (const target of targets) {
		let pid: number;
		try {
			pid = await resolveAppPid(identities, target.app);
		} catch (error: unknown) {
			throw invalid(`targets: ${error instanceof Error ? error.message : String(error)}; nothing was sent`);
		}
		if ([...pids.values()].includes(pid)) {
			throw invalid("targets: two targets name the same app process; give each app once");
		}
		pids.set(target.app, pid);
	}
	return pids;
}

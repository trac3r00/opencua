/**
 * Bounded scheduler and evidence-based route selector for the MCP goal runner.
 *
 * Pure TypeScript: no I/O, no model call, no timers. The caller turns the user's goal into explicit goals with
 * accepted outcomes, resolves each target app to a numeric pid, derives the mandatory resources (clipboard, ...) and
 * supplies the `run` callback that performs guarded execution. Nothing here infers authorization.
 */

export const MAX_GOALS = 20;
export const MIN_CONCURRENCY = 1;
export const MAX_CONCURRENCY = 6;
export const DEFAULT_CONCURRENCY = 3;

/** One goal to run. `dependsOn` lists ids that must succeed first; `resources` are exclusive for the run's span. */
export interface GoalNode {
	readonly id: string;
	/** Resolved target process id. Goals with the same pid never overlap. */
	readonly pid: number;
	readonly dependsOn: readonly string[];
	/** Exclusive resource names (for example "clipboard"). Goals sharing a name never overlap. */
	readonly resources: readonly string[];
}

/** Statuses that count as success. Any other status, or `success: false`, is a failure. */
export type GoalSuccessStatus = "verified" | "already_satisfied";

export interface GoalRunResult {
	readonly success?: boolean;
	/** Typed status. "verified" and "already_satisfied" count as success; every other string is a failure. */
	readonly status?: string;
}

export type GoalRun = (node: GoalNode, signal: AbortSignal | undefined) => Promise<GoalRunResult> | GoalRunResult;

export interface ScheduleOptions {
	/** Integer 1..6, default 3. */
	readonly concurrency?: number;
	readonly signal?: AbortSignal;
}

export type GoalBlockedReason = "dependency_not_succeeded" | "cancelled";

/**
 * - succeeded: callback ran and reported success.
 * - failed: callback ran and reported failure, or threw / rejected.
 * - blocked: never started because a dependency did not succeed (`blockedBy` lists those direct dependencies).
 * - cancelled: never started because the signal aborted first.
 */
export type GoalOutcome =
	| { readonly id: string; readonly state: "succeeded"; readonly result: GoalRunResult }
	| { readonly id: string; readonly state: "failed"; readonly result?: GoalRunResult; readonly error?: string }
	| {
			readonly id: string;
			readonly state: "blocked";
			readonly reason: "dependency_not_succeeded";
			readonly blockedBy: readonly string[];
	  }
	| { readonly id: string; readonly state: "cancelled"; readonly reason: "cancelled" };

export type GoalGraphIssueCode =
	| "too_many_goals"
	| "invalid_concurrency"
	| "empty_id"
	| "duplicate_id"
	| "invalid_pid"
	| "invalid_resource"
	| "unknown_dependency"
	| "self_dependency"
	| "cycle";

export interface GoalGraphIssue {
	readonly code: GoalGraphIssueCode;
	/** Goal id when the issue belongs to one goal. */
	readonly id?: string;
	readonly detail?: string;
}

/** Thrown before any callback runs when the graph or the limits are invalid. */
export class GoalGraphError extends Error {
	readonly issues: readonly GoalGraphIssue[];
	constructor(issues: readonly GoalGraphIssue[]) {
		super(`invalid goal graph: ${issues.map((i) => i.code).join(", ")}`);
		this.name = "GoalGraphError";
		this.issues = issues;
	}
}

const SUCCESS_STATUSES: ReadonlySet<string> = new Set<GoalSuccessStatus>(["verified", "already_satisfied"]);

export function isGoalSuccess(result: GoalRunResult | undefined): boolean {
	if (!result) return false;
	if (result.success === false) return false;
	if (result.status !== undefined) return SUCCESS_STATUSES.has(result.status);
	return result.success === true;
}

export function validateGoalGraph(nodes: readonly GoalNode[], concurrency: number): GoalGraphIssue[] {
	const issues: GoalGraphIssue[] = [];
	if (!Number.isInteger(concurrency) || concurrency < MIN_CONCURRENCY || concurrency > MAX_CONCURRENCY) {
		issues.push({ code: "invalid_concurrency" });
	}
	if (nodes.length > MAX_GOALS) issues.push({ code: "too_many_goals" });
	const ids = new Set<string>();
	for (const node of nodes) {
		if (typeof node.id !== "string" || node.id === "") {
			issues.push({ code: "empty_id" });
			continue;
		}
		if (ids.has(node.id)) issues.push({ code: "duplicate_id", id: node.id });
		ids.add(node.id);
	}
	for (const node of nodes) {
		if (!Number.isInteger(node.pid) || node.pid <= 0) issues.push({ code: "invalid_pid", id: node.id });
		for (const resource of node.resources) {
			if (typeof resource !== "string" || resource === "") issues.push({ code: "invalid_resource", id: node.id });
		}
		for (const dep of node.dependsOn) {
			if (dep === node.id) issues.push({ code: "self_dependency", id: node.id });
			else if (!ids.has(dep)) issues.push({ code: "unknown_dependency", id: node.id, detail: dep });
		}
	}
	if (issues.length === 0 && hasCycle(nodes)) issues.push({ code: "cycle" });
	return issues;
}

function hasCycle(nodes: readonly GoalNode[]): boolean {
	const indegree = new Map<string, number>();
	const children = new Map<string, string[]>();
	for (const node of nodes) {
		const deps = new Set(node.dependsOn);
		indegree.set(node.id, deps.size);
		for (const dep of deps) children.set(dep, [...(children.get(dep) ?? []), node.id]);
	}
	const queue = nodes.filter((n) => indegree.get(n.id) === 0).map((n) => n.id);
	let visited = 0;
	for (let head = 0; head < queue.length; head++) {
		visited++;
		for (const child of children.get(queue[head] as string) ?? []) {
			const left = (indegree.get(child) ?? 0) - 1;
			indegree.set(child, left);
			if (left === 0) queue.push(child);
		}
	}
	return visited !== nodes.length;
}

type NodeState = "pending" | "running" | "succeeded" | "failed" | "blocked" | "cancelled";

/**
 * Runs goals with a dynamic ready queue. A goal starts as soon as its dependencies succeeded, a slot is free, and no
 * running goal shares its pid or any resource; among startable goals input order wins. A failed goal blocks only its
 * descendants. After the signal aborts nothing new starts, goals already started are awaited (never interrupted by
 * the scheduler), and every unstarted goal is reported `cancelled`. No retries. Results keep the input order.
 * Throws GoalGraphError before any callback when the input is invalid; never rejects because a callback did.
 */
export async function scheduleGoals(
	nodes: readonly GoalNode[],
	run: GoalRun,
	options: ScheduleOptions = {},
): Promise<GoalOutcome[]> {
	const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
	const issues = validateGoalGraph(nodes, concurrency);
	if (issues.length > 0) throw new GoalGraphError(issues);

	const signal = options.signal;
	const index = new Map(nodes.map((n, i) => [n.id, i] as const));
	const state: NodeState[] = nodes.map(() => "pending");
	const outcomes: (GoalOutcome | undefined)[] = nodes.map(() => undefined);
	const busyPids = new Set<number>();
	const busyResources = new Set<string>();
	const running = new Map<number, Promise<number>>();

	const depState = (i: number): NodeState[] =>
		(nodes[i] as GoalNode).dependsOn.map((d) => state[index.get(d) as number] as NodeState);

	const propagateBlocked = (): void => {
		let changed = true;
		while (changed) {
			changed = false;
			for (let i = 0; i < nodes.length; i++) {
				if (state[i] !== "pending") continue;
				const node = nodes[i] as GoalNode;
				const blockedBy = [...new Set(node.dependsOn)].filter((d) => {
					const s = state[index.get(d) as number];
					return s === "failed" || s === "blocked" || s === "cancelled";
				});
				if (blockedBy.length === 0) continue;
				state[i] = "blocked";
				outcomes[i] = { id: node.id, state: "blocked", reason: "dependency_not_succeeded", blockedBy };
				changed = true;
			}
		}
	};

	const launch = (i: number): void => {
		const node = nodes[i] as GoalNode;
		state[i] = "running";
		busyPids.add(node.pid);
		for (const r of node.resources) busyResources.add(r);
		const task = (async (): Promise<number> => {
			try {
				const result = await run(node, signal);
				if (isGoalSuccess(result)) {
					state[i] = "succeeded";
					outcomes[i] = { id: node.id, state: "succeeded", result };
				} else {
					state[i] = "failed";
					outcomes[i] = { id: node.id, state: "failed", result };
				}
			} catch (error) {
				state[i] = "failed";
				outcomes[i] = {
					id: node.id,
					state: "failed",
					error: error instanceof Error ? error.message : String(error),
				};
			}
			return i;
		})();
		running.set(i, task);
	};

	const startReady = (): void => {
		for (let i = 0; i < nodes.length && running.size < concurrency; i++) {
			if (signal?.aborted) return;
			if (state[i] !== "pending") continue;
			if (!depState(i).every((s) => s === "succeeded")) continue;
			const node = nodes[i] as GoalNode;
			if (busyPids.has(node.pid) || node.resources.some((r) => busyResources.has(r))) continue;
			launch(i);
		}
	};

	for (;;) {
		propagateBlocked();
		startReady();
		if (running.size === 0) break;
		const finished = await Promise.race(running.values());
		running.delete(finished);
		const node = nodes[finished] as GoalNode;
		busyPids.delete(node.pid);
		for (const r of node.resources) busyResources.delete(r);
	}

	for (let i = 0; i < nodes.length; i++) {
		if (state[i] === "pending") {
			state[i] = "cancelled";
			outcomes[i] = { id: (nodes[i] as GoalNode).id, state: "cancelled", reason: "cancelled" };
		}
	}
	return outcomes.map((o, i) => o ?? { id: (nodes[i] as GoalNode).id, state: "cancelled", reason: "cancelled" });
}

/** Widest effect a route can have beyond the goal's target, least to most collateral. */
export type SideEffectScope = "none" | "window" | "app" | "cross_app" | "system";

const SCOPE_RANK: Readonly<Record<SideEffectScope, number>> = { none: 0, window: 1, app: 2, cross_app: 3, system: 4 };

/** Historical outcomes of this route. Only used when reliable: runs >= MIN_RELIABLE_RUNS and counts consistent. */
export interface RouteEvidence {
	readonly runs: number;
	readonly successes: number;
	/** Of the successes, how many were confirmed by a verification read-back. */
	readonly verifiedSuccesses?: number;
	/** Median cost in milliseconds, optional. */
	readonly medianCostMs?: number;
}

/** Facts about one candidate route. The caller has already authorized every candidate; this only ranks them. */
export interface RouteCandidate {
	/** Unique within the call. */
	readonly id: string;
	/** "available" now; "unavailable" or "unknown" are never selected. */
	readonly availability: "available" | "unavailable" | "unknown";
	/** False when a prerequisite (observation, permission already granted, state) is unmet. */
	readonly prerequisitesMet: boolean;
	/** False when the target app or surface does not support this route. */
	readonly supported: boolean;
	/** Number of actions the route performs. Non-negative integer. */
	readonly actionCount: number;
	/** Number of conflicts with work or resources in flight. Non-negative integer. */
	readonly conflicts: number;
	readonly sideEffectScope: SideEffectScope;
	readonly evidence?: RouteEvidence;
}

export type RouteRejectReason =
	| "unavailable"
	| "availability_unknown"
	| "prerequisites_unmet"
	| "unsupported"
	| "invalid_facts"
	| "duplicate_id";

export interface RankedRoute {
	readonly id: string;
	/** 1 is best. */
	readonly rank: number;
	readonly riskTier: number;
	readonly conflicts: number;
	/** Lower is better. Only compared between routes with equal risk and conflicts. */
	readonly cost: number;
	readonly reasons: readonly string[];
}

export interface RejectedRoute {
	readonly id: string;
	readonly reasons: readonly RouteRejectReason[];
}

export interface RouteChoice {
	/** Id of the best route, or null when none is feasible. */
	readonly selected: string | null;
	readonly outcome: "selected" | "no_feasible_route";
	/** Feasible routes, best first. */
	readonly ranked: readonly RankedRoute[];
	/** Routes rejected before ranking, in input order. */
	readonly rejected: readonly RejectedRoute[];
}

export const MIN_RELIABLE_RUNS = 3;
const ACTION_WEIGHT = 2;
const COST_SECONDS_CAP = 20;
const FAILURE_PENALTY = 10;
const VERIFIED_BONUS = 4;

function nonNegInt(n: number): boolean {
	return Number.isInteger(n) && n >= 0;
}

function reliableEvidence(e: RouteEvidence | undefined): e is RouteEvidence {
	return (
		e !== undefined &&
		nonNegInt(e.runs) &&
		nonNegInt(e.successes) &&
		e.runs >= MIN_RELIABLE_RUNS &&
		e.successes <= e.runs &&
		(e.verifiedSuccesses === undefined || (nonNegInt(e.verifiedSuccesses) && e.verifiedSuccesses <= e.successes)) &&
		(e.medianCostMs === undefined || (Number.isFinite(e.medianCostMs) && e.medianCostMs >= 0))
	);
}

/**
 * Picks one route among already authorized candidates. Order: rejected routes never rank; then lower collateral risk
 * (side-effect scope, then conflicts) beats any cost advantage; then lower cost (fewer actions, reliable history,
 * verified evidence rewarded); then input order. Pure and deterministic; reasons are codes, never user data.
 */
export function chooseRoute(candidates: readonly RouteCandidate[]): RouteChoice {
	const rejected: RejectedRoute[] = [];
	const feasible: {
		candidate: RouteCandidate;
		position: number;
		riskTier: number;
		cost: number;
		reasons: string[];
	}[] = [];
	const seen = new Set<string>();
	candidates.forEach((candidate, position) => {
		const reasons: RouteRejectReason[] = [];
		if (seen.has(candidate.id)) reasons.push("duplicate_id");
		seen.add(candidate.id);
		if (candidate.availability === "unavailable") reasons.push("unavailable");
		else if (candidate.availability === "unknown") reasons.push("availability_unknown");
		else if (candidate.availability !== "available") reasons.push("invalid_facts");
		if (!candidate.prerequisitesMet) reasons.push("prerequisites_unmet");
		if (!candidate.supported) reasons.push("unsupported");
		if (
			!nonNegInt(candidate.actionCount) ||
			!nonNegInt(candidate.conflicts) ||
			!Object.hasOwn(SCOPE_RANK, candidate.sideEffectScope)
		) {
			reasons.push("invalid_facts");
		}
		if (reasons.length > 0) {
			rejected.push({ id: candidate.id, reasons: [...new Set(reasons)] });
			return;
		}
		const notes = ["feasible"];
		let cost = candidate.actionCount * ACTION_WEIGHT;
		const evidence = candidate.evidence;
		if (reliableEvidence(evidence)) {
			notes.push("reliable_evidence");
			if (evidence.medianCostMs !== undefined) cost += Math.min(evidence.medianCostMs / 1000, COST_SECONDS_CAP);
			cost += (1 - evidence.successes / evidence.runs) * FAILURE_PENALTY;
			if ((evidence.verifiedSuccesses ?? 0) > 0) {
				cost -= VERIFIED_BONUS;
				notes.push("verified_evidence");
			}
		} else if (evidence !== undefined) {
			notes.push("evidence_ignored");
		}
		feasible.push({ candidate, position, riskTier: SCOPE_RANK[candidate.sideEffectScope], cost, reasons: notes });
	});

	feasible.sort(
		(a, b) =>
			a.riskTier - b.riskTier ||
			a.candidate.conflicts - b.candidate.conflicts ||
			a.cost - b.cost ||
			a.position - b.position,
	);
	const ranked: RankedRoute[] = feasible.map((f, i) => ({
		id: f.candidate.id,
		rank: i + 1,
		riskTier: f.riskTier,
		conflicts: f.candidate.conflicts,
		cost: f.cost,
		reasons: i === 0 ? [...f.reasons, "lowest_risk_then_cost"] : f.reasons,
	}));
	const best = ranked[0];
	return { selected: best?.id ?? null, outcome: best ? "selected" : "no_feasible_route", ranked, rejected };
}

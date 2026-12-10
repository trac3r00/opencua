// PACE: payback-aware compilation.

function assertCost(name: string, value: number): void {
	if (!(Number.isFinite(value) && value >= 0))
		throw new RangeError(`${name} must be a finite cost >= 0, got ${value}`);
}

/** One procedure's history, with every cost in one unit (tokens, milliseconds or money). */
export interface ProcedureStats {
	/** Times the agent has run the procedure step by step so far. */
	readonly agentRuns: number;
	readonly agentCostPerRun: number;
	/** One-time cost of compiling the procedure into a macro. */
	readonly compileCost: number;
	/** Cost of one macro run that succeeds. */
	readonly macroCostPerRun: number;
	/** Fraction of macro runs that fail and are redone by the agent, paying for both; in [0, 1]. */
	readonly macroFailureRate: number;
}

export type PaybackReason = "pays-back" | "no-savings-per-run" | "awaiting-history";

export interface PaybackDecision {
	readonly compile: boolean;
	readonly reason: PaybackReason;
	readonly agentSpend: number;
	/** Agent cost per run minus the expected macro cost per run, failures included. */
	readonly expectedSavingsPerRun: number;
	/** Later macro runs needed to earn the compile cost back; Infinity when a macro run saves nothing. */
	readonly breakEvenRuns: number;
	/** (Spend so far + compile cost) over spend so far when compiling now: the cost ratio if no run ever follows. */
	readonly worstCaseRatio: number;
}

/**
 * The online payback gate, as in ski rental: compile only once the compile cost is at most `epsilon` times what the
 * agent has already spent, and only when a macro run is cheaper in expectation than an agent run. If the procedure
 * never runs again the total is at most (1 + epsilon) times pure agent execution; every later run only lowers that.
 */
export function shouldCompileProcedure(stats: ProcedureStats, epsilon = 0.25): PaybackDecision {
	if (!(Number.isInteger(stats.agentRuns) && stats.agentRuns >= 0)) {
		throw new RangeError(`agentRuns must be a non-negative integer, got ${stats.agentRuns}`);
	}
	assertCost("agentCostPerRun", stats.agentCostPerRun);
	assertCost("compileCost", stats.compileCost);
	assertCost("macroCostPerRun", stats.macroCostPerRun);
	if (!(stats.macroFailureRate >= 0 && stats.macroFailureRate <= 1)) {
		throw new RangeError(`macroFailureRate must be in [0, 1], got ${stats.macroFailureRate}`);
	}
	if (!(Number.isFinite(epsilon) && epsilon > 0)) throw new RangeError(`epsilon must be positive, got ${epsilon}`);
	const agentSpend = stats.agentRuns * stats.agentCostPerRun;
	const expectedMacroCost = stats.macroCostPerRun + stats.macroFailureRate * stats.agentCostPerRun;
	const expectedSavingsPerRun = stats.agentCostPerRun - expectedMacroCost;
	const breakEvenRuns =
		expectedSavingsPerRun > 0 ? stats.compileCost / expectedSavingsPerRun : Number.POSITIVE_INFINITY;
	const decision = { agentSpend, expectedSavingsPerRun, breakEvenRuns };
	if (expectedSavingsPerRun <= 0)
		return { ...decision, compile: false, reason: "no-savings-per-run", worstCaseRatio: 1 };
	if (stats.compileCost > epsilon * agentSpend)
		return { ...decision, compile: false, reason: "awaiting-history", worstCaseRatio: 1 };
	const worstCaseRatio = agentSpend === 0 ? 1 : (agentSpend + stats.compileCost) / agentSpend;
	return { ...decision, compile: true, reason: "pays-back", worstCaseRatio };
}

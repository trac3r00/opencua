import type { SlotRef } from "./macro-synthesis.js";

export * from "./macro-payback.js";
export * from "./macro-synthesis.js";

export type MacroValue =
	| string
	| number
	| boolean
	| null
	| SlotRef
	| readonly MacroValue[]
	| { readonly [key: string]: MacroValue };

function isSlotRef(value: unknown): value is SlotRef {
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const keys = Object.keys(value);
	return keys.length === 1 && keys[0] === "$slot" && typeof Reflect.get(value, "$slot") === "string";
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

// SMC: speculative macro commit.

/** What running a step does to the world: a speculated step must be one the agent could take back. */
export type StepEffect = "read-only" | "reversible" | "irreversible";

export interface MacroStep {
	readonly tool: string;
	readonly args: Readonly<Record<string, MacroValue>>;
	readonly effect: StepEffect;
}

/**
 * A compiled macro the model never sees by name: when the agent's own call matches `anchor`, the steps that usually
 * follow it are offered for speculative execution.
 */
export interface CompiledMacro {
	readonly id: string;
	/** Literal arguments must equal the call's; slot arguments capture the call's value. Other call arguments are free. */
	readonly anchor: { readonly tool: string; readonly args: Readonly<Record<string, MacroValue>> };
	readonly suffix: readonly MacroStep[];
}

export interface ToolCall {
	readonly tool: string;
	readonly args: Readonly<Record<string, unknown>>;
}

export interface SpeculativeStep {
	readonly tool: string;
	readonly args: Readonly<Record<string, unknown>>;
	readonly effect: Exclude<StepEffect, "irreversible">;
}

export type SpeculationStop = "suffix-complete" | "irreversible-step" | "unbound-slot";

export interface MacroMatch {
	readonly macroId: string;
	readonly bindings: Readonly<Record<string, unknown>>;
	/** The leading suffix steps that are safe to run ahead of the agent, with slots filled. */
	readonly speculativeSuffix: readonly SpeculativeStep[];
	readonly stop: SpeculationStop;
	/** Suffix steps after the speculated ones, which wait for the agent. */
	readonly remainingSteps: number;
}

function sameValue(a: unknown, b: unknown): boolean {
	if (Array.isArray(a))
		return Array.isArray(b) && a.length === b.length && a.every((item, i) => sameValue(item, b[i]));
	if (isRecord(a)) {
		if (!isRecord(b) || Object.keys(a).length !== Object.keys(b).length) return false;
		return Object.keys(a).every((key) => key in b && sameValue(a[key], b[key]));
	}
	return Object.is(a, b);
}

function matchValue(pattern: MacroValue, actual: unknown, bindings: Map<string, unknown>): boolean {
	if (isSlotRef(pattern)) {
		if (bindings.has(pattern.$slot)) return sameValue(bindings.get(pattern.$slot), actual);
		bindings.set(pattern.$slot, actual);
		return true;
	}
	if (Array.isArray(pattern)) {
		return (
			Array.isArray(actual) &&
			actual.length === pattern.length &&
			pattern.every((item: MacroValue, i) => matchValue(item, actual[i], bindings))
		);
	}
	if (isRecord(pattern)) {
		if (!isRecord(actual)) return false;
		const keys = Object.keys(pattern);
		if (keys.length !== Object.keys(actual).length) return false;
		return keys.every((key) => key in actual && matchValue(pattern[key] ?? null, actual[key], bindings));
	}
	return Object.is(pattern, actual);
}

function literalCount(value: MacroValue): number {
	if (isSlotRef(value)) return 0;
	if (Array.isArray(value)) return value.reduce((sum: number, item: MacroValue) => sum + literalCount(item), 0);
	if (isRecord(value)) return Object.values(value).reduce((sum: number, item) => sum + literalCount(item), 0);
	return 1;
}

/** The value with every slot filled, or undefined when one is not bound. */
function fill(value: MacroValue, bindings: ReadonlyMap<string, unknown>): { readonly value: unknown } | undefined {
	if (isSlotRef(value)) return bindings.has(value.$slot) ? { value: bindings.get(value.$slot) } : undefined;
	if (Array.isArray(value)) {
		const items: unknown[] = [];
		for (const item of value as readonly MacroValue[]) {
			const filled = fill(item, bindings);
			if (filled === undefined) return undefined;
			items.push(filled.value);
		}
		return { value: items };
	}
	if (isRecord(value)) {
		const entries: [string, unknown][] = [];
		for (const [key, item] of Object.entries(value)) {
			const filled = fill(item, bindings);
			if (filled === undefined) return undefined;
			entries.push([key, filled.value]);
		}
		return { value: Object.fromEntries(entries) };
	}
	return { value };
}

/** SMC: holds compiled macros and offers the safe start of a macro's suffix when an anchor call arrives. */
export class MacroExecutor {
	readonly #macros: { readonly macro: CompiledMacro; readonly specificity: number }[] = [];

	register(macro: CompiledMacro): void {
		if (this.#macros.some((entry) => entry.macro.id === macro.id)) {
			throw new Error(`a macro with id "${macro.id}" is already registered`);
		}
		this.#macros.push({ macro, specificity: literalCount(macro.anchor.args) });
	}

	/** The most specific macro anchored on `call` (the first registered on a tie), or undefined when none is. */
	matchAnchor(call: ToolCall): MacroMatch | undefined {
		let best:
			| { readonly macro: CompiledMacro; readonly specificity: number; readonly bindings: Map<string, unknown> }
			| undefined;
		for (const entry of this.#macros) {
			if (entry.macro.anchor.tool !== call.tool) continue;
			if (best !== undefined && entry.specificity <= best.specificity) continue;
			const bindings = new Map<string, unknown>();
			const matched = Object.entries(entry.macro.anchor.args).every(
				([key, pattern]) => key in call.args && matchValue(pattern, call.args[key], bindings),
			);
			if (matched) best = { ...entry, bindings };
		}
		if (best === undefined) return undefined;
		const speculativeSuffix: SpeculativeStep[] = [];
		let stop: SpeculationStop = "suffix-complete";
		for (const step of best.macro.suffix) {
			if (step.effect === "irreversible") {
				stop = "irreversible-step";
				break;
			}
			const args = fill(step.args, best.bindings);
			if (args === undefined || !isRecord(args.value)) {
				stop = "unbound-slot";
				break;
			}
			speculativeSuffix.push({ tool: step.tool, args: args.value, effect: step.effect });
		}
		return {
			macroId: best.macro.id,
			bindings: Object.fromEntries(best.bindings),
			speculativeSuffix,
			stop,
			remainingSteps: best.macro.suffix.length - speculativeSuffix.length,
		};
	}
}

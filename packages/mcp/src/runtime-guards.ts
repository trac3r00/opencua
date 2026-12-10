import {
	type DragOptions,
	type GuardedComputerInterface,
	type KeyOptions,
	type MacroExecutor,
	type MacroMatch,
	type Point,
	type ScrollOptions,
	type SelectTextOptions,
	type ToolCall,
	ToolFailure,
} from "@opencua/core";
import { type InputMethod, gateInput } from "./input-gate.js";
import { type GovernedAction, type ReversibilityVerdict, classifyActionReversibility } from "./task-governance.js";
import { type ToctouDeps, type ToctouGate, createToctouGate } from "./toctou-gate.js";

/** The opt-in runtime guards; each is off unless its environment variable turns it on. */
export interface RuntimeGuardFlags {
	/** OPENCUA_TOCTOU_GATE: an armed point input is checked against the live screen right before it is sent. */
	readonly toctouGate: boolean;
	/** OPENCUA_TASK_GOVERNANCE: input that cannot be taken back is refused unless the person confirmed it. */
	readonly taskGovernance: boolean;
	/** OPENCUA_SPECULATIVE_MACROS: every input sent is matched against the anchors of compiled macros. */
	readonly speculativeMacros: boolean;
}

const ENABLED_VALUES: ReadonlySet<string> = new Set(["1", "true", "on"]);

function enabled(value: string | undefined): boolean {
	return value !== undefined && ENABLED_VALUES.has(value.trim().toLowerCase());
}

export function runtimeGuardFlagsFromEnvironment(env: NodeJS.ProcessEnv = process.env): RuntimeGuardFlags {
	return {
		toctouGate: enabled(env["OPENCUA_TOCTOU_GATE"]),
		taskGovernance: enabled(env["OPENCUA_TASK_GOVERNANCE"]),
		speculativeMacros: enabled(env["OPENCUA_SPECULATIVE_MACROS"]),
	};
}

/**
 * One input method call in the tools' terms: the call a macro anchor matches and, when its arguments say what it does
 * to the person's world, the action governance classifies. A pointer or element press names no label, so it has none.
 */
interface InputCall {
	readonly call: ToolCall;
	readonly action: GovernedAction | undefined;
}

function at(position: Point): { readonly x: number; readonly y: number } {
	return { x: position.x, y: position.y };
}

function input(tool: string, args: ToolCall["args"], action?: GovernedAction): InputCall {
	return { call: { tool, args }, action };
}

const DESCRIBE_INPUT = {
	click: (position: Point) => input("click", at(position)),
	rightClick: (position: Point) => input("click", { ...at(position), button: "right" }),
	middleClick: (position: Point) => input("click", { ...at(position), button: "middle" }),
	doubleClick: (position: Point) => input("click", { ...at(position), click_count: 2 }),
	move: (position: Point) => input("move", at(position), { kind: "focus" }),
	drag: (options: DragOptions) => input("drag", { from: at(options.from), to: at(options.to) }),
	scroll: (options: ScrollOptions) =>
		input("scroll", { direction: options.direction, amount: options.amount }, { kind: "scroll" }),
	key: (key: string, options?: KeyOptions) => {
		const keys = [...(options?.modifiers ?? []), key];
		return input("press_keys", { keys }, { kind: "press_keys", keys });
	},
	type: (text: string) => input("type_text", { text }, { kind: "type_text", text }),
	performAction: (pid: number, elementIndex: number, action: string) =>
		input("click", { pid, element_index: elementIndex, action }),
	pressAtPosition: (pid: number, position: Point) => input("click", { pid, ...at(position) }),
	focusWebPage: (pid: number, elementIndex: number) =>
		input("focus", { pid, element_index: elementIndex }, { kind: "focus" }),
	invokeMenu: (pid: number, path: readonly string[]) =>
		input("invoke_menu", { pid, path }, { kind: "press", label: path.at(-1) ?? "" }),
	scrollElementIntoView: (pid: number, elementIndex: number) =>
		input("scroll", { pid, element_index: elementIndex }, { kind: "scroll" }),
	typeIntoFocused: (pid: number, text: string) => input("type_text", { pid, text }, { kind: "type_text", text }),
	setValue: (pid: number, elementIndex: number, value: string) =>
		input("set_value", { pid, element_index: elementIndex, value }, { kind: "type_text", text: value }),
	selectText: (pid: number, elementIndex: number, options: SelectTextOptions) =>
		input("select_text", { pid, element_index: elementIndex, ...options }, { kind: "focus" }),
} satisfies Record<InputMethod, (...args: never[]) => InputCall>;

type Intercept = (input: InputCall, send: () => Promise<unknown>) => Promise<unknown>;

/** `computer` with each input method it has passing its call, described, through `intercept`. */
function interceptInput<T extends GuardedComputerInterface>(computer: T, intercept: Intercept): T {
	const properties = Object.fromEntries(
		Object.entries(DESCRIBE_INPUT).flatMap(([method, describe]) => {
			const source: unknown = Reflect.get(computer, method);
			if (typeof source !== "function") return [];
			const intercepted = async (...args: unknown[]): Promise<unknown> =>
				await intercept(
					Reflect.apply(describe, undefined, args),
					async () => await Reflect.apply(source, computer, args),
				);
			return [[method, intercepted]];
		}),
	);
	return gateInput(computer, {
		preflight: () => ({ ok: true }),
		send: async (_method, _target, send) => await send(),
		properties,
	});
}

type IrreversibleVerdict = Extract<ReversibilityVerdict, { readonly tier: "irreversible" }>;

export interface TaskGovernanceOptions {
	readonly onBlocked?: (verdict: ReversibilityVerdict) => void;
	/** Whether the person signed off on this action's consequence; without it nothing irreversible is sent. */
	readonly confirm?: (verdict: IrreversibleVerdict, action: GovernedAction) => boolean | Promise<boolean>;
}

function confirmationRequired(call: ToolCall, verdict: IrreversibleVerdict): ToolFailure {
	return new ToolFailure(`${call.tool} needs the person's confirmation: ${verdict.consequence} Nothing was sent`, {
		code: "CONFIRMATION_REQUIRED",
		delivery: "not_sent",
		retry: "never",
		hint: "Nothing was sent. Ask the person (ask_user, reason confirm_risky) whether to go ahead, quoting the consequence.",
		evidence: {
			tool: call.tool,
			args: call.args,
			tier: verdict.tier,
			reason: verdict.reason,
			consequence: verdict.consequence,
		},
	});
}

/**
 * `computer` with every input call classified by how far it can be taken back: reversible and compensatable input is
 * sent as it is, irreversible input is refused (CONFIRMATION_REQUIRED, nothing sent) unless `confirm` grants it.
 */
export function withTaskGovernance<T extends GuardedComputerInterface>(
	computer: T,
	options: TaskGovernanceOptions = {},
): T {
	return interceptInput(computer, async ({ call, action }, send) => {
		if (action === undefined) return await send();
		const verdict = classifyActionReversibility(action);
		switch (verdict.tier) {
			case "reversible":
			case "compensatable":
				return await send();
			case "irreversible":
				if ((await options.confirm?.(verdict, action)) === true) return await send();
				options.onBlocked?.(verdict);
				throw confirmationRequired(call, verdict);
			default:
				return verdict satisfies never;
		}
	});
}

function withMacroAnchors<T extends GuardedComputerInterface>(
	computer: T,
	executor: MacroExecutor,
	onMatch: ((match: MacroMatch) => void) | undefined,
): T {
	return interceptInput(computer, async ({ call }, send) => {
		const result = await send();
		const match = executor.matchAnchor(call);
		if (match !== undefined) onMatch?.(match);
		return result;
	});
}

export interface RuntimeGuardOptions {
	readonly flags: RuntimeGuardFlags;
	/** The live screen reads the TOCTOU checks take; without them the TOCTOU gate stays off. */
	readonly toctouDeps?: ToctouDeps;
	/** The compiled macros input is matched against; without them no anchor is matched. */
	readonly macroExecutor?: MacroExecutor;
	readonly onMacroMatch?: (match: MacroMatch) => void;
}

export interface RuntimeGuards<T extends GuardedComputerInterface> {
	readonly computer: T;
	/** Present when the TOCTOU gate is on: what arms the reference a point input is checked against. */
	readonly toctouGate?: ToctouGate;
	readonly macroExecutor?: MacroExecutor;
}

/**
 * `computer` behind the guards `flags` turn on, the very same object when none is. A call passes the macro observer
 * (which reports an anchor only once the call went out), then governance, then the TOCTOU check right before dispatch.
 */
export function withRuntimeGuards<T extends GuardedComputerInterface>(
	computer: T,
	options: RuntimeGuardOptions,
): RuntimeGuards<T> {
	const { flags, toctouDeps, onMacroMatch } = options;
	const toctouGate = flags.toctouGate && toctouDeps !== undefined ? createToctouGate(toctouDeps) : undefined;
	const checked = toctouGate === undefined ? computer : gateInput(computer, toctouGate);
	const governed = flags.taskGovernance ? withTaskGovernance(checked) : checked;
	const macroExecutor = flags.speculativeMacros ? options.macroExecutor : undefined;
	return {
		computer: macroExecutor === undefined ? governed : withMacroAnchors(governed, macroExecutor, onMacroMatch),
		...(toctouGate === undefined ? {} : { toctouGate }),
		...(macroExecutor === undefined ? {} : { macroExecutor }),
	};
}

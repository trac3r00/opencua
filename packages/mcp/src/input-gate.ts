import {
	type GuardedComputerInterface,
	type InputObservation,
	type PreflightOptions,
	type PreflightResult,
	currentInputScope,
} from "@opencua/core";

/**
 * Every method of a computer that sends input to an app, and where it names its target app: its first argument, or
 * the input scope of the dispatch it runs in.
 */
export const INPUT_METHOD_TARGETS = {
	click: "scope",
	rightClick: "scope",
	middleClick: "scope",
	doubleClick: "scope",
	move: "scope",
	drag: "scope",
	scroll: "scope",
	key: "scope",
	type: "scope",
	performAction: "argument",
	pressAtPosition: "argument",
	focusWebPage: "argument",
	invokeMenu: "argument",
	scrollElementIntoView: "argument",
	typeIntoFocused: "argument",
	setValue: "argument",
	selectText: "argument",
} as const;

export type InputMethod = keyof typeof INPUT_METHOD_TARGETS;

/** The app an input method call is aimed at and, when an observation named one, the window. */
export interface InputTarget {
	readonly pid: number;
	readonly windowId: number | undefined;
}

/** What decides, for one computer, whether input may go to a window. */
export interface InputGate {
	/** The answer to a preflight the computer itself passed: `{ ok: true }`, or this gate's refusal. */
	preflight(expected: InputObservation): PreflightResult;
	/**
	 * Carry out one input method's call through `send`, or throw this gate's refusal with nothing sent. `target` is
	 * undefined when the call names no app.
	 */
	send(method: InputMethod, target: InputTarget | undefined, send: () => Promise<unknown>): Promise<unknown>;
	/** Properties the gated computer answers with these values instead of the computer's own. */
	readonly properties?: Readonly<Record<string, unknown>>;
}

function isInputMethod(property: PropertyKey): property is InputMethod {
	return typeof property === "string" && Object.hasOwn(INPUT_METHOD_TARGETS, property);
}

/** `computer` with every input method and its preflight passing through `gate`; everything else is the computer's own. */
export function gateInput<T extends GuardedComputerInterface>(computer: T, gate: InputGate): T {
	const preflightInput = async (
		expected: InputObservation,
		preflightOptions?: PreflightOptions,
	): Promise<PreflightResult> => {
		// The computer's own refusals come first: a window that is gone or an app that is not approved needs no gate.
		const result = await computer.preflightInput(expected, preflightOptions);
		return result.ok ? gate.preflight(expected) : result;
	};

	/** The window an input method is aimed at: the dispatch's own scope, else the app's latest observation. */
	const targetOf = (method: InputMethod, firstArgument: unknown): InputTarget | undefined => {
		const scope = currentInputScope()?.target;
		const pid = INPUT_METHOD_TARGETS[method] === "argument" ? firstArgument : scope?.pid;
		if (typeof pid !== "number") return undefined;
		const scopedWindow = scope?.pid === pid ? scope.windowId : undefined;
		return { pid, windowId: scopedWindow ?? computer.getInputObservation(pid)?.windowId };
	};

	const methods = new Map<PropertyKey, { readonly source: unknown; readonly method: unknown }>();
	return new Proxy(computer, {
		get(target, property) {
			if (
				typeof property === "string" &&
				gate.properties !== undefined &&
				Object.hasOwn(gate.properties, property)
			) {
				return gate.properties[property];
			}
			const source: unknown = Reflect.get(target, property, target);
			if (typeof source !== "function") return source;
			const known = methods.get(property);
			if (known?.source === source) return known.method;
			const call = (...sent: unknown[]): unknown => Reflect.apply(source, target, sent);
			const method =
				property === "preflightInput"
					? preflightInput
					: isInputMethod(property)
						? async (...sent: unknown[]): Promise<unknown> =>
								await gate.send(property, targetOf(property, sent[0]), async () => await call(...sent))
						: call;
			methods.set(property, { source, method });
			return method;
		},
	});
}

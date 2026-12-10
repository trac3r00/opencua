import type { Point } from "../types/index.js";

// AutoRPA: soft-coded procedure synthesis.

/** Stands where a value bound at run time goes: an argument the anchor captured, or a procedure's parameter. */
export interface SlotRef {
	readonly $slot: string;
}

/** An element as the accessibility tree names it. */
export interface ElementRef {
	readonly role: string;
	readonly label: string;
}

/** One step the agent took, as recorded, with the literal values it used. */
export type RecordedStep = (
	| { readonly kind: "click"; readonly target?: ElementRef; readonly point?: Point }
	| { readonly kind: "set_value"; readonly target: ElementRef; readonly value: string }
	| { readonly kind: "type_text"; readonly text: string }
	| { readonly kind: "press_keys"; readonly keys: readonly string[] }
	| { readonly kind: "invoke_menu"; readonly path: readonly string[] }
) & {
	/** An element the tree showed once the step had run. */
	readonly expect?: ElementRef;
};

/** An element whose label may be a parameter: a search result named by what was typed. */
export interface SoftElementRef {
	readonly role: string;
	readonly label: string | SlotRef;
}

export type SoftAction =
	| { readonly kind: "click"; readonly target?: SoftElementRef; readonly point?: Point }
	| { readonly kind: "set_value"; readonly target: SoftElementRef; readonly value: string | SlotRef }
	| { readonly kind: "type_text"; readonly text: string | SlotRef }
	| { readonly kind: "press_keys"; readonly keys: readonly string[] }
	| { readonly kind: "invoke_menu"; readonly path: readonly string[] };

/** The accessibility tree must show `element` before or after the step; when it does not, the agent takes over. */
export interface AxAssertion {
	readonly phase: "before" | "after";
	readonly element: SoftElementRef;
}

export interface SoftStep {
	readonly action: SoftAction;
	readonly assertions: readonly AxAssertion[];
}

export type SlotType = "text" | "number" | "date" | "email" | "url";

export interface SlotSpec {
	readonly name: string;
	readonly type: SlotType;
	/** Indices of the steps that read it. */
	readonly usedBy: readonly number[];
}

/** A step the agent always performs itself, even when every assertion holds. */
export interface Breakpoint {
	readonly step: number;
	readonly reason: "unanchored-target";
}

/**
 * A recorded procedure with its literals lifted into typed slots: nothing typed is kept, only the slot's type. Any
 * step whose assertion fails hands control back to the agent at that step.
 */
export interface SoftProcedure {
	readonly slots: readonly SlotSpec[];
	readonly steps: readonly SoftStep[];
	readonly breakpoints: readonly Breakpoint[];
}

export interface SoftProcedureOptions {
	/** Values that are part of the procedure itself (a fixed subject prefix) and stay literal. */
	readonly literals?: readonly string[];
}

function slotType(value: string): SlotType {
	const text = value.trim();
	if (/^-?\d+(?:[.,]\d+)?$/.test(text)) return "number";
	if (/^\d{4}-\d{2}-\d{2}$|^\d{1,2}\/\d{1,2}\/\d{2,4}$/.test(text)) return "date";
	if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text)) return "email";
	if (/^https?:\/\/\S+$/i.test(text)) return "url";
	return "text";
}

/** AutoRPA: turns a recorded run into a parameterized procedure guarded by AX assertions. */
export function synthesizeSoftProcedure(
	steps: readonly RecordedStep[],
	options: SoftProcedureOptions = {},
): SoftProcedure {
	const literals = new Set(options.literals ?? []);
	const slots: { name: string; type: SlotType; usedBy: number[]; value: string }[] = [];
	const slotFor = (value: string, hint: string, index: number): string | SlotRef => {
		if (literals.has(value)) return value;
		const known = slots.find((slot) => slot.value === value);
		if (known !== undefined) {
			if (!known.usedBy.includes(index)) known.usedBy.push(index);
			return { $slot: known.name };
		}
		const base =
			hint
				.toLowerCase()
				.replace(/[^\p{L}\p{N}]+/gu, "_")
				.replace(/^_+|_+$/g, "") || "text";
		const taken = (name: string): boolean => slots.some((slot) => slot.name === name);
		let name = base;
		for (let n = 2; taken(name); n++) name = `${base}_${n}`;
		slots.push({ name, type: slotType(value), usedBy: [index], value });
		return { $slot: name };
	};
	const element = (ref: ElementRef, index: number): SoftElementRef => {
		const known = slots.find((slot) => slot.value === ref.label);
		if (known === undefined) return ref;
		if (!known.usedBy.includes(index)) known.usedBy.push(index);
		return { role: ref.role, label: { $slot: known.name } };
	};
	const breakpoints: Breakpoint[] = [];
	const softSteps = steps.map((step, index): SoftStep => {
		const assertions: AxAssertion[] = [];
		let action: SoftAction;
		switch (step.kind) {
			case "click": {
				const target = step.target && element(step.target, index);
				if (target === undefined) breakpoints.push({ step: index, reason: "unanchored-target" });
				else assertions.push({ phase: "before", element: target });
				action = { kind: "click", ...(target && { target }), ...(step.point && { point: step.point }) };
				break;
			}
			case "set_value": {
				const target = element(step.target, index);
				assertions.push({ phase: "before", element: target });
				action = { kind: "set_value", target, value: slotFor(step.value, step.target.label, index) };
				break;
			}
			case "type_text":
				action = { kind: "type_text", text: slotFor(step.text, "text", index) };
				break;
			case "press_keys":
				action = { kind: "press_keys", keys: step.keys };
				break;
			case "invoke_menu":
				action = { kind: "invoke_menu", path: step.path };
				break;
			default: {
				const unreachable: never = step;
				throw new TypeError(`unknown recorded step ${JSON.stringify(unreachable)}`);
			}
		}
		if (step.expect !== undefined) assertions.push({ phase: "after", element: element(step.expect, index) });
		return { action, assertions };
	});
	return {
		slots: slots.map(({ name, type, usedBy }) => ({ name, type, usedBy })),
		steps: softSteps,
		breakpoints,
	};
}

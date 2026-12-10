import { type Point, type Rect, ToolFailure } from "@opencua/core";

/** A GUI action as governance sees it: what it does to the person's world, with what undoing it needs. */
export type GovernedAction =
	| { readonly kind: "type_text"; readonly text: string }
	| { readonly kind: "focus" }
	| { readonly kind: "scroll" }
	| { readonly kind: "press_keys"; readonly keys: readonly string[] }
	| { readonly kind: "press"; readonly label: string }
	| { readonly kind: "rename_file"; readonly path: string; readonly from: string; readonly to: string }
	| { readonly kind: "launch_app"; readonly app: string }
	| {
			readonly kind: "move_window";
			readonly app: string;
			readonly windowId: number;
			readonly from: Rect;
			readonly to: Rect;
	  }
	| { readonly kind: "toggle_checkbox"; readonly label: string; readonly wasChecked: boolean }
	| { readonly kind: "delete_file"; readonly path: string; readonly permanently: boolean }
	| { readonly kind: "send_message"; readonly channel: "email" | "chat"; readonly recipients: readonly string[] }
	| { readonly kind: "submit_payment"; readonly amount: string; readonly payee: string }
	| { readonly kind: "purchase"; readonly item: string; readonly amount: string };

export type CompensationStep =
	| Extract<GovernedAction, { readonly kind: "rename_file" | "move_window" | "toggle_checkbox" }>
	| { readonly kind: "quit_app"; readonly app: string }
	| { readonly kind: "restore_from_trash"; readonly path: string };

export interface CompensationPatch {
	readonly undoes: GovernedAction["kind"];
	readonly steps: readonly CompensationStep[];
}

export type ReversibilityVerdict =
	| { readonly tier: "reversible"; readonly reason: string; readonly requiresConfirmation: false }
	| {
			readonly tier: "compensatable";
			readonly reason: string;
			readonly requiresConfirmation: false;
			readonly compensationPatch: CompensationPatch;
	  }
	| {
			readonly tier: "irreversible";
			readonly reason: string;
			readonly requiresConfirmation: true;
			/** What the person signs off on: the consequence in their terms. */
			readonly consequence: string;
	  };

/** Button wording that commits something the app cannot take back. */
const COMMITTING_LABEL =
	/^\s*(send|delete permanently|delete forever|erase|empty trash|pay( now)?|buy( now)?|purchase|place order|submit (payment|order)|confirm (payment|purchase|order)|transfer)\b/i;

const KEY_ALIASES: Readonly<Record<string, string>> = {
	command: "cmd",
	"⌘": "cmd",
	alt: "option",
	opt: "option",
	backspace: "delete",
};

/** Finder shortcuts that delete without the Trash or empty it. */
const DESTRUCTIVE_SHORTCUTS: readonly (readonly string[])[] = [
	["cmd", "delete", "option"],
	["cmd", "delete", "shift"],
	["cmd", "delete", "option", "shift"],
];

function chord(keys: readonly string[]): string {
	return [...new Set(keys.map((key) => KEY_ALIASES[key.toLowerCase()] ?? key.toLowerCase()))].sort().join("+");
}

const DESTRUCTIVE_CHORDS: ReadonlySet<string> = new Set(DESTRUCTIVE_SHORTCUTS.map(chord));

function reversible(reason: string): ReversibilityVerdict {
	return { tier: "reversible", reason, requiresConfirmation: false };
}

function compensatable(
	undoes: GovernedAction["kind"],
	reason: string,
	steps: readonly CompensationStep[],
): ReversibilityVerdict {
	return { tier: "compensatable", reason, requiresConfirmation: false, compensationPatch: { undoes, steps } };
}

function irreversible(reason: string, consequence: string): ReversibilityVerdict {
	return { tier: "irreversible", reason, requiresConfirmation: true, consequence };
}

/**
 * How far an action can be taken back: reversible ones need nothing, compensatable ones carry the steps that undo them,
 * and irreversible ones need a person's explicit sign-off on the consequence before they are sent.
 */
export function classifyActionReversibility(action: GovernedAction): ReversibilityVerdict {
	switch (action.kind) {
		case "type_text":
			return reversible("typed text stays in an editable field until something submits it");
		case "focus":
			return reversible("focus changes nothing the person keeps");
		case "scroll":
			return reversible("scrolling changes only what is shown");
		case "press_keys": {
			const keys = chord(action.keys);
			return DESTRUCTIVE_CHORDS.has(keys)
				? irreversible(`${keys} deletes without the Trash`, `Pressing ${keys} deletes the selection for good.`)
				: reversible(`${keys} is not a destructive shortcut`);
		}
		case "press":
			return COMMITTING_LABEL.test(action.label)
				? irreversible(
						`"${action.label}" commits an action the app cannot take back`,
						`Pressing "${action.label}" commits it; it cannot be undone from here.`,
					)
				: reversible(`"${action.label}" names no commit`);
		case "rename_file":
			return compensatable("rename_file", "a rename is undone by renaming back", [
				{ kind: "rename_file", path: action.path, from: action.to, to: action.from },
			]);
		case "launch_app":
			return compensatable("launch_app", "an app this task opened is quit when it is done", [
				{ kind: "quit_app", app: action.app },
			]);
		case "move_window":
			return compensatable("move_window", "a moved window is put back at its frame", [
				{ ...action, from: action.to, to: action.from },
			]);
		case "toggle_checkbox":
			return compensatable("toggle_checkbox", "a checkbox is set back to its earlier state", [
				{ kind: "toggle_checkbox", label: action.label, wasChecked: !action.wasChecked },
			]);
		case "delete_file":
			return action.permanently
				? irreversible(
						"a permanent delete skips the Trash",
						`${action.path} is deleted for good; it does not go to the Trash.`,
					)
				: compensatable("delete_file", "a file moved to the Trash is put back", [
						{ kind: "restore_from_trash", path: action.path },
					]);
		case "send_message":
			return irreversible(
				"a sent message cannot be recalled",
				`A ${action.channel} message goes to ${action.recipients.join(", ")}; once sent it cannot be unsent.`,
			);
		case "submit_payment":
			return irreversible(
				"a payment moves money",
				`${action.amount} is paid to ${action.payee}; the charge cannot be reversed from here.`,
			);
		case "purchase":
			return irreversible(
				"a purchase places an order and charges for it",
				`${action.item} is bought for ${action.amount}.`,
			);
		default:
			return action satisfies never;
	}
}

/** A person's localized correction of one plan step: "click here, not there". */
export interface PloverRepairPatch {
	readonly kind: "plover-repair";
	readonly stepIndex: number;
	readonly correctedPoint: Point;
	/** Where the person said the step was wrong to aim; the patch applies only to a step aimed near it. */
	readonly wrongPoint?: Point;
	readonly note: string;
	readonly expectedTarget?: string;
}

export interface PloverRepairInput {
	readonly stepIndex: number;
	readonly wrongPoint?: Point;
	readonly correctedPoint: Point;
	readonly note: string;
	readonly expectedTarget?: string;
}

function invalidRepair(message: string, evidence: Readonly<Record<string, unknown>>): ToolFailure {
	return new ToolFailure(message, {
		code: "REPAIR_INVALID",
		delivery: "not_sent",
		retry: "never",
		hint: "Nothing was changed. Ask the person to point at the step again.",
		evidence,
	});
}

function finitePoint(point: Point): boolean {
	return Number.isFinite(point.x) && Number.isFinite(point.y);
}

/** Parse a person's correction once, at the boundary; refuses (REPAIR_INVALID) a step index or point that is not one. */
export function createPloverRepairPatch(input: PloverRepairInput): PloverRepairPatch {
	if (!Number.isInteger(input.stepIndex) || input.stepIndex < 0) {
		throw invalidRepair(`step ${input.stepIndex} is not a plan step index`, { step_index: input.stepIndex });
	}
	for (const point of [input.correctedPoint, input.wrongPoint]) {
		if (point !== undefined && !finitePoint(point)) {
			throw invalidRepair("a repair point must have finite coordinates", { point });
		}
	}
	const note = input.note.trim();
	if (note === "") throw invalidRepair("a repair needs the person's note", { step_index: input.stepIndex });
	return {
		kind: "plover-repair",
		stepIndex: input.stepIndex,
		correctedPoint: { x: input.correctedPoint.x, y: input.correctedPoint.y },
		...(input.wrongPoint === undefined ? {} : { wrongPoint: { x: input.wrongPoint.x, y: input.wrongPoint.y } }),
		note,
		...(input.expectedTarget === undefined ? {} : { expectedTarget: input.expectedTarget }),
	};
}

export interface RepairablePlanStep {
	readonly point?: Point;
	readonly expectedTarget?: string;
	readonly repair?: { readonly note: string; readonly replacedPoint?: Point };
}

export type RepairOutcome<T> =
	| { readonly ok: true; readonly steps: readonly T[] }
	| { readonly ok: false; readonly reason: "step-out-of-range" | "wrong-point-mismatch"; readonly detail: string };

/** How far the step's aim may be from the person's "not there" and still be the step they meant. */
export const REPAIR_POINT_TOLERANCE_PX = 12;

/**
 * The plan with one step re-aimed at the corrected point and every other step kept as it was. A step aimed far from
 * the patch's wrong point is not the one the person corrected, so the plan is left unchanged and the mismatch returned.
 */
export function applyRepairToPlan<T extends RepairablePlanStep>(
	planSteps: readonly T[],
	patch: PloverRepairPatch,
): RepairOutcome<T> {
	const step = planSteps[patch.stepIndex];
	if (step === undefined) {
		return {
			ok: false,
			reason: "step-out-of-range",
			detail: `the plan has ${planSteps.length} steps; there is no step ${patch.stepIndex}`,
		};
	}
	const aimed = step.point;
	if (aimed !== undefined && patch.wrongPoint !== undefined) {
		const distance = Math.hypot(aimed.x - patch.wrongPoint.x, aimed.y - patch.wrongPoint.y);
		if (distance > REPAIR_POINT_TOLERANCE_PX) {
			return {
				ok: false,
				reason: "wrong-point-mismatch",
				detail: `step ${patch.stepIndex} aims at (${aimed.x}, ${aimed.y}), ${Math.round(distance)}px from the point the person rejected`,
			};
		}
	}
	const expectedTarget = patch.expectedTarget ?? step.expectedTarget;
	const repaired: T = {
		...step,
		point: patch.correctedPoint,
		...(expectedTarget === undefined ? {} : { expectedTarget }),
		repair: { note: patch.note, ...(aimed === undefined ? {} : { replacedPoint: aimed }) },
	};
	return { ok: true, steps: planSteps.map((original, index) => (index === patch.stepIndex ? repaired : original)) };
}

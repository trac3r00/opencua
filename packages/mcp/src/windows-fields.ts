import { isDeepStrictEqual } from "node:util";
import type { AXTreeElement, AppState } from "@opencua/core";
import { parseElementIndex } from "@opencua/core/light";
import { staleRef } from "./snapshot-refs.js";
import type { SetFieldStepReport, SetFieldsReport } from "./tool-result.js";
import type { Execution } from "./windows-session.js";

export function editable(element: AXTreeElement) {
	if (element.secure) return false;
	if ("writable" in element) return element.writable === true;
	// Older Windows drivers did not expose the provider's write capability.
	return ["text field", "text area", "combo box"].includes(element.role);
}

function sameField(state: AppState, original: AXTreeElement) {
	return state.elements.find(
		(el) =>
			el.id === original.id &&
			el.role === original.role &&
			el.label === original.label &&
			("runtimeId" in original
				? "runtimeId" in el && !!original.runtimeId && el.runtimeId === original.runtimeId
				: !("runtimeId" in el)) &&
			isDeepStrictEqual(el.frame, original.frame) &&
			!el.secure,
	);
}

/** Keep the original ID bindings through intermediate probes. A replacement row is never a successful write. */
export class WindowsFields {
	private readonly targets: { element: AXTreeElement; value: string }[];
	private readonly steps: SetFieldStepReport[] = [];
	private readonly latest = new Map<number, number>();
	private changed = false;

	constructor(
		state: AppState,
		steps: Execution["steps"],
		private readonly mode: "single" | "batch",
	) {
		this.targets = steps.map((step) => {
			if (step.type !== "set_value" || step.element_index === undefined)
				throw new Error("Field writes require an observed element index");
			const id = parseElementIndex(step.element_index);
			const element = state.elements.find((e) => e.id === id);
			if (!element) throw staleRef(`Unobserved field ${id}`);
			if (!editable(element)) throw new Error(`Field ${id} is protected, disabled or not editable`);
			return { element, value: step.value };
		});
	}

	checkBaseline(state: AppState) {
		for (const { element } of this.targets) {
			const live = sameField(state, element);
			if (!live || !editable(live) || live.value !== element.value)
				throw staleRef(`Field ${element.id} changed before input; observe again`);
		}
	}

	checkWrite(index: number, state: AppState, retained = true): boolean {
		const target = this.targets[index];
		if (!target) throw new Error("Missing field target");
		// A later edit can clear an earlier field. Only its latest requested value must still hold.
		this.latest.set(target.element.id, index);
		let complete = true;
		for (const position of this.latest.values()) {
			const written = this.targets[position];
			if (!written) throw new Error("Missing written field");
			const { element, value } = written;
			const live = sameField(state, element);
			const verified = live?.value === value && (position !== index || retained);
			this.changed ||= live?.value !== element.value;
			this.steps[position] = {
				element_index: element.id,
				requested_value: value,
				input_dispatched: true,
				observed_value: live?.value ?? null,
				status: verified ? "verified" : "unverified",
				...(verified ? {} : { reason: "The same field did not read back the requested value" }),
			};
			complete &&= verified;
		}
		if (!complete) return false;
		const next = this.targets[index + 1];
		if (next) {
			const current = sameField(state, next.element);
			const changed = !this.latest.has(next.element.id) && current?.value !== next.element.value;
			if (!current || !editable(current) || changed) {
				this.steps.push({
					element_index: next.element.id,
					requested_value: next.value,
					input_dispatched: false,
					status: "skipped",
					reason: "The next field changed before input",
				});
				return false;
			}
		}
		return true;
	}

	result() {
		const verified = this.steps.filter((step) => step.status === "verified").length;
		const complete = verified === this.targets.length;
		const setFields: SetFieldsReport = {
			requested: this.targets.length,
			inputDispatched: this.steps.filter((s) => s.input_dispatched).length,
			verified,
			outcomeVerified: complete,
			stoppedEarly: !complete,
			uiChanged: this.changed,
			steps: this.steps,
		};
		return {
			verified: complete,
			...(this.mode === "batch" ? { setFields } : { setValue: { ...this.steps[0], verified: complete } }),
		};
	}
}

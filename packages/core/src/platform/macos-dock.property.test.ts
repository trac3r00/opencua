import { describe, expect, it } from "bun:test";
import { exhaustive } from "@opencua/test-support";
import type { AXTreeElement } from "../accessibility/types.js";
import { createNativeDockSource } from "./macos-dock.js";

const DOCK_PID = 4242;

function element(id: number, role: string, label: string | null, actions: string[]): AXTreeElement {
	return { id, role, label, value: null, actions, children: [], frame: { x: 0, y: 0, width: 0, height: 0 } };
}

interface Outcome {
	readonly enabledCallsDuringRead: number;
	readonly performed: number;
	readonly rejected: boolean;
}

describe("createNativeDockSource properties", () => {
	it("#given an observed Dock item #when AXEnabled is true, false or missing #then only an explicit false blocks and read never consults enabled (invariant inv-584)", async () => {
		const values: readonly (boolean | null)[] = [true, false, null];
		const outcomes = new Map<boolean | null, Outcome>();
		for (const value of values) {
			let enabledCalls = 0;
			let performed = 0;
			const elements = [
				element(3, "AXDockItem", "Finder", ["AXPress"]),
				element(4, "AXMenuItem", "Options", ["AXPress"]),
			];
			const source = createNativeDockSource({
				findDock: () => DOCK_PID,
				extract: () => ({ elements, truncated: false }),
				observationKey: () => "1:dock",
				enabled: () => {
					enabledCalls += 1;
					return value;
				},
				perform: () => {
					performed += 1;
				},
			});
			const snapshot = await source.read();
			const enabledCallsDuringRead = enabledCalls;
			let rejected = false;
			try {
				await source.act(snapshot, 3, "AXPress");
			} catch {
				rejected = true;
			}
			outcomes.set(value, { enabledCallsDuringRead, performed, rejected });
		}
		const run = exhaustive<[boolean | null]>([values], (value) => {
			const outcome = outcomes.get(value);
			if (outcome === undefined) throw new Error("missing outcome");
			expect(outcome.enabledCallsDuringRead).toBe(0);
			expect(outcome.performed).toBe(value === false ? 0 : 1);
			expect(outcome.rejected).toBe(value === false);
		});
		expect(run.cases).toBe(3);
	});
});

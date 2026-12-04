import { describe, expect, it } from "bun:test";
import type { GuardedComputerInterface, InputObservation } from "@opencua/core";
import { exhaustive, forAll, gen } from "@opencua/test-support";
import { createRunStepDriver } from "./step-actions.js";
import type { RunStep } from "./tool-schemas.js";

const driver = createRunStepDriver({} as unknown as GuardedComputerInterface);

function observationOf(bx: number, by: number, bw: number, bh: number, vw: number, vh: number): InputObservation {
	return {
		screenshotViewport: { bounds: { x: bx, y: by, width: bw, height: bh }, width: vw, height: vh },
	} as unknown as InputObservation;
}

describe("step-actions properties", () => {
	it.failing(
		"#given a click step and any viewport #when resolveStepAtPoint maps a point #then x and y are finite and inside the viewport pixel range (invariant inv-1557)",
		() => {
			const run = forAll(
				gen.tuple(
					gen.pick([0, -50, 100, 1e9]),
					gen.pick([0, -50, 100]),
					gen.pick([0, 1, 50, 1440]),
					gen.pick([0, 1, 50, 900]),
					gen.pick([0, 1, 2, 800, 2880]),
					gen.pick([0, 1, 2, 600, 1800]),
					gen.oneOf(gen.float(-1e6, 1e6), gen.pick([0, -50, 100, 1e9])),
					gen.oneOf(gen.float(-1e6, 1e6), gen.pick([0, -50, 100])),
				),
				([bx, by, bw, bh, vw, vh, px, py]) => {
					const step = { type: "click", target: { title: "x" } } as unknown as RunStep;
					const result = driver.resolveAtPoint(step, observationOf(bx, by, bw, bh, vw, vh), { x: px, y: py });
					const record = result as unknown as Record<string, unknown>;
					const x = record["x"];
					const y = record["y"];
					expect(typeof x).toBe("number");
					expect(typeof y).toBe("number");
					const nx = Number(x);
					const ny = Number(y);
					expect(Number.isFinite(nx)).toBe(true);
					expect(Number.isFinite(ny)).toBe(true);
					expect(nx >= 0 && nx <= Math.max(0, vw - 1)).toBe(true);
					expect(ny >= 0 && ny <= Math.max(0, vh - 1)).toBe(true);
				},
			);
			expect(run.cases).toBe(200);
		},
	);

	it("#given a step with a target #when resolveStepElement resolves it to index i #then elementIndex is i and target is gone (invariant inv-1559)", () => {
		const run = exhaustive(
			[
				["click", "perform_secondary_action", "set_value", "select_text", "scroll", "drag"],
				[0, 1, 7, 42, 999, 123456, 2147483647],
				[false, true],
			] as const,
			(type, index, withFind) => {
				const step = {
					type,
					target: { title: "Save" },
					...(withFind ? { find: { direction: "down" } } : {}),
				} as unknown as RunStep;
				const result = driver.resolve(step, index);
				expect(driver.elementIndex(result)).toBe(index);
				expect(driver.target(result)).toBeUndefined();
			},
		);
		expect(run.cases).toBe(84);
	});
});

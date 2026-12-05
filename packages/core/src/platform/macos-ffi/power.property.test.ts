import { describe, expect, it, mock } from "bun:test";
import { exhaustive, forAll, gen } from "@opencua/test-support";

import type { AssertionBinding } from "./power.js";

mock.module("./koffi.js", () => ({
	koffi: {
		load: () => ({
			func: () => () => 0,
		}),
	},
}));

mock.module("./corefoundation.js", () => ({
	withCFString: <T>(value: string, use: (ref: unknown) => T): T => use(value),
}));

const { createDisplaySleepAssertion } = await import("./power.js");

type Op = "acquire" | "release";
type CreateOutcome = "ok" | "undefined" | "throw";

interface Recorder {
	readonly binding: AssertionBinding;
	readonly created: number[];
	readonly released: number[];
}

function recorder(outcomes: readonly CreateOutcome[], releaseThrows: boolean): Recorder {
	const created: number[] = [];
	const released: number[] = [];
	let nextId = 0;
	let call = 0;
	const binding: AssertionBinding = {
		create(): number | undefined {
			const outcome = outcomes.length === 0 ? "ok" : (outcomes[call % outcomes.length] ?? "ok");
			call += 1;
			if (outcome === "throw") throw new Error("create failed");
			if (outcome === "undefined") return undefined;
			const id = nextId;
			nextId += 1;
			created.push(id);
			return id;
		},
		release(id: number): void {
			released.push(id);
			if (releaseThrows) throw new Error("release failed");
		},
	};
	return { binding, created, released };
}

describe("power display sleep assertion properties", () => {
	it("#given random acquire and release sequences ending with release #when the binding records ids #then every created id is released exactly once and nothing else is released (invariant inv-728)", () => {
		const run = forAll(
			gen.record({
				ops: gen.array(gen.pick<Op>(["acquire", "release"]), { min: 0, max: 40 }),
				outcomes: gen.array(gen.pick<CreateOutcome>(["ok", "ok", "undefined", "throw"]), { min: 0, max: 5 }),
				releaseThrows: gen.bool(0.3),
			}),
			({ ops, outcomes, releaseThrows }) => {
				const rec = recorder(outcomes, releaseThrows);
				const assertion = createDisplaySleepAssertion(rec.binding);
				for (const op of ops) {
					if (op === "acquire") assertion.acquire();
					else assertion.release();
				}
				assertion.release();
				expect(new Set(rec.released).size).toBe(rec.released.length);
				for (const id of rec.released) expect(rec.created).toContain(id);
				expect([...rec.released].sort((a, b) => a - b)).toEqual([...rec.created].sort((a, b) => a - b));
			},
			{ cases: 300 },
		);
		expect(run.cases).toBe(300);
	});

	it("#given n acquire calls #when a single release is called #then the assertion is fully released with nothing outstanding (invariant inv-732)", () => {
		const run = exhaustive<[number]>([[1, 2, 3, 4, 5, 6, 7, 8]], (n) => {
			const rec = recorder([], false);
			const assertion = createDisplaySleepAssertion(rec.binding);
			for (let i = 0; i < n; i += 1) assertion.acquire();
			assertion.release();
			expect(rec.created.length - rec.released.length).toBe(0);
			expect(rec.created.length).toBe(1);
		});
		expect(run.cases).toBe(8);
	});
});

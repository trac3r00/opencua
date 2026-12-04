import { describe, expect, it } from "bun:test";
import { forAllAsync, gen } from "@opencua/test-support";
import { Deferred, FakeGuardedComputer } from "./protocol-test-harness.js";

type Op = {
	readonly pid: number;
	readonly gated: boolean;
	readonly tree: boolean;
	readonly probe: boolean;
	readonly error: boolean;
	readonly resolveNow: boolean;
	readonly choice: number;
};

interface Pending {
	readonly op: Op;
	readonly gate: Deferred<void>;
	readonly result: Promise<boolean>;
}

const opGen = gen.record<Op>({
	pid: gen.pick([1234, 5678]),
	gated: gen.bool(0.4),
	tree: gen.bool(0.75),
	probe: gen.bool(0.25),
	error: gen.bool(0.2),
	resolveNow: gen.bool(0.5),
	choice: gen.int(0, 50),
});

describe("FakeGuardedComputer input observations", () => {
	it("#given interleaved gated and ungated getAppState calls with stateError injections #when each call completes #then generations strictly increase and getInputObservation tracks the latest successful non-probe tree read or is undefined after an error (invariant inv-1483)", async () => {
		const run = await forAllAsync(
			gen.array(opGen, { min: 0, max: 25 }),
			async (ops) => {
				const fake = new FakeGuardedComputer();
				let lastGen = 0;
				const model = new Map<number, number>();
				const start = (op: Op): Promise<boolean> =>
					fake.getAppState(op.pid, { includeAccessibilityTree: op.tree, probe: op.probe }).then(
						() => true,
						() => false,
					);
				const check = (op: Op, ok: boolean): void => {
					const obs = fake.getInputObservation(op.pid);
					if (op.error) {
						expect(ok).toBe(false);
						expect(obs).toBeUndefined();
						model.delete(op.pid);
						return;
					}
					expect(ok).toBe(true);
					if (op.tree && !op.probe) {
						expect(obs).toBeDefined();
						if (obs === undefined) return;
						expect(obs.pid).toBe(op.pid);
						expect(obs.generation).toBeGreaterThan(lastGen);
						lastGen = obs.generation;
						model.set(op.pid, obs.generation);
					} else {
						expect(obs?.generation).toBe(model.get(op.pid));
					}
				};
				const pending: Pending[] = [];
				const resolveOne = async (index: number): Promise<void> => {
					const [entry] = pending.splice(index % pending.length, 1);
					if (entry === undefined) return;
					if (entry.op.error) fake.stateError = new Error("boom");
					entry.gate.resolve(undefined);
					check(entry.op, await entry.result);
				};
				for (const op of ops) {
					if (op.gated) {
						const gate = new Deferred<void>();
						fake.stateGate = gate;
						pending.push({ op, gate, result: start(op) });
					} else {
						if (op.error) fake.stateError = new Error("boom");
						check(op, await start(op));
					}
					if (op.resolveNow && pending.length > 0) await resolveOne(op.choice);
				}
				while (pending.length > 0) await resolveOne(0);
			},
			{ cases: 150 },
		);
		expect(run.cases).toBe(150);
	});
});

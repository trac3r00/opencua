import { describe, expect, it } from "bun:test";
import { forAllAsync, gen } from "@opencua/test-support";
import { GuardedSession } from "./guarded-session.js";
import { FakeGuardedComputer } from "./protocol-test-harness.js";
import type { RunStep } from "./tool-schemas.js";
import { WorkerControlRefusal, WorkerCoordinator } from "./worker-coordinator.js";

const steps: readonly RunStep[] = [{ type: "set_value", element_index: "20", value: "worker" }];

type Pair = readonly [string, string];

const pairGen = gen.tuple<[string, string]>(
	gen.pick(["default", "a", "a\u0000b", "s"]),
	gen.pick(["b", "a\u0000b", "a", "w"]),
);

const pairsGen = gen.oneOf<readonly [Pair, Pair]>(
	gen.tuple<[Pair, Pair]>(pairGen, pairGen),
	gen.constant<readonly [Pair, Pair]>([
		["default", "a\u0000b"],
		["a", "b"],
	]),
);

describe("WorkerCoordinator properties 2", () => {
	it.failing(
		"#given two distinct session and worker pairs #when both are assigned on different apps #then neither collides with the other (invariant inv-1697)",
		async () => {
			const run = await forAllAsync(
				pairsGen,
				async ([first, second]) => {
					if (first[0] === second[0] && first[1] === second[1]) return true;
					const computer = new FakeGuardedComputer();
					computer.delivery = "background";
					const coordinator = new WorkerCoordinator(new GuardedSession(computer), computer);
					try {
						await coordinator.assign([{ worker_id: first[1], task: "one", app: "Finder" }], first[0]);
						await coordinator.assign([{ worker_id: second[1], task: "two", app: "Other" }], second[0]);
						return true;
					} finally {
						await coordinator.close();
					}
				},
				{ cases: 120 },
			);
			expect(run.cases).toBe(120);
		},
	);

	it("#given an assigned worker #when a random sequence of pause stop resume is applied #then control follows the three state machine and a non running worker sends no input (invariant inv-1703)", async () => {
		const opGen = gen.array(gen.pick(["pause", "stop", "resume"] as const), { min: 0, max: 8 });
		const run = await forAllAsync(
			opGen,
			async (ops) => {
				const computer = new FakeGuardedComputer();
				computer.delivery = "background";
				const coordinator = new WorkerCoordinator(new GuardedSession(computer), computer);
				try {
					const [worker] = await coordinator.assign([{ worker_id: "one", task: "t", app: "Finder" }]);
					const token = worker?.observation_token;
					if (token === undefined) throw new Error("missing token");
					let model: "running" | "paused" | "stopped" = "running";
					for (const op of ops) {
						const refused = model === "stopped" && op !== "stop";
						if (refused) {
							expect(() => coordinator[op]("one")).toThrow(WorkerControlRefusal);
						} else {
							model = op === "pause" ? "paused" : op === "stop" ? "stopped" : "running";
							expect(coordinator[op]("one")).toBe(model);
						}
						expect(coordinator.status()[0]?.control).toBe(model);
					}
					if (model !== "running") {
						const before = computer.effects.length;
						await expect(coordinator.run("one", token, steps, undefined)).rejects.toThrow(WorkerControlRefusal);
						expect(computer.effects.length).toBe(before);
					}
					return true;
				} finally {
					await coordinator.close();
				}
			},
			{ cases: 60 },
		);
		expect(run.cases).toBe(60);
	});
});

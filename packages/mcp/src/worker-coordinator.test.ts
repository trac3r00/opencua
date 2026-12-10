import { describe, expect, it } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WindowClaims, currentCursorIdentity, currentInputScope } from "@opencua/core";
import { copyForMatch, vi, whenSettled } from "@opencua/test-support";
import { GuardedSession } from "./guarded-session.js";
import * as notify from "./notify.js";
import { Deferred, FakeGuardedComputer } from "./protocol-test-harness.js";
import type { RunStep } from "./tool-schemas.js";
import { withWindowClaims } from "./window-claim-gate.js";
import { WorkerCoordinator } from "./worker-coordinator.js";
import { fileWorkerRegistry } from "./worker-registry.js";

const steps: readonly RunStep[] = [{ type: "set_value", element_index: "20", value: "worker" }];

describe("WorkerCoordinator #given a failed assignment #when sibling reads remain pending #then ownership stays reserved", () => {
	it("waits for all observations before rolling back the assignment batch", async () => {
		const computer = new FakeGuardedComputer();
		computer.delivery = "background";
		const session = new GuardedSession(computer);
		const coordinator = new WorkerCoordinator(session, computer);
		const reading = new Deferred<void>();
		const finish = new Deferred<void>();
		const observe = session.observe.bind(session);
		vi.spyOn(session, "observe").mockImplementation(async (request) => {
			if (request.app === "1234") {
				throw new Error("first app unavailable");
			}
			reading.resolve();
			await finish.promise;
			return observe(request);
		});
		const assignment = coordinator.assign([
			{ worker_id: "one", task: "first", app: "Finder" },
			{ worker_id: "two", task: "second", app: "Other" },
		]);
		const failure = whenSettled(assignment, (settled) => expect(settled).rejects.toThrow("first app unavailable"));
		try {
			await reading.promise;
			await expect(coordinator.assign([{ worker_id: "three", task: "overlapping", app: "Other" }])).rejects.toThrow(
				/already owned/,
			);
			expect(() => coordinator.release("two")).toThrow(/busy/);
		} finally {
			finish.resolve();
			await failure;
			expect(coordinator.status()).toEqual([]);
			await coordinator.close();
		}
	});
});

class CursorObservationComputer extends FakeGuardedComputer {
	readonly observedCursors: (string | undefined)[] = [];

	override async getAppState(...args: Parameters<FakeGuardedComputer["getAppState"]>) {
		this.observedCursors.push(currentCursorIdentity());
		return super.getAppState(...args);
	}
}

class RelaunchedComputer extends FakeGuardedComputer {
	finderPid = 1234;

	override async listApps() {
		return (await super.listApps()).map((app) => (app.name === "Finder" ? { ...app, pid: this.finderPid } : app));
	}
}

describe("WorkerCoordinator #given a worker cursor #when observing #then feedback stays attributed and status stays compact", () => {
	it("scopes assignment and recovery observations without repeating cached images in status", async () => {
		const computer = new CursorObservationComputer();
		const coordinator = new WorkerCoordinator(new GuardedSession(computer), computer);
		try {
			const [assigned] = await coordinator.assign([{ worker_id: "one", task: "edit note", app: "Finder" }]);
			if (assigned === undefined) throw new Error("missing assignment");
			await coordinator.observe("one");

			expect(computer.observedCursors).toEqual([assigned.cursor_id, assigned.cursor_id]);
			expect(coordinator.status()[0]).not.toHaveProperty("observation");
		} finally {
			await coordinator.close();
		}
	});
});

describe("WorkerCoordinator #given a worker run #when it succeeds or rejects #then status retains bounded report-back", () => {
	it("records successful result text and clears it when released", async () => {
		const computer = new FakeGuardedComputer();
		const coordinator = new WorkerCoordinator(new GuardedSession(computer), computer);
		try {
			const [worker] = await coordinator.assign([{ worker_id: "one", task: "edit note", app: "Finder" }]);
			if (worker?.observation_token === undefined) throw new Error("missing worker token");

			await coordinator.run("one", worker.observation_token, steps, undefined);
			expect(coordinator.status()[0]?.lastRun).toMatchObject({ ok: true, stepCount: 1 });
			expect(coordinator.status()[0]?.lastRun?.text).toContain("runSteps");

			coordinator.release("one");
			expect(coordinator.status()).toEqual([]);
		} finally {
			await coordinator.close();
		}
	});

	it("records a bounded rejection and notifies once", async () => {
		const computer = new FakeGuardedComputer();
		const session = new GuardedSession(computer);
		const failure = "x".repeat(250);
		vi.spyOn(session, "runSteps").mockRejectedValue(new Error(failure));
		const coordinator = new WorkerCoordinator(session, computer);
		const notification = vi.spyOn(notify, "postNotification").mockImplementation(() => undefined);
		try {
			const [worker] = await coordinator.assign([{ worker_id: "one", task: "edit note", app: "Finder" }]);
			if (worker?.observation_token === undefined) throw new Error("missing worker token");

			await expect(coordinator.run("one", worker.observation_token, steps, undefined)).rejects.toThrow();
			expect(coordinator.status()[0]?.lastRun).toMatchObject({
				ok: false,
				stepCount: 1,
				errorSummary: failure.slice(0, 200),
			});
			expect(notification).toHaveBeenCalledTimes(1);
			expect(notification).toHaveBeenCalledWith("opencua", `worker one task failed: ${failure.slice(0, 120)}`);
		} finally {
			notification.mockRestore();
			await coordinator.close();
		}
	});

	it("does not expose lastRun for a fresh worker", async () => {
		const computer = new FakeGuardedComputer();
		const coordinator = new WorkerCoordinator(new GuardedSession(computer), computer);
		try {
			await coordinator.assign([{ worker_id: "one", task: "edit note", app: "Finder" }]);
			expect(coordinator.status()[0]).not.toHaveProperty("lastRun");
		} finally {
			await coordinator.close();
		}
	});
});

describe("WorkerCoordinator #given an app relaunch #when refreshing a task #then ownership cannot migrate to a new PID", () => {
	it("refuses to observe the replacement process until the coordinator assigns it explicitly", async () => {
		const computer = new RelaunchedComputer();
		const coordinator = new WorkerCoordinator(new GuardedSession(computer), computer);
		try {
			await coordinator.assign([{ worker_id: "one", task: "edit note", app: "Finder" }]);
			const reads = computer.stateOptions.length;
			computer.finderPid = 7777;

			await expect(coordinator.observe("one")).rejects.toThrow();
			expect(computer.stateOptions).toHaveLength(reads);
			expect(computer.effects).toEqual([]);
		} finally {
			await coordinator.close();
		}
	});
});

describe("WorkerCoordinator #given cancellation #when a chain is interrupted #then later worker steps send no input", () => {
	it("keeps cancellation effective through the worker cursor scope", async () => {
		const computer = new FakeGuardedComputer();
		const coordinator = new WorkerCoordinator(new GuardedSession(computer), computer);
		const abort = new AbortController();
		try {
			const [assigned] = await coordinator.assign([{ worker_id: "one", task: "type then submit", app: "Finder" }]);
			if (assigned?.observation_token === undefined) throw new Error("missing worker token");
			computer.inputGate = async () => abort.abort();

			const run = await coordinator.run(
				"one",
				assigned.observation_token,
				[
					{ type: "type_text", text: "first" },
					{ type: "press_keys", keys: ["return"] },
				],
				undefined,
				{},
				{ signal: abort.signal },
			);
			const text = run.result.content.find((item) => item.type === "text");
			if (text?.type !== "text") throw new Error("missing worker result");
			const result: unknown = JSON.parse(text.text);

			expect(result).toMatchObject({ runSteps: { stoppedEarly: true } });
			expect(computer.targetedInputs.map(({ effect }) => effect.kind)).toEqual(["type"]);
			expect(coordinator.status()[0]?.busy).toBe(false);
		} finally {
			await coordinator.close();
		}
	});
});

describe("WorkerCoordinator #given attended delivery #when workers run concurrently #then gestures remain serialized", () => {
	it("preserves the session input lane and both cursor identities", async () => {
		const computer = new FakeGuardedComputer();
		computer.delivery = "attended";
		const coordinator = new WorkerCoordinator(new GuardedSession(computer), computer);
		const events: { phase: string; pid: number | undefined; cursor: string | undefined }[] = [];
		computer.inputGate = async () => {
			const pid = currentInputScope()?.target?.pid;
			const cursor = currentCursorIdentity();
			events.push({ phase: "start", pid, cursor });
			await Promise.resolve();
			events.push({ phase: "finish", pid, cursor });
		};
		try {
			const workers = await coordinator.assign([
				{ worker_id: "one", task: "first gesture", app: "Finder" },
				{ worker_id: "two", task: "second gesture", app: "Other" },
			]);

			await Promise.all(
				workers.map((worker) => {
					if (worker.observation_token === undefined) throw new Error("missing worker token");
					return coordinator.run(
						worker.worker_id,
						worker.observation_token,
						[{ type: "type_text", text: worker.worker_id }],
						undefined,
					);
				}),
			);

			expect(events).toEqual([
				{ phase: "start", pid: 1234, cursor: workers[0]?.cursor_id },
				{ phase: "finish", pid: 1234, cursor: workers[0]?.cursor_id },
				{ phase: "start", pid: 5678, cursor: workers[1]?.cursor_id },
				{ phase: "finish", pid: 5678, cursor: workers[1]?.cursor_id },
			]);
		} finally {
			await coordinator.close();
		}
	});
});

describe("WorkerCoordinator #given approved apps #when workers are assigned #then each receives an attributed cursor and token", () => {
	it("assigns distinct worker identities and keeps input targeted", async () => {
		const computer = new FakeGuardedComputer();
		const session = new GuardedSession(computer);
		const coordinator = new WorkerCoordinator(session, computer);
		try {
			const assigned = await coordinator.assign([
				{ worker_id: "one", task: "edit note", app: "Finder" },
				{ worker_id: "two", task: "edit other", app: "Other" },
			]);
			const firstAssignment = assigned[0];
			if (firstAssignment === undefined || firstAssignment.observation === undefined) {
				throw new Error("assignment was unexpectedly missing its observation");
			}
			expect(assigned.map(({ cursor_id }) => cursor_id)).toHaveLength(2);
			expect(new Set(assigned.map(({ observation_token }) => observation_token)).size).toBe(2);
			expect(assigned.map(({ worker_id, task, app }) => ({ worker_id, task, app }))).toEqual([
				{ worker_id: "one", task: "edit note", app: "Finder" },
				{ worker_id: "two", task: "edit other", app: "Other" },
			]);
			expect(firstAssignment.observation.content.some((content) => content.type === "image")).toBe(false);
			expect(computer.stateOptions[0]).toMatchObject({
				includeAccessibilityTree: true,
				includeScreenshot: false,
			});
			expect(coordinator.status().every(({ busy }) => !busy)).toBe(true);
		} finally {
			await coordinator.close();
		}
	});
});

describe("WorkerCoordinator #given a PID alias #when assigning overlapping apps #then no worker state is changed", () => {
	it("rejects aliases and duplicate worker ids before observation", async () => {
		const computer = new FakeGuardedComputer();
		const session = new GuardedSession(computer);
		const coordinator = new WorkerCoordinator(session, computer);
		try {
			await expect(
				coordinator.assign([
					{ worker_id: "one", task: "first", app: "Finder" },
					{ worker_id: "two", task: "second", app: "1234" },
				]),
			).rejects.toThrow(/already owned/);
			expect(coordinator.status()).toEqual([]);
			expect(computer.stateOptions).toEqual([]);
			await expect(
				coordinator.assign([
					{ worker_id: "same", task: "first", app: "Finder" },
					{ worker_id: "same", task: "second", app: "Other" },
				]),
			).rejects.toThrow(/already assigned/);
			expect(coordinator.status()).toEqual([]);
			expect(computer.stateOptions).toEqual([]);
		} finally {
			await coordinator.close();
		}
	});
});

describe("WorkerCoordinator #given two assigned workers #when tokens are used #then tokens cannot cross workers and refresh after execution", () => {
	it("rejects a foreign token without input and consumes each successor token once", async () => {
		const computer = new FakeGuardedComputer();
		const session = new GuardedSession(computer);
		const coordinator = new WorkerCoordinator(session, computer);
		try {
			const [one, two] = await coordinator.assign([
				{ worker_id: "one", task: "first", app: "Finder" },
				{ worker_id: "two", task: "second", app: "Other" },
			]);
			if (
				one === undefined ||
				one.observation_token === undefined ||
				two === undefined ||
				two.observation_token === undefined
			) {
				throw new Error("assignments were unexpectedly missing tokens");
			}
			await expect(coordinator.run("one", two.observation_token, steps, undefined)).rejects.toThrow(
				/not belong to worker/,
			);
			expect(computer.effects).toEqual([]);
			const firstRun = await coordinator.run("one", one.observation_token, steps, undefined);
			const refreshed = firstRun.observation_token;
			expect(refreshed).toEqual(expect.any(String));
			const secondRun = await coordinator.run("one", refreshed ?? "", steps, undefined);
			expect(secondRun.observation_token).not.toBe(refreshed);
			expect(computer.effects).toHaveLength(2);
			await expect(coordinator.run("one", one.observation_token, steps, undefined)).rejects.toThrow(
				/not belong to worker/,
			);
		} finally {
			await coordinator.close();
		}
	});
});

describe("WorkerCoordinator #given a run produces no successor token #when the worker observes again #then fresh attributed context is returned", () => {
	it("refreshes the worker token and returns requested observation options", async () => {
		const computer = new FakeGuardedComputer();
		const session = new GuardedSession(computer);
		const coordinator = new WorkerCoordinator(session, computer);
		try {
			const [worker] = await coordinator.assign([{ worker_id: "one", task: "edit note", app: "Finder" }]);
			if (worker === undefined || worker.observation_token === undefined) {
				throw new Error("assignment was unexpectedly missing its observation token");
			}
			computer.windowIdAfterAction = 72;
			const run = await coordinator.run("one", worker.observation_token, steps, undefined);
			expect(run.observation_token).toBeUndefined();
			const observed = await coordinator.observe("one", { includeScreenshot: false, maxElements: 4 });
			expect(copyForMatch(observed)).toMatchObject({
				worker_id: "one",
				task: "edit note",
				app: "Finder",
				cursor_id: worker.cursor_id,
				observation_token: expect.any(String),
			});
			expect(observed.result.content.some((content) => content.type === "image")).toBe(false);
			expect(computer.stateOptions.at(-1)).toMatchObject({
				includeAccessibilityTree: true,
				includeScreenshot: false,
				maxElements: 4,
			});
			expect(coordinator.status()[0]?.observation_token).toBe(observed.observation_token);
		} finally {
			await coordinator.close();
		}
	});
});

describe("WorkerCoordinator #given a worker run is pending #when release is requested #then ownership remains until completion", () => {
	it("rejects busy release and releases the app after completion", async () => {
		const computer = new FakeGuardedComputer();
		const session = new GuardedSession(computer);
		const coordinator = new WorkerCoordinator(session, computer);
		let resolveInput: (() => void) | undefined;
		let inputStarted: (() => void) | undefined;
		const started = new Promise<void>((resolve) => {
			inputStarted = resolve;
		});
		computer.inputGate = async () => {
			inputStarted?.();
			await new Promise<void>((resolve) => {
				resolveInput = resolve;
			});
		};
		try {
			const [worker] = await coordinator.assign([{ worker_id: "one", task: "first", app: "Finder" }]);
			if (worker === undefined || worker.observation_token === undefined) {
				throw new Error("assignment was unexpectedly empty");
			}
			const run = coordinator.run(
				"one",
				worker.observation_token,
				[{ type: "type_text", text: "pending" }],
				undefined,
			);
			await started;
			expect(() => coordinator.release("one")).toThrow(/busy/);
			await expect(coordinator.assign([{ worker_id: "two", task: "same app", app: "1234" }])).rejects.toThrow(
				/already owned/,
			);
			resolveInput?.();
			await run;
			coordinator.release("one");
			expect(coordinator.status()).toEqual([]);
		} finally {
			resolveInput?.();
			await coordinator.close();
		}
	});
});

describe("WorkerCoordinator #given a worker #when it is assigned or observed #then the observation stays bounded", () => {
	it("hands the worker a 250-element table on assign and caps observe at 250 unless asked otherwise", async () => {
		const computer = new FakeGuardedComputer();
		computer.delivery = "background";
		const session = new GuardedSession(computer);
		const coordinator = new WorkerCoordinator(session, computer);
		const requests: Parameters<GuardedSession["observe"]>[0][] = [];
		const observe = session.observe.bind(session);
		vi.spyOn(session, "observe").mockImplementation(async (request) => {
			requests.push(request);
			return observe(request);
		});
		try {
			await coordinator.assign([{ worker_id: "one", task: "read", app: "Finder" }]);
			await coordinator.observe("one");
			await coordinator.observe("one", { maxElements: 40 });

			expect(requests.map(({ maxElements, elementFormat }) => ({ maxElements, elementFormat }))).toEqual([
				{ maxElements: 250, elementFormat: "table" },
				{ maxElements: 250, elementFormat: undefined },
				{ maxElements: 40, elementFormat: undefined },
			]);
		} finally {
			await coordinator.close();
		}
	});
});

/** A coordinator on a clock the test moves, with workers' leases expiring after `leaseTtlMs` idle. */
function leasedCoordinator(leaseTtlMs: number | undefined) {
	const computer = new FakeGuardedComputer();
	const session = new GuardedSession(computer);
	const clock = { now: 0 };
	const coordinator = new WorkerCoordinator(session, computer, undefined, {
		...(leaseTtlMs === undefined ? {} : { leaseTtlMs }),
		now: () => clock.now,
	});
	return { computer, session, clock, coordinator };
}

describe("WorkerCoordinator #given a lease TTL #when a worker sits idle past it #then the next conflict check releases it", () => {
	it("lets a peer take the app of a worker whose release was forgotten", async () => {
		const { clock, coordinator } = leasedCoordinator(1000);
		try {
			await coordinator.assign([{ worker_id: "forgotten", task: "edit", app: "Finder" }]);
			clock.now += 1000;
			await coordinator.assign([{ worker_id: "peer", task: "edit", app: "Finder" }]);
			expect(coordinator.status().map(({ worker_id }) => worker_id)).toEqual(["peer"]);
		} finally {
			await coordinator.close();
		}
	});

	it("keeps a worker still inside its lease", async () => {
		const { clock, coordinator } = leasedCoordinator(1000);
		try {
			await coordinator.assign([{ worker_id: "fresh", task: "edit", app: "Finder" }]);
			clock.now += 999;
			await expect(coordinator.assign([{ worker_id: "peer", task: "edit", app: "Finder" }])).rejects.toThrow(
				/already owned/,
			);
		} finally {
			await coordinator.close();
		}
	});

	it("never expires a lease when no TTL is set", async () => {
		const { clock, coordinator } = leasedCoordinator(undefined);
		try {
			await coordinator.assign([{ worker_id: "held", task: "edit", app: "Finder" }]);
			clock.now += 1e12;
			await expect(coordinator.assign([{ worker_id: "peer", task: "edit", app: "Finder" }])).rejects.toThrow(
				/already owned/,
			);
		} finally {
			await coordinator.close();
		}
	});

	it("counts the lease from the end of the worker's last run, not from its assignment", async () => {
		const { clock, coordinator } = leasedCoordinator(1000);
		try {
			const [worker] = await coordinator.assign([{ worker_id: "active", task: "edit", app: "Finder" }]);
			if (worker?.observation_token === undefined) throw new Error("missing worker token");
			clock.now += 900;
			await coordinator.run("active", worker.observation_token, steps, undefined);
			clock.now += 900;
			await expect(coordinator.assign([{ worker_id: "peer", task: "edit", app: "Finder" }])).rejects.toThrow(
				/already owned/,
			);
		} finally {
			await coordinator.close();
		}
	});

	it("never expires a worker in the middle of a run", async () => {
		const { computer, clock, coordinator } = leasedCoordinator(1000);
		const started = new Deferred<void>();
		let releaseInput: (() => void) | undefined;
		computer.inputGate = async () => {
			started.resolve();
			await new Promise<void>((resolve) => {
				releaseInput = resolve;
			});
		};
		try {
			const [worker] = await coordinator.assign([{ worker_id: "running", task: "type", app: "Finder" }]);
			if (worker?.observation_token === undefined) throw new Error("missing worker token");
			const run = coordinator.run(
				"running",
				worker.observation_token,
				[{ type: "type_text", text: "x" }],
				undefined,
			);
			await started.promise;
			clock.now += 5000;
			await expect(coordinator.assign([{ worker_id: "peer", task: "edit", app: "Finder" }])).rejects.toThrow(
				/already owned/,
			);
			releaseInput?.();
			await run;
		} finally {
			releaseInput?.();
			await coordinator.close();
		}
	});

	it("never expires a worker a person took over", async () => {
		const { clock, coordinator } = leasedCoordinator(1000);
		try {
			await coordinator.assign([{ worker_id: "taken-over", task: "edit", app: "Finder" }]);
			coordinator.pause("taken-over");
			clock.now += 5000;
			await expect(coordinator.assign([{ worker_id: "peer", task: "edit", app: "Finder" }])).rejects.toThrow(
				/already owned/,
			);
		} finally {
			await coordinator.close();
		}
	});

	it("releases an expired worker when an unassigned call asks for its app", async () => {
		const { session, clock, coordinator } = leasedCoordinator(1000);
		try {
			await coordinator.assign([{ worker_id: "forgotten", task: "edit", app: "Finder" }]);
			clock.now += 1000;
			await session.observe({ app: "Finder", diffOnly: false });
			expect(coordinator.status()).toEqual([]);
		} finally {
			await coordinator.close();
		}
	});
});

const waitStep: readonly RunStep[] = [{ type: "wait_for", target: { label: "No Such Sheet" }, gone: true }];

describe("WorkerCoordinator #given Spine-Branch roles #when workers share an app #then one spine mutates and branches only read", () => {
	it("assigns a branch on the app its spine holds and reports both roles", async () => {
		const computer = new FakeGuardedComputer();
		const coordinator = new WorkerCoordinator(new GuardedSession(computer), computer);
		try {
			await coordinator.assign([{ worker_id: "spine", role: "spine", task: "edit", app: "Finder" }]);
			await coordinator.assign([{ worker_id: "reader", role: "branch", task: "read", app: "Finder" }]);
			expect(coordinator.status().map(({ worker_id, role }) => ({ worker_id, role }))).toEqual([
				{ worker_id: "spine", role: "spine" },
				{ worker_id: "reader", role: "branch" },
			]);
		} finally {
			await coordinator.close();
		}
	});

	it("refuses a second spine on the same app", async () => {
		const computer = new FakeGuardedComputer();
		const coordinator = new WorkerCoordinator(new GuardedSession(computer), computer);
		try {
			await coordinator.assign([{ worker_id: "spine", role: "spine", task: "edit", app: "Finder" }]);
			await expect(
				coordinator.assign([{ worker_id: "rival", role: "spine", task: "edit", app: "Finder" }]),
			).rejects.toThrow(/already owned/);
		} finally {
			await coordinator.close();
		}
	});

	it("refuses a branch's input step with WORKER_READ_ONLY and sends nothing", async () => {
		const computer = new FakeGuardedComputer();
		const coordinator = new WorkerCoordinator(new GuardedSession(computer), computer);
		try {
			const [branch] = await coordinator.assign([
				{ worker_id: "reader", role: "branch", task: "read", app: "Finder" },
			]);
			if (branch?.observation_token === undefined) throw new Error("missing branch token");
			await expect(coordinator.run("reader", branch.observation_token, steps, undefined)).rejects.toMatchObject({
				code: "WORKER_READ_ONLY",
				delivery: "not_sent",
			});
			expect(computer.effects).toEqual([]);
		} finally {
			await coordinator.close();
		}
	});

	it("discards a branch when its run completes, handing back no token, and leaves the spine as it was", async () => {
		const computer = new FakeGuardedComputer();
		const coordinator = new WorkerCoordinator(new GuardedSession(computer), computer);
		try {
			const [spine] = await coordinator.assign([{ worker_id: "spine", role: "spine", task: "edit", app: "Finder" }]);
			const [branch] = await coordinator.assign([
				{ worker_id: "reader", role: "branch", task: "read", app: "Finder" },
			]);
			if (spine?.observation_token === undefined || branch?.observation_token === undefined) {
				throw new Error("missing tokens");
			}
			const finished = await coordinator.run("reader", branch.observation_token, waitStep, undefined);
			expect(finished.observation_token).toBeUndefined();
			expect(
				coordinator.status().map(({ worker_id, observation_token }) => ({ worker_id, observation_token })),
			).toEqual([{ worker_id: "spine", observation_token: spine.observation_token }]);
		} finally {
			await coordinator.close();
		}
	});

	it("does not let a branch alone hold its app against an unassigned caller", async () => {
		const computer = new FakeGuardedComputer();
		const session = new GuardedSession(computer);
		const coordinator = new WorkerCoordinator(session, computer);
		try {
			await coordinator.assign([{ worker_id: "reader", role: "branch", task: "read", app: "Finder" }]);
			const observed = await session.observe({ app: "Finder", diffOnly: false });
			expect(observed.isError).not.toBe(true);
		} finally {
			await coordinator.close();
		}
	});
});

describe("WorkerCoordinator #given window claims and a shared registry #when a branch reads its spine's window #then it borrows the spine's claim and holds nothing itself", () => {
	it("reads under the spine's claim, stays out of the registry, and leaves the spine's window held when discarded", async () => {
		const directory = await realpath(await mkdtemp(join(tmpdir(), "opencua-spine-branch-")));
		const claimsFor = (ownerPid: number) =>
			new WindowClaims({ stateDir: () => directory, identify: () => "boot", ownerPid });
		const computer = new FakeGuardedComputer();
		computer.delivery = "background";
		const gated = withWindowClaims(computer, claimsFor(100));
		const registry = fileWorkerRegistry(directory, { identify: () => "boot", ownerPid: 100 });
		const coordinator = new WorkerCoordinator(new GuardedSession(gated), gated, registry);
		try {
			await coordinator.assign([{ worker_id: "spine", role: "spine", task: "edit", app: "Finder" }]);
			const [branch] = await coordinator.assign([
				{ worker_id: "reader", role: "branch", task: "read", app: "Finder" },
			]);
			if (branch?.observation_token === undefined) throw new Error("missing branch token");
			expect(registry.find("reader")).toBeUndefined();
			expect(registry.find("spine")).toBeDefined();

			await coordinator.run("reader", branch.observation_token, waitStep, undefined);
			const windowId = computer.getInputObservation(1234)?.windowId;
			if (windowId === undefined) throw new Error("missing observed window");
			expect(claimsFor(200).claim({ appPid: 1234, windowId }, "observed")).toBeDefined();
		} finally {
			await coordinator.close();
			await rm(directory, { recursive: true, force: true });
		}
	});
});

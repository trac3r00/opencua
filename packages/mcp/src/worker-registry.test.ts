import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { processStartTime } from "@opencua/core";
import { GuardedSession } from "./guarded-session.js";
import { FakeGuardedComputer } from "./protocol-test-harness.js";
import { failurePayload, normalizeToolError } from "./tool-errors.js";
import { WorkerCoordinator } from "./worker-coordinator.js";
import {
	type SharedWorkerEntry,
	appOwnedByWorker,
	fileWorkerRegistry,
	workerBusy,
	workerConflict,
	workerNotAssigned,
} from "./worker-registry.js";

let directory: string;

beforeEach(async () => {
	directory = await realpath(await mkdtemp(join(tmpdir(), "opencua-workers-")));
});

afterEach(async () => {
	await rm(directory, { recursive: true, force: true });
});

const entry = (overrides: Partial<SharedWorkerEntry> = {}): SharedWorkerEntry => ({
	worker_id: "one",
	task: "read Finder",
	app: "Finder",
	appPid: 1234,
	ownerPid: process.pid,
	...overrides,
});

/** Every pid runs as one unchanged process: the registries built with it only differ in whom they act for. */
const running = (): string => "boot";
/** Every pid but `gone` runs. */
const runningExcept =
	(gone: number) =>
	(pid: number): string | undefined =>
		pid === gone ? undefined : "boot";

/** A live holder never lets go, so a claim waits out its whole bound; a short one still retries the lock many times. */
const BUSY_LOCK_WAIT_MS = 100;

const STARTED = "1763900000.100";
const RESTARTED = "1763900500.200";
/** Which process holds each pid now, by start time; a pid left out runs nothing. */
const processes =
	(starts: Readonly<Record<number, string>>) =>
	(pid: number): string | undefined =>
		starts[pid];

function coordinator(): WorkerCoordinator {
	const computer = new FakeGuardedComputer();
	computer.delivery = "background";
	return new WorkerCoordinator(new GuardedSession(computer), computer, fileWorkerRegistry(directory));
}

describe("#given the shared worker registry #when processes claim workers #then an app has one owner", () => {
	it("finds and releases a claim", () => {
		const registry = fileWorkerRegistry(directory);
		registry.claim([entry()]);
		expect(registry.find("one")?.appPid).toBe(1234);
		registry.release("one");
		expect(registry.find("one")).toBeUndefined();
	});

	it("refuses a worker id or app another live process holds, and frees the claims of a process that exited", () => {
		const live = fileWorkerRegistry(directory, { identify: running });
		live.claim([entry({ ownerPid: 999_999 })]);
		expect(() => live.claim([entry({ worker_id: "two" })])).toThrow(/already owned by worker "one"/);
		expect(() => live.claim([entry({ appPid: 42 })])).toThrow(/already assigned by another opencua session/);
		const afterExit = fileWorkerRegistry(directory, { identify: runningExcept(999_999) });
		expect(afterExit.find("one")).toBeUndefined();
		afterExit.claim([entry({ worker_id: "two" })]);
		expect(afterExit.find("two")?.ownerPid).toBe(process.pid);
	});

	it("#given another process holds window 71 of an app #when windows of that app are claimed #then only another window is granted", () => {
		const live = fileWorkerRegistry(directory, { identify: running });
		live.claim([entry({ ownerPid: 999_999, windowId: 71 })]);
		expect(() => live.claim([entry({ worker_id: "same", windowId: 71 })])).toThrow(
			/window 71 of app "Finder" is already owned by worker "one" in another opencua session/,
		);
		expect(() => live.claim([entry({ worker_id: "whole" })])).toThrow(/already owned by worker "one"/);
		live.claim([entry({ worker_id: "two", windowId: 72 })]);
		expect(live.find("two")?.windowId).toBe(72);
	});

	it("#given another process holds a whole app #when a window of it is claimed #then it is refused", () => {
		const live = fileWorkerRegistry(directory, { identify: running });
		live.claim([entry({ ownerPid: 999_999 })]);
		expect(() => live.claim([entry({ worker_id: "two", windowId: 72 })])).toThrow(/already owned by worker "one"/);
	});

	it("#given two coordinators in different processes #when both assign the same window #then the second is refused", async () => {
		const first = new FakeGuardedComputer();
		const second = new FakeGuardedComputer();
		second.windowId = 72;
		const one = new WorkerCoordinator(
			new GuardedSession(first),
			first,
			fileWorkerRegistry(directory, { identify: running, ownerPid: 111 }),
		);
		const two = new WorkerCoordinator(
			new GuardedSession(second),
			second,
			fileWorkerRegistry(directory, { identify: running, ownerPid: 222 }),
		);
		try {
			await one.assign([{ worker_id: "one", task: "read", app: "Finder", window_id: 71 }]);
			await expect(two.assign([{ worker_id: "two", task: "write", app: "Finder", window_id: 71 }])).rejects.toThrow(
				/window 71 of app "Finder" is already owned by worker "one" in another opencua session/,
			);
			const [other] = await two.assign([{ worker_id: "two", task: "write", app: "Finder", window_id: 72 }]);
			expect(other?.window_id).toBe(72);
			expect(second.stateOptions.at(-1)?.windowId).toBe(72);
			expect(second.getInputObservation(1234)?.windowId).toBe(72);
		} finally {
			await one.close();
			await two.close();
		}
	});

	it("takes over a lock a crashed process left behind", async () => {
		await writeFile(join(directory, "registry.json"), JSON.stringify({ workers: [] }));
		await mkdir(join(directory, "registry.lock"));
		const old = new Date(Date.now() - 60_000);
		await utimes(join(directory, "registry.lock"), old, old);
		fileWorkerRegistry(directory).claim([entry()]);
		expect(fileWorkerRegistry(directory).find("one")?.worker_id).toBe("one");
	});

	it.each([
		["not JSON", '{"workers": [', /is not valid JSON/],
		["not a worker list", JSON.stringify({ workers: [{ worker_id: 1 }] }), /does not hold a valid worker list/],
	])(
		"#given a registry file that is %s #when it is read #then it throws instead of looking empty",
		async (_, text, error) => {
			await writeFile(join(directory, "registry.json"), text);
			const registry = fileWorkerRegistry(directory);
			expect(() => registry.find("one")).toThrow(error);
			expect(() => registry.claim([entry()])).toThrow(error);
			expect(await readFile(join(directory, "registry.json"), "utf8")).toBe(text);
		},
	);

	it("#given an old lock whose owner is still alive #when another process claims #then the lock is not stolen", async () => {
		const lock = join(directory, "registry.lock");
		const holder = `${process.pid} other-holder`;
		await mkdir(lock);
		await writeFile(join(lock, "owner"), holder);
		const old = new Date(Date.now() - 60_000);
		await utimes(lock, old, old);

		expect(() => fileWorkerRegistry(directory, { lockWaitMs: BUSY_LOCK_WAIT_MS }).claim([entry()])).toThrow(
			/registry is busy/,
		);

		expect(await readFile(join(lock, "owner"), "utf8")).toBe(holder);
		expect(fileWorkerRegistry(directory).find("one")).toBeUndefined();
	});

	it("#given a lock whose owner exited #when another process claims #then it takes the lock over at once", async () => {
		const lock = join(directory, "registry.lock");
		await mkdir(lock);
		await writeFile(join(lock, "owner"), "999999 exited-holder");

		fileWorkerRegistry(directory, { identify: runningExcept(999_999) }).claim([entry()]);

		expect(fileWorkerRegistry(directory, { identify: running }).find("one")?.worker_id).toBe("one");
	});

	it("#given a holder whose lock another process took #when the holder finishes #then the other process's lock stays", () => {
		fileWorkerRegistry(directory, { identify: running }).claim([entry()]);
		const owner = join(directory, "registry.lock", "owner");
		const successor = "1 successor";
		// Processes are identified while the lock is held, so this stands in for another process taking the lock mid-work.
		const preempted = fileWorkerRegistry(directory, {
			identify: () => {
				writeFileSync(owner, successor);
				return running();
			},
		});

		preempted.claim([entry({ worker_id: "two", appPid: 42 })]);

		expect(readFileSync(owner, "utf8")).toBe(successor);
	});
});

describe("#given a claim or run recorded for a pid #when another process holds that pid now #then the record is stale", () => {
	it("#given a claim by a session that exited #when a new session reuses its pid #then it does not inherit the worker", () => {
		fileWorkerRegistry(directory, { identify: processes({ 500: STARTED }), ownerPid: 500 }).claim([
			entry({ ownerPid: 500 }),
		]);

		const reused = fileWorkerRegistry(directory, { identify: processes({ 500: RESTARTED }), ownerPid: 500 });

		expect(reused.find("one")).toBeUndefined();
		expect(() => reused.beginRun("one")).toThrow(/is not assigned/);
	});

	it("#given a claim by a session that exited #when an unrelated process reuses its pid #then the app is free for another session", () => {
		fileWorkerRegistry(directory, { identify: processes({ 500: STARTED }), ownerPid: 500 }).claim([
			entry({ ownerPid: 500 }),
		]);

		const other = fileWorkerRegistry(directory, {
			identify: processes({ 500: RESTARTED, 600: STARTED }),
			ownerPid: 600,
		});

		expect(other.holder(1234)).toBeUndefined();
		other.claim([entry({ worker_id: "two", ownerPid: 600 })]);
		expect(other.find("two")?.ownerPid).toBe(600);
	});

	it("#given the claiming session still runs #when another session reads the registry #then the claim holds", () => {
		const both = processes({ 500: STARTED, 600: STARTED });
		fileWorkerRegistry(directory, { identify: both, ownerPid: 500 }).claim([entry({ ownerPid: 500 })]);

		const other = fileWorkerRegistry(directory, { identify: both, ownerPid: 600 });

		expect(other.holder(1234)?.worker_id).toBe("one");
		expect(() => other.claim([entry({ worker_id: "two", ownerPid: 600 })])).toThrow(/already owned by worker "one"/);
	});

	it("#given a run by a session that exited #when its pid is reused #then the worker is idle and its owner can release it", () => {
		const both = processes({ 500: STARTED, 600: STARTED });
		fileWorkerRegistry(directory, { identify: both, ownerPid: 500 }).claim([entry({ ownerPid: 500 })]);
		fileWorkerRegistry(directory, { identify: both, ownerPid: 600 }).beginRun("one");
		expect(() => fileWorkerRegistry(directory, { identify: both, ownerPid: 500 }).release("one")).toThrow(
			/running in another opencua session/,
		);

		const owner = fileWorkerRegistry(directory, {
			identify: processes({ 500: STARTED, 600: RESTARTED }),
			ownerPid: 500,
		});

		expect(owner.find("one")?.busy).toBeUndefined();
		owner.release("one");
		expect(owner.find("one")).toBeUndefined();
	});

	it("#given a lock whose holder's pid was reused #when another session claims #then it takes the lock over at once", async () => {
		const lock = join(directory, "registry.lock");
		await mkdir(lock);
		await writeFile(join(lock, "owner"), `500 crashed-holder ${STARTED}`);

		const other = fileWorkerRegistry(directory, {
			identify: processes({ 500: RESTARTED, 600: STARTED }),
			ownerPid: 600,
		});
		other.claim([entry({ ownerPid: 600 })]);

		expect(other.find("one")?.ownerPid).toBe(600);
	});

	it("#given a lock whose holder still runs as the same process #when another session claims #then the lock is not stolen", async () => {
		const lock = join(directory, "registry.lock");
		const holder = `500 live-holder ${STARTED}`;
		await mkdir(lock);
		await writeFile(join(lock, "owner"), holder);
		const old = new Date(Date.now() - 60_000);
		await utimes(lock, old, old);

		const other = fileWorkerRegistry(directory, {
			identify: processes({ 500: STARTED, 600: STARTED }),
			ownerPid: 600,
			lockWaitMs: BUSY_LOCK_WAIT_MS,
		});

		expect(() => other.claim([entry({ ownerPid: 600 })])).toThrow(/registry is busy/);
		expect(await readFile(join(lock, "owner"), "utf8")).toBe(holder);
	});

	it("#given a claim an older opencua wrote without a start time #when its owner still runs #then the claim holds", async () => {
		await writeFile(join(directory, "registry.json"), JSON.stringify({ workers: [entry({ ownerPid: 500 })] }));

		const other = fileWorkerRegistry(directory, {
			identify: processes({ 500: STARTED, 600: STARTED }),
			ownerPid: 600,
		});

		expect(other.holder(1234)?.worker_id).toBe("one");
	});

	it("#given a claim without a start time that names this session's pid #when this session reads it #then it is not its own", async () => {
		await writeFile(join(directory, "registry.json"), JSON.stringify({ workers: [entry({ ownerPid: 500 })] }));

		const reused = fileWorkerRegistry(directory, { identify: processes({ 500: STARTED }), ownerPid: 500 });

		expect(reused.find("one")).toBeUndefined();
	});

	it("#given this process claims and runs a worker #when the registry file is read #then both carry its kernel start time", () => {
		const registry = fileWorkerRegistry(directory);
		registry.claim([entry()]);
		registry.beginRun("one");

		const written = JSON.parse(readFileSync(join(directory, "registry.json"), "utf8")).workers[0];

		const started = processStartTime(process.pid);
		expect(started).toMatch(/^\d+\.\d+$/);
		expect(written.ownerStartedAt).toBe(started);
		expect(written.busy.startedAt).toBe(started);
		expect(registry.find("one")?.busy?.pid).toBe(process.pid);
	});
});

describe("#given a worker assigned by one opencua process #when a subagent's own process uses it #then it works there", () => {
	it("observes it from another coordinator, keeps the claim when that one closes, and forgets it once released", async () => {
		const parent = coordinator();
		const subagent = coordinator();
		try {
			await parent.assign([{ worker_id: "one", task: "read Finder", app: "Finder", agent_name: "sub" }]);

			const observed = await subagent.observe("one");

			expect(observed.observation_token).toEqual(expect.any(String));
			expect(observed.cursor_owner.agentName).toBe("sub");
			await subagent.close();
			expect(fileWorkerRegistry(directory).find("one")).toBeDefined();
			parent.release("one");
			const later = coordinator();
			await expect(later.observe("one")).rejects.toThrow(/is not assigned/);
			await later.close();
		} finally {
			await parent.close();
		}
	});
});

describe("#given a worker assigned by another process #when the subagent runs steps for it #then they run there", () => {
	it("accepts the token the subagent observed and runs its steps", async () => {
		const parent = coordinator();
		const subagent = coordinator();
		try {
			await parent.assign([{ worker_id: "one", task: "fill Finder", app: "Finder" }]);
			const observed = await subagent.observe("one");

			const run = await subagent.run(
				"one",
				observed.observation_token ?? "",
				[{ type: "set_value", element_index: "20", value: "worker" }],
				undefined,
			);

			expect(run.worker_id).toBe("one");
			expect(run.result.isError).not.toBe(true);
		} finally {
			await subagent.close();
			await parent.close();
		}
	});
});

describe("#given a worker lookup that fails before anything is sent #when the error is reported #then retrying is safe", () => {
	it.each([
		["WORKER_NOT_ASSIGNED", workerNotAssigned("w")],
		["WORKER_BUSY", workerBusy("w")],
		["WORKER_CONFLICT", workerConflict('app "Finder" is already owned')],
		[
			"APP_OWNED_BY_WORKER",
			appOwnedByWorker('app "Finder" is owned by worker "one"; act through run_worker for that worker'),
		],
	])("#given a thrown %s failure #when normalized #then the code is read from its fields", (code, failure) => {
		const normalized = normalizeToolError({
			isError: true,
			content: [{ type: "text", text: JSON.stringify({ error: failure.message, ...failurePayload(failure) }) }],
		});
		const text = normalized.content[0]?.type === "text" ? normalized.content[0].text : "";
		expect(JSON.parse(text)).toMatchObject({ code, retry: "safe", disposition: { delivery: "not_sent" } });
	});

	it("#given another session holds the app or the worker is unknown #when the registry refuses #then it throws the typed failure", () => {
		fileWorkerRegistry(directory).claim([entry({ ownerPid: 1 })]);
		const registry = fileWorkerRegistry(directory);
		expect(() => registry.claim([entry({ worker_id: "two" })])).toThrow(
			expect.objectContaining({ code: "WORKER_CONFLICT", delivery: "not_sent", retry: "safe" }),
		);
		expect(() => registry.beginRun("missing")).toThrow(
			expect.objectContaining({ code: "WORKER_NOT_ASSIGNED", evidence: { worker_id: "missing" } }),
		);
	});

	it.each([
		["worker-owned-elsewhere", "WORKER_OWNED_ELSEWHERE"],
		["worker-running-elsewhere", "WORKER_RUNNING_ELSEWHERE"],
	])(
		"#given a lease refusal with reason %s #when normalized #then its code is %s and retry is safe",
		(reason, code) => {
			const normalized = normalizeToolError({
				isError: true,
				content: [
					{ type: "text", text: JSON.stringify({ error: 'worker "w" refused', reason, actionDispatched: false }) },
				],
			});
			const text = normalized.content[0]?.type === "text" ? normalized.content[0].text : "";
			expect(JSON.parse(text)).toMatchObject({ code, retry: "safe" });
		},
	);
});

describe("#given a window worker another process assigned #when this process acts for it #then it stays on that window", () => {
	it("#given a claim on window 72 #when this process observes the worker #then it reads window 72 and reports it", async () => {
		const registry = fileWorkerRegistry(directory, { identify: running });
		registry.claim([entry({ worker_id: "remote", ownerPid: 1, windowId: 72 })]);
		const computer = new FakeGuardedComputer();
		computer.windowId = 72;
		computer.delivery = "background";
		const local = new WorkerCoordinator(new GuardedSession(computer), computer, registry);
		try {
			await local.observe("remote");
			expect(computer.stateOptions.at(-1)?.windowId).toBe(72);
			expect(computer.getInputObservation(1234)?.windowId).toBe(72);
			expect(local.status().map(({ worker_id, window_id }) => ({ worker_id, window_id }))).toEqual([
				{ worker_id: "remote", window_id: 72 },
			]);
		} finally {
			await local.close();
		}
	});

	it("#given a registry entry whose windowId is not a window id #when it is read #then the registry refuses the file", async () => {
		await writeFile(join(directory, "registry.json"), JSON.stringify({ workers: [entry({ windowId: 0 })] }));
		expect(() => fileWorkerRegistry(directory).find("one")).toThrow(/does not hold a valid worker list/);
	});
});

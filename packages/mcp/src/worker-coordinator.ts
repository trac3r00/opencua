import { randomUUID } from "node:crypto";
import {
	currentCursorIdentity,
	resolveAppPid,
	splitAppByWindow,
	withClaimHolder,
	withCursorIdentity,
} from "@opencua/core";
import type { ClaimHolderScope, CursorOwner, GuardedComputerInterface } from "@opencua/core";
import type { GuardedSession, MutationOptions, RunControl, RunStepDriver, VerifyRequest } from "./guarded-session.js";
import { notificationsEnabled, postNotification } from "./notify.js";
import { createRunStepDriver } from "./step-actions.js";
import type { ToolResult } from "./tool-result.js";
import type { RunStep } from "./tool-schemas.js";
import {
	type WorkerAssignment,
	type WorkerAssignmentInput,
	type WorkerControl,
	WorkerControlRefusal,
	type WorkerCoordinatorOptions,
	type WorkerObservation,
	type WorkerObservationOptions,
	type WorkerRole,
	type WorkerRunResult,
	type WorkerRunSummary,
	type WorkerStatus,
	workerReadOnly,
} from "./worker-coordinator-types.js";
import {
	type SharedWorkerRun,
	WorkerLeaseRefusal,
	type WorkerRegistry,
	type WorkerSurface,
	sameSurface,
	surfaceTaken,
	workerBusy,
	workerConflict,
	workerNotAssigned,
} from "./worker-registry.js";

export * from "./worker-coordinator-types.js";

/** Coordinators sharing one server name their workers per session; omitted means this one. */
export const DEFAULT_WORKER_SESSION = "default";

/** Run steps that send no input: a wait holds no turn, so a sibling worker's input never waits out its timeout. */
const INPUTLESS_STEP_TYPES: ReadonlySet<string> = new Set(["wait_for"]);

/** How long a closing coordinator keeps its claims while in-flight calls finish. */
const CLOSE_DRAIN_MILLISECONDS = 30_000;

function delayMilliseconds(milliseconds: number): Promise<void> {
	return new Promise((resolve) => {
		setTimeout(resolve, milliseconds).unref();
	});
}

/**
 * The default session keeps the bare worker id, so registry entries from other processes still match. A named session
 * joins with NUL, which neither part can contain (session ids are validated; worker ids name cursors, which refuse
 * control characters), so two different pairs never share a key.
 */
function workerKey(sessionId: string, workerId: string): string {
	return sessionId === DEFAULT_WORKER_SESSION ? workerId : `${sessionId}\u0000${workerId}`;
}

type WorkerState = {
	assignment: WorkerAssignmentInput & {
		readonly cursor_id: string;
		readonly cursor_owner: CursorOwner;
		observation_token: string | undefined;
		observation: ToolResult | undefined;
	};
	readonly pid: number;
	readonly session: string;
	/** The registry lease this state stands for; undefined without a registry, or for an entry an older opencua wrote. */
	lease: string | undefined;
	/** Ends this window worker's share of its app's per-cursor lanes; undefined for a whole-app worker. */
	readonly unsplit: (() => void) | undefined;
	busy: boolean;
	control: WorkerControl;
	activeRun: AbortController | undefined;
	lastRun: WorkerRunSummary | undefined;
	/** When the worker last finished an assignment, observation or run: the start of its idle lease time. */
	lastActiveAt: number;
};

/**
 * Who holds the windows a worker works in: the worker, under the lease its assignment was claimed with, which every
 * opencua process acting for it shares; without a shared lease, its cursor.
 */
function claimHolder(worker: WorkerState): ClaimHolderScope {
	return {
		key: `worker:${worker.lease ?? worker.assignment.cursor_id}`,
		label: worker.assignment.cursor_owner.agentName,
	};
}

function payload(result: ToolResult): Record<string, unknown> {
	const text = result.content.find((content) => content.type === "text");
	if (text === undefined || text.type !== "text") {
		throw new Error("guarded observation did not return JSON text");
	}
	const value: unknown = JSON.parse(text.text);
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error("guarded observation payload must be an object");
	}
	return Object.fromEntries(Object.entries(value));
}

/**
 * The worker's shared claim ended or changed hands while its run was in flight: this step and the steps after it were
 * not sent. `actionDispatched` says whether earlier steps of the same run were.
 */
export class WorkerLeaseLost extends Error {
	readonly reason = "worker-lease-lost";

	constructor(
		workerId: string,
		readonly actionDispatched: boolean,
	) {
		super(
			`worker "${workerId}" lost its lease mid-run: its assigning opencua session ended or its app changed hands; ${
				actionDispatched
					? "earlier steps of this run were sent, but this step and the steps after it were not"
					: "nothing was sent"
			}. Do not retry; report back`,
		);
		this.name = "WorkerLeaseLost";
	}
}

export class WorkerCoordinator {
	private readonly sessionId = randomUUID();
	private readonly workers = new Map<string, WorkerState>();
	private readonly adopted = new Set<string>();
	private attendedTail: Promise<void> = Promise.resolve();
	/** The last input step queued per app pid: window workers of one app send input one step at a time. */
	private readonly inputTails = new Map<number, Promise<void>>();
	private closed = false;
	private closePromise: Promise<void> | undefined;

	private readonly now: () => number;

	constructor(
		private readonly session: GuardedSession,
		private readonly computer: GuardedComputerInterface,
		private readonly registry?: WorkerRegistry,
		private readonly options: WorkerCoordinatorOptions = {},
	) {
		this.now = options.now ?? Date.now;
		// The shared session owns token validation and per-app mutation queues; this coordinator tells it which apps
		// its workers hold, so an unassigned call cannot drive a worker's app or retire the worker's token.
		session.setAppOwnership((pid) => this.ownershipRefusal(pid));
	}

	/**
	 * The refusal for a call on app `pid` that is not an owning worker's own, or undefined when the app is free or the
	 * call runs under the cursor of a worker holding the app (whole, or one of its windows). A worker another opencua
	 * process assigned owns the app here too.
	 */
	private ownershipRefusal(pid: number): string | undefined {
		this.expireIdleLeases();
		const local = this.localHolders(pid);
		const cursor = currentCursorIdentity();
		if (local.some((worker) => worker.assignment.cursor_id === cursor)) return undefined;
		// A branch only reads, so it owns nothing: only a mutating worker refuses another caller.
		const holder = local.find((worker) => !this.isBranch(worker));
		if (holder !== undefined) {
			return `app "${holder.assignment.app}" is owned by worker "${holder.assignment.worker_id}"; act through run_worker or manage_workers observe for that worker, or release it first`;
		}
		const remote = this.registry?.holder(pid);
		return remote === undefined
			? undefined
			: `app "${remote.app}" is owned by worker "${remote.worker_id}" in another opencua session; act through run_worker for that worker, or have that session release it first`;
	}

	/**
	 * The workers in this process that hold app `pid` right now, whole or by window. A worker adopted from another
	 * process is only as current as its lease, so it is looked up again first: one whose assigner released it is dropped
	 * here and holds nothing, and a reused worker id that now names another app does not hold this one.
	 */
	private localHolders(pid: number): readonly WorkerState[] {
		return [...this.workers.values()].flatMap((cached) => {
			if (cached.pid !== pid) return [];
			if (!this.adopted.has(workerKey(cached.session, cached.assignment.worker_id))) return [cached];
			const current = this.lookup(cached.assignment.worker_id, cached.session);
			return current?.pid === pid ? [current] : [];
		});
	}

	async assign(
		assignments: readonly WorkerAssignmentInput[],
		sessionId = DEFAULT_WORKER_SESSION,
		options: WorkerObservationOptions = {},
	): Promise<readonly WorkerAssignment[]> {
		this.assertOpen();
		const workerIds = new Set<string>();
		const resolved = await Promise.all(
			assignments.map(async (assignment) => ({
				assignment,
				pid: await resolveAppPid(this.computer, assignment.app),
			})),
		);
		this.assertOpen();
		this.expireIdleLeases();
		// One mutating worker per window: a worker without a window holds the whole app, so it shares the app with no
		// other spine. Branches only read, so they share any surface.
		const held: (WorkerSurface & { readonly worker_id: string; readonly role: WorkerRole | undefined })[] = [
			...this.workers.values(),
		].map(({ assignment, pid }) => ({
			worker_id: assignment.worker_id,
			appPid: pid,
			windowId: assignment.window_id,
			role: assignment.role,
		}));
		for (const { assignment, pid } of resolved) {
			if (workerIds.has(assignment.worker_id) || this.workers.has(workerKey(sessionId, assignment.worker_id))) {
				throw workerConflict(`worker "${assignment.worker_id}" is already assigned in session "${sessionId}"`);
			}
			const claim = {
				worker_id: assignment.worker_id,
				appPid: pid,
				windowId: assignment.window_id,
				role: assignment.role,
			};
			const holder =
				claim.role === "branch"
					? undefined
					: held.find((other) => other.role !== "branch" && sameSurface(other, claim));
			if (holder !== undefined) {
				throw surfaceTaken(assignment.app, assignment.window_id, holder);
			}
			workerIds.add(assignment.worker_id);
			held.push(claim);
		}

		const registry = this.registry;
		// One cursor per worker in every process that acts for it: a process that adopts the worker draws its cursor
		// and its window's border in the color the assigning process drew them in.
		const cursors = new Map(resolved.map(({ assignment }) => [assignment.worker_id, randomUUID()] as const));
		// A branch holds nothing another process waits on, so only mutating workers are claimed across processes.
		const leased =
			registry?.claim(
				resolved
					.filter(({ assignment }) => assignment.role !== "branch")
					.map(({ assignment, pid }) => ({
						worker_id: workerKey(sessionId, assignment.worker_id),
						cursor_id: cursors.get(assignment.worker_id) ?? randomUUID(),
						task: assignment.task,
						app: assignment.app,
						...(assignment.agent_name === undefined ? {} : { agent_name: assignment.agent_name }),
						...(assignment.parent_agent_name === undefined
							? {}
							: { parent_agent_name: assignment.parent_agent_name }),
						appPid: pid,
						...(assignment.window_id === undefined ? {} : { windowId: assignment.window_id }),
						ownerPid: registry.ownerPid,
					})),
			) ?? [];
		const provisional = resolved.map(({ assignment, pid }) => {
			// The session hands the worker the windows it observed while planning the assignment.
			const claims = this.computer.windowClaims;
			for (const held of assignment.window_id === undefined ? (claims?.own(pid) ?? []) : [assignment.window_id]) {
				claims?.release(held);
			}
			const worker: WorkerState = {
				assignment: {
					...assignment,
					cursor_id: cursors.get(assignment.worker_id) ?? randomUUID(),
					cursor_owner: {
						agentName: assignment.agent_name ?? assignment.worker_id,
						sessionId: this.sessionId,
						...(assignment.parent_agent_name === undefined
							? {}
							: { parentAgentName: assignment.parent_agent_name }),
					},
					observation_token: undefined,
					observation: undefined,
				},
				pid,
				session: sessionId,
				lease: leased.find((entry) => entry.worker_id === workerKey(sessionId, assignment.worker_id))?.lease,
				// Split before the first read, so this worker's observation and token are its own from the start.
				unsplit: assignment.window_id === undefined ? undefined : splitAppByWindow(pid),
				busy: true,
				control: "running",
				activeRun: undefined,
				lastRun: undefined,
				lastActiveAt: this.now(),
			};
			this.workers.set(workerKey(sessionId, assignment.worker_id), worker);
			return worker;
		});
		// Keep every app claimed until all sibling reads finish, even when one fails.
		const settled = await Promise.allSettled(
			provisional.map(async (worker) => ({
				worker,
				observed: await this.observeState(worker, {
					// A bounded table, not every worker's full tree: a worker that needs more observes again.
					maxElements: 250,
					elementFormat: "table",
					...options,
				}),
			})),
		);
		try {
			const observations = settled.map((outcome) => {
				if (outcome.status === "rejected") {
					throw outcome.reason;
				}
				return outcome.value;
			});
			this.assertOpen();
			for (const { worker, observed } of observations) {
				if (observed.observation_token === undefined) {
					throw new Error(`worker "${worker.assignment.worker_id}" observation did not issue a token`);
				}
			}
			// Publish the batch only when every claimed app has usable context.
			return observations.map(({ worker, observed }) => {
				worker.assignment = {
					...worker.assignment,
					observation_token: observed.observation_token,
					observation: observed.result,
				};
				worker.busy = false;
				worker.lastActiveAt = this.now();
				const { worker_id, task, app, cursor_id, cursor_owner, window_id, role } = worker.assignment;
				return {
					session_id: sessionId,
					worker_id,
					task,
					app,
					cursor_id,
					cursor_owner,
					...(window_id === undefined ? {} : { window_id }),
					...(role === undefined ? {} : { role }),
					...(observed.observation_token === undefined ? {} : { observation_token: observed.observation_token }),
					observation: observed.result,
				};
			});
		} catch (error: unknown) {
			// Even the successful siblings' tokens were never handed out. Retire them before dropping their lanes.
			for (const outcome of settled) {
				if (outcome.status === "fulfilled" && outcome.value.observed.observation_token !== undefined) {
					this.session.revokeToken(outcome.value.observed.observation_token);
				}
			}
			for (const worker of provisional) {
				this.workers.delete(workerKey(sessionId, worker.assignment.worker_id));
				this.releaseWindowClaims(worker);
				worker.unsplit?.();
				this.registry?.release(workerKey(sessionId, worker.assignment.worker_id));
			}
			throw error;
		}
	}

	async observe(
		workerId: string,
		options: WorkerObservationOptions = {},
		sessionId = DEFAULT_WORKER_SESSION,
	): Promise<WorkerObservation> {
		this.assertOpen();
		const worker = this.lookup(workerId, sessionId);
		if (worker === undefined) {
			throw workerNotAssigned(workerId);
		}
		if (worker.busy) {
			throw workerBusy(workerId);
		}
		if (worker.control === "stopped") {
			throw new WorkerControlRefusal(workerId, worker.control);
		}
		worker.busy = true;
		worker.assignment = { ...worker.assignment, observation_token: undefined };
		try {
			const result = await this.observeState(worker, {
				maxElements: 250,
				...options,
			});
			worker.assignment = {
				...worker.assignment,
				observation_token: result.observation_token,
				observation: result.result,
			};
			return result;
		} finally {
			worker.busy = false;
			worker.lastActiveAt = this.now();
		}
	}

	status(sessionId = DEFAULT_WORKER_SESSION): readonly WorkerStatus[] {
		return [...this.workers.values()].flatMap(({ assignment, busy, control, lastRun, session }) => {
			if (assignment.observation === undefined || session !== sessionId) {
				return [];
			}
			return [
				{
					session_id: session,
					worker_id: assignment.worker_id,
					task: assignment.task,
					app: assignment.app,
					cursor_id: assignment.cursor_id,
					cursor_owner: assignment.cursor_owner,
					...(assignment.window_id === undefined ? {} : { window_id: assignment.window_id }),
					...(assignment.role === undefined ? {} : { role: assignment.role }),
					...(assignment.observation_token === undefined
						? {}
						: { observation_token: assignment.observation_token }),
					busy,
					control,
					...(lastRun === undefined ? {} : { lastRun }),
				},
			];
		});
	}

	release(workerId: string, sessionId = DEFAULT_WORKER_SESSION): void {
		this.assertOpen();
		const worker = this.lookup(workerId, sessionId);
		if (worker === undefined) {
			throw workerNotAssigned(workerId);
		}
		if (worker.busy) {
			throw workerBusy(workerId);
		}
		this.forget(worker);
	}

	/** Release every worker of one session; refused while any of them runs. */
	releaseSession(sessionId = DEFAULT_WORKER_SESSION): void {
		this.assertOpen();
		const workers = [...this.workers.values()].filter((worker) => worker.session === sessionId);
		const busy = workers.find((worker) => worker.busy);
		if (busy !== undefined) {
			throw new Error(`session "${sessionId}" has a busy worker "${busy.assignment.worker_id}"`);
		}
		for (const worker of workers) this.forget(worker);
		// The session's own windows go back too: releasing the default session hands over everything it held.
		if (sessionId === DEFAULT_WORKER_SESSION) this.computer.windowClaims?.releaseHolder();
	}

	/**
	 * Drops a worker and retires its token, so a released worker's context cannot act again. The shared claim goes
	 * first: when the registry refuses (another process assigned the worker, or is running it), nothing changes here
	 * and the refusal names that process.
	 */
	private forget(worker: WorkerState): void {
		const key = workerKey(worker.session, worker.assignment.worker_id);
		this.registry?.release(key);
		if (worker.assignment.observation_token !== undefined) {
			this.session.revokeToken(worker.assignment.observation_token);
		}
		this.releaseWindowClaims(worker);
		worker.unsplit?.();
		this.workers.delete(key);
		this.adopted.delete(key);
	}

	/** Take Over: cancel the worker's in-flight run between guarded steps and refuse new runs until resume. */
	pause(workerId: string, sessionId = DEFAULT_WORKER_SESSION): WorkerControl {
		const worker = this.controlled(workerId, sessionId);
		if (worker.control === "stopped") {
			throw new WorkerControlRefusal(workerId, worker.control);
		}
		worker.control = "paused";
		worker.activeRun?.abort();
		return worker.control;
	}

	/** Stop: cancel the in-flight run and refuse every further run or observation until release. */
	stop(workerId: string, sessionId = DEFAULT_WORKER_SESSION): WorkerControl {
		const worker = this.controlled(workerId, sessionId);
		worker.control = "stopped";
		worker.activeRun?.abort();
		return worker.control;
	}

	resume(workerId: string, sessionId = DEFAULT_WORKER_SESSION): WorkerControl {
		const worker = this.controlled(workerId, sessionId);
		if (worker.control === "stopped") {
			throw new WorkerControlRefusal(workerId, "stopped");
		}
		worker.control = "running";
		return worker.control;
	}

	async run(
		workerId: string,
		token: string,
		steps: readonly RunStep[],
		expect: VerifyRequest | undefined,
		resultOptions: MutationOptions = {},
		executionOptions: RunControl = {},
		sessionId = DEFAULT_WORKER_SESSION,
	): Promise<WorkerRunResult> {
		this.assertOpen();
		const worker = this.lookup(workerId, sessionId);
		if (worker === undefined) {
			throw workerNotAssigned(workerId);
		}
		if (worker.busy) {
			throw workerBusy(workerId);
		}
		if (token !== worker.assignment.observation_token) {
			throw new Error(`observation token does not belong to worker "${workerId}"`);
		}
		if (worker.control !== "running") {
			throw new WorkerControlRefusal(workerId, worker.control);
		}
		const inputStep = this.isBranch(worker) ? steps.find((step) => !INPUTLESS_STEP_TYPES.has(step.type)) : undefined;
		if (inputStep !== undefined) {
			throw workerReadOnly(workerId, inputStep.type);
		}
		// Every opencua process sees the run through the shared busy marker: a release or a second run elsewhere waits
		// for it, and one already in flight elsewhere refuses this one before anything changes here. A branch is not in
		// the shared registry: it holds nothing another process could wait on.
		const key = workerKey(worker.session, worker.assignment.worker_id);
		const sharedRun = this.isBranch(worker) ? undefined : this.registry?.beginRun(key);
		worker.busy = true;
		worker.assignment = { ...worker.assignment, observation_token: undefined };
		const startedAt = new Date().toISOString();
		const activeRun = new AbortController();
		worker.activeRun = activeRun;
		const signal =
			executionOptions.signal === undefined
				? activeRun.signal
				: AbortSignal.any([executionOptions.signal, activeRun.signal]);
		try {
			const bare = createRunStepDriver(this.computer);
			const driver = this.inputTurns(
				sharedRun === undefined ? bare : this.leasedDriver(bare, worker, sharedRun),
				worker.pid,
			);
			const dispatch = () =>
				withCursorIdentity(
					worker.assignment.cursor_id,
					() =>
						withClaimHolder(this.claimScope(worker), () =>
							this.session.runSteps(token, String(worker.pid), steps, expect, driver, resultOptions, {
								...executionOptions,
								signal,
							}),
						),
					// The cursor shows what this worker is for next to its name.
					{ ...worker.assignment.cursor_owner, purpose: worker.assignment.task },
				);
			const pending = this.computer.delivery === "background" ? dispatch() : this.attendedTail.then(dispatch);
			if (this.computer.delivery !== "background") {
				this.attendedTail = pending.then(
					() => undefined,
					() => undefined,
				);
			}
			const result = await pending;
			const resultPayload = payload(result);
			const resultText = result.content.find((content) => content.type === "text");
			const nextToken = resultPayload["observation_token"];
			const resultError =
				result.isError === true
					? String(resultPayload["reason"] ?? resultPayload["error"] ?? "worker run failed").slice(0, 200)
					: undefined;
			if (typeof nextToken === "string") {
				worker.assignment = { ...worker.assignment, observation_token: nextToken, observation: result };
			}
			worker.lastRun = {
				startedAt,
				endedAt: new Date().toISOString(),
				ok: result.isError !== true,
				stepCount: steps.length,
				...(resultError === undefined ? {} : { errorSummary: resultError }),
				...(typeof resultPayload["appId"] === "string" || typeof resultPayload["appId"] === "number"
					? { appId: resultPayload["appId"] }
					: {}),
				...(typeof resultPayload["bundleId"] === "string" ? { bundleId: resultPayload["bundleId"] } : {}),
				...(resultText?.type === "text" ? { text: resultText.text.trim().slice(0, 2000) } : {}),
			};
			const { worker_id, task, app, cursor_id, cursor_owner } = worker.assignment;
			return {
				session_id: worker.session,
				worker_id,
				task,
				app,
				cursor_id,
				cursor_owner,
				...(typeof nextToken === "string" && !this.isBranch(worker) ? { observation_token: nextToken } : {}),
				result,
			};
		} catch (error: unknown) {
			const errorSummary = (error instanceof Error ? error.message : String(error)).slice(0, 200);
			worker.lastRun = {
				startedAt,
				endedAt: new Date().toISOString(),
				ok: false,
				stepCount: steps.length,
				errorSummary,
			};
			if (notificationsEnabled()) {
				postNotification("opencua", `worker ${workerId} task failed: ${errorSummary.slice(0, 120)}`);
			}
			throw error;
		} finally {
			worker.busy = false;
			worker.activeRun = undefined;
			worker.lastActiveAt = this.now();
			if (sharedRun !== undefined) this.registry?.endRun(key, sharedRun);
			// A branch is done when its run is: it is discarded, and nothing it saw is merged into the spine.
			if (this.isBranch(worker)) this.forget(worker);
		}
	}

	/**
	 * Refuses new work at once, lets the session drain the calls already in flight (for at most
	 * {@link CLOSE_DRAIN_MILLISECONDS}: a process on its way out cannot wait forever), and only then gives up this
	 * process's claims, so no other process can take an app this one is still sending input to. A claim another
	 * process is running stays with it; this process's exit frees it.
	 */
	close(): Promise<void> {
		this.closed = true;
		this.closePromise ??= (async () => {
			const drained = this.session.close();
			await Promise.race([drained, delayMilliseconds(CLOSE_DRAIN_MILLISECONDS)]);
			for (const workerId of this.workers.keys()) {
				if (this.adopted.has(workerId)) continue;
				try {
					this.registry?.release(workerId);
				} catch (error: unknown) {
					if (!(error instanceof WorkerLeaseRefusal)) throw error;
				}
			}
			this.clearWorkers();
			await drained;
		})();
		return this.closePromise;
	}

	/**
	 * The driver for a worker another opencua process may take over: the shared claim is read right before each
	 * step's input goes out, and a step whose lease is gone (its assigning process exited and the app was claimed
	 * again, or the marker was cleared) is refused together with every step after it.
	 */
	private leasedDriver(driver: RunStepDriver, worker: WorkerState, run: SharedWorkerRun): RunStepDriver {
		const key = workerKey(worker.session, worker.assignment.worker_id);
		let dispatched = false;
		return {
			...driver,
			dispatch: async (step, targetPid, observation, actions, options) => {
				const entry = this.registry?.find(key);
				if (entry === undefined || entry.lease !== worker.lease || entry.busy?.run !== run.run) {
					throw new WorkerLeaseLost(worker.assignment.worker_id, dispatched);
				}
				const result = await driver.dispatch(step, targetPid, observation, actions, options);
				if (step.type !== "reveal" && step.type !== "wait_for") dispatched = true;
				return result;
			},
		};
	}

	/**
	 * The driver whose input steps take turns per app: background keystrokes reach the app's key window, not a chosen
	 * one, and a click or press in another window of the app can make that window key, so workers on different windows
	 * of one app never send input at the same time.
	 */
	private inputTurns(driver: RunStepDriver, pid: number): RunStepDriver {
		return {
			...driver,
			dispatch: (step, targetPid, observation, actions, options) => {
				const send = () => driver.dispatch(step, targetPid, observation, actions, options);
				if (INPUTLESS_STEP_TYPES.has(step.type)) return send();
				const turn = (this.inputTails.get(pid) ?? Promise.resolve()).then(send);
				const tail = turn.then(
					() => undefined,
					() => undefined,
				);
				this.inputTails.set(pid, tail);
				void tail.then(() => {
					if (this.inputTails.get(pid) === tail) this.inputTails.delete(pid);
				});
				return turn;
			},
		};
	}

	/** A worker this process assigned, or one another opencua process assigned that this one now acts for. */
	private lookup(workerId: string, sessionId = DEFAULT_WORKER_SESSION): WorkerState | undefined {
		const key = workerKey(sessionId, workerId);
		const cached = this.workers.get(key);
		if (cached !== undefined && !this.adopted.has(key)) return cached;
		const shared = this.registry?.find(key);
		// An adopted worker lives only while the lease it was adopted under does: a release in the assigning process
		// ends it here too, together with any token this process issued for it. A later claim of the same worker id by
		// anyone is a different worker, adopted afresh below.
		if (cached !== undefined) {
			if (shared !== undefined && shared.lease === cached.lease) return cached;
			if (cached.assignment.observation_token !== undefined) {
				this.session.revokeToken(cached.assignment.observation_token);
			}
			cached.unsplit?.();
			this.workers.delete(key);
			this.adopted.delete(key);
		}
		if (shared === undefined) return undefined;
		const worker: WorkerState = {
			assignment: {
				worker_id: workerId,
				task: shared.task,
				app: shared.app,
				...(shared.agent_name === undefined ? {} : { agent_name: shared.agent_name }),
				...(shared.parent_agent_name === undefined ? {} : { parent_agent_name: shared.parent_agent_name }),
				...(shared.windowId === undefined ? {} : { window_id: shared.windowId }),
				cursor_id: shared.cursor_id ?? randomUUID(),
				cursor_owner: {
					agentName: shared.agent_name ?? workerId,
					sessionId: this.sessionId,
					...(shared.parent_agent_name === undefined ? {} : { parentAgentName: shared.parent_agent_name }),
				},
				observation_token: undefined,
				observation: undefined,
			},
			pid: shared.appPid,
			session: sessionId,
			lease: shared.lease,
			unsplit: shared.windowId === undefined ? undefined : splitAppByWindow(shared.appPid),
			busy: false,
			control: "running",
			activeRun: undefined,
			lastRun: undefined,
			lastActiveAt: this.now(),
		};
		this.workers.set(key, worker);
		this.adopted.add(key);
		return worker;
	}

	private controlled(workerId: string, sessionId = DEFAULT_WORKER_SESSION): WorkerState {
		this.assertOpen();
		const worker = this.lookup(workerId, sessionId);
		if (worker === undefined) {
			throw workerNotAssigned(workerId);
		}
		return worker;
	}

	private isBranch(worker: WorkerState): boolean {
		return worker.assignment.role === "branch";
	}

	/** The mutating worker a branch shares its surface with; undefined for a spine, or a branch reading alone. */
	private spineOf(worker: WorkerState): WorkerState | undefined {
		if (!this.isBranch(worker)) return undefined;
		const surface = { appPid: worker.pid, windowId: worker.assignment.window_id };
		return [...this.workers.values()].find(
			(other) =>
				!this.isBranch(other) && sameSurface({ appPid: other.pid, windowId: other.assignment.window_id }, surface),
		);
	}

	/**
	 * Who holds the windows a worker works in (see claimHolder). A branch reads under the claim of the spine sharing
	 * its surface, so its reads are not refused as another holder's; alone, it holds its own.
	 */
	private claimScope(worker: WorkerState): ClaimHolderScope {
		return claimHolder(this.spineOf(worker) ?? worker);
	}

	/** Give back the windows a worker holds; a branch reading under its spine's claim holds none, and keeps the spine's. */
	private releaseWindowClaims(worker: WorkerState): void {
		const claims = this.computer.windowClaims;
		if (claims !== undefined && this.spineOf(worker) === undefined) {
			withClaimHolder(claimHolder(worker), () => claims.releaseHolder());
		}
	}

	/**
	 * CLASHarness lease expiry, run at every conflict check: a worker of this process idle past the lease TTL is
	 * released. A busy worker, one a person took over, and one another process assigned keep theirs.
	 */
	private expireIdleLeases(): void {
		const ttl = this.options.leaseTtlMs;
		if (ttl === undefined) return;
		const now = this.now();
		for (const [key, worker] of this.workers) {
			const idle = !worker.busy && worker.control !== "paused" && !this.adopted.has(key);
			if (!idle || now - worker.lastActiveAt < ttl) continue;
			try {
				this.forget(worker);
			} catch (error: unknown) {
				if (!(error instanceof WorkerLeaseRefusal)) throw error;
			}
		}
	}

	private assertOpen(): void {
		if (this.closed) {
			this.clearWorkers();
			throw new Error("worker coordinator is closed");
		}
	}

	private clearWorkers(): void {
		for (const worker of this.workers.values()) worker.unsplit?.();
		this.workers.clear();
	}

	/** Check the window behind the token, not just the requested id or the (sometimes omitted) state windowId. */
	private checkObservedWindow(worker: WorkerState, fields: Record<string, unknown>): void {
		const { window_id, cursor_id, worker_id } = worker.assignment;
		if (window_id === undefined) return;
		const actual = withCursorIdentity(cursor_id, () => this.computer.getInputObservation(worker.pid)?.windowId);
		const shown = fields["windowId"];
		const consistent = actual !== undefined && (shown === undefined || shown === actual);
		if (consistent && actual === window_id) return;
		// A guarded read may follow this document's dialog, but never into a sibling's assigned window.
		const followed = fields["followed_window"];
		if (
			consistent &&
			typeof followed === "object" &&
			followed !== null &&
			"window_id" in followed &&
			followed.window_id === actual &&
			"reason" in followed &&
			followed.reason === "dialog_opened" &&
			!this.localHolders(worker.pid).some((other) => !this.isBranch(other) && other.assignment.window_id === actual)
		) {
			return;
		}
		throw workerConflict(
			`worker "${worker_id}" requested window ${window_id} but got input window ${actual ?? "unknown"}` +
				`${shown === undefined ? "" : ` and state window ${shown}`}; check list_windows and observe again`,
		);
	}

	private async observeState(worker: WorkerState, options: WorkerObservationOptions): Promise<WorkerObservation> {
		if (
			worker.assignment.observation !== undefined &&
			(await resolveAppPid(this.computer, worker.assignment.app)) !== worker.pid
		) {
			throw new Error(`worker "${worker.assignment.worker_id}" app process changed; release and reassign it`);
		}
		const result = await withCursorIdentity(
			worker.assignment.cursor_id,
			() =>
				withClaimHolder(this.claimScope(worker), () =>
					this.session.observe({
						...options,
						app: String(worker.pid),
						...(worker.assignment.window_id === undefined ? {} : { windowId: worker.assignment.window_id }),
						diffOnly: options.diffOnly ?? false,
						includeAccessibilityTree: true,
						includeScreenshot: options.includeScreenshot ?? false,
					}),
				),
			worker.assignment.cursor_owner,
		);
		const fields = payload(result);
		const token = fields["observation_token"];
		try {
			const previous = worker.assignment.observation;
			if (previous !== undefined && payload(previous)["bundleId"] !== fields["bundleId"]) {
				throw new Error(`worker "${worker.assignment.worker_id}" app identity changed; release and reassign it`);
			}
			if (typeof token === "string") this.checkObservedWindow(worker, fields);
		} catch (error: unknown) {
			if (typeof token === "string") this.session.revokeToken(token);
			throw error;
		}
		const { worker_id, task, app, cursor_id, cursor_owner } = worker.assignment;
		return {
			session_id: worker.session,
			worker_id,
			task,
			app,
			cursor_id,
			cursor_owner,
			...(typeof token === "string" ? { observation_token: token } : {}),
			result,
		};
	}
}

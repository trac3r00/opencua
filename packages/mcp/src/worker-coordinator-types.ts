import { ToolFailure } from "@opencua/core";
import type { CursorOwner } from "@opencua/core";
import type { ObservationOptions } from "./guarded-session.js";
import type { ToolResult } from "./tool-result.js";

/**
 * Spine-Branch topology: a spine is the one worker that mutates its app or window (a worker with no role is one), and
 * a branch only reads: it shares its surface with the spine, sends no input, holds nothing other workers wait on, and
 * is discarded when its run completes, with nothing it saw merged back.
 */
export type WorkerRole = "spine" | "branch";

export type WorkerAssignmentInput = {
	readonly worker_id: string;
	readonly role?: WorkerRole | undefined;
	readonly task: string;
	readonly app: string;
	readonly agent_name?: string | undefined;
	readonly parent_agent_name?: string | undefined;
	/** The WindowServer window (list_windows window_id) this worker alone observes and drives; absent means the whole app. */
	readonly window_id?: number | undefined;
};

export type WorkerAssignment = WorkerAssignmentInput & {
	readonly session_id: string;
	readonly cursor_id: string;
	readonly cursor_owner: CursorOwner;
	readonly observation_token?: string;
	readonly observation?: ToolResult;
};

/** `paused` is a human Take Over: runs are refused until resume. `stopped` is terminal until release. */
export type WorkerControl = "running" | "paused" | "stopped";

export type WorkerStatus = Omit<WorkerAssignment, "observation"> & {
	readonly busy: boolean;
	readonly control: WorkerControl;
	readonly lastRun?: WorkerRunSummary;
};

export type WorkerRunSummary = {
	readonly startedAt: string;
	readonly endedAt: string;
	readonly ok: boolean;
	readonly stepCount: number;
	readonly errorSummary?: string;
	readonly appId?: string | number;
	readonly bundleId?: string;
	readonly text?: string;
};

export type WorkerObservationOptions = Omit<ObservationOptions, "includeAccessibilityTree" | "diffOnly"> & {
	readonly diffOnly?: boolean;
};

export interface WorkerCoordinatorOptions {
	/**
	 * How long a worker may sit idle before its lease expires: the next conflict check (an assignment, or a call on its
	 * app) releases it, so a worker whose release was forgotten never holds a peer off. Absent, leases never expire.
	 */
	readonly leaseTtlMs?: number;
	readonly now?: () => number;
}

/** A branch's run was refused before anything was sent: the step would send input, and a branch only reads. */
export function workerReadOnly(workerId: string, stepType: string): ToolFailure {
	return new ToolFailure(`worker "${workerId}" is a read-only branch and cannot run a ${stepType} step`, {
		code: "WORKER_READ_ONLY",
		delivery: "not_sent",
		retry: "never",
		hint: "Nothing was sent. Run input steps through the spine worker of this app, or assign this worker as a spine.",
		evidence: { worker_id: workerId, step_type: stepType },
	});
}

export type WorkerObservation = {
	readonly session_id: string;
	readonly worker_id: string;
	readonly task: string;
	readonly app: string;
	readonly cursor_id: string;
	readonly cursor_owner: CursorOwner;
	readonly observation_token?: string;
	readonly result: ToolResult;
};

export type WorkerRunResult = {
	readonly session_id: string;
	readonly worker_id: string;
	readonly task: string;
	readonly app: string;
	readonly cursor_id: string;
	readonly cursor_owner: CursorOwner;
	readonly observation_token?: string;
	readonly result: ToolResult;
};

/** A user Take Over or Stop refused the call before any input was sent. */
export class WorkerControlRefusal extends Error {
	readonly reason: "worker-paused" | "worker-stopped";

	constructor(workerId: string, control: Exclude<WorkerControl, "running">) {
		super(
			control === "paused"
				? `the user took over worker "${workerId}"; wait for resume, then observe again before acting`
				: `the user stopped worker "${workerId}"; do not retry, report back`,
		);
		this.name = "WorkerControlRefusal";
		this.reason = control === "paused" ? "worker-paused" : "worker-stopped";
	}
}

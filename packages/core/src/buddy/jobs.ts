import { randomUUID } from "node:crypto";
import { appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { writeFileAtomic } from "../platform/hud-settings.js";
import { buddyDir } from "./assistant.js";

export type BuddyJobStatus = "queued" | "running" | "needs-user" | "done" | "failed" | "stopped";

export interface BuddyJob {
	readonly id: string;
	readonly agent: string;
	readonly prompt: string;
	readonly status: BuddyJobStatus;
	readonly createdAt: string;
	readonly updatedAt: string;
	readonly contextPath?: string;
	readonly background?: boolean;
	readonly output?: string;
	readonly error?: string;
	readonly pid?: number;
	/** Held until the owning runner has reaped its child, even after stop is requested. */
	readonly attempt?: string;
	readonly steerNotes?: readonly string[];
}

export interface BuddyHistoryEntry {
	readonly id: string;
	readonly timestamp: string;
	readonly agent: string;
	readonly prompt: string;
	readonly reply?: string;
	readonly error?: string;
	readonly contextPath?: string;
}

const JOBS_FILE = "jobs.json";
const HISTORY_FILE = "history.jsonl";
const LOCK_WAIT = new Int32Array(new SharedArrayBuffer(4));

export function buddyJobsPath(stateDir: string): string {
	return join(buddyDir(stateDir), JOBS_FILE);
}

export function buddyHistoryPath(stateDir: string): string {
	return join(buddyDir(stateDir), HISTORY_FILE);
}

function readJobsFile(stateDir: string): BuddyJob[] {
	try {
		const parsed: unknown = JSON.parse(readFileSync(buddyJobsPath(stateDir), "utf8"));
		if (!Array.isArray(parsed)) throw new Error("invalid Buddy jobs file: expected an array");
		return parsed as BuddyJob[];
	} catch (error: unknown) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
}

// Atomic rename protects readers, not concurrent read-modify-write operations from separate CLI processes.
function mutateJobs<T>(stateDir: string, change: (jobs: BuddyJob[]) => T | undefined): T | undefined {
	mkdirSync(buddyDir(stateDir), { recursive: true, mode: 0o700 });
	const path = buddyJobsPath(stateDir);
	const lock = `${path}.lock`;
	const deadline = performance.now() + 2_000;
	while (true) {
		try {
			mkdirSync(lock, { mode: 0o700 });
			break;
		} catch (error: unknown) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			if (performance.now() >= deadline) throw new Error(`Buddy jobs lock is busy: ${lock}`);
			Atomics.wait(LOCK_WAIT, 0, 0, 10);
		}
	}
	try {
		const jobs = readJobsFile(stateDir);
		const result = change(jobs);
		if (result !== undefined) writeFileAtomic(path, `${JSON.stringify(jobs, null, "\t")}\n`);
		return result;
	} finally {
		rmdirSync(lock);
	}
}

function mutateJob(
	stateDir: string,
	id: string,
	change: (job: BuddyJob) => BuddyJob | undefined,
): BuddyJob | undefined {
	return mutateJobs(stateDir, (jobs) => {
		const index = jobs.findIndex((job) => job.id === id);
		const existing = jobs[index];
		if (existing === undefined) return undefined;
		const updated = change(existing);
		if (updated !== undefined) jobs[index] = updated;
		return updated;
	});
}

export function listBuddyJobs(stateDir: string): readonly BuddyJob[] {
	return readJobsFile(stateDir);
}

export function getBuddyJob(stateDir: string, id: string): BuddyJob | undefined {
	return readJobsFile(stateDir).find((job) => job.id === id);
}

export function createBuddyJob(
	stateDir: string,
	input: {
		readonly agent: string;
		readonly prompt: string;
		readonly status?: BuddyJobStatus;
		readonly contextPath?: string;
		readonly background?: boolean;
		readonly pid?: number;
		readonly now?: () => Date;
	},
): BuddyJob {
	const nowIso = (input.now?.() ?? new Date()).toISOString();
	const job: BuddyJob = {
		id: `job_${randomUUID().slice(0, 8)}`,
		agent: input.agent,
		prompt: input.prompt,
		status: input.status ?? "queued",
		createdAt: nowIso,
		updatedAt: nowIso,
		...(input.contextPath !== undefined ? { contextPath: input.contextPath } : {}),
		...(input.background === true ? { background: true } : {}),
		...(input.pid !== undefined ? { pid: input.pid } : {}),
	};
	mutateJobs(stateDir, (jobs) => jobs.unshift(job));
	return job;
}

export function updateBuddyJob(
	stateDir: string,
	id: string,
	patch: {
		readonly status?: BuddyJobStatus;
		readonly output?: string;
		readonly error?: string;
		readonly pid?: number;
	},
	now: () => Date = () => new Date(),
): BuddyJob | undefined {
	return mutateJob(stateDir, id, (existing) => ({
		...existing,
		...(existing.status === "stopped" || existing.attempt !== undefined ? {} : patch),
		updatedAt: now().toISOString(),
	}));
}

export function stopBuddyJob(stateDir: string, id: string, now: () => Date = () => new Date()): BuddyJob | undefined {
	return mutateJob(stateDir, id, (job) => {
		if (job.status === "stopped") return job;
		if (job.status !== "running" && job.status !== "queued" && job.status !== "needs-user") {
			throw new Error(`cannot stop ${id} while it is ${job.status}`);
		}
		const { pid: _pid, ...rest } = job;
		return { ...rest, status: "stopped", updatedAt: now().toISOString() };
	});
}

export function beginBuddyJob(
	stateDir: string,
	id: string,
	options: { readonly mode: "run" | "resume" | "steer"; readonly now?: () => Date },
): (BuddyJob & { readonly attempt: string }) | undefined {
	const attempt = randomUUID();
	const started = mutateJob(stateDir, id, (job) => {
		if (job.attempt !== undefined) throw new Error(`${id} still has an active attempt`);
		const allowed =
			options.mode === "run"
				? job.status === "queued"
				: job.status === "stopped" ||
					job.status === "failed" ||
					job.status === "needs-user" ||
					(options.mode === "steer" && job.status === "done");
		if (!allowed) throw new Error(`cannot ${options.mode} ${id} while it is ${job.status}`);
		const { pid: _pid, error: _error, ...rest } = job;
		return {
			...rest,
			...(options.mode === "resume" ? { background: true } : {}),
			attempt,
			status: "running",
			updatedAt: (options.now?.() ?? new Date()).toISOString(),
		};
	});
	return started === undefined ? undefined : { ...started, attempt };
}

export function finishBuddyJob(
	stateDir: string,
	run: { readonly id: string; readonly attempt: string },
	result: { readonly output: string } | { readonly error: string },
	now: () => Date = () => new Date(),
): BuddyJob | undefined {
	return mutateJob(stateDir, run.id, (job) => {
		if (job.attempt !== run.attempt) return undefined;
		const { attempt: _attempt, pid: _pid, error: _error, ...rest } = job;
		return {
			...rest,
			...(job.status === "stopped"
				? { status: "stopped" }
				: "output" in result
					? { status: "done", output: result.output }
					: { status: "failed", error: result.error }),
			updatedAt: now().toISOString(),
		};
	});
}

export function recordJobSteer(
	stateDir: string,
	id: string,
	message: string,
	now: () => Date = () => new Date(),
): BuddyJob | undefined {
	const trimmed = message.trim();
	if (trimmed.length === 0) throw new Error("steer message must not be empty");
	return mutateJob(stateDir, id, (existing) => ({
		...existing,
		steerNotes: [...(existing.steerNotes ?? []), trimmed],
		updatedAt: now().toISOString(),
	}));
}

export function appendBuddyHistory(
	stateDir: string,
	input: {
		readonly agent: string;
		readonly prompt: string;
		readonly reply?: string;
		readonly error?: string;
		readonly contextPath?: string;
		readonly now?: () => Date;
	},
): BuddyHistoryEntry {
	const entry: BuddyHistoryEntry = {
		id: `msg_${randomUUID().slice(0, 8)}`,
		timestamp: (input.now?.() ?? new Date()).toISOString(),
		agent: input.agent,
		prompt: input.prompt,
		...(input.reply !== undefined ? { reply: input.reply } : {}),
		...(input.error !== undefined ? { error: input.error } : {}),
		...(input.contextPath !== undefined ? { contextPath: input.contextPath } : {}),
	};
	mkdirSync(buddyDir(stateDir), { recursive: true, mode: 0o700 });
	appendFileSync(buddyHistoryPath(stateDir), `${JSON.stringify(entry)}\n`, { mode: 0o600 });
	return entry;
}

export function readBuddyHistory(stateDir: string, limit = 20): readonly BuddyHistoryEntry[] {
	let fd: number;
	try {
		fd = openSync(buddyHistoryPath(stateDir), "r");
	} catch (error: unknown) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	try {
		const size = fstatSync(fd).size;
		const stopAfter = Math.trunc(Math.max(1, limit)) || Number.POSITIVE_INFINITY;
		const entries: BuddyHistoryEntry[] = [];
		for (const line of buddyHistoryLines(fd, size)) {
			const trimmed = line.trim();
			if (trimmed.length === 0) continue;
			try {
				entries.push(JSON.parse(trimmed) as BuddyHistoryEntry);
			} catch (error: unknown) {
				if (!(error instanceof SyntaxError)) throw error;
			}
			if (entries.length >= stopAfter) break;
		}
		return entries;
	} finally {
		closeSync(fd);
	}
}

function* buddyHistoryLines(fd: number, size: number): Generator<string> {
	let position = size;
	let pending: Buffer[] = [];
	while (position > 0) {
		const start = Math.max(0, position - 64 * 1024);
		const buffer = Buffer.alloc(position - start);
		let bytesRead = 0;
		while (bytesRead < buffer.length) {
			const count = readSync(fd, buffer, bytesRead, buffer.length - bytesRead, start + bytesRead);
			if (count === 0) throw new Error("Unexpected end of Buddy history file");
			bytesRead += count;
		}
		let end = buffer.length;
		while (end > 0) {
			const newline = buffer.lastIndexOf(10, end - 1);
			if (newline < 0) break;
			if (pending.length === 0) {
				yield buffer.toString("utf8", newline + 1, end);
			} else {
				pending.push(buffer.subarray(newline + 1, end));
				yield Buffer.concat(pending.reverse()).toString("utf8");
			}
			pending = [];
			end = newline;
		}
		if (end > 0) pending.push(buffer.subarray(0, end));
		position = start;
	}
	if (pending.length > 0) yield Buffer.concat(pending.reverse()).toString("utf8");
}

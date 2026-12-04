import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ToolFailure } from "../computer/tool-failure.js";
import { withFileLock } from "./file-lock.js";
import type { KeyboardFenceClock } from "./keyboard-fence.js";
import { resolveStateDir } from "./stop-switch.js";

const TURNS_DIRECTORY = "app-turns";
const TURN_WAIT_MILLISECONDS = 20_000;
const TURN_POLL_MILLISECONDS = 25;
const LEAVE_RETRY_MILLISECONDS = 100;
const LEAVE_ATTEMPTS = 3;
const MAX_SESSION_CHARACTERS = 128;

interface Ticket {
	readonly id: string;
	/** The opencua process that queued it, and what tells that process from any other that ever had its pid. */
	readonly pid: number;
	readonly startedAt: string;
	readonly session?: string;
	readonly queuedAt: number;
	/** When it reached the head of the queue. */
	readonly grantedAt?: number;
}

/** Who holds an app's input turn, as a refusal names them. */
export interface AppTurnHolder {
	/** The opencua process holding it. */
	readonly pid: number;
	/** The name that process runs under, when it has one. */
	readonly session?: string;
	readonly heldMs: number;
}

/** The wait for an app's input turn ran out, or was cancelled, while another agent held it. Nothing was sent. */
export class AppTurnBusy extends ToolFailure {
	constructor(
		readonly appPid: number,
		readonly holder: AppTurnHolder | undefined,
		readonly waitedMs: number,
		focus?: string,
	) {
		const who =
			holder === undefined
				? "another opencua session holds this app's input turn"
				: `another opencua session (${holder.session === undefined ? "" : `"${holder.session}", `}process ${holder.pid}) has held this app's input turn for ${seconds(holder.heldMs)} s`;
		super(
			`Input turn refused: ${who}; this call waited ${seconds(waitedMs)} s for it${focus === undefined ? "" : `, and ${focus}`}. Nothing was sent.`,
			{
				code: "APP_TURN_BUSY",
				delivery: "not_sent",
				retry: "safe",
				hint: "Nothing was sent. Another agent's action or batch on this app is still running; retry when it has finished, or call ask_user.",
				evidence: { app_pid: appPid, waited_ms: waitedMs, ...(holder === undefined ? {} : { holder }) },
			},
		);
		this.name = "AppTurnBusy";
	}
}

/**
 * Takes input turns on apps for one caller. `turn` runs `work` while the caller holds app `pid`'s turn, waiting (first
 * come, first served, for a bounded time) while another agent holds it. A turn once taken is kept, so the caller's
 * later calls run in it without queueing again, until `release` lets go of every turn it keeps: one action or batch
 * makes a keeper, takes its turn and releases, and a script keeps one for its whole run.
 */
export interface InputTurnKeeper {
	turn<T>(pid: number, work: () => Promise<T>, signal?: AbortSignal): Promise<T>;
	/** Resolves once every kept turn is let go, which waits for the work still running in one. */
	release(): Promise<void>;
}

export interface AppTurnOptions {
	/** Where the queues live, read at every turn. Defaults to the OpenCUA state directory. */
	readonly stateDir?: () => string;
	readonly waitMs?: number;
	readonly clock?: KeyboardFenceClock;
	/**
	 * What tells the process at a pid from every other process that ever had that pid (its start time), or undefined
	 * when none runs. The default tells a running process only from none.
	 */
	readonly identify?: (pid: number) => string | undefined;
	/** The process these turns are taken for; tests model several opencua processes over one directory. */
	readonly ownerPid?: number;
	/** The name this process's turns carry for other agents' refusals. */
	readonly session?: () => string | undefined;
	/** Which window holds the app's keyboard focus, as a refusal says it. */
	readonly describeFocus?: (appPid: number) => string | undefined;
}

export function appTurnQueuePath(stateDir: string, appPid: number): string {
	return join(stateDir, TURNS_DIRECTORY, `${appPid}.json`);
}

/**
 * Input turns per app, across every opencua process on this Mac. macOS gives an app one key window, and keys posted to
 * the app reach that window, so agents driving different windows of one app cannot send input at the same time: each
 * action or batch takes the app's turn, makes its own window key, acts, and lets go. The turn is a queue file per app
 * pid in the state directory, changed only under its file lock: a caller appends a ticket and holds the turn while
 * its ticket is first, so turns go in the order they were asked for. A ticket of a process that no longer runs is
 * dropped by whoever reads the queue next, so a crashed holder frees the app at once; a live holder is never
 * overtaken, and a caller that waited its bound gives up its place and is refused with the holder named.
 */
export class AppTurns {
	private readonly stateDir: () => string;
	private readonly waitMs: number;
	private readonly clock: KeyboardFenceClock;
	private readonly identify: (pid: number) => string | undefined;
	private readonly ownerPid: number;
	private readonly session: () => string | undefined;
	private readonly describeFocus: ((appPid: number) => string | undefined) | undefined;
	/** The apps whose turn the calling async flow holds: an action inside a batch joins the batch's turn. */
	private readonly held = new AsyncLocalStorage<ReadonlySet<number>>();

	constructor(options: AppTurnOptions = {}) {
		this.stateDir = options.stateDir ?? (() => resolveStateDir());
		this.waitMs = options.waitMs ?? TURN_WAIT_MILLISECONDS;
		this.clock = options.clock ?? {
			now: () => Date.now(),
			sleep: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
		};
		this.identify = options.identify ?? runningProcess;
		this.ownerPid = options.ownerPid ?? process.pid;
		this.session = options.session ?? (() => undefined);
		this.describeFocus = options.describeFocus;
	}

	keeper(): InputTurnKeeper {
		const kept = new Map<number, Promise<() => void>>();
		const calls = new Set<Promise<unknown>>();
		const inTurn = async <T>(pid: number, work: () => Promise<T>, signal: AbortSignal | undefined): Promise<T> => {
			let grant = kept.get(pid);
			if (grant === undefined) {
				grant = this.take(pid, signal);
				kept.set(pid, grant);
			}
			try {
				await grant;
			} catch (error) {
				if (kept.get(pid) === grant) kept.delete(pid);
				throw error;
			}
			return await this.held.run(new Set([...(this.held.getStore() ?? []), pid]), work);
		};
		return {
			turn: async (pid, work, signal) => {
				if (this.held.getStore()?.has(pid) === true) return await work();
				const call = inTurn(pid, work, signal);
				calls.add(call);
				try {
					return await call;
				} finally {
					calls.delete(call);
				}
			},
			release: async () => {
				const grants = [...kept.values()];
				kept.clear();
				await Promise.allSettled([...calls]);
				for (const grant of grants) {
					await grant.then(
						(leave) => leave(),
						() => undefined,
					);
				}
			},
		};
	}

	/** Queue for app `appPid`'s turn and wait until it is this call's; resolves to what lets the turn go. */
	private async take(appPid: number, signal: AbortSignal | undefined): Promise<() => void> {
		const file = appTurnQueuePath(this.stateDir(), appPid);
		try {
			mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
		} catch {
			// With no state directory to share, there is no other opencua process to take turns with through it.
			return () => undefined;
		}
		const started = this.clock.now();
		const session = this.session();
		const ticket: Ticket = {
			id: randomUUID(),
			pid: this.ownerPid,
			startedAt: this.identify(this.ownerPid) ?? "",
			...(session === undefined ? {} : { session }),
			queuedAt: started,
		};
		for (;;) {
			let head: Ticket | undefined;
			withFileLock(file, () => {
				const queue = this.read(file);
				const queued = queue.some((other) => other.id === ticket.id);
				if (!queued) queue.push(ticket);
				head = queue[0];
				const granted = head?.id === ticket.id && head.grantedAt === undefined;
				if (granted) {
					head = { ...ticket, grantedAt: this.clock.now() };
					queue[0] = head;
				}
				if (!queued || granted) writeQueue(file, queue);
			});
			if (head?.id === ticket.id) return () => this.leave(file, ticket.id);
			const waited = this.clock.now() - started;
			if (waited >= this.waitMs || signal?.aborted === true) {
				this.leave(file, ticket.id);
				throw new AppTurnBusy(appPid, holderOf(head, this.clock.now()), waited, this.describeFocus?.(appPid));
			}
			await this.clock.sleep(Math.min(TURN_POLL_MILLISECONDS, this.waitMs - waited));
		}
	}

	/** Take a ticket out of its queue. A ticket left standing would hold the app against every other agent. */
	private leave(file: string, id: string, attempt = 1): void {
		let left = false;
		try {
			left = withFileLock(file, () =>
				writeQueue(
					file,
					this.read(file).filter((ticket) => ticket.id !== id),
				),
			);
		} catch {
			// The queue could not be rewritten now; tried again below.
		}
		if (left || !existsSync(file)) return;
		if (attempt >= LEAVE_ATTEMPTS) {
			process.stderr.write(
				`opencua: could not leave the input turn queue ${file}; the turn frees when this process exits\n`,
			);
			return;
		}
		setTimeout(() => this.leave(file, id, attempt + 1), LEAVE_RETRY_MILLISECONDS).unref();
	}

	/** The tickets of processes that still run, in queue order. */
	private read(file: string): Ticket[] {
		let parsed: unknown;
		try {
			parsed = JSON.parse(readFileSync(file, "utf8"));
		} catch {
			// No queue yet. A file that is no queue counts as free too: read as taken it could never be taken again,
			// which would stop all input to the app, and the next ticket replaces it.
			return [];
		}
		const queue: unknown = typeof parsed === "object" && parsed !== null ? Reflect.get(parsed, "queue") : undefined;
		if (!Array.isArray(queue)) return [];
		const identities = new Map<number, string | undefined>();
		return queue.flatMap((entry: unknown) => {
			const ticket = parseTicket(entry);
			if (ticket === undefined) return [];
			if (!identities.has(ticket.pid)) identities.set(ticket.pid, this.identify(ticket.pid));
			// A ticket of a process that exited, or whose pid another process holds now, is nobody's.
			return identities.get(ticket.pid) === ticket.startedAt ? [ticket] : [];
		});
	}
}

function parseTicket(value: unknown): Ticket | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	const { id, pid, startedAt, session, queuedAt, grantedAt } = Object.fromEntries(Object.entries(value));
	if (
		typeof id !== "string" ||
		typeof pid !== "number" ||
		!Number.isSafeInteger(pid) ||
		typeof startedAt !== "string" ||
		typeof queuedAt !== "number"
	) {
		return undefined;
	}
	return {
		id,
		pid,
		startedAt,
		queuedAt,
		// Another process wrote the name and a refusal quotes it, so it is cut and cleared of control characters.
		...(typeof session === "string"
			? { session: session.slice(0, MAX_SESSION_CHARACTERS).replace(/[\p{Cc}\p{Cf}]/gu, " ") }
			: {}),
		...(typeof grantedAt === "number" ? { grantedAt } : {}),
	};
}

/** Atomic replace (temp file, then rename); an empty queue leaves no file. Call under the queue's file lock. */
function writeQueue(file: string, queue: readonly Ticket[]): void {
	if (queue.length === 0) {
		rmSync(file, { force: true });
		return;
	}
	const temporary = `${file}.${process.pid}.tmp`;
	writeFileSync(temporary, `${JSON.stringify({ queue })}\n`, { mode: 0o600 });
	renameSync(temporary, file);
}

function holderOf(head: Ticket | undefined, now: number): AppTurnHolder | undefined {
	if (head === undefined) return undefined;
	return {
		pid: head.pid,
		...(head.session === undefined ? {} : { session: head.session }),
		heldMs: Math.max(0, now - (head.grantedAt ?? head.queuedAt)),
	};
}

function runningProcess(pid: number): string | undefined {
	try {
		process.kill(pid, 0);
		return "running";
	} catch (error) {
		return error instanceof Error && "code" in error && error.code === "EPERM" ? "running" : undefined;
	}
}

function seconds(milliseconds: number): number {
	return Math.round(milliseconds / 1_000);
}

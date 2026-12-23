import { AsyncLocalStorage } from "node:async_hooks";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ToolFailure } from "../computer/tool-failure.js";
import { withFileLock } from "./file-lock.js";
import { trustedStateFile } from "./state-file.js";
import { resolveStateDir } from "./stop-switch.js";

export const WINDOW_CLAIMS_FILE = "window-claims.json";
export const DEFAULT_WINDOW_CLAIM_IDLE_MS = 10 * 60_000;
/** How long a session that only looked at a window keeps others out of it: time to act on what it saw. */
export const LOOKED_CLAIM_IDLE_MS = 30_000;
const MIN_WINDOW_CLAIM_IDLE_MS = 1_000;
const MAX_WINDOW_CLAIM_IDLE_MS = 8 * 60 * 60_000;
/** A claim used again within this time is not rewritten: the file changes a few times a minute, not at every click. */
const TOUCH_INTERVAL_MS = 5_000;
/**
 * How long a claim outlives its window missing from a listing. The WindowServer's listing runs behind the apps: a
 * window an action has just opened is claimed before the listing shows it (documents took about 3 s, read live).
 */
const UNLISTED_GRACE_MS = 10_000;
const MAX_NAME_CHARACTERS = 128;

/** OPENCUA_WINDOW_CLAIM_IDLE_MS when it is a whole number of milliseconds from 1 s to 8 h, else ten minutes. */
export function windowClaimIdleMilliseconds(
	value: string | undefined = process.env["OPENCUA_WINDOW_CLAIM_IDLE_MS"],
): number {
	if (value === undefined || !/^\d+$/.test(value.trim())) return DEFAULT_WINDOW_CLAIM_IDLE_MS;
	const parsed = Number(value.trim());
	return parsed >= MIN_WINDOW_CLAIM_IDLE_MS && parsed <= MAX_WINDOW_CLAIM_IDLE_MS
		? parsed
		: DEFAULT_WINDOW_CLAIM_IDLE_MS;
}

/** A window of an app, as the WindowServer numbers it. */
export interface WindowClaimTarget {
	readonly appPid: number;
	readonly windowId: number;
}

/** How a session came to hold a window: it took a token for it, sent it input, or its own action opened it. */
export type WindowClaimVia = "observed" | "acted" | "opened";

const VIA_RANK: Readonly<Record<WindowClaimVia, number>> = { observed: 0, acted: 1, opened: 2 };

/** Who holds a window, as a refusal names them. */
export interface WindowClaimHolder {
	/** The opencua process that last used the window for its holder. */
	readonly pid: number;
	/** The name that holder runs under, when it has one. */
	readonly session?: string;
	readonly heldMs: number;
	readonly idleMs: number;
	readonly via: WindowClaimVia;
}

/**
 * Who claims: by default the opencua process itself, which is one agent or subagent connection. A worker is a holder of
 * its own, the same one in every process that acts for it, so its window stays its own when another process runs it.
 */
export interface ClaimHolderScope {
	readonly key: string;
	/** The name a refusal in another session gives this holder. */
	readonly label?: string;
}

const holderScope = new AsyncLocalStorage<ClaimHolderScope>();

/** Run `callback` with `holder` as who claims windows in everything it awaits, and in nothing else. */
export function withClaimHolder<T>(holder: ClaimHolderScope, callback: () => T): T {
	return holderScope.run(holder, callback);
}

interface ClaimOwner {
	readonly pid: number;
	/** What tells that process from every other that ever had its pid. */
	readonly startedAt: string;
}

interface ClaimRecord extends WindowClaimTarget {
	readonly holder: string;
	readonly session?: string;
	/** The opencua processes acting as the holder, newest last: the claim lives while one of them runs. */
	readonly owners: readonly ClaimOwner[];
	readonly claimedAt: number;
	readonly touchedAt: number;
	readonly via: WindowClaimVia;
}

export interface WindowClaimOptions {
	/** Where the claims live, read at every call. Defaults to the OpenCUA state directory. */
	readonly stateDir?: () => string;
	/** How long a claim nobody used stays. */
	readonly idleMs?: number;
	readonly clock?: () => number;
	/**
	 * What tells the process at a pid from every other process that ever had that pid (its start time), or undefined
	 * when none runs. The default tells a running process only from none.
	 */
	readonly identify?: (pid: number) => string | undefined;
	/** The process these claims are made for; tests model several opencua processes over one directory. */
	readonly ownerPid?: number;
	/** The name this process's claims carry for other sessions' refusals. */
	readonly session?: () => string | undefined;
	/** Apps whose windows every session shares (an opencua-owned surface): nothing of theirs is claimed. */
	readonly exempt?: (appPid: number) => boolean;
}

/**
 * One window, one session, across every opencua process on this Mac. The first session that takes a token for a window,
 * sends it input, or opens it holds it; another session's input and token-issuing observation of that window are refused
 * (WINDOW_LEASED) with nothing sent, until the holder lets go: it releases the window, its session ends, its process
 * exits, the window closes, or it leaves the window unused for the idle limit. One that has only looked at the window
 * gives way after thirty seconds unused. Reads that issue no token stay open to all.
 *
 * The claims are one file in the state directory, changed only under its file lock and replaced whole, so a reader
 * never sees half of a change. A claim of a process that no longer runs is dropped by whoever reads next, so a crashed
 * session frees its windows at once. The file is private to the person's account and no more: a process running as the
 * person can write it, so claims keep cooperating agents apart and are not a sandbox.
 */
export class WindowClaims {
	private readonly stateDir: () => string;
	private readonly idleMs: number;
	private readonly clock: () => number;
	private readonly identify: (pid: number) => string | undefined;
	private readonly ownerPid: number;
	private readonly exempt: (appPid: number) => boolean;
	private session: () => string | undefined;
	private cached:
		| { readonly path: string; readonly stamp: string; readonly records: readonly ClaimRecord[] }
		| undefined;

	constructor(options: WindowClaimOptions = {}) {
		this.stateDir = options.stateDir ?? (() => resolveStateDir());
		this.idleMs = options.idleMs ?? windowClaimIdleMilliseconds();
		this.clock = options.clock ?? (() => Date.now());
		this.identify = options.identify ?? runningProcess;
		this.ownerPid = options.ownerPid ?? process.pid;
		this.session = options.session ?? (() => undefined);
		this.exempt = options.exempt ?? (() => false);
	}

	/** Name this process's own claims for other sessions' refusals (the client that connected to it). */
	nameSession(name: string): void {
		const configured = this.session;
		this.session = () => configured() ?? name;
	}

	/**
	 * Take or keep `target` for the calling holder. Undefined when it is the caller's now; otherwise who holds it, and
	 * nothing changed. Window 0 is no window (an app-level observation), and an exempt app's window is everyone's.
	 */
	claim(target: WindowClaimTarget, via: WindowClaimVia): WindowClaimHolder | undefined {
		if (target.windowId <= 0 || this.exempt(target.appPid)) return undefined;
		const holder = this.holder();
		const seen = this.live().find((record) => record.windowId === target.windowId);
		if (seen !== undefined && seen.holder !== holder.key) return this.describe(seen);
		if (
			seen !== undefined &&
			seen.owners.at(-1)?.pid === this.ownerPid &&
			this.clock() - seen.touchedAt < Math.min(TOUCH_INTERVAL_MS, this.idleMs / 4) &&
			VIA_RANK[via] <= VIA_RANK[seen.via]
		) {
			return undefined;
		}
		let other: ClaimRecord | undefined;
		this.change((records) => {
			const current = records.find((record) => record.windowId === target.windowId);
			if (current !== undefined && current.holder !== holder.key) {
				other = current;
				return undefined;
			}
			const startedAt = this.identify(this.ownerPid);
			// A process that cannot be told apart from the next one to have its pid leaves nothing another could trust.
			if (startedAt === undefined) return undefined;
			const now = this.clock();
			const next: ClaimRecord = {
				windowId: target.windowId,
				appPid: target.appPid,
				holder: holder.key,
				...(holder.label === undefined ? {} : { session: holder.label }),
				owners: [
					...(current?.owners.filter((owner) => owner.pid !== this.ownerPid) ?? []),
					{ pid: this.ownerPid, startedAt },
				],
				claimedAt: current?.claimedAt ?? now,
				touchedAt: now,
				via: current !== undefined && VIA_RANK[current.via] > VIA_RANK[via] ? current.via : via,
			};
			return [...records.filter((record) => record !== current), next];
		});
		return other === undefined ? undefined : this.describe(other);
	}

	/** Who else holds window `windowId` now; undefined when it is free or the calling holder's own. Reads only. */
	holderOf(windowId: number): WindowClaimHolder | undefined {
		const key = this.holder().key;
		const record = this.live().find((candidate) => candidate.windowId === windowId);
		return record === undefined || record.holder === key ? undefined : this.describe(record);
	}

	/** The windows of app `appPid` the calling holder holds, the one it used last first. */
	own(appPid: number): readonly number[] {
		const key = this.holder().key;
		return this.live()
			.filter((record) => record.appPid === appPid && record.holder === key)
			.sort((left, right) => right.touchedAt - left.touchedAt)
			.map((record) => record.windowId);
	}

	/** Let go of window `windowId`, when the calling holder holds it. */
	release(windowId: number): void {
		const key = this.holder().key;
		this.drop((record) => record.windowId === windowId && record.holder === key);
	}

	/** Let go of every window the calling holder holds: a worker that was released, a session handing its windows back. */
	releaseHolder(): void {
		const key = this.holder().key;
		this.drop((record) => record.holder === key);
	}

	/** This process is done: its own claims go, and it stops standing for the workers it acted for. */
	releaseProcess(): void {
		if (!this.live().some((record) => record.owners.some((owner) => owner.pid === this.ownerPid))) return;
		this.change((records) =>
			records.flatMap((record) => {
				const owners = record.owners.filter((owner) => owner.pid !== this.ownerPid);
				return owners.length === 0 ? [] : [{ ...record, owners }];
			}),
		);
	}

	/**
	 * Let go of every claim, whoever holds it, on a window that is not among `openWindowIds`: a window that closed is
	 * nobody's, and AppKit shows its next sheet or panel under a closed one's window id. A claim used moments ago is
	 * kept: its window may not have reached the listing yet.
	 */
	forgetClosed(openWindowIds: readonly number[]): void {
		const open = new Set(openWindowIds);
		const now = this.clock();
		this.drop((record) => !open.has(record.windowId) && now - record.touchedAt > UNLISTED_GRACE_MS);
	}

	private holder(): ClaimHolderScope {
		const scoped = holderScope.getStore();
		if (scoped !== undefined) return scoped;
		const label = this.session();
		return { key: `process-${this.ownerPid}`, ...(label === undefined ? {} : { label }) };
	}

	private describe(record: ClaimRecord): WindowClaimHolder {
		const now = this.clock();
		return {
			pid: record.owners.at(-1)?.pid ?? this.ownerPid,
			...(record.session === undefined ? {} : { session: record.session }),
			heldMs: Math.max(0, now - record.claimedAt),
			idleMs: Math.max(0, now - record.touchedAt),
			via: record.via,
		};
	}

	private path(): string {
		return join(this.stateDir(), WINDOW_CLAIMS_FILE);
	}

	private drop(gone: (record: ClaimRecord) => boolean): void {
		// Read first: letting go of nothing takes no lock and writes nothing.
		if (!this.live().some(gone)) return;
		this.change((records) => records.filter((record) => !gone(record)));
	}

	/**
	 * Replace the claims with what `next` makes of them, under the file lock; `next` answers undefined to leave them as
	 * they are. A state directory that cannot be made or locked has nothing to share: the caller is left to go ahead.
	 */
	private change(next: (records: readonly ClaimRecord[]) => readonly ClaimRecord[] | undefined): void {
		const path = this.path();
		try {
			mkdirSync(this.stateDir(), { recursive: true, mode: 0o700 });
			withFileLock(path, () => {
				this.cached = undefined;
				const records = next(this.live());
				if (records === undefined) return;
				if (records.length === 0) {
					rmSync(path, { force: true });
					return;
				}
				const temporary = `${path}.${process.pid}.tmp`;
				writeFileSync(temporary, `${JSON.stringify({ claims: records })}\n`, { mode: 0o600 });
				renameSync(temporary, path);
			});
		} catch {
			// Unwritable state: no other opencua process can be told of the claim through it either.
		}
		this.cached = undefined;
	}

	/** The claims of holders that still run and used their window within the idle limit. */
	private live(): readonly ClaimRecord[] {
		const now = this.clock();
		const key = this.holder().key;
		const identities = new Map<number, string | undefined>();
		return this.read().flatMap((record) => {
			const lookedOnly = record.via === "observed" && record.holder !== key;
			if (now - record.touchedAt > (lookedOnly ? Math.min(LOOKED_CLAIM_IDLE_MS, this.idleMs) : this.idleMs))
				return [];
			const owners = record.owners.filter((owner) => {
				if (!identities.has(owner.pid)) identities.set(owner.pid, this.identify(owner.pid));
				// A claim of a process that exited, or whose pid another process holds now, is nobody's.
				return identities.get(owner.pid) === owner.startedAt;
			});
			return owners.length === 0 ? [] : [owners.length === record.owners.length ? record : { ...record, owners }];
		});
	}

	/**
	 * The records on disk, read again whenever the file is replaced. A file that is not this user's alone to write, or
	 * holds no claim list, counts as no claims: read as held it could keep every session out of every window.
	 */
	private read(): readonly ClaimRecord[] {
		const path = this.path();
		const stat = trustedStateFile(path);
		if (stat === undefined) {
			this.cached = undefined;
			return [];
		}
		const stamp = `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
		if (this.cached?.path !== path || this.cached.stamp !== stamp) {
			let parsed: unknown;
			try {
				parsed = JSON.parse(readFileSync(path, "utf8"));
			} catch {
				this.cached = undefined;
				return [];
			}
			const claims: unknown =
				typeof parsed === "object" && parsed !== null ? Reflect.get(parsed, "claims") : undefined;
			this.cached = { path, stamp, records: Array.isArray(claims) ? claims.flatMap(parseRecord) : [] };
		}
		return this.cached.records;
	}
}

function isPositiveInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

function isVia(value: unknown): value is WindowClaimVia {
	return value === "observed" || value === "acted" || value === "opened";
}

function parseOwner(value: unknown): ClaimOwner[] {
	if (typeof value !== "object" || value === null) return [];
	const { pid, startedAt } = Object.fromEntries(Object.entries(value));
	return isPositiveInteger(pid) && typeof startedAt === "string" ? [{ pid, startedAt }] : [];
}

/** One record, all or nothing: a record another process wrote is believed only when every field is what it must be. */
function parseRecord(value: unknown): ClaimRecord[] {
	if (typeof value !== "object" || value === null) return [];
	const { windowId, appPid, holder, session, owners, claimedAt, touchedAt, via } = Object.fromEntries(
		Object.entries(value),
	);
	if (
		!isPositiveInteger(windowId) ||
		!isPositiveInteger(appPid) ||
		typeof holder !== "string" ||
		holder === "" ||
		!Array.isArray(owners) ||
		typeof claimedAt !== "number" ||
		typeof touchedAt !== "number" ||
		!isVia(via)
	) {
		return [];
	}
	return [
		{
			windowId,
			appPid,
			holder,
			// Another process wrote the name and a refusal quotes it, so it is cut and cleared of control characters.
			...(typeof session === "string"
				? { session: session.slice(0, MAX_NAME_CHARACTERS).replace(/[\p{Cc}\p{Cf}]/gu, " ") }
				: {}),
			owners: owners.flatMap(parseOwner),
			claimedAt,
			touchedAt,
			via,
		},
	];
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

const VIA_WORDS: Readonly<Record<WindowClaimVia, string>> = {
	observed: "observed it to act on it",
	acted: "is working in it",
	opened: "opened it",
};

/**
 * The refusal for `what` (input, or an observation that would issue a token) on a window another session holds. Nothing
 * was sent or bound, so asking again is safe; it succeeds once the holder has let the window go.
 */
export function windowLeased(
	window: WindowClaimTarget & { readonly app?: string | undefined; readonly title?: string | undefined },
	holder: WindowClaimHolder,
	what: "input" | "observation",
): ToolFailure {
	const named = `window ${window.windowId}${window.title ? ` ("${window.title}")` : ""} of ${window.app ?? `app ${window.appPid}`}`;
	const who = `another OpenCUA session (${holder.session === undefined ? "" : `"${holder.session}", `}process ${holder.pid})`;
	return new ToolFailure(
		`${what === "input" ? "Input" : "Observation"} refused: ${named} belongs to ${who}, which ${VIA_WORDS[holder.via]}; it has held the window for ${seconds(holder.heldMs)} s and last used it ${seconds(holder.idleMs)} s ago. One window takes one session at a time. Nothing was sent.`,
		{
			code: "WINDOW_LEASED",
			delivery: "not_sent",
			retry: "safe",
			hint: "Nothing was sent. Work in a window of your own: open one (open_app with a file or folder, or the app's File > New) and pass its window_id. list_windows and a get_app_state with include_accessibility_tree=false still read this window. It is free again when that session ends, releases it (manage_workers release_session), or leaves it unused.",
			evidence: {
				window_id: window.windowId,
				app_pid: window.appPid,
				holder: {
					...(holder.session === undefined ? {} : { session: holder.session }),
					pid: holder.pid,
					held_ms: holder.heldMs,
					idle_ms: holder.idleMs,
					via: holder.via,
				},
			},
		},
	);
}

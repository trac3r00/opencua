import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { threadId } from "node:worker_threads";
import { trustedStateFile } from "./state-file.js";

const LEDGER_DIRECTORY = "own-input";
/** Posts this close together are one span: the records of one activation claim go out within a millisecond. */
const SPAN_GAP_MILLISECONDS = 50;
/** Spans kept this long: a reading older than every kept span was not of one. */
const SPAN_RETENTION_MILLISECONDS = 10 * 60_000;
const MAX_SPANS = 256;
const MAX_READINGS = 64;
/**
 * How far before a post the HID idle counter can date it: the clock reads around the post, in whole milliseconds. The
 * counter dates an input when it arrives; it publishes that date only after a delay (up to about a second while the
 * person keeps moving the mouse), which delays the reading, not the date.
 */
export const OWN_POST_LEAD_MILLISECONDS = 10;
/**
 * How long after a post the counter can still date it: the WindowServer takes the post a moment after it is sent. Kept
 * short, since the person's input this close after one of OpenCUA's posts is taken for OpenCUA's.
 */
export const OWN_POST_LAG_MILLISECONDS = 25;

/** When one OpenCUA process posted input the HID system counts, in ms since the epoch (the clock every process shares). */
export interface OwnPost {
	readonly from: number;
	readonly until: number;
}

/** The HID system's idle counter as one OpenCUA process read it: the last input of anyone, at `at`, read at `readAt`. */
export interface CounterReading {
	readonly at: number;
	readonly readAt: number;
}

export interface OwnInputRecord {
	readonly posts: readonly OwnPost[];
	readonly readings: readonly CounterReading[];
}

/**
 * The input every OpenCUA process on this Mac posted where the HID system counts it (see own-input.ts), and the idle
 * counter readings each took right before, so that the person's presence (user-presence.ts) leaves every process's
 * input out of the HID idle time, not only its own.
 */
export interface OwnInputLedger {
	/** This process posts input now; `reading` is the counter read right before, when it could be read. */
	posting(now: number, reading: CounterReading | undefined): void;
	/** A counter reading taken outside a post (a presence read). */
	note(reading: CounterReading): void;
	/** Every OpenCUA process's posts and readings, this one's included. */
	read(now: number): OwnInputRecord;
}

/**
 * Whether `post` accounts for the input `reading` dates: the post began before the reading was taken (a reading taken
 * right before a post shows the input up to then, never the post), and the counter dated the input within the post,
 * give or take how far its dates stray from it.
 */
export function postAccountsFor(post: OwnPost, reading: CounterReading): boolean {
	return (
		post.from < reading.readAt &&
		reading.at >= post.from - OWN_POST_LEAD_MILLISECONDS &&
		reading.at <= post.until + OWN_POST_LAG_MILLISECONDS
	);
}

interface LedgerFile extends OwnInputRecord {
	readonly pid: number;
	readonly startedAt: string;
}

/**
 * A ledger of one file per OpenCUA process (and thread) under `<state dir>/own-input/`, each written only by its owner
 * (temp file, then rename) before the post it records goes out. A file whose process no longer runs is removed by
 * whoever reads it next. When the directory cannot be written, the other processes do not learn of this process's
 * posts and take them for the person's input: the person then counts as present to them, the side that never brings
 * a window over their work.
 */
export class FileOwnInputLedger implements OwnInputLedger {
	private readonly posts: OwnPost[] = [];
	private readonly readings: CounterReading[] = [];
	private startedAt: string | undefined;

	constructor(
		private readonly stateDir: () => string,
		/** What tells the process at a pid from any other that ever had it (its start time); undefined when none runs. */
		private readonly identify: (pid: number) => string | undefined,
		private readonly owner: { readonly pid: number; readonly thread: number } = {
			pid: process.pid,
			thread: threadId,
		},
	) {}

	posting(now: number, reading: CounterReading | undefined): void {
		if (reading !== undefined) this.keep(reading);
		const last = this.posts.at(-1);
		if (last !== undefined && now - last.until <= SPAN_GAP_MILLISECONDS) {
			this.posts[this.posts.length - 1] = { from: last.from, until: now };
		} else {
			this.posts.push({ from: now, until: now });
		}
		this.write(now);
	}

	note(reading: CounterReading): void {
		this.keep(reading);
	}

	read(now: number): OwnInputRecord {
		const posts: OwnPost[] = [...this.posts];
		const readings: CounterReading[] = [...this.readings];
		const directory = this.directory();
		let names: string[];
		try {
			names = readdirSync(directory);
		} catch {
			// No ledger directory yet: no process has posted.
			names = [];
		}
		for (const name of names) {
			if (!name.endsWith(".json") || name === this.fileName()) continue;
			const path = join(directory, name);
			const file = trustedStateFile(path) === undefined ? undefined : parseLedgerFile(path);
			if (file === undefined) continue;
			if (this.identify(file.pid) !== file.startedAt) {
				rmSync(path, { force: true });
				continue;
			}
			posts.push(...file.posts);
			readings.push(...file.readings);
		}
		return { posts: posts.filter((post) => post.until >= now - SPAN_RETENTION_MILLISECONDS), readings };
	}

	/** Keep a reading of an input date not read before; one read again keeps its earliest read time. */
	private keep(reading: CounterReading): void {
		if (this.readings.some((known) => Math.abs(known.at - reading.at) < 1)) return;
		this.readings.push(reading);
		if (this.readings.length > MAX_READINGS) {
			// The readings this process's own posts account for go first: the person's input among the rest is what the
			// other processes need, however many posts came after it.
			const own = this.readings.findIndex((known) => this.posts.some((post) => postAccountsFor(post, known)));
			this.readings.splice(own === -1 ? 0 : own, 1);
		}
	}

	private write(now: number): void {
		while (this.posts.length > MAX_SPANS || (this.posts[0]?.until ?? now) < now - SPAN_RETENTION_MILLISECONDS) {
			this.posts.shift();
		}
		this.startedAt ??= this.identify(this.owner.pid) ?? "";
		const file: LedgerFile = {
			pid: this.owner.pid,
			startedAt: this.startedAt,
			posts: this.posts,
			readings: this.readings,
		};
		const path = join(this.directory(), this.fileName());
		const temporary = `${path}.tmp`;
		try {
			mkdirSync(this.directory(), { recursive: true, mode: 0o700 });
			writeFileSync(temporary, JSON.stringify(file), { mode: 0o600 });
			renameSync(temporary, path);
		} catch {
			// The other processes go without this post (see the class comment): the person counts as present to them.
		}
	}

	private directory(): string {
		return join(this.stateDir(), LEDGER_DIRECTORY);
	}

	private fileName(): string {
		return `${this.owner.pid}-${this.owner.thread}.json`;
	}
}

function parseLedgerFile(path: string): LedgerFile | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(readFileSync(path, "utf8"));
	} catch {
		// Being replaced, or not a ledger: it holds nothing to go by.
		return undefined;
	}
	if (typeof parsed !== "object" || parsed === null) return undefined;
	const pid: unknown = Reflect.get(parsed, "pid");
	const startedAt: unknown = Reflect.get(parsed, "startedAt");
	if (typeof pid !== "number" || !Number.isSafeInteger(pid) || typeof startedAt !== "string") return undefined;
	return {
		pid,
		startedAt,
		posts: numberPairs(Reflect.get(parsed, "posts"), "from", "until").flatMap(([from, until]) =>
			from <= until ? [{ from, until }] : [],
		),
		readings: numberPairs(Reflect.get(parsed, "readings"), "at", "readAt").map(([at, readAt]) => ({ at, readAt })),
	};
}

/** The entries of `value` holding finite numbers under both `first` and `second`. */
function numberPairs(value: unknown, first: string, second: string): [number, number][] {
	if (!Array.isArray(value)) return [];
	return value.flatMap((entry: unknown): [number, number][] => {
		if (typeof entry !== "object" || entry === null) return [];
		const left: unknown = Reflect.get(entry, first);
		const right: unknown = Reflect.get(entry, second);
		return typeof left === "number" && Number.isFinite(left) && typeof right === "number" && Number.isFinite(right)
			? [[left, right]]
			: [];
	});
}

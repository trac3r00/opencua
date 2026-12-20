import {
	type DeliberateSwitchDetector,
	type PersonSignal,
	type PhysicalInputProbe,
	SWITCH_SLACK_MILLISECONDS,
	createDeliberateSwitchDetector,
} from "./person-switch.js";

/**
 * Background delivery must leave the person's app in front, but some apps take the foreground on their own after
 * OpenCUA touches them: Chrome activates itself after launch (measured 8 s after a launch on a busy Mac), Finder when
 * a panel opens. The keeper remembers the app the person had in front when OpenCUA sent input to (or opened) another
 * app, and puts that app back if the touched app took its place.
 *
 * It never takes the front back from an app the person brought forward. A touched app in front is put back only when
 * both hold:
 * - it is OpenCUA's doing: input to that app is going out or went out within OWN_INPUT_MILLISECONDS, or OpenCUA opened
 *   it within LAUNCH_WATCH_MILLISECONDS (a launch answers late). An app that comes forward with nothing sent to it
 *   just before is the person's;
 * - nothing shows the person at it: no mouse button or switch key down, the pointer at rest, and not on the Dock or
 *   on a window of that app (see person-switch.ts). Once a touched app has the front, typing might be meant for it.
 * Otherwise the app stays in front, the watch ends and the next reply says so (takeLeftInFront): in doubt the front
 * is never taken back.
 */
export interface ForegroundKeeperDeps {
	frontmostPid(): number | undefined;
	/** The person's keyboard, mouse and pointer as they are now. */
	readonly person: PhysicalInputProbe;
	/** Also veto ordinary typing, which is not an app-switch gesture. */
	readonly keyboardBusy?: () => boolean;
	/**
	 * Recheck `unopposed` immediately before every write, including the first. Never queue an activation for later.
	 */
	restore(pid: number, unopposed: () => boolean, thief: number): Promise<boolean>;
	now(): number;
}

export interface ForegroundRestore {
	readonly thief: number;
	readonly restored: number;
	readonly ok: boolean;
}

/** An app OpenCUA drives that came forward and was left in front. */
export interface ForegroundLeft {
	readonly pid: number;
	/** What showed the person at it, or `no_own_input`: OpenCUA had sent the app nothing just before. */
	readonly reason: PersonSignal | "no_own_input";
}

const DEFAULT_WATCH_MILLISECONDS = 8_000;
/** How long after a launch the launched app is watched: slow apps finish launching and activate late. */
export const LAUNCH_WATCH_MILLISECONDS = 30_000;
const DEFAULT_POLL_MILLISECONDS = 50;
/** How long after OpenCUA's input to an app that app coming forward still counts as its answer to the input. */
export const OWN_INPUT_MILLISECONDS = 300;

interface Watch {
	readonly personPid: number;
	readonly touched: ReadonlySet<number>;
	readonly until: number;
	readonly person: DeliberateSwitchDetector;
}

/** What OpenCUA sent one app: how many inputs are still going out, and until when the app coming forward answers them. */
interface Sent {
	inFlight: number;
	until: number;
}

export class ForegroundKeeper {
	private watch: Watch | undefined;
	private timer: ReturnType<typeof setInterval> | undefined;
	private checking = false;
	/** When the front was last seen held by an app OpenCUA did not touch. */
	private lastOtherFrontAt = 0;
	private readonly sent = new Map<number, Sent>();
	private left: ForegroundLeft | undefined;

	constructor(
		private readonly deps: ForegroundKeeperDeps,
		private readonly options: { readonly watchMs?: number; readonly pollMs?: number; readonly poll?: boolean } = {},
	) {}

	/** OpenCUA starts sending input to `pid`. The caller calls what is returned once that input has gone out. */
	noteInput(pid: number): () => void {
		const sent = this.touch(
			pid,
			undefined,
			this.options.watchMs ?? DEFAULT_WATCH_MILLISECONDS,
			OWN_INPUT_MILLISECONDS,
		);
		if (sent === undefined) {
			return () => undefined;
		}
		sent.inFlight += 1;
		let goingOut = true;
		return () => {
			if (!goingOut) {
				return;
			}
			goingOut = false;
			sent.inFlight -= 1;
			sent.until = Math.max(sent.until, this.deps.now() + OWN_INPUT_MILLISECONDS);
		};
	}

	/**
	 * OpenCUA opened `pid` (launched it, or had it open a file). `frontBefore` names the app that was in front before,
	 * which a fast-activating app may already have replaced.
	 */
	noteOpened(pid: number, frontBefore: number | undefined): void {
		this.touch(pid, frontBefore, LAUNCH_WATCH_MILLISECONDS, LAUNCH_WATCH_MILLISECONDS);
	}

	/** Watch `pid` for `watchMs`; its coming forward within `ownMs` is OpenCUA's doing. Undefined when nothing is watched. */
	private touch(pid: number, frontBefore: number | undefined, watchMs: number, ownMs: number): Sent | undefined {
		const now = this.deps.now();
		const front = frontBefore ?? this.deps.frontmostPid();
		if (front === undefined) {
			this.stop();
			return undefined;
		}
		let previous = this.watch;
		if (previous !== undefined && (now > previous.until || front !== previous.personPid)) {
			// Only a still-attributable steal can bridge two inputs. A different owner starts a fresh watch.
			if (!previous.touched.has(front) || !this.canRestore(previous, front)) {
				this.stop();
				previous = undefined;
			}
		}
		const personPid = previous?.personPid ?? front;
		if (personPid === pid) {
			// Input to the app the person has in front: it cannot take the front from itself, so it is never a thief.
			return undefined;
		}
		if (previous === undefined) {
			this.lastOtherFrontAt = now;
			this.sent.clear();
		}
		this.watch = {
			personPid,
			touched: new Set([...(previous?.touched ?? []), pid]),
			until: Math.max(now + watchMs, previous?.until ?? 0),
			person: previous?.person ?? createDeliberateSwitchDetector(this.deps.person, () => this.deps.now()),
		};
		const sent = this.sent.get(pid) ?? { inFlight: 0, until: 0 };
		sent.until = Math.max(sent.until, now + ownMs);
		this.sent.set(pid, sent);
		if (this.options.poll !== false && this.timer === undefined) {
			this.timer = setInterval(() => void this.check(), this.options.pollMs ?? DEFAULT_POLL_MILLISECONDS);
			this.timer.unref?.();
		}
		return sent;
	}

	/** Put the person's app back if a touched app took the front from them; undefined when nothing was done. */
	async check(): Promise<ForegroundRestore | undefined> {
		const watch = this.watch;
		if (watch === undefined) {
			return undefined;
		}
		const now = this.deps.now();
		if (now > watch.until) {
			this.stop();
			return undefined;
		}
		watch.person.sample();
		const front = this.deps.frontmostPid();
		if (front === watch.personPid) {
			this.lastOtherFrontAt = now;
			return undefined;
		}
		if (front === undefined || !watch.touched.has(front)) {
			this.stop();
			return undefined;
		}
		// Continue observing while another check awaits its native retry, but never start two restores.
		if (!this.canRestore(watch, front) || this.checking) {
			return undefined;
		}
		this.checking = true;
		let pending = true;
		try {
			const unopposed = (): boolean => pending && this.canRestore(watch, front);
			const ok = await this.deps.restore(watch.personPid, unopposed, front);
			// A failed hand-back can mean the window or front changed while we were waiting. Do not
			// start it again on the next poll, and do not cancel a replacement watch.
			if (!ok && this.watch === watch) this.stop();
			return { thief: front, restored: watch.personPid, ok: ok && this.watch === watch };
		} finally {
			pending = false;
			this.checking = false;
		}
	}

	private canRestore(watch: Watch, front: number): boolean {
		if (this.watch !== watch) return false;
		const signal = watch.person.signal(front, this.lastOtherFrontAt - SWITCH_SLACK_MILLISECONDS);
		const busy = this.deps.keyboardBusy?.() === true;
		// Hit-testing can be slow. Read the front and the deadlines *after* the probes.
		const current = this.deps.frontmostPid();
		const now = this.deps.now();
		if (this.watch !== watch) return false;
		const reason = this.ownInput(front, now) ? signal : "no_own_input";
		if (current === front && now <= watch.until && reason === undefined && !busy) return true;
		if (current === front && now <= watch.until && reason !== undefined) {
			this.left = { pid: front, reason };
		}
		this.stop();
		return false;
	}

	/** Whether app `pid` coming forward now is OpenCUA's doing: input to it is going out, or went out just before. */
	private ownInput(pid: number, now: number): boolean {
		const sent = this.sent.get(pid);
		return sent !== undefined && (sent.inFlight > 0 || now <= sent.until);
	}

	/** The app last left in front, told once and only while it is still in front: what the next reply says. */
	takeLeftInFront(): ForegroundLeft | undefined {
		const left = this.left;
		this.left = undefined;
		return left !== undefined && this.deps.frontmostPid() === left.pid ? left : undefined;
	}

	stop(): void {
		this.watch = undefined;
		this.sent.clear();
		if (this.timer !== undefined) {
			clearInterval(this.timer);
			this.timer = undefined;
		}
	}
}

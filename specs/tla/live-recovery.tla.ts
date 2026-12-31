/**
 * Run with bun specs/tla/live-recovery.tla.ts. Independent finite projections, not a product
 * of the APIs. Omit stuttering: clocks advance and pending operations eventually settle.
 * Under that fairness assumption every path must reach done, not just some path.
 *
 * - SDK LiveStream.pull and forwardLiveVideo: one consumer, functional consent, two frames.
 *   Collapse repeated unchanged reads into one interruptible zero-interval yield.
 * - nestedInterruption and postDragSequence: two cursor identities on one PID, starting
 *   after successful down. Native posts succeed. Only moves checkpoint before release.
 * - script-worker.watchApp: 50 ms ticks, 150 ms timeout, unconditional baseline.
 * - GuardedSession.waitForStep: one preceding write, zero or three ticks; AX wakes in one, fallback in two.
 *   Unlike watch, a read begun in budget may satisfy the wait after expiry.
 * - defaultSocketTransport.queryState under waitForCursorOverlayAck(requestedMode):
 *   instant errors, silence or replies. Each 100 ms CLI poll gets a new attempt budget.
 */
type Model<S> = {
	readonly Init: readonly S[];
	Next(s: S, mutation: string, emit: (action: string, next: S) => void): void;
	invariant(before: S, after: S, action: string): string | undefined;
	readonly cover: readonly string[];
	readonly mutations: Readonly<Record<string, string>>;
};

class Violation extends Error {
	constructor(
		readonly rule: string,
		path: readonly string[],
	) {
		super(`${rule}: ${path.join(" -> ")}`);
	}
}

function check<S extends { readonly pc: string }>(name: string, model: Model<S>) {
	function explore(mutation: string) {
		const heights = new Map<string, number>();
		const missing = new Set(model.cover);
		let edges = 0;
		function visit(s: S, path: string[]): number {
			const key = JSON.stringify(s);
			const known = heights.get(key);
			if (known === -1) throw new Violation("nonterminating cycle", path);
			if (known !== undefined) return known;
			heights.set(key, -1);
			let height = 0;
			model.Next(s, mutation, (action, next) => {
				edges++;
				missing.delete(action);
				const trace = [...path, action];
				const failure = model.invariant(s, next, action);
				if (failure) throw new Violation(failure, trace);
				height = Math.max(height, 1 + visit(next, trace));
			});
			if ((height === 0) !== (s.pc === "done")) throw new Violation("terminal/deadlock", path);
			heights.set(key, height);
			return height;
		}
		const bound = Math.max(...model.Init.map((s) => visit(s, [JSON.stringify(s)])));
		if (!mutation) {
			if (missing.size) throw new Error(`${name}: unreachable ${[...missing].join(", ")}`);
			process.stdout.write(`${name}: ${heights.size} states, ${edges} edges, max ${bound} steps, coverage OK\n`);
		}
	}
	explore("");
	for (const [mutation, rule] of Object.entries(model.mutations)) {
		try {
			explore(mutation);
		} catch (error) {
			if (!(error instanceof Violation) || error.rule !== rule) throw error;
			process.stdout.write(`  ${mutation} rejected by ${error.message}\n`);
			continue;
		}
		throw new Error(`${name}: survived ${mutation}`);
	}
}

type Inventory = {
	readonly pc: "observed" | "done";
	readonly alive: boolean;
	readonly start: 1 | 2;
	readonly listed: boolean;
	readonly focusChanged: boolean;
	readonly returned: 0 | 1 | 2;
};
check<Inventory>("workspace inventory", {
	Init: [{ pc: "observed", alive: true, start: 1, listed: true, focusChanged: false, returned: 0 }],
	Next(s, mutation, emit) {
		if (s.pc === "done") return;
		if (!s.focusChanged) emit("change focus", { ...s, focusChanged: true });
		if (s.alive) emit("exit process", { ...s, alive: false });
		if (!s.alive && s.listed) emit("remove from AppKit", { ...s, listed: false });
		if (!s.alive && s.start === 1) emit("reuse PID", { ...s, alive: true, start: 2, listed: true });
		const sameGeneration = !s.focusChanged && s.listed;
		const matches = s.alive && (s.start === 1 || mutation === "pidOnly");
		const reuse = sameGeneration && (mutation === "skipIdentity" || matches);
		const previouslyVerified = !(mutation === "resetOnFocus" && s.focusChanged);
		const refreshed = s.listed && (s.alive || !previouslyVerified);
		emit("read inventory", { ...s, pc: "done", returned: reuse ? 1 : refreshed ? s.start : 0 });
	},
	invariant: (_, next) => {
		if (next.pc !== "done") return undefined;
		if (next.returned && !next.alive) return "NoExitedProcess";
		if (next.alive && !next.returned) return "KeepRunningProcess";
		if (next.returned && next.returned !== next.start) return "NoReusedIdentity";
		return undefined;
	},
	cover: ["change focus", "exit process", "remove from AppKit", "reuse PID", "read inventory"],
	mutations: { skipIdentity: "NoExitedProcess", resetOnFocus: "NoExitedProcess", pidOnly: "NoReusedIdentity" },
});

// Input preflight. macOS processChanged and Windows processStart both refuse a live
// process whose start time is not the one stored on the observation.
// skipStart is the historical check: PID still alive is enough.
type InputIdentity = {
	readonly pc: "observed" | "done";
	readonly observed: 1 | 2;
	readonly live: 1 | 2;
	readonly alive: boolean;
	readonly authorized: boolean;
};
check<InputIdentity>("input identity", {
	Init: [{ pc: "observed", observed: 1, live: 1, alive: true, authorized: false }],
	Next(s, mutation, emit) {
		if (s.pc === "done") return;
		if (s.alive && s.live === 1) emit("reuse PID", { ...s, live: 2 });
		if (s.alive) emit("exit process", { ...s, alive: false });
		const sameStart = s.alive && s.live === s.observed;
		const authorized = mutation === "skipStart" ? s.alive : sameStart;
		emit("preflight", { ...s, pc: "done", authorized });
	},
	invariant: (_, next) => {
		if (next.pc !== "done") return undefined;
		if (next.authorized && (!next.alive || next.live !== next.observed)) return "NoReusedInput";
		if (!next.authorized && next.alive && next.live === next.observed) return "KeepSameProcess";
		return undefined;
	},
	cover: ["reuse PID", "exit process", "preflight"],
	mutations: { skipStart: "NoReusedInput" },
});

type Live = {
	readonly pc: "initial" | "pull" | "read" | "yield" | "consent" | "sending" | "done";
	readonly end: string;
	readonly claimed: boolean;
	readonly releases: number;
	readonly aborted: boolean;
	readonly stopped: boolean;
	readonly frames: number;
	readonly sent: number;
	readonly dropped: boolean;
};
const pulling = (s: Live) => s.pc === "read" || s.pc === "yield";
check<Live>("live", {
	Init: [
		{
			pc: "initial",
			end: "",
			claimed: false,
			releases: 0,
			aborted: false,
			stopped: false,
			frames: 0,
			sent: 0,
			dropped: false,
		},
	],
	Next(s, bug, emit) {
		if (s.pc === "done") return;
		function finish(action: string, reason: string, next: Live = { ...s, pc: "done" }) {
			const idle = !pulling(next) || bug === "earlyRelease";
			const release = next.claimed && idle && next.releases === 0;
			emit(action, { ...next, end: s.end || reason, releases: next.releases + Number(release) });
		}
		if (!s.end) {
			finish(`stop:${s.pc}`, "stopped", s);
			if (!s.aborted) {
				const aborted = { ...s, aborted: true };
				if (s.claimed) finish(`abort:${s.pc}`, "aborted", aborted);
				else emit("signal before claim", aborted);
			}
			if (!s.stopped) emit(`switch:${s.pc}`, { ...s, stopped: true });
		}
		const halt = s.end || (s.aborted ? "aborted" : s.stopped ? "user-stopped" : "");
		switch (s.pc) {
			case "initial":
				finish("initial refusal", "stopped");
				return emit("initial grant", { ...s, pc: "pull" });
			case "pull":
				if (halt) return finish("halt before pull", halt);
				if (!s.claimed) finish("claim refused", "error");
				if (s.frames === 2) return finish("frame limit", "frames");
				return emit("observe", { ...s, claimed: true, pc: "read" });
			case "yield":
				if (halt) return finish("wake stopped", halt);
				return emit("resume observation", { ...s, pc: "read" });
			case "read": {
				finish("read error", "error");
				if (halt && bug !== "lateFrame") return finish("drop halted read", halt);
				finish("late read", "duration");
				const frame = { ...s, frames: s.frames + 1 };
				if (s.frames && !s.dropped) emit("unchanged", { ...s, pc: "yield", dropped: true });
				finish("handoff frame", "handoff", { ...frame, pc: "done" });
				emit("no image", { ...frame, pc: "pull" });
				return emit("image", { ...frame, pc: "consent" });
			}
			case "consent":
				finish(s.sent ? "revoked" : "refused", "stopped");
				if (halt && bug !== "skipCanForward") return finish("blocked after grant", halt);
				return emit("grant and send", { ...s, pc: "sending", sent: s.sent + 1 });
			case "sending":
				finish("send failure", "stopped");
				return emit("send settled", { ...s, pc: "pull" });
		}
	},
	invariant(s, n) {
		if (s.end && n.end !== s.end) return "FirstEndWins";
		const halted = s.end || s.stopped || s.aborted;
		if (n.frames > s.frames && halted) return "DropStoppedFrame";
		if (n.sent > s.sent && (halted || s.pc !== "consent" || n.sent > n.frames)) return "ConsentBeforeSend";
		if (n.pc === "read" && s.pc !== "read" && halted) return "NoNewRead";
		if (n.pc === "done" && !n.end) return "MustFinish";
		if (n.releases !== Number(n.claimed && !!n.end && !pulling(n))) return "ReleaseOnceWhenIdle";
		return undefined;
	},
	cover: [
		"signal before claim",
		"abort:read",
		"abort:yield",
		"stop:consent",
		"switch:consent",
		"blocked after grant",
		"revoked",
		"stop:sending",
		"frame limit",
		"handoff frame",
	],
	mutations: {
		earlyRelease: "ReleaseOnceWhenIdle",
		lateFrame: "DropStoppedFrame",
		skipCanForward: "ConsentBeforeSend",
	},
});

type Drag = {
	readonly pc: "held" | "outer" | "done";
	readonly a: number;
	readonly b: number;
	readonly stop: boolean;
	readonly cancel: boolean;
};
check<Drag>("nested drag", {
	Init: [{ pc: "held", a: 0, b: 0, stop: false, cancel: false }],
	Next(s, bug, emit) {
		if (s.pc === "done") return;
		if (s.pc === "outer") {
			const blocked = s.stop || (s.cancel && bug === "leakInner");
			return emit(blocked ? "outer blocked" : "outer continues", { ...s, pc: "done" });
		}
		if (!s.stop) emit("person stops", { ...s, stop: true });
		if (!s.cancel) emit("inner cancels", { ...s, cancel: true });
		if (!s.b) emit("B moves", { ...s, b: 9, a: bug === "sharedPointer" ? 9 : s.a });
		const reason = (bug !== "replaceOuter" && s.stop && "stop") || (bug !== "loseInner" && s.cancel && "cancel");
		if (s.a === 2 || reason) {
			emit(s.a === 2 ? "up:complete" : `up:${reason}`, { ...s, pc: "outer" });
		} else emit("A moves", { ...s, a: s.a + 1 });
	},
	invariant(s, n, action) {
		if (n.a !== s.a && action !== "A moves") return "PointerIsolation";
		if (action === "A moves" && (s.cancel || s.stop)) return "BothGuards";
		if (n.pc === "outer" && s.a < 2 && action !== (s.stop ? "up:stop" : "up:cancel")) return "OuterFirst";
		if (n.pc === "done" && (action === "outer blocked") !== s.stop) return "ScopeRestored";
		return undefined;
	},
	cover: ["B moves", "up:complete", "up:stop", "up:cancel", "outer continues", "outer blocked"],
	mutations: {
		sharedPointer: "PointerIsolation",
		replaceOuter: "OuterFirst",
		loseInner: "BothGuards",
		leakInner: "ScopeRestored",
	},
});

type Watch = {
	readonly pc: "baseline" | "tick" | "sample" | "done";
	readonly now: number;
	readonly last: number;
	readonly events: number;
};
check<Watch>("watch", {
	Init: [{ pc: "baseline", now: 0, last: 0, events: 0 }],
	Next(s, bug, emit) {
		if (s.pc === "done") return;
		if (s.pc === "tick") {
			for (const now of new Set([s.now + 1, 3])) {
				if (now >= 3 && bug !== "latePoll") emit("timeout", { ...s, pc: "done", now });
				else emit("poll", { ...s, pc: "sample", now });
			}
			return;
		}
		for (const now of [s.now, 3]) {
			const read = { ...s, now, last: s.last + 1 };
			if (now >= 3 && (s.pc === "baseline" || bug !== "lateEvent")) {
				emit(`late ${s.pc}`, { ...read, pc: "done" });
				continue;
			}
			emit("no event", { ...read, pc: "tick" });
			if (s.pc === "sample") {
				emit("until", { ...read, pc: "done", events: s.events + 1 });
				emit("changed", { ...read, pc: "tick", events: s.events + 1 });
			}
		}
	},
	invariant(s, n) {
		if (n.pc === "sample" && n.now >= 3) return "PollBeforeDeadline";
		if (n.events > s.events && (s.pc !== "sample" || n.now >= 3)) return "TimelyEvent";
		if (s.pc === "sample" && n.last !== s.last + 1) return "ReturnLast";
		return undefined;
	},
	cover: ["late baseline", "late sample", "changed", "until", "timeout"],
	mutations: { latePoll: "PollBeforeDeadline", lateEvent: "TimelyEvent" },
});

type Wait = {
	readonly pc: "write" | "resolve" | "read" | "delay" | "successor" | "done";
	readonly left: number;
	readonly writes: number;
	readonly window: number;
	readonly pinned: number;
	readonly reads: number;
};
check<Wait>("wait_for", {
	Init: [0, 3].map((left) => ({ pc: "write", left, writes: 0, window: 0, pinned: 0, reads: 0 })),
	Next(s, bug, emit) {
		switch (s.pc) {
			case "done":
				return;
			case "write":
				return emit("dispatch once", { ...s, pc: "resolve", writes: s.writes + 1 });
			case "resolve":
				if (s.left && !s.pinned) emit("inventory exhausted budget", { ...s, pc: "done", left: 0 });
				for (const window of s.pinned ? [s.pinned] : [0, 71, 72]) {
					emit("read", { ...s, window, pc: "read", reads: s.reads + 1 });
				}
				return;
			case "read":
				emit("match", { ...s, pc: "successor" });
				emit("late match", { ...s, pc: "successor", left: 0 });
				emit("unmet", { ...s, pc: "delay", pinned: 0 });
				for (const [code, delivery, retry] of [
					["APP_BUSY", "not_sent", "safe"],
					["WINDOW_NOT_ACCESSIBLE", "not_sent", "safe"],
					["WINDOW_NOT_ACCESSIBLE", "not_sent", "never"],
					["APP_BUSY", "unknown", "safe"],
					["other", "not_sent", "safe"],
				] as const) {
					const transient = code === "APP_BUSY" || code === "WINDOW_NOT_ACCESSIBLE";
					if (transient && delivery === "not_sent" && (retry === "safe" || bug === "retryHidden")) {
						emit(`${code}:${delivery}:${retry}`, { ...s, pc: "delay", pinned: bug === "unpin" ? 0 : s.window });
					} else emit("propagate", { ...s, pc: "done" });
				}
				return;
			case "delay":
				emit("cancel", { ...s, pc: "done" });
				if (s.left <= 1) return emit("expired", { ...s, pc: "done", left: 0 });
				emit("AX wake", {
					...s,
					pc: bug === "trustEvent" ? "successor" : "resolve",
					left: s.left - 1,
				});
				if (s.left === 2) return emit("expired", { ...s, pc: "done", left: 0 });
				return emit(s.pinned ? "retry pinned" : "repoll", {
					...s,
					pc: bug === "replay" ? "write" : "resolve",
					left: s.left - 2,
				});
			case "successor":
				return emit("dispatch next", { ...s, pc: "done" });
		}
	},
	invariant(s, n, action) {
		if (n.writes > 1) return "NoReplay";
		if (n.pc === "read" && !n.left && n.reads > 1) return "SinglePass";
		if (n.pc === "read" && s.pinned && n.window !== s.pinned) return "SameWindow";
		if (n.pc === "successor" && action !== "match" && action !== "late match") return "EvidenceRequired";
		if (n.pc === "delay" && action !== "unmet") {
			if (action !== "APP_BUSY:not_sent:safe" && action !== "WINDOW_NOT_ACCESSIBLE:not_sent:safe") return "SafeOnly";
			if (n.pinned !== s.window) return "SameWindow";
		}
		return undefined;
	},
	cover: [
		"APP_BUSY:not_sent:safe",
		"WINDOW_NOT_ACCESSIBLE:not_sent:safe",
		"retry pinned",
		"AX wake",
		"expired",
		"late match",
		"propagate",
		"dispatch next",
	],
	mutations: { replay: "NoReplay", unpin: "SameWindow", retryHidden: "SafeOnly", trustEvent: "EvidenceRequired" },
});

type Overlay = {
	readonly pc: "query" | "socket" | "poll" | "done";
	readonly left: number;
	readonly attempts: number;
	readonly timeout: number;
};
check<Overlay>("overlay", {
	Init: [0, 150, 151, 1000, 2100].map((left) => ({ pc: "query", left, attempts: 0, timeout: 0 })),
	Next(s, bug, emit) {
		switch (s.pc) {
			case "done":
				return;
			case "query":
				if (s.left <= 0) return emit("expired", { ...s, pc: "done" });
				return emit("connect", {
					...s,
					pc: "socket",
					attempts: s.attempts + 1,
					timeout: Math.min(s.left, 2000),
				});
			case "socket":
				emit("mode matches", { ...s, pc: "done" });
				emit(bug === "acceptLate" ? "mode matches" : "late reply", { ...s, pc: "done", left: 0 });
				emit("wrong mode", { ...s, pc: "poll" });
				for (const left of [s.left, s.left - s.timeout]) {
					const enough = left > 150 || (bug === "sleepAtLimit" && left === 150);
					if (s.attempts < (bug === "extraTry" ? 4 : 3) && enough) {
						emit("retry", { ...s, pc: "query", left: left - 150 });
					} else if (left <= 0) emit("timeout", { ...s, pc: "done", left });
					else emit(s.attempts === 3 ? "exhausted" : "short budget", { ...s, pc: "poll", left });
				}
				return;
			case "poll":
				return emit("poll again", { ...s, pc: "query", left: Math.max(0, s.left - 100), attempts: 0 });
		}
	},
	invariant(s, n, action) {
		if (n.attempts > 3) return "ThreeAttempts";
		if (action === "retry" && (n.left <= 0 || s.left - n.left < 150)) return "RetryHasBudget";
		if (n.pc === "socket" && (n.timeout <= 0 || n.timeout > 2000 || n.timeout > n.left)) return "SocketBudget";
		if (action === "mode matches" && n.left <= 0) return "TimelyAck";
		return undefined;
	},
	cover: ["retry", "short budget", "exhausted", "timeout", "poll again", "late reply", "mode matches"],
	mutations: { extraTry: "ThreeAttempts", sleepAtLimit: "RetryHasBudget", acceptLate: "TimelyAck" },
});

type GoalPhase = "pending" | "running" | "verified" | "failed";
type Schedule = {
	readonly pc: "dispatch" | "aborted" | "done";
	readonly conflict: "pid" | "resource" | "none";
	readonly a: GoalPhase;
	readonly b: GoalPhase;
	readonly c: GoalPhase;
};
check<Schedule>("goal scheduler", {
	Init: (["pid", "resource", "none"] as const).map((conflict) => ({
		pc: "dispatch",
		conflict,
		a: "pending",
		b: "pending",
		c: "pending",
	})),
	Next(s, bug, emit) {
		if (s.pc === "done") return;
		if (s.pc === "dispatch") emit("abort", { ...s, pc: "aborted" });
		if (s.pc === "dispatch" || bug === "ignoreAbort") {
			if (s.a === "pending") return emit("start A", { ...s, a: "running" });
			if (s.b === "pending" && (s.a === "verified" || (bug === "acceptFailure" && s.a === "failed"))) {
				return emit("start B", { ...s, b: "running" });
			}
			const busy = s.a === "running" && s.conflict !== "none";
			if (s.c === "pending" && (!busy || bug === `ignore:${s.conflict}`)) {
				return emit(s.a === "running" ? "overlap A/C" : "start C", { ...s, c: "running" });
			}
		}
		const running = (["a", "b", "c"] as const).filter((id) => s[id] === "running");
		if (!running.length || (s.pc === "aborted" && bug === "skipDrain")) emit("finish", { ...s, pc: "done" });
		for (const id of running) {
			emit(s.pc === "aborted" ? "drain" : `verify ${id}`, { ...s, [id]: "verified" });
			emit(`fail ${id}`, { ...s, [id]: "failed" });
		}
	},
	invariant(s, n) {
		if (n.b === "running" && s.a !== "verified") return "VerifiedPredecessor";
		if (n.a === "running" && n.c === "running" && n.conflict !== "none") return `Exclusive:${n.conflict}`;
		for (const id of ["a", "b", "c"] as const) {
			if (s.pc === "aborted" && s[id] === "pending" && n[id] === "running") return "NoStartAfterAbort";
			if (n.pc === "done" && s[id] === "running") return "DrainRunning";
		}
		return undefined;
	},
	cover: ["start B", "fail a", "start C", "overlap A/C", "abort", "drain"],
	mutations: {
		acceptFailure: "VerifiedPredecessor",
		"ignore:pid": "Exclusive:pid",
		"ignore:resource": "Exclusive:resource",
		ignoreAbort: "NoStartAfterAbort",
		skipDrain: "DrainRunning",
	},
});

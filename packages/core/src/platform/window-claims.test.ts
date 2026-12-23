import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ToolFailure } from "../computer/tool-failure.js";
import { WINDOW_CLAIMS_FILE, WindowClaims, windowLeased, withClaimHolder } from "./window-claims.js";

const FINDER = 4242;
const TEXTEDIT = 4343;
const WINDOW = 71;
const OTHER_WINDOW = 82;
const SESSION_A = 101;
const SESSION_B = 102;
const IDLE_MS = 600_000;

let stateDir = "";
let running: Map<number, string>;
let now = 0;

/** One opencua process's view of the claims every process shares through the state directory. */
function processClaims(pid: number, session?: string, exempt?: (appPid: number) => boolean): WindowClaims {
	return new WindowClaims({
		stateDir: () => stateDir,
		clock: () => now,
		idleMs: IDLE_MS,
		identify: (candidate) => running.get(candidate),
		ownerPid: pid,
		...(session === undefined ? {} : { session: () => session }),
		...(exempt === undefined ? {} : { exempt }),
	});
}

function recorded(): { windowId: number; holder: string; owners: { pid: number }[]; via: string }[] {
	const path = join(stateDir, WINDOW_CLAIMS_FILE);
	return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")).claims : [];
}

beforeEach(() => {
	stateDir = mkdtempSync(join(tmpdir(), "opencua-window-claims-"));
	running = new Map([
		[SESSION_A, "started-a"],
		[SESSION_B, "started-b"],
	]);
	now = 1_000_000;
});

afterEach(() => {
	rmSync(stateDir, { recursive: true, force: true });
});

describe("#given two opencua processes sharing one state directory", () => {
	it("#when the first claims a window #then the second is refused with the holder named and the first keeps it", () => {
		const first = processClaims(SESSION_A, "agent-a");
		const second = processClaims(SESSION_B, "agent-b");

		expect(first.claim({ appPid: FINDER, windowId: WINDOW }, "observed")).toBeUndefined();
		now += 7_000;
		const refused = second.claim({ appPid: FINDER, windowId: WINDOW }, "acted");

		expect(refused).toEqual({ pid: SESSION_A, session: "agent-a", heldMs: 7_000, idleMs: 7_000, via: "observed" });
		expect(first.claim({ appPid: FINDER, windowId: WINDOW }, "acted")).toBeUndefined();
		expect(recorded().map((claim) => [claim.windowId, claim.owners.map((owner) => owner.pid)])).toEqual([
			[WINDOW, [SESSION_A]],
		]);
	});

	it("#when each claims its own window of one app #then both hold theirs and see the other's as held", () => {
		const first = processClaims(SESSION_A);
		const second = processClaims(SESSION_B);

		expect(first.claim({ appPid: FINDER, windowId: WINDOW }, "acted")).toBeUndefined();
		expect(second.claim({ appPid: FINDER, windowId: OTHER_WINDOW }, "acted")).toBeUndefined();

		expect(first.holderOf(OTHER_WINDOW)?.pid).toBe(SESSION_B);
		expect(second.holderOf(WINDOW)?.pid).toBe(SESSION_A);
		expect(first.holderOf(WINDOW)).toBeUndefined();
		expect(first.own(FINDER)).toEqual([WINDOW]);
		expect(second.own(FINDER)).toEqual([OTHER_WINDOW]);
	});

	it("#when the holder's process has exited #then its claim is gone and the other takes the window", () => {
		const first = processClaims(SESSION_A);
		const second = processClaims(SESSION_B);
		first.claim({ appPid: FINDER, windowId: WINDOW }, "acted");

		running.delete(SESSION_A);

		expect(second.holderOf(WINDOW)).toBeUndefined();
		expect(second.claim({ appPid: FINDER, windowId: WINDOW }, "acted")).toBeUndefined();
		expect(recorded().map((claim) => claim.owners.map((owner) => owner.pid))).toEqual([[SESSION_B]]);
	});

	it("#when another process now runs under the holder's pid #then the claim is nobody's", () => {
		const first = processClaims(SESSION_A);
		first.claim({ appPid: FINDER, windowId: WINDOW }, "acted");

		running.set(SESSION_A, "started-later");

		expect(processClaims(SESSION_B).holderOf(WINDOW)).toBeUndefined();
		// The process that reuses the pid is not the holder either: it claims afresh.
		expect(processClaims(SESSION_A).own(FINDER)).toEqual([]);
	});

	it("#when the holder has not used the window for the idle limit #then the claim expires, and not a moment before", () => {
		const first = processClaims(SESSION_A);
		const second = processClaims(SESSION_B);
		first.claim({ appPid: FINDER, windowId: WINDOW }, "acted");

		now += IDLE_MS;
		expect(second.holderOf(WINDOW)?.idleMs).toBe(IDLE_MS);
		now += 1;

		expect(second.holderOf(WINDOW)).toBeUndefined();
		expect(second.claim({ appPid: FINDER, windowId: WINDOW }, "observed")).toBeUndefined();
		expect(first.claim({ appPid: FINDER, windowId: WINDOW }, "acted")?.pid).toBe(SESSION_B);
	});

	it("#when the holder only looked at the window #then another session takes it after thirty seconds, and the first is refused from then on", () => {
		const looked = processClaims(SESSION_A, "agent-a");
		const next = processClaims(SESSION_B, "agent-b");
		expect(looked.claim({ appPid: FINDER, windowId: WINDOW }, "observed")).toBeUndefined();

		now += 30_000;
		expect(next.claim({ appPid: FINDER, windowId: WINDOW }, "observed")).toMatchObject({ pid: SESSION_A });
		now += 1;
		expect(next.claim({ appPid: FINDER, windowId: WINDOW }, "acted")).toBeUndefined();

		expect(looked.claim({ appPid: FINDER, windowId: WINDOW }, "acted")).toMatchObject({
			pid: SESSION_B,
			via: "acted",
		});
	});

	it("#when the configured idle limit is shorter than thirty seconds #then a look gives way at that limit", () => {
		const claims = (pid: number) =>
			new WindowClaims({
				stateDir: () => stateDir,
				clock: () => now,
				idleMs: 5_000,
				identify: (candidate) => running.get(candidate),
				ownerPid: pid,
			});
		expect(claims(SESSION_A).claim({ appPid: FINDER, windowId: WINDOW }, "observed")).toBeUndefined();
		now += 5_000;
		expect(claims(SESSION_B).claim({ appPid: FINDER, windowId: WINDOW }, "observed")).toMatchObject({
			pid: SESSION_A,
		});
		now += 1;
		expect(claims(SESSION_B).claim({ appPid: FINDER, windowId: WINDOW }, "observed")).toBeUndefined();
	});

	it("#when a process ends long after a worker of it only looked #then its claim leaves the file", () => {
		const claims = processClaims(SESSION_A);
		withClaimHolder({ key: "worker-1" }, () => claims.claim({ appPid: FINDER, windowId: WINDOW }, "observed"));
		now += 60_000;
		claims.releaseProcess();
		expect(recorded()).toEqual([]);
	});

	it("#when the holder only looked and nobody took the window #then its next use still finds it its own", () => {
		const looked = processClaims(SESSION_A);
		expect(looked.claim({ appPid: FINDER, windowId: WINDOW }, "observed")).toBeUndefined();
		now += 60_000;
		expect(looked.claim({ appPid: FINDER, windowId: WINDOW }, "acted")).toBeUndefined();
		now += 60_000;
		expect(processClaims(SESSION_B).holderOf(WINDOW)).toMatchObject({ pid: SESSION_A, via: "acted" });
	});

	it("#when the holder keeps using the window #then each use moves the idle limit on", () => {
		const first = processClaims(SESSION_A);
		const second = processClaims(SESSION_B);
		first.claim({ appPid: FINDER, windowId: WINDOW }, "observed");

		for (let use = 0; use < 4; use += 1) {
			now += IDLE_MS - 1;
			expect(first.claim({ appPid: FINDER, windowId: WINDOW }, "acted")).toBeUndefined();
		}

		expect(second.claim({ appPid: FINDER, windowId: WINDOW }, "acted")).toMatchObject({
			pid: SESSION_A,
			heldMs: 4 * (IDLE_MS - 1),
			idleMs: 0,
			via: "acted",
		});
	});

	it("#when the holder releases the window #then the other may claim it at once", () => {
		const first = processClaims(SESSION_A);
		const second = processClaims(SESSION_B);
		first.claim({ appPid: FINDER, windowId: WINDOW }, "acted");
		first.claim({ appPid: FINDER, windowId: OTHER_WINDOW }, "acted");

		first.release(WINDOW);

		expect(second.claim({ appPid: FINDER, windowId: WINDOW }, "acted")).toBeUndefined();
		expect(second.claim({ appPid: FINDER, windowId: OTHER_WINDOW }, "acted")?.pid).toBe(SESSION_A);
	});

	it("#when a process that does not hold the window releases it #then the holder keeps it", () => {
		const first = processClaims(SESSION_A);
		const second = processClaims(SESSION_B);
		first.claim({ appPid: FINDER, windowId: WINDOW }, "acted");

		second.release(WINDOW);
		second.releaseHolder();
		second.releaseProcess();

		expect(second.holderOf(WINDOW)?.pid).toBe(SESSION_A);
	});

	it("#when a session ends #then every window it held is free, and no file is left once none is held", () => {
		const first = processClaims(SESSION_A);
		const second = processClaims(SESSION_B);
		first.claim({ appPid: FINDER, windowId: WINDOW }, "acted");
		first.claim({ appPid: TEXTEDIT, windowId: OTHER_WINDOW }, "opened");

		first.releaseProcess();

		expect(second.holderOf(WINDOW)).toBeUndefined();
		expect(second.holderOf(OTHER_WINDOW)).toBeUndefined();
		expect(existsSync(join(stateDir, WINDOW_CLAIMS_FILE))).toBe(false);
	});

	it("#when a window that was held has closed #then any process's listing lets its claim go, and keeps the open ones", () => {
		const first = processClaims(SESSION_A);
		const second = processClaims(SESSION_B);
		first.claim({ appPid: TEXTEDIT, windowId: WINDOW }, "opened");
		first.claim({ appPid: TEXTEDIT, windowId: OTHER_WINDOW }, "acted");
		now += 10_001;

		second.forgetClosed([OTHER_WINDOW, 900]);

		// AppKit shows its next Open panel under the closed one's window id: the next opener must not find it held.
		expect(second.claim({ appPid: TEXTEDIT, windowId: WINDOW }, "opened")).toBeUndefined();
		expect(second.holderOf(OTHER_WINDOW)?.pid).toBe(SESSION_A);
	});

	it("#when a window claimed moments ago is not in a listing yet #then its claim is kept", () => {
		const first = processClaims(SESSION_A);
		const second = processClaims(SESSION_B);
		first.claim({ appPid: TEXTEDIT, windowId: WINDOW }, "opened");
		now += 10_000;

		second.forgetClosed([OTHER_WINDOW]);

		expect(second.claim({ appPid: TEXTEDIT, windowId: WINDOW }, "opened")?.pid).toBe(SESSION_A);
	});

	it("#when the window was opened by the holder's own action #then the claim says so, and later uses keep saying it", () => {
		const first = processClaims(SESSION_A);
		first.claim({ appPid: TEXTEDIT, windowId: WINDOW }, "opened");
		now += 30_000;
		first.claim({ appPid: TEXTEDIT, windowId: WINDOW }, "acted");

		expect(processClaims(SESSION_B).holderOf(WINDOW)).toMatchObject({ via: "opened", heldMs: 30_000, idleMs: 0 });
	});
});

describe("#given a worker that two opencua processes act for", () => {
	it("#when both act as that worker #then they share its windows, and the session beside them does not", () => {
		const assigner = processClaims(SESSION_A);
		const runner = processClaims(SESSION_B);
		const worker = { key: "worker:lease-1", label: "painter" };

		expect(
			withClaimHolder(worker, () => assigner.claim({ appPid: FINDER, windowId: WINDOW }, "observed")),
		).toBeUndefined();
		expect(
			withClaimHolder(worker, () => runner.claim({ appPid: FINDER, windowId: WINDOW }, "acted")),
		).toBeUndefined();

		expect(withClaimHolder(worker, () => runner.own(FINDER))).toEqual([WINDOW]);
		expect(runner.claim({ appPid: FINDER, windowId: WINDOW }, "acted")).toMatchObject({ session: "painter" });
		expect(recorded().map((claim) => claim.owners.map((owner) => owner.pid))).toEqual([[SESSION_A, SESSION_B]]);
	});

	it("#when one of the two processes exits #then the worker's claim lives on in the other", () => {
		const assigner = processClaims(SESSION_A);
		const runner = processClaims(SESSION_B);
		const worker = { key: "worker:lease-1" };
		withClaimHolder(worker, () => assigner.claim({ appPid: FINDER, windowId: WINDOW }, "observed"));
		withClaimHolder(worker, () => runner.claim({ appPid: FINDER, windowId: WINDOW }, "acted"));

		running.delete(SESSION_A);

		expect(runner.holderOf(WINDOW)?.pid).toBe(SESSION_B);
	});

	it("#when the worker is released #then only its windows are freed", () => {
		const claims = processClaims(SESSION_A);
		const worker = { key: "worker:lease-1" };
		withClaimHolder(worker, () => claims.claim({ appPid: FINDER, windowId: WINDOW }, "acted"));
		claims.claim({ appPid: FINDER, windowId: OTHER_WINDOW }, "acted");

		withClaimHolder(worker, () => claims.releaseHolder());

		const other = processClaims(SESSION_B);
		expect(other.holderOf(WINDOW)).toBeUndefined();
		expect(other.holderOf(OTHER_WINDOW)?.pid).toBe(SESSION_A);
	});
});

describe("#given windows no session can hold alone", () => {
	it("#when the app is exempt (an opencua-owned surface) #then every session may use its window and nothing is recorded", () => {
		const first = processClaims(SESSION_A, undefined, (appPid) => appPid === FINDER);
		const second = processClaims(SESSION_B, undefined, (appPid) => appPid === FINDER);

		expect(first.claim({ appPid: FINDER, windowId: WINDOW }, "acted")).toBeUndefined();
		expect(second.claim({ appPid: FINDER, windowId: WINDOW }, "acted")).toBeUndefined();

		expect(recorded()).toEqual([]);
	});

	it("#when the target is no window (window id 0, an app-level observation) #then nothing is claimed", () => {
		const first = processClaims(SESSION_A);

		expect(first.claim({ appPid: FINDER, windowId: 0 }, "acted")).toBeUndefined();
		expect(processClaims(SESSION_B).claim({ appPid: FINDER, windowId: 0 }, "acted")).toBeUndefined();
		expect(recorded()).toEqual([]);
	});
});

describe("#given a claims file that cannot be trusted or read", () => {
	it("#when it holds no claim list #then every window counts as free and the next claim replaces it", () => {
		writeFileSync(join(stateDir, WINDOW_CLAIMS_FILE), "{ not json", { mode: 0o600 });
		const claims = processClaims(SESSION_A);

		expect(claims.holderOf(WINDOW)).toBeUndefined();
		expect(claims.claim({ appPid: FINDER, windowId: WINDOW }, "acted")).toBeUndefined();
		expect(recorded().map((claim) => claim.windowId)).toEqual([WINDOW]);
	});

	it("#when other users could have written it #then its claims are not believed", () => {
		processClaims(SESSION_A).claim({ appPid: FINDER, windowId: WINDOW }, "acted");
		chmodSync(join(stateDir, WINDOW_CLAIMS_FILE), 0o666);

		expect(processClaims(SESSION_B).holderOf(WINDOW)).toBeUndefined();
	});

	it("#when a claim is written #then the file is private to the person's account", () => {
		processClaims(SESSION_A).claim({ appPid: FINDER, windowId: WINDOW }, "acted");

		expect(statSync(join(stateDir, WINDOW_CLAIMS_FILE)).mode & 0o777).toBe(0o600);
	});

	it("#when the state directory cannot be made #then there is nothing to share and the claim is allowed", () => {
		writeFileSync(join(stateDir, "blocked"), "a file where the directory would go");
		const claims = new WindowClaims({
			stateDir: () => join(stateDir, "blocked", "state"),
			identify: (candidate) => running.get(candidate),
			ownerPid: SESSION_A,
		});

		expect(claims.claim({ appPid: FINDER, windowId: WINDOW }, "acted")).toBeUndefined();
	});
});

describe("#given a window another session holds #when a call on it is refused", () => {
	it("#then the failure is WINDOW_LEASED, sent nothing, is safe to retry, and names holder, time held and the way on", () => {
		const failure = windowLeased(
			{ appPid: FINDER, windowId: WINDOW, app: "Finder", title: "Documents" },
			{ pid: SESSION_A, session: "agent-a", heldMs: 42_000, idleMs: 3_000, via: "opened" },
			"input",
		);

		expect(failure).toBeInstanceOf(ToolFailure);
		expect(failure).toMatchObject({
			code: "WINDOW_LEASED",
			delivery: "not_sent",
			retry: "safe",
			evidence: {
				window_id: WINDOW,
				app_pid: FINDER,
				holder: { session: "agent-a", pid: SESSION_A, held_ms: 42_000, idle_ms: 3_000, via: "opened" },
			},
		});
		expect(failure.message).toContain('window 71 ("Documents") of Finder');
		expect(failure.message).toContain('"agent-a", process 101');
		expect(failure.message).toContain("42 s");
		expect(failure.hint).toContain("window of your own");
	});
});

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { AppTurnBusy, AppTurns, appTurnQueuePath } from "./app-turn.js";

const APP = 4242;
const OTHER_APP = 4343;
const AGENT_A = 101;
const AGENT_B = 102;
const AGENT_C = 103;

let stateDir = "";
let startTimeOfRunningPid: Map<number, string>;
let clock: ReturnType<typeof steppedClock>;

/** Time that moves only when a waiter sleeps; `onSleep` is told how many sleeps there have been so far. */
function steppedClock() {
	const state = { time: 50_000, sleeps: 0, onSleep: undefined as ((sleeps: number) => void) | undefined };
	return Object.assign(state, {
		now: () => state.time,
		sleep: async (milliseconds: number) => {
			state.time += milliseconds;
			state.sleeps += 1;
			state.onSleep?.(state.sleeps);
		},
	});
}

function processTurns(pid: number, session?: string): AppTurns {
	return new AppTurns({
		stateDir: () => stateDir,
		clock,
		waitMs: 1_000,
		identify: (candidate) => startTimeOfRunningPid.get(candidate),
		ownerPid: pid,
		session: () => session,
	});
}

async function act<T>(turns: AppTurns, app: number, work: () => Promise<T>, signal?: AbortSignal): Promise<T> {
	const keeper = turns.keeper();
	try {
		return await keeper.turn(app, work, signal);
	} finally {
		await keeper.release();
	}
}

function gate(): { readonly opened: Promise<void>; readonly open: () => void } {
	let open: () => void = () => undefined;
	const opened = new Promise<void>((resolve) => {
		open = resolve;
	});
	return { opened, open };
}

interface QueuedTicket {
	readonly id: string;
	readonly pid: number;
	readonly session?: string;
}

function queued(app = APP): QueuedTicket[] {
	const path = appTurnQueuePath(stateDir, app);
	return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")).queue : [];
}

/** A turn another opencua process took and never gave back, as its queue file shows it. */
function heldByProcess(pid: number, startedAt: string, session?: string): void {
	const path = appTurnQueuePath(stateDir, APP);
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(
		path,
		JSON.stringify({
			queue: [
				{
					id: `ticket-${pid}`,
					pid,
					startedAt,
					...(session === undefined ? {} : { session }),
					queuedAt: clock.now() - 4_000,
					grantedAt: clock.now() - 4_000,
				},
			],
		}),
	);
}

beforeEach(() => {
	stateDir = mkdtempSync(join(tmpdir(), "opencua-app-turn-"));
	startTimeOfRunningPid = new Map([
		[AGENT_A, "started-a"],
		[AGENT_B, "started-b"],
		[AGENT_C, "started-c"],
	]);
	clock = steppedClock();
});

afterEach(() => {
	rmSync(stateDir, { recursive: true, force: true });
});

describe("#given an app no agent is acting on", () => {
	it("#when an action takes its turn #then it runs at once, holds the turn while it runs and leaves no queue behind", async () => {
		const during: QueuedTicket[][] = [];

		const result = await act(processTurns(AGENT_A, "agent-a"), APP, async () => {
			during.push(queued());
			return "typed";
		});

		expect(result).toBe("typed");
		expect(during[0]).toMatchObject([{ pid: AGENT_A, session: "agent-a" }]);
		expect(clock.sleeps).toBe(0);
		expect(existsSync(appTurnQueuePath(stateDir, APP))).toBe(false);
	});

	it("#when the action fails #then its error is the caller's and the turn is free for the next agent", async () => {
		await expect(
			act(processTurns(AGENT_A), APP, async () => {
				throw new Error("the Save sheet rejected the name");
			}),
		).rejects.toThrow("the Save sheet rejected the name");

		await expect(act(processTurns(AGENT_B), APP, async () => "next")).resolves.toBe("next");
		expect(clock.sleeps).toBe(0);
	});

	it("#when two agents act on different apps #then neither waits for the other", async () => {
		const holding = gate();
		const first = act(processTurns(AGENT_A), APP, async () => await holding.opened);

		await expect(act(processTurns(AGENT_B), OTHER_APP, async () => "other app")).resolves.toBe("other app");
		expect(clock.sleeps).toBe(0);

		holding.open();
		await first;
	});
});

describe("#given three agents of three opencua processes acting on one app", () => {
	it("#when the holder finishes #then the others run one at a time in the order they asked", async () => {
		const order: string[] = [];
		const holding = gate();
		const first = act(processTurns(AGENT_A), APP, async () => {
			order.push("a starts");
			await holding.opened;
			order.push("a ends");
		});
		const second = act(processTurns(AGENT_B), APP, async () => {
			order.push("b");
		});
		const third = act(processTurns(AGENT_C), APP, async () => {
			order.push("c");
		});
		expect(queued().map((ticket) => ticket.pid)).toEqual([AGENT_A, AGENT_B, AGENT_C]);
		clock.onSleep = (sleeps) => {
			if (sleeps === 6) holding.open();
		};

		await Promise.all([first, second, third]);

		expect(order).toEqual(["a starts", "a ends", "b", "c"]);
		expect(existsSync(appTurnQueuePath(stateDir, APP))).toBe(false);
	});

	it("#when the turn frees just before the last to ask looks again #then it still waits for the one ahead of it", async () => {
		const order: string[] = [];
		heldByProcess(AGENT_A, "started-a");
		const second = act(processTurns(AGENT_B), APP, async () => {
			order.push("b");
		});
		const third = act(processTurns(AGENT_C), APP, async () => {
			order.push("c");
		});
		// Sleeps alternate b, c, b, ...: after b's second sleep the next to read the queue is c.
		clock.onSleep = (sleeps) => {
			if (sleeps === 3) startTimeOfRunningPid.delete(AGENT_A);
		};

		await Promise.all([second, third]);

		expect(order).toEqual(["b", "c"]);
	});
});

describe("#given a turn another agent keeps for longer than the wait allows", () => {
	it("#when the wait runs out #then the action is refused unsent, naming that session and how long it has held the turn, and its own place in the queue is given up", async () => {
		heldByProcess(AGENT_A, "started-a", "agent-a");
		const work = async () => "never";
		let refusal: unknown;

		try {
			await act(processTurns(AGENT_B), APP, work);
		} catch (error) {
			refusal = error;
		}

		expect(refusal).toBeInstanceOf(AppTurnBusy);
		expect(refusal).toMatchObject({
			code: "APP_TURN_BUSY",
			delivery: "not_sent",
			retry: "safe",
			appPid: APP,
			waitedMs: 1_000,
			holder: { pid: AGENT_A, session: "agent-a", heldMs: 5_000 },
		});
		expect((refusal as Error).message).toContain('another opencua session ("agent-a", process 101)');
		expect((refusal as Error).message).toContain("for 5 s");
		expect(queued().map((ticket) => ticket.pid)).toEqual([AGENT_A]);
	});

	it("#when the caller cancels while waiting #then the wait ends at once and its place in the queue is given up", async () => {
		heldByProcess(AGENT_A, "started-a");
		const cancel = new AbortController();
		clock.onSleep = (sleeps) => {
			if (sleeps === 2) cancel.abort();
		};

		await expect(act(processTurns(AGENT_B), APP, async () => "never", cancel.signal)).rejects.toBeInstanceOf(
			AppTurnBusy,
		);

		expect(clock.sleeps).toBe(2);
		expect(queued().map((ticket) => ticket.pid)).toEqual([AGENT_A]);
	});
});

describe("#given a turn left behind by an opencua process that is gone", () => {
	it("#when its process no longer runs #then the next agent takes the turn without waiting", async () => {
		heldByProcess(999, "started-long-ago");

		await expect(act(processTurns(AGENT_B), APP, async () => "taken")).resolves.toBe("taken");
		expect(clock.sleeps).toBe(0);
	});

	it("#when another process has since been given its pid #then the turn is not that process's", async () => {
		heldByProcess(AGENT_A, "started-before-the-pid-was-reused");

		await expect(act(processTurns(AGENT_B), APP, async () => "taken")).resolves.toBe("taken");
		expect(clock.sleeps).toBe(0);
	});

	it("#when the queue file is not a queue #then it counts as free rather than locking the app for good", async () => {
		const path = appTurnQueuePath(stateDir, APP);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, "not json");

		await expect(act(processTurns(AGENT_B), APP, async () => "taken")).resolves.toBe("taken");
	});
});

describe("#given a batch that holds an app's turn", () => {
	it("#when one of its actions takes the turn again #then it joins the batch's turn instead of waiting for it", async () => {
		const turns = processTurns(AGENT_A);

		const result = await act(turns, APP, async () => {
			const ticketsDuringInner = await act(turns, APP, async () => queued().length);
			return { ticketsDuringInner, ticketsAfterInner: queued().length };
		});

		expect(result).toEqual({ ticketsDuringInner: 1, ticketsAfterInner: 1 });
		expect(clock.sleeps).toBe(0);
	});

	it("#when another call of the same process wants the app #then it waits for the batch like any other agent", async () => {
		const turns = processTurns(AGENT_A);
		const order: string[] = [];
		const holding = gate();
		const batch = act(turns, APP, async () => {
			await holding.opened;
			order.push("batch");
		});
		const other = act(turns, APP, async () => {
			order.push("other call");
		});
		clock.onSleep = (sleeps) => {
			if (sleeps === 3) holding.open();
		};

		await Promise.all([batch, other]);

		expect(order).toEqual(["batch", "other call"]);
		expect(clock.sleeps).toBeGreaterThanOrEqual(3);
	});
});

describe("#given a keeper that keeps each app's turn until it is released (one script)", () => {
	it("#when the script sends two inputs #then both run in one turn, which other agents get only after the release", async () => {
		const script = processTurns(AGENT_A).keeper();
		const tickets: string[] = [];
		const note = async () => {
			tickets.push(...queued().map((ticket) => ticket.id));
		};

		await script.turn(APP, note);
		const between = queued().map((ticket) => ticket.pid);
		await script.turn(APP, note);
		const other = act(processTurns(AGENT_B), APP, async () => "after the script");
		clock.onSleep = (sleeps) => {
			if (sleeps === 2) void script.release();
		};

		await expect(other).resolves.toBe("after the script");
		expect(between).toEqual([AGENT_A]);
		expect(tickets).toHaveLength(2);
		expect(tickets[0]).toBe(tickets[1]);
		expect(clock.sleeps).toBeGreaterThanOrEqual(2);
	});

	it("#when it is released while an input is still running #then the turn is let go only once that input has ended", async () => {
		const script = processTurns(AGENT_A).keeper();
		const typing = gate();
		const input = script.turn(APP, async () => await typing.opened);

		const released = script.release();
		expect(queued().map((ticket) => ticket.pid)).toEqual([AGENT_A]);
		typing.open();
		await input;
		await released;

		expect(existsSync(appTurnQueuePath(stateDir, APP))).toBe(false);
	});
});

describe("#given an action whose work keeps the app's turn past its end (an inline name editor left open for the next step)", () => {
	it("#when another agent asks for the app meanwhile #then it waits until the turn is let go, and then runs", async () => {
		const turns = processTurns(AGENT_A);
		const order: string[] = [];
		await act(turns, APP, async () => {
			order.push("rename opens the editor");
			expect(turns.keep(APP)).toBe(true);
		});
		expect(queued().map((ticket) => ticket.pid)).toEqual([AGENT_A]);
		const other = act(processTurns(AGENT_B), APP, async () => {
			order.push("other agent");
		});
		clock.onSleep = (sleeps) => {
			if (sleeps === 3) turns.letGo(APP);
		};

		await other;

		expect(order).toEqual(["rename opens the editor", "other agent"]);
		expect(clock.sleeps).toBeGreaterThanOrEqual(3);
		expect(existsSync(appTurnQueuePath(stateDir, APP))).toBe(false);
	});

	it("#when the same process's next step on the app comes #then it runs at once in the kept turn, with no new ticket and no new start", async () => {
		const turns = processTurns(AGENT_A);
		const starts: number[] = [];
		const keeper = () => turns.keeper({ taken: async (pid) => void starts.push(pid) });
		const step = async <T>(work: () => Promise<T>): Promise<T> => {
			const stepTurns = keeper();
			try {
				return await stepTurns.turn(APP, work);
			} finally {
				await stepTurns.release();
			}
		};
		await step(async () => {
			turns.keep(APP);
		});
		const kept = queued().map((ticket) => ticket.id);

		const during = await step(async () => queued().map((ticket) => ticket.id));

		expect(during).toEqual(kept);
		expect(starts).toEqual([APP]);
		expect(clock.sleeps).toBe(0);
		expect(existsSync(appTurnQueuePath(stateDir, APP))).toBe(false);
	});

	it("#when a call of the same process is already waiting behind the kept turn #then it takes the kept turn over instead of waiting it out", async () => {
		const turns = processTurns(AGENT_A);
		const holding = gate();
		const first = act(turns, APP, async () => {
			turns.keep(APP);
			await holding.opened;
		});
		const second = act(turns, APP, async () => queued().length);
		clock.onSleep = (sleeps) => {
			if (sleeps === 2) holding.open();
		};

		await first;
		const ticketsDuringSecond = await second;

		expect(ticketsDuringSecond).toBe(1);
		expect(existsSync(appTurnQueuePath(stateDir, APP))).toBe(false);
	});

	it("#when the flow asking holds no turn on the app #then nothing is kept", async () => {
		const turns = processTurns(AGENT_A);

		expect(turns.keep(APP)).toBe(false);
		await act(turns, APP, async () => undefined);

		expect(existsSync(appTurnQueuePath(stateDir, APP))).toBe(false);
	});
});

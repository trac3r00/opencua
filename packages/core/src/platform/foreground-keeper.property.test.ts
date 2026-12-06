import { expect, it } from "bun:test";

import { exhaustive, forAll, forAllAsync } from "@opencua/test-support";
import type { Gen } from "@opencua/test-support";

import { ForegroundKeeper } from "./foreground-keeper.js";

const PERSON = 100;
const CHROME = 200;
const OTHER = 300;

interface State {
	front: number | undefined;
	now: number;
	buttonDown: boolean;
	switchKeyDown: boolean;
	pointerPid: number | undefined;
}

interface KeeperOptions {
	readonly watchMs?: number;
	readonly pollMs?: number;
	readonly poll?: boolean;
}

function harness(
	options: KeeperOptions = { watchMs: 8_000, poll: false },
	restoreImpl?: (pid: number) => Promise<boolean>,
): { readonly keeper: ForegroundKeeper; readonly state: State; readonly restored: number[] } {
	const state: State = { front: PERSON, now: 1_000, buttonDown: false, switchKeyDown: false, pointerPid: undefined };
	const restored: number[] = [];
	const keeper = new ForegroundKeeper(
		{
			frontmostPid: () => state.front,
			person: {
				mouseButtonDown: () => state.buttonDown,
				switchKeyDown: () => state.switchKeyDown,
				pointer: () => ({ x: 640, y: 480 }),
				targetAt: () => (state.pointerPid === undefined ? undefined : { kind: "app", pid: state.pointerPid }),
			},
			restore:
				restoreImpl ??
				(async (pid) => {
					restored.push(pid);
					state.front = pid;
					return true;
				}),
			now: () => state.now,
		},
		options,
	);
	return { keeper, state, restored };
}

function touchedOf(keeper: ForegroundKeeper): ReadonlySet<number> | undefined {
	const watch: unknown = Reflect.get(keeper, "watch");
	if (typeof watch !== "object" || watch === null) return undefined;
	const touched: unknown = Reflect.get(watch, "touched");
	if (!(touched instanceof Set)) return undefined;
	const items: unknown[] = [...touched];
	return new Set(items.filter((item): item is number => typeof item === "number"));
}

interface Poll {
	readonly step: number;
	readonly pointerPid: number | undefined;
	readonly retouch: boolean;
}

interface FixCase {
	readonly steal: number;
	readonly polls: readonly Poll[];
	readonly pointerPid: number | undefined;
}

/** Where the person's pointer may rest without showing them at Chrome: on their own app, on a third, or on neither. */
const ELSEWHERE: readonly (number | undefined)[] = [PERSON, OTHER, undefined];

const genFix: Gen<FixCase> = (random) => {
	const steal = random.int(0, 29_999);
	const polls: Poll[] = [];
	let sum = 0;
	while (sum < steal) {
		const step = random.int(50, 250);
		sum += step;
		polls.push({ step, pointerPid: random.pick(ELSEWHERE), retouch: random.bool(0.02) });
	}
	return { steal, polls, pointerPid: random.pick(ELSEWHERE) };
};

it("#given a watch started by a launch #when the launched app takes the front before the watch ends, with nothing showing the person at it #then check restores the person's app exactly once (fix 16c5a3e)", async () => {
	const run = await forAllAsync(
		genFix,
		async (c) => {
			const { keeper, state, restored } = harness();
			keeper.noteOpened(CHROME, PERSON);
			const start = state.now;
			let elapsed = 0;
			for (const poll of c.polls) {
				if (elapsed + poll.step >= c.steal) break;
				elapsed += poll.step;
				state.now = start + elapsed;
				state.pointerPid = poll.pointerPid;
				if (poll.retouch) keeper.noteInput(CHROME)();
				expect(await keeper.check()).toBeUndefined();
			}
			state.now = start + c.steal;
			state.pointerPid = c.pointerPid;
			state.front = CHROME;
			const result = await keeper.check();
			expect(result).toEqual({ thief: CHROME, restored: PERSON, ok: true });
			expect(restored).toEqual([PERSON]);
		},
		{ cases: 100 },
	);
	expect(run.cases).toBe(100);
});

type Op =
	| { readonly kind: "touch"; readonly pid: number; readonly front: number | undefined }
	| { readonly kind: "check"; readonly front: number | undefined };

const FRONTS: readonly (number | undefined)[] = [1, 2, 3, undefined];

const genOp: Gen<Op> = (random) =>
	random.bool()
		? { kind: "touch", pid: random.int(1, 3), front: random.pick(FRONTS) }
		: { kind: "check", front: random.pick(FRONTS) };

it("#given any sequence of touches and checks #when check restores #then the restored pid is neither the thief nor a touched pid (invariant inv-434)", async () => {
	let restores = 0;
	const run = await forAllAsync(
		(random, size) =>
			Array.from({ length: random.int(1, Math.max(1, Math.min(8, size))) }, () => genOp(random, size)),
		async (ops) => {
			const { keeper, state } = harness();
			for (const op of ops) {
				state.now += 10;
				state.front = op.front;
				if (op.kind === "touch") {
					keeper.noteInput(op.pid);
					continue;
				}
				const touched = touchedOf(keeper);
				const result = await keeper.check();
				if (result !== undefined) {
					restores += 1;
					expect(result.restored).not.toBe(result.thief);
					expect(touched?.has(result.restored)).not.toBe(true);
				}
			}
		},
		{ cases: 300 },
	);
	expect(run.cases).toBe(300);
	expect(restores).toBeGreaterThan(0);
});

interface TouchOp {
	readonly pid: number;
	readonly front: number | undefined;
	readonly advance: number;
}

it("#given polling keepers #when noteInput runs in any sequence #then no timer exists while the watch is undefined (invariant inv-436)", () => {
	const run = forAll(
		(random, size): TouchOp[] =>
			Array.from({ length: random.int(1, Math.max(1, Math.min(8, size))) }, () => ({
				pid: random.int(1, 3),
				front: random.pick(FRONTS),
				advance: random.pick([0, 3_000, 9_000]),
			})),
		(ops) => {
			const { keeper, state } = harness({ watchMs: 8_000, pollMs: 10 });
			try {
				for (const op of ops) {
					state.now += op.advance;
					state.front = op.front;
					keeper.noteInput(op.pid);
					if (Reflect.get(keeper, "watch") === undefined) {
						expect(Reflect.get(keeper, "timer")).toBeUndefined();
					}
				}
			} finally {
				keeper.stop();
			}
		},
		{ cases: 300 },
	);
	expect(run.cases).toBe(300);
});

it("#given an app sent input and another launched #when one takes the front after 8 s #then the launched one is restored and the other, sent nothing for seconds, is left in front (invariant inv-438)", async () => {
	const run = await forAllAsync(
		(random) => ({
			gap: random.int(0, 500),
			at: random.int(8_001, 29_999),
			step: random.pick([50, 250]),
			thief: random.pick([CHROME, OTHER]),
		}),
		async (c) => {
			const { keeper, state, restored } = harness();
			const start = state.now;
			keeper.noteInput(CHROME)();
			state.now = start + c.gap;
			keeper.noteOpened(OTHER, PERSON);
			while (state.now + c.step < start + c.at) {
				state.now += c.step;
				expect(await keeper.check()).toBeUndefined();
			}
			const touched = touchedOf(keeper);
			expect(touched?.has(CHROME)).toBe(true);
			expect(touched?.has(OTHER)).toBe(true);
			state.now = start + c.at;
			state.front = c.thief;
			if (c.thief === OTHER) {
				expect(await keeper.check()).toEqual({ thief: OTHER, restored: PERSON, ok: true });
				expect(restored).toEqual([PERSON]);
			} else {
				expect(await keeper.check()).toBeUndefined();
				expect(restored).toEqual([]);
				expect(keeper.takeLeftInFront()).toEqual({ pid: CHROME, reason: "no_own_input" });
			}
		},
		{ cases: 100 },
	);
	expect(run.cases).toBe(100);
});

type SwitchKind = "mouse" | "key" | "pointer" | "stale";

it("#given a person-made switch just before a steal #when check runs #then the watch stops and a stale switch key does not suppress restore (invariant inv-439)", async () => {
	const run = await forAllAsync(
		(random) => ({
			kind: random.pick<SwitchKind>(["mouse", "key", "pointer", "stale"]),
			polls: random.int(10, 40),
			held: random.pick([1, 2, 5]),
		}),
		async (c) => {
			const { keeper, state, restored } = harness();
			keeper.noteInput(CHROME);
			for (let i = 0; i < c.polls; i += 1) {
				state.now += 50;
				state.switchKeyDown = (c.kind === "key" && i >= c.polls - c.held) || (c.kind === "stale" && i === 0);
				state.buttonDown = c.kind === "mouse" && i >= c.polls - c.held;
				await keeper.check();
			}
			state.switchKeyDown = false;
			state.buttonDown = false;
			state.now += 50;
			state.front = CHROME;
			if (c.kind === "pointer") {
				state.pointerPid = CHROME;
			}
			const result = await keeper.check();
			if (c.kind === "stale") {
				expect(result).toEqual({ thief: CHROME, restored: PERSON, ok: true });
				expect(restored).toEqual([PERSON]);
			} else {
				expect(result).toBeUndefined();
				expect(restored).toEqual([]);
				expect(touchedOf(keeper)).toBeUndefined();
				expect(keeper.takeLeftInFront()?.pid).toBe(CHROME);
			}
		},
		{ cases: 150 },
	);
	expect(run.cases).toBe(150);
});

it("#given concurrent checks with a deferred restore #when restore resolves or rejects #then at most one restore is in flight and checking is reset (invariant inv-440)", async () => {
	const run = await forAllAsync(
		(random) => ({ concurrent: random.int(1, 5), reject: random.bool() }),
		async (c) => {
			const pending: ((fail: boolean) => void)[] = [];
			let calls = 0;
			let inflight = 0;
			let maxInflight = 0;
			const { keeper, state } = harness({ watchMs: 8_000, poll: false }, () => {
				calls += 1;
				inflight += 1;
				maxInflight = Math.max(maxInflight, inflight);
				return new Promise<boolean>((resolve, reject) => {
					pending.push((fail) => {
						inflight -= 1;
						if (fail) reject(new Error("restore failed"));
						else resolve(true);
					});
				});
			});
			keeper.noteOpened(CHROME, PERSON);
			state.now += 50;
			state.front = CHROME;
			const checks = Array.from({ length: c.concurrent }, () =>
				keeper.check().then(
					(value) => ({ ok: true as const, value }),
					(error: unknown) => ({ ok: false as const, error }),
				),
			);
			pending[0]?.(c.reject);
			const outcomes = await Promise.all(checks);
			expect(maxInflight).toBe(1);
			expect(calls).toBe(1);
			expect(outcomes[0]?.ok).toBe(!c.reject);
			for (const outcome of outcomes.slice(1)) {
				expect(outcome).toEqual({ ok: true, value: undefined });
			}
			expect(Reflect.get(keeper, "checking")).toBe(false);
			const again = keeper.check();
			expect(calls).toBe(2);
			pending[1]?.(false);
			expect(await again).toEqual({ thief: CHROME, restored: PERSON, ok: true });
			expect(maxInflight).toBe(1);
		},
		{ cases: 100 },
	);
	expect(run.cases).toBe(100);
});

it("#given the keeper module #when exhaustive helper is available #then single-pid noteInput with own front makes no watch (invariant inv-436)", () => {
	const run = exhaustive<[number, number | undefined]>(
		[
			[1, 2, 3],
			[1, 2, 3, undefined],
		],
		(pid, front) => {
			const { keeper, state } = harness();
			state.front = front;
			keeper.noteInput(pid);
			const expectWatch = front !== undefined && front !== pid;
			expect(touchedOf(keeper) !== undefined).toBe(expectWatch);
		},
	);
	expect(run.cases).toBe(12);
});

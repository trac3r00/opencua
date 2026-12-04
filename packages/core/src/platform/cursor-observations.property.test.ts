import { describe, expect, it } from "bun:test";
import { exhaustive, forAll, gen } from "@opencua/test-support";
import { withCursorIdentity } from "../computer/cursor-scope.js";
import { CursorKeyedObservations } from "./cursor-observations.js";

const IDENTITY_POOL = Array.from({ length: 400 }, (_, index) => `cursor-${index}`);
const LRU_PIDS = [1, 2, 3] as const;

type SetOp = {
	readonly identity: string;
	readonly pid: number;
	readonly value: number;
};

const setOp = gen.record<SetOp>({
	identity: gen.oneOf(gen.pick(IDENTITY_POOL), gen.pick(IDENTITY_POOL.slice(0, 5))),
	pid: gen.pick(LRU_PIDS),
	value: gen.oneOf(gen.int(-2147483648, 2147483647), gen.constant(0), gen.constant(-1)),
});

type Identity = string | undefined;

type ScopedOp = {
	readonly kind: "set" | "get" | "delete";
	readonly identity: Identity;
	readonly pid: number;
	readonly value: number;
};

const IDENTITIES: readonly Identity[] = ["a", "b", "c", undefined];
const SHARED_PIDS = [1, 2] as const;
const ALL_PIDS = [1, 2, 3, 4] as const;

const scopedOp = gen.record<ScopedOp>({
	kind: gen.pick(["set", "get", "delete"] as const),
	identity: gen.pick(IDENTITIES),
	pid: gen.pick(ALL_PIDS),
	value: gen.int(-1000, 1000),
});

function within<R>(identity: Identity, action: () => R): R {
	return identity === undefined ? action() : withCursorIdentity(identity, action);
}

describe("#given cursor keyed observations #when operations run #then the store behaves as documented", () => {
	it("#given a shared store and many set calls under varied cursors #when reading every key #then at most 256 most recently written keys survive with their last values (fix 9f90f1f)", () => {
		const run = forAll(
			gen.array(setOp, { min: 0, max: 1000 }),
			(ops) => {
				const store = new CursorKeyedObservations<number>(() => true);
				const recency: string[] = [];
				const latest = new Map<string, number>();
				for (const op of ops) {
					withCursorIdentity(op.identity, () => store.set(op.pid, op.value));
					const name = `${op.pid}|${op.identity}`;
					const at = recency.indexOf(name);
					if (at >= 0) recency.splice(at, 1);
					recency.push(name);
					latest.set(name, op.value);
				}
				const alive = new Set(recency.slice(-256));
				let present = 0;
				for (const identity of IDENTITY_POOL) {
					for (const pid of LRU_PIDS) {
						const got = withCursorIdentity(identity, () => store.get(pid));
						const name = `${pid}|${identity}`;
						if (got !== undefined) present += 1;
						if (alive.has(name)) expect(got).toBe(latest.get(name));
						else expect(got).toBeUndefined();
					}
				}
				expect(present).toBeLessThanOrEqual(256);
				expect(present).toBe(alive.size);
			},
			{ cases: 40, maxSize: 1000 },
		);
		expect(run.cases).toBe(40);
	});

	it("#given shared and non-shared pids and several cursors #when set get delete run in any order #then reads match a model keyed by pid and cursor only for shared pids (invariant inv-447)", () => {
		const run = forAll(
			gen.array(scopedOp, { min: 0, max: 60 }),
			(ops) => {
				const shared = (pid: number): boolean => (SHARED_PIDS as readonly number[]).includes(pid);
				const store = new CursorKeyedObservations<number>(shared);
				const model = new Map<string, number>();
				const slot = (pid: number, identity: Identity): string =>
					shared(pid) ? `s|${pid}|${identity ?? "-"}` : `n|${pid}`;
				for (const op of ops) {
					if (op.kind === "set") {
						within(op.identity, () => store.set(op.pid, op.value));
						model.set(slot(op.pid, op.identity), op.value);
					} else if (op.kind === "delete") {
						within(op.identity, () => store.delete(op.pid));
						model.delete(slot(op.pid, op.identity));
					}
					const check = exhaustive([IDENTITIES, ALL_PIDS] as const, (identity, pid) => {
						expect(within(identity, () => store.get(pid))).toBe(model.get(slot(pid, identity)));
					});
					expect(check.cases).toBe(16);
				}
			},
			{ cases: 200, maxSize: 60 },
		);
		expect(run.cases).toBe(200);
	});
});

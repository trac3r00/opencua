import { describe, expect, it } from "bun:test";
import { exhaustive, forAll, gen } from "@opencua/test-support";

import { AppApprovalStore } from "./app-approval.js";

const ID_CHARS = "abcdefxyzABCXYZ0129.-_";
const WHITESPACE_CHARS = " \t\n\r\v\f\u00a0\u1680\u2000\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";
const ANY_CHARS = "abcXYZ019 _-./:,;'\"\\\n\t{}[]()<>é한😀\u0000\u200bßİıΣſ\ud800\udc00";

describe("#given an AppApprovalStore #when checking properties #then invariants are reported", () => {
	it("#given an unrestricted store with a denied trimmed id #when deciding a whitespace padded variant #then the variant is a different key and stays approved (invariant inv-390)", () => {
		const base = gen.string({ chars: ID_CHARS, min: 1, max: 20 });
		const run = forAll(gen.tuple(base, gen.pick([" ", "\n", "\t"]), gen.bool()), ([id, pad, front]) => {
			const store = new AppApprovalStore();
			store.deny(id);
			const variant = front ? pad + id : id + pad;
			expect(store.decide(id)).toBe("denied");
			expect(store.decide(variant)).toBe("approved");
		});
		expect(run.cases).toBe(200);
	});

	it("#given a whitespace-only bundle id #when approving it in any mode and deciding #then it is never approved (invariant inv-389)", () => {
		const blank = gen.string({ chars: WHITESPACE_CHARS, min: 0, max: 12 });
		const run = forAll(
			gen.tuple(blank, gen.bool(), gen.bool(), gen.bool()),
			([id, unrestricted, session, persistent]) => {
				expect(id.trim().length).toBe(0);
				const store = unrestricted ? new AppApprovalStore() : new AppApprovalStore([id]);
				if (session) store.approveForSession(id);
				if (persistent) store.approvePersistent(id);
				expect(store.decide(id)).not.toBe("approved");
			},
		);
		expect(run.cases).toBe(200);
	});

	it("#given a non-blank id #when deciding on a store built without argument versus an empty list #then the first approves and the second needs approval (invariant inv-391)", () => {
		const nonBlank = gen.map(gen.string({ min: 0, max: 25 }), (s) => (s.trim().length === 0 ? `${s}x` : s));
		const run = forAll(nonBlank, (id) => {
			expect(new AppApprovalStore().decide(id)).toBe("approved");
			expect(new AppApprovalStore([]).decide(id)).toBe("needs-approval");
		});
		expect(run.cases).toBe(200);
	});

	it("#given arbitrary strings and iterables #when calling every method #then nothing throws (invariant inv-392)", () => {
		const str = gen.oneOf(
			gen.string({ chars: ANY_CHARS, min: 0, max: 30 }),
			gen.constant(""),
			gen.constant("\ud800"),
			gen.constant("a".repeat(100000)),
		);
		const run = forAll(gen.tuple(gen.array(str, { max: 5 }), str, gen.int(0, 3)), ([list, id, kind]) => {
			const make = (): AppApprovalStore => {
				if (kind === 0) return new AppApprovalStore();
				if (kind === 1) return new AppApprovalStore(list);
				if (kind === 2) return new AppApprovalStore(id);
				function* items(): Generator<string> {
					yield* list;
				}
				return new AppApprovalStore(items());
			};
			const store = make();
			store.decide(id);
			store.approveForSession(id);
			store.approvePersistent(id);
			store.deny(id);
			expect(["approved", "needs-approval", "denied"]).toContain(store.decide(id));
		});
		expect(run.cases).toBe(200);
		const fixed = exhaustive([["", " ", "\udc00", "ß"]], (id) => {
			new AppApprovalStore([id]).decide(id);
		});
		expect(fixed.cases).toBe(4);
	});
});

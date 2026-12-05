import { describe, expect, it } from "bun:test";
import { exhaustive, forAllAsync, gen } from "@opencua/test-support";
import type { Gen, Random } from "@opencua/test-support";

import type { KeyModifierName } from "../types/index.js";
import { pointerModifierFlags, withHeldModifiers } from "./macos-input-modifiers.js";

const SHIFT = 0x00020000;
const CONTROL = 0x00040000;
const OPTION = 0x00080000;
const COMMAND = 0x00100000;

const CANONICAL: readonly KeyModifierName[] = ["command", "shift", "option", "control"];
const ALL_NAMES: readonly KeyModifierName[] = ["command", "cmd", "shift", "option", "alt", "opt", "control", "ctrl"];

interface Call {
	readonly keyCode: number;
	readonly keyDown: boolean;
	readonly flags: number;
}

function bitFor(keyCode: number): number {
	switch (keyCode) {
		case 55:
			return COMMAND;
		case 56:
			return SHIFT;
		case 58:
			return OPTION;
		case 59:
			return CONTROL;
		default:
			return -1;
	}
}

function shuffledSubset(random: Random, min: number): KeyModifierName[] {
	const remaining = [...CANONICAL];
	const picked: KeyModifierName[] = [];
	while (remaining.length > 0) picked.push(...remaining.splice(random.int(0, remaining.length - 1), 1));
	return picked.slice(0, random.int(min, picked.length));
}

type Fail = { readonly fails: false } | { readonly fails: true; readonly value: unknown };

function failGen(label: string): Gen<Fail> {
	return (random) => {
		const choice = random.int(0, 3);
		if (choice === 0) return { fails: false };
		if (choice === 1) return { fails: true, value: new Error(label) };
		if (choice === 2) return { fails: true, value: undefined };
		return { fails: true, value: null };
	};
}

async function settle<T>(
	promise: Promise<T>,
): Promise<{ readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: unknown }> {
	try {
		return { ok: true, value: await promise };
	} catch (error: unknown) {
		return { ok: false, error };
	}
}

describe("#given withHeldModifiers with a fake post", () => {
	it("#given a key-down post that sends and then throws #when withHeldModifiers settles #then no key stays down (fix b8c6636)", async () => {
		const generator: Gen<{ mods: KeyModifierName[]; throwAt: number; reject: boolean }> = (random) => {
			const mods = shuffledSubset(random, 1);
			return { mods, throwAt: random.int(0, mods.length - 1), reject: random.bool() };
		};
		const run = await forAllAsync(generator, async ({ mods, throwAt, reject }) => {
			const down = new Set<number>();
			let presses = 0;
			const post = (keyCode: number, keyDown: boolean, _flags: number): void => {
				if (keyDown) down.add(keyCode);
				else down.delete(keyCode);
				if (keyDown) {
					presses += 1;
					if (presses - 1 === throwAt) throw new Error("sent then failed");
				}
			};
			await settle(
				withHeldModifiers(mods, post, async () => {
					if (reject) throw new Error("gesture failed");
					return "done";
				}),
			);
			expect([...down]).toEqual([]);
		});
		expect(run.cases).toBe(200);
	});

	it("#given any modifiers and a post throwing at any call #when withHeldModifiers settles #then key-ups mirror key-downs in reverse (invariant inv-846)", async () => {
		const generator = gen.record<{ mods: KeyModifierName[]; throwCall: number; reject: boolean }>({
			mods: gen.array(gen.pick(ALL_NAMES), { min: 0, max: 8 }),
			throwCall: gen.int(-1, 12),
			reject: gen.bool(),
		});
		const run = await forAllAsync(generator, async ({ mods, throwCall, reject }) => {
			const calls: Call[] = [];
			const post = (keyCode: number, keyDown: boolean, flags: number): void => {
				calls.push({ keyCode, keyDown, flags });
				if (calls.length - 1 === throwCall) throw new Error("post failed");
			};
			await settle(
				withHeldModifiers(mods, post, async () => {
					if (reject) throw new Error("gesture failed");
					return 1;
				}),
			);
			const downs = calls.filter((call) => call.keyDown).map((call) => call.keyCode);
			const ups = calls.filter((call) => !call.keyDown).map((call) => call.keyCode);
			expect(ups).toEqual([...downs].reverse());
			const lastDown = calls.map((call) => call.keyDown).lastIndexOf(true);
			const firstUp = calls.findIndex((call) => !call.keyDown);
			if (firstUp !== -1) expect(firstUp).toBeGreaterThan(lastDown);
		});
		expect(run.cases).toBe(200);
	});

	it("#given modifier lists with aliases and duplicates #when held #then press flags accumulate and each release carries the flags before its press (invariant inv-847)", async () => {
		const run = await forAllAsync(gen.array(gen.pick(ALL_NAMES), { min: 0, max: 8 }), async (mods) => {
			const calls: Call[] = [];
			await withHeldModifiers(
				mods,
				(keyCode, keyDown, flags) => {
					calls.push({ keyCode, keyDown, flags });
				},
				async () => 0,
			);
			const downs = calls.filter((call) => call.keyDown);
			const ups = calls.filter((call) => !call.keyDown);
			let previous = 0;
			const before: number[] = [];
			for (const call of downs) {
				before.push(previous);
				expect(call.flags).toBe(previous | bitFor(call.keyCode));
				previous = call.flags;
			}
			expect(ups.length).toBe(downs.length);
			ups.forEach((up, index) => {
				const expected = before[downs.length - 1 - index] ?? -1;
				expect(up.flags).toBe(expected);
			});
			const last = ups[ups.length - 1];
			if (last !== undefined) expect(last.flags).toBe(0);
		});
		expect(run.cases).toBe(200);
	});

	it("#given every pair of modifier names #when pressed #then each press strictly adds a new bit and no key code repeats (invariant inv-849)", () => {
		const run = exhaustive<[KeyModifierName, KeyModifierName]>([ALL_NAMES, ALL_NAMES], (first, second) => {
			const downs: Call[] = [];
			void withHeldModifiers(
				[first, second],
				(keyCode, keyDown, flags) => {
					if (keyDown) downs.push({ keyCode, keyDown, flags });
				},
				async () => 0,
			);
			expect(new Set(downs.map((call) => call.keyCode)).size).toBe(downs.length);
			let previous = 0;
			for (const call of downs) {
				expect(call.flags).not.toBe(previous);
				expect(call.flags & previous).toBe(previous);
				previous = call.flags;
			}
		});
		expect(run.cases).toBe(64);
	});

	it("#given every modifier name and pair #when held #then posted key codes and flags are finite non-negative integers (invariant inv-850)", () => {
		const run = exhaustive<[KeyModifierName, KeyModifierName]>([ALL_NAMES, ALL_NAMES], (first, second) => {
			const calls: Call[] = [];
			let gestureFlags: number | undefined;
			void withHeldModifiers(
				[first, second],
				(keyCode, keyDown, flags) => {
					calls.push({ keyCode, keyDown, flags });
				},
				async (flags) => {
					gestureFlags = flags;
					return 0;
				},
			);
			expect(calls.length).toBeGreaterThan(0);
			for (const call of calls) {
				expect(Number.isSafeInteger(call.keyCode) && call.keyCode >= 0).toBe(true);
				expect(Number.isSafeInteger(call.flags) && call.flags >= 0).toBe(true);
			}
			expect(gestureFlags !== undefined && Number.isSafeInteger(gestureFlags) && gestureFlags > 0).toBe(true);
		});
		expect(run.cases).toBe(64);
	});

	it.failing(
		"#given posts and gestures failing with any value #when withHeldModifiers settles #then press or gesture error wins else the last-pressed failing release is thrown (invariant inv-852)",
		async () => {
			const generator: Gen<{ mods: KeyModifierName[]; press: Fail[]; release: Fail[]; gesture: Fail }> = (
				random,
				size,
			) => {
				const mods = shuffledSubset(random, 1);
				return {
					mods,
					press: mods.map((_, index) => failGen(`press ${index}`)(random, size)),
					release: mods.map((_, index) => failGen(`release ${index}`)(random, size)),
					gesture: failGen("gesture")(random, size),
				};
			};
			const run = await forAllAsync(generator, async ({ mods, press, release, gesture }) => {
				const indexByCode = new Map<number, number>();
				let pressCount = 0;
				const post = (keyCode: number, keyDown: boolean, _flags: number): void => {
					if (keyDown) {
						const index = pressCount;
						pressCount += 1;
						indexByCode.set(keyCode, index);
						const outcome = press[index];
						if (outcome?.fails) throw outcome.value;
						return;
					}
					const outcome = release[indexByCode.get(keyCode) ?? -1];
					if (outcome?.fails) throw outcome.value;
				};
				const actual = await settle(
					withHeldModifiers(mods, post, async () => {
						if (gesture.fails) throw gesture.value;
						return "done";
					}),
				);
				const pressFailIndex = press.findIndex((outcome) => outcome.fails);
				const pressFail = press[pressFailIndex];
				const pressedCount = pressFailIndex === -1 ? mods.length : pressFailIndex + 1;
				let expectedError: { readonly value: unknown } | undefined;
				if (pressFail?.fails) expectedError = { value: pressFail.value };
				else if (gesture.fails) expectedError = { value: gesture.value };
				else {
					for (let index = pressedCount - 1; index >= 0; index -= 1) {
						const outcome = release[index];
						if (outcome?.fails) {
							expectedError = { value: outcome.value };
							break;
						}
					}
				}
				if (expectedError === undefined) {
					expect(actual).toEqual({ ok: true, value: "done" });
				} else {
					expect(actual.ok).toBe(false);
					if (!actual.ok) expect(Object.is(actual.error, expectedError.value)).toBe(true);
				}
			});
			expect(run.cases).toBe(200);
		},
	);

	it("#given every non-empty subset of modifier names #when a gesture is held #then its flags equal pointerModifierFlags (invariant inv-848)", () => {
		const bits = [false, true] as const;
		const run = exhaustive<[boolean, boolean, boolean, boolean, boolean, boolean, boolean, boolean]>(
			[bits, bits, bits, bits, bits, bits, bits, bits],
			(...chosen) => {
				const mods = ALL_NAMES.filter((_, index) => chosen[index] === true);
				if (mods.length === 0) return;
				let seen: number | undefined;
				void withHeldModifiers(
					mods,
					() => undefined,
					async (flags) => {
						seen = flags;
						return 0;
					},
				);
				expect(seen).toBe(pointerModifierFlags(mods));
			},
		);
		expect(run.cases).toBe(256);
	});
});

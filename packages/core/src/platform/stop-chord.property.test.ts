import { describe, expect, it } from "bun:test";
import { forAll, gen } from "@opencua/test-support";
import type { Gen } from "@opencua/test-support";
import { StopChordDetector } from "./stop-chord.js";

const CONTROL = 0x00040000;
const ALTERNATE = 0x00080000;
const COMMAND = 0x00100000;
const SHIFT = 0x00020000;
const CHORD = CONTROL | ALTERNATE | COMMAND;

describe("StopChordDetector properties", () => {
	it("#given any requiredSamples and held sequence #when onChord fires #then the chord was held for at least max(1, requiredSamples) consecutive samples (invariant inv-998)", () => {
		const generator = gen.tuple<[number, boolean[]]>(
			gen.pick([-1, 0, 0.5, 1, 2, 2.5, 3, 5, Number.NaN, Number.POSITIVE_INFINITY]),
			gen.array(gen.bool(0.7), { max: 30 }),
		);
		const run = forAll(generator, ([requiredSamples, sequence]) => {
			let index = 0;
			let consecutive = 0;
			let ok = true;
			const detector = new StopChordDetector({
				readFlags: () => {
					const held = sequence[index] ?? false;
					index += 1;
					return held ? CHORD : 0;
				},
				onChord: () => {
					if (consecutive < Math.max(1, requiredSamples)) {
						ok = false;
					}
				},
				onError: () => undefined,
				requiredSamples,
			});
			for (const held of sequence) {
				consecutive = held ? consecutive + 1 : 0;
				detector.sample();
			}
			expect(ok).toBe(true);
		});
		expect(run.cases).toBe(200);
	});

	it("#given readFlags returning any number or throwing #when sample is called repeatedly #then it never throws (invariant inv-1002)", () => {
		const reading: Gen<number | "throw"> = gen.oneOf<number | "throw">(
			gen.pick([
				Number.NaN,
				Number.POSITIVE_INFINITY,
				Number.NEGATIVE_INFINITY,
				-1,
				0,
				0.5,
				2 ** 31,
				2 ** 32,
				2 ** 53,
				-(2 ** 31),
				CHORD,
				CHORD | SHIFT,
			]),
			gen.float(-1e20, 1e20),
			gen.constant<"throw">("throw"),
		);
		const generator = gen.tuple<[number, (number | "throw")[]]>(gen.int(1, 5), gen.array(reading, { max: 30 }));
		const run = forAll(generator, ([requiredSamples, sequence]) => {
			let index = 0;
			const detector = new StopChordDetector({
				readFlags: () => {
					const current = sequence[index] ?? 0;
					index += 1;
					if (current === "throw") {
						throw new Error("read failed");
					}
					return current;
				},
				onChord: () => undefined,
				onError: () => undefined,
				requiredSamples,
			});
			expect(() => {
				for (let step = 0; step < sequence.length; step += 1) {
					detector.sample();
				}
			}).not.toThrow();
		});
		expect(run.cases).toBe(200);
	});
});

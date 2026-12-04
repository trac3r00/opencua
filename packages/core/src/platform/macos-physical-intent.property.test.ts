import { describe, expect, it, mock } from "bun:test";
import { exhaustive, forAll, gen } from "@opencua/test-support";
import type { PhysicalInputProbe } from "./macos-physical-intent.js";

mock.module("./macos-ffi/coregraphics-types.js", () => ({
	K_CG_EVENT_FLAG_MASK_COMMAND: 0x100000,
}));
mock.module("./macos-ffi/event-flags.js", () => ({
	K_CG_EVENT_KEY_DOWN: 10,
	K_CG_EVENT_LEFT_MOUSE_DOWN: 1,
	K_CG_EVENT_RIGHT_MOUSE_DOWN: 3,
	K_CG_EVENT_OTHER_MOUSE_DOWN: 25,
	readHidModifierFlags: () => 0,
	readSecondsSinceHidEvent: () => Number.POSITIVE_INFINITY,
}));

const { createDeliberateSwitchDetector } = await import("./macos-physical-intent.js");

describe("createDeliberateSwitchDetector", () => {
	it.failing(
		"#given Command held from before creation and no mouse press #when the first sample or deliberate call happens #then deliberate() is false (invariant inv-920)",
		() => {
			const run = exhaustive(
				[
					[0, 1, 1000, 1e13],
					[0, 5, 100_000],
					[true, false],
				] as const,
				(start: number, later: number, sampleFirst: boolean) => {
					let now = start;
					const probe: PhysicalInputProbe = {
						secondsSinceMouseDown: () => Number.POSITIVE_INFINITY,
						commandHeld: () => true,
					};
					const detector = createDeliberateSwitchDetector(probe, () => now);
					now = start + later;
					if (sampleFirst) detector.sample();
					return detector.deliberate() === false;
				},
			);
			expect(run.cases).toBe(24);
		},
	);

	it("#given the last mouse press at or before creation and no Command #when deliberate() is called later with probe clock jitter #then it returns false (invariant inv-919)", () => {
		const run = forAll(
			gen.record({
				start: gen.oneOf(gen.int(0, 1e13), gen.float(0, 1e13), gen.pick([0, 1e13])),
				before: gen.oneOf(gen.pick([0]), gen.int(0, 100_000), gen.float(0, 10)),
				after: gen.oneOf(gen.pick([0]), gen.int(0, 1_000_000), gen.float(0, 10)),
				jitter: gen.oneOf(gen.pick([0, 5]), gen.int(0, 5), gen.float(0, 5)),
			}),
			({ start, before, after, jitter }) => {
				const press = start - before;
				let now = start;
				const probe: PhysicalInputProbe = {
					secondsSinceMouseDown: () => (now + jitter - press) / 1000,
					commandHeld: () => false,
				};
				const detector = createDeliberateSwitchDetector(probe, () => now);
				now = start + after;
				return detector.deliberate() === false;
			},
			{ cases: 300 },
		);
		expect(run.cases).toBe(300);
	});

	it.failing(
		"#given no Command and an unchanged clock #when deliberate() is called immediately after creation with any probe seconds #then it returns false (invariant inv-921)",
		() => {
			const run = exhaustive(
				[
					[0, 1234, 1e13],
					[0, 1, 1e9, -1, -0.001, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY],
				] as const,
				(now: number, secs: number) => {
					const probe: PhysicalInputProbe = {
						secondsSinceMouseDown: () => secs,
						commandHeld: () => false,
					};
					const detector = createDeliberateSwitchDetector(probe, () => now);
					return detector.deliberate() === false;
				},
			);
			expect(run.cases).toBe(24);
		},
	);

	it("#given Command pressed only strictly between calls and optionally a mouse press after creation #when sample and deliberate run at the call times #then the Command press is lost but the mouse press is detected (invariant inv-924)", () => {
		const run = forAll(
			gen.record({
				start: gen.int(0, 1e12),
				gaps: gen.array(gen.int(2, 5000), { min: 1, max: 15 }),
				mouse: gen.bool(0.5),
				mouseFraction: gen.float(0.01, 0.99),
			}),
			({ start, gaps, mouse, mouseFraction }) => {
				const calls: number[] = [];
				let t = start;
				for (const g of gaps) {
					t += g;
					calls.push(t);
				}
				const intervals: [number, number][] = [];
				let prev = start;
				for (const c of calls) {
					intervals.push([prev + 0.25, c - 0.25]);
					prev = c;
				}
				const end = calls[calls.length - 1] ?? start;
				const press = start + 1 + (end - start - 1) * mouseFraction;
				let now = start;
				const probe: PhysicalInputProbe = {
					commandHeld: () => intervals.some(([a, b]) => now >= a && now <= b),
					secondsSinceMouseDown: () => (mouse && press <= now ? (now - press) / 1000 : Number.POSITIVE_INFINITY),
				};
				const detector = createDeliberateSwitchDetector(probe, () => now);
				let last = false;
				for (const c of calls) {
					now = c;
					detector.sample();
					last = detector.deliberate();
				}
				return last === (mouse && press > start && press <= end);
			},
			{ cases: 200 },
		);
		expect(run.cases).toBe(200);
	});
});

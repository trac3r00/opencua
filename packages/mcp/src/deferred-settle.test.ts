import { describe, expect, it } from "bun:test";
import type { AxEventWaiter } from "@opencua/core";
import {
	type AxElementSnapshot,
	PIXEL_PROBE_INTERVAL_MS,
	type PixelSample,
	changedPixelFraction,
	settleDeferredOutcome,
	waitForAxCondition,
} from "./deferred-settle.js";

const WIDTH = 400;
const HEIGHT = 300;

function frame(paint?: (x: number, y: number) => number | undefined): PixelSample {
	const gray = new Uint8Array(WIDTH * HEIGHT).fill(200);
	if (paint !== undefined) {
		for (let y = 0; y < HEIGHT; y += 1) {
			for (let x = 0; x < WIDTH; x += 1) {
				const value = paint(x, y);
				if (value !== undefined) gray[y * WIDTH + x] = value;
			}
		}
	}
	return { width: WIDTH, height: HEIGHT, gray };
}

const blank = frame();
const menuOpen = frame((x, y) => (x >= 50 && x < 250 && y >= 40 && y < 200 ? 30 : undefined));
const caretOn = frame((x, y) => (x === 120 && y >= 60 && y < 78 ? 0 : undefined));

/** A clock that moves only when the settle sleeps or drains, and a probe that plays `frames` then repeats the last. */
function scripted(frames: readonly (PixelSample | null)[]) {
	const clock = { now: 0, sleeps: [] as number[] };
	let index = 0;
	return {
		clock,
		now: () => clock.now,
		sleep: (milliseconds: number) => {
			clock.sleeps.push(milliseconds);
			clock.now += milliseconds;
		},
		pixelProbe: () => {
			const sample = frames[Math.min(index, frames.length - 1)] ?? null;
			index += 1;
			return sample;
		},
	};
}

function pacingWaiter(clock: { now: number }, eventsPerDrain: readonly number[]) {
	const state = { drains: 0, released: 0 };
	const waiter: AxEventWaiter = {
		drain: (milliseconds) => {
			clock.now += milliseconds;
			const events = eventsPerDrain[state.drains] ?? 0;
			state.drains += 1;
			return events;
		},
		release: () => {
			state.released += 1;
		},
	};
	return { waiter, state };
}

describe("settleDeferredOutcome #given no pixel probe", () => {
	it("keeps the accessibility-only result, with no pixel report", () => {
		const clock = { now: 0 };
		const { waiter, state } = pacingWaiter(clock, [2, 0]);
		const result = settleDeferredOutcome(1, { waiterFactory: () => waiter, now: () => clock.now });
		expect(result).toEqual({ events: 2, settleMs: 30 });
		expect(state.released).toBe(1);
	});

	it("reports nothing seen when the app has no accessibility observer", () => {
		expect(settleDeferredOutcome(1, { waiterFactory: () => null })).toEqual({ events: 0, settleMs: 0 });
	});
});

describe("settleDeferredOutcome #given a pixel probe and no accessibility observer", () => {
	it("settles on the first quiet sample after the frame changed", () => {
		const script = scripted([blank, menuOpen, menuOpen]);
		const result = settleDeferredOutcome(1, { ...script, waiterFactory: () => null });
		expect(result).toEqual({
			events: 0,
			settleMs: 2 * PIXEL_PROBE_INTERVAL_MS,
			pixels: { samples: 3, changed: true, settled: true, lastChangedFraction: 0 },
		});
		expect(script.clock.sleeps).toEqual([PIXEL_PROBE_INTERVAL_MS, PIXEL_PROBE_INTERVAL_MS]);
	});

	it("ignores a blinking caret and reports no change by the deadline", () => {
		const script = scripted([blank, caretOn, blank, caretOn, blank, caretOn]);
		const result = settleDeferredOutcome(1, { ...script, waiterFactory: () => null, deadlineMs: 500 });
		expect(result.pixels).toEqual({ samples: 6, changed: false, settled: false, lastChangedFraction: 0 });
		expect(result.settleMs).toBe(500);
	});

	it("ignores a change smaller than the quiescence threshold", () => {
		const speck = frame((x, y) => (x >= 10 && x < 16 && y >= 10 && y < 16 ? 0 : undefined));
		const script = scripted([blank, speck, blank]);
		const result = settleDeferredOutcome(1, { ...script, waiterFactory: () => null, deadlineMs: 200 });
		expect(result.pixels?.changed).toBe(false);
	});

	it("counts the same speck as a change under a stricter threshold", () => {
		const speck = frame((x, y) => (x >= 10 && x < 16 && y >= 10 && y < 16 ? 0 : undefined));
		const script = scripted([blank, speck, speck]);
		const result = settleDeferredOutcome(1, {
			...script,
			waiterFactory: () => null,
			quiescenceThreshold: 0.0001,
		});
		expect(result.pixels).toMatchObject({ changed: true, settled: true });
	});

	it("reports a frame still changing at the deadline as changed but not settled", () => {
		const script = scripted([blank, menuOpen, blank, menuOpen]);
		const result = settleDeferredOutcome(1, { ...script, waiterFactory: () => null, deadlineMs: 300 });
		expect(result.pixels).toMatchObject({ samples: 4, changed: true, settled: false });
	});

	it("reports nothing seen when the first frame cannot be read", () => {
		const script = scripted([null]);
		expect(settleDeferredOutcome(1, { ...script, waiterFactory: () => null })).toEqual({ events: 0, settleMs: 0 });
	});

	it("stops at a frame that cannot be read and reports what it saw before it", () => {
		const script = scripted([blank, menuOpen, null]);
		const result = settleDeferredOutcome(1, { ...script, waiterFactory: () => null });
		expect(result.pixels).toMatchObject({ samples: 2, changed: true, settled: false });
	});
});

describe("settleDeferredOutcome #given a pixel probe and an accessibility observer", () => {
	it("paces samples with the observer, counts its events as activity, and never sleeps", () => {
		const script = scripted([blank, blank, blank]);
		const { waiter, state } = pacingWaiter(script.clock, [3, 0]);
		const result = settleDeferredOutcome(1, { ...script, waiterFactory: () => waiter });
		expect(result).toMatchObject({ events: 3, pixels: { samples: 3, changed: true, settled: true } });
		expect(script.clock.sleeps).toEqual([]);
		expect(state.released).toBe(1);
	});
});

describe("changedPixelFraction", () => {
	it("counts a resized frame as changed entirely", () => {
		expect(changedPixelFraction(blank, { width: 1, height: 1, gray: new Uint8Array(1) })).toBe(1);
	});

	it("ignores grayscale steps within the noise band", () => {
		expect(
			changedPixelFraction(
				blank,
				frame(() => 206),
			),
		).toBe(0);
	});

	it("measures the changed share of a real change", () => {
		expect(changedPixelFraction(blank, menuOpen)).toBeCloseTo((200 * 160) / (WIDTH * HEIGHT), 9);
	});
});

/** A probe over a mutable element list, and a change signal that advances a fake clock and applies the next edit. */
function axScript(edits: readonly ((elements: AxElementSnapshot[]) => void)[]) {
	const elements: AxElementSnapshot[] = [{ role: "AXButton", title: "Cancel" }];
	const clock = { now: 0, waits: [] as number[] };
	return {
		elements,
		clock,
		probe: () => [...elements],
		options: {
			now: () => clock.now,
			waitForChange: async (timeoutMs: number) => {
				clock.waits.push(timeoutMs);
				const edit = edits[clock.waits.length - 1];
				if (edit === undefined) {
					clock.now += timeoutMs;
					return;
				}
				clock.now += 5;
				edit(elements);
			},
		},
	};
}

describe("waitForAxCondition", () => {
	it("returns at once, without waiting, when the condition already holds", async () => {
		const script = axScript([]);
		const outcome = await waitForAxCondition(script.probe, { until: "exists", role: "AXButton" }, script.options);
		expect(outcome).toEqual({ met: true, elapsedMs: 0, reads: 1, match: { role: "AXButton", title: "Cancel" } });
		expect(script.clock.waits).toEqual([]);
	});

	it("re-reads on each change until a matching element appears", async () => {
		const script = axScript([
			(elements) => elements.push({ role: "AXSheet", title: "Save" }),
			(elements) => elements.push({ role: "AXTextField", title: "Save As:", value: "Untitled" }),
		]);
		const outcome = await waitForAxCondition(
			script.probe,
			{ until: "exists", role: "AXTextField", titleContains: "Save", valueEquals: "Untitled" },
			script.options,
		);
		expect(outcome).toMatchObject({ met: true, reads: 3, elapsedMs: 10 });
	});

	it("waits until the matching element is gone", async () => {
		const script = axScript([(elements) => elements.splice(0)]);
		const outcome = await waitForAxCondition(script.probe, { until: "gone", titleContains: "Canc" }, script.options);
		expect(outcome).toEqual({ met: true, elapsedMs: 5, reads: 2 });
	});

	it("gives up at the deadline when the condition never holds", async () => {
		const script = axScript([]);
		const outcome = await waitForAxCondition(
			script.probe,
			{ until: "exists", role: "AXSheet" },
			{
				...script.options,
				deadlineMs: 120,
				pollMs: 50,
			},
		);
		expect(outcome).toEqual({ met: false, elapsedMs: 120, reads: 4 });
		expect(script.clock.waits).toEqual([50, 50, 20]);
	});

	const mismatches: readonly {
		readonly field: string;
		readonly condition: Parameters<typeof waitForAxCondition>[1];
	}[] = [
		{ field: "role", condition: { until: "exists", role: "AXCheckBox" } },
		{ field: "titleContains", condition: { until: "exists", titleContains: "OK" } },
		{ field: "valueEquals", condition: { until: "exists", valueEquals: "1" } },
	];
	for (const { field, condition } of mismatches) {
		it(`does not match an element whose ${field} differs`, async () => {
			const script = axScript([]);
			const outcome = await waitForAxCondition(script.probe, condition, { ...script.options, deadlineMs: 10 });
			expect(outcome.met).toBe(false);
		});
	}
});

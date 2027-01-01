import { describe, expect, it } from "bun:test";
import { humanCurvePoint, humanPath, humanScrollTimings, pinchEventPlan } from "./human-motion.js";
import { HUMAN_BASE_MILLISECONDS, humanKeyHoldDelay } from "./typing-rhythm.js";

describe("human-motion", () => {
	it("#given two points #when sampling humanCurvePoint #then endpoints are exact and midpoints curve off the straight line", () => {
		const from = { x: 100, y: 100 };
		const to = { x: 500, y: 100 };
		expect(humanCurvePoint(from, to, 0)).toEqual(from);
		expect(humanCurvePoint(from, to, 1)).toEqual(to);
		const mid = humanCurvePoint(from, to, 0.35);
		expect(mid.x).toBeGreaterThan(from.x);
		expect(mid.x).toBeLessThan(to.x);
		expect(Math.abs(mid.y - 100)).toBeGreaterThan(2);
	});

	it("#given window bounds #when humanPath curves #then every intermediate point stays inside the window bounds", () => {
		const bounds = { x: 100, y: 100, width: 400, height: 20 };
		const from = { x: 105, y: 102 };
		const to = { x: 495, y: 102 };
		const path = humanPath(from, to, 24, { bounds });
		expect(path).toHaveLength(24);
		expect(path.at(-1)).toEqual(to);
		for (const pt of path) {
			expect(pt.x).toBeGreaterThanOrEqual(bounds.x);
			expect(pt.x).toBeLessThanOrEqual(bounds.x + bounds.width - 1);
			expect(pt.y).toBeGreaterThanOrEqual(bounds.y);
			expect(pt.y).toBeLessThanOrEqual(bounds.y + bounds.height - 1);
		}
	});

	it("#given a pinch scale #when planning pinchEventPlan #then phases are begin->change->end and deltas sum to scale - 1", () => {
		const zoomIn = pinchEventPlan(1.75, 240);
		expect(zoomIn.length).toBeGreaterThanOrEqual(3);
		expect(zoomIn[0]?.phase).toBe("begin");
		expect(zoomIn.at(-1)?.phase).toBe("end");
		for (let i = 1; i < zoomIn.length - 1; i += 1) {
			expect(zoomIn[i]?.phase).toBe("change");
		}
		const sumIn = zoomIn.reduce((acc, s) => acc + s.magnification, 0);
		expect(Math.abs(sumIn - 0.75)).toBeLessThan(1e-6);

		const zoomOut = pinchEventPlan(0.4, 200);
		const sumOut = zoomOut.reduce((acc, s) => acc + s.magnification, 0);
		expect(Math.abs(sumOut - -0.6)).toBeLessThan(1e-6);

		expect(pinchEventPlan(1)).toEqual([]);
	});

	it("#given invalid pinch inputs #when calling pinchEventPlan #then it throws RangeError", () => {
		expect(() => pinchEventPlan(0)).toThrow(RangeError);
		expect(() => pinchEventPlan(-1)).toThrow(RangeError);
		expect(() => pinchEventPlan(Number.NaN)).toThrow(RangeError);
		expect(() => pinchEventPlan(11)).toThrow(RangeError);
		expect(() => pinchEventPlan(1.5, -10)).toThrow(RangeError);
		expect(() => pinchEventPlan(1.5, 40_000)).toThrow(RangeError);
	});

	it("#given scroll step count #when planning humanScrollTimings #then intervals decelerate smoothly toward the tail", () => {
		const timings = humanScrollTimings(10, 14);
		expect(timings).toHaveLength(10);
		expect(timings[0]).toBeLessThan(timings[9] ?? 0);
		expect(humanScrollTimings(0)).toEqual([]);
	});

	it("#given typing parameters #when computing humanKeyHoldDelay #then realistic dwell is returned for human pace and 0 for fast/constant pace", () => {
		expect(humanKeyHoldDelay("a", HUMAN_BASE_MILLISECONDS, () => 0.5, 4)).toBeGreaterThanOrEqual(22);
		expect(humanKeyHoldDelay("a", HUMAN_BASE_MILLISECONDS, () => 0.5, 4)).toBeLessThanOrEqual(68);
		expect(humanKeyHoldDelay(" ", HUMAN_BASE_MILLISECONDS, () => 0.5, 4)).toBeGreaterThan(
			humanKeyHoldDelay("a", HUMAN_BASE_MILLISECONDS, () => 0.5, 4),
		);
		expect(humanKeyHoldDelay("a", 4, () => 0.5, 4)).toBe(0);
		expect(humanKeyHoldDelay("a", HUMAN_BASE_MILLISECONDS, () => 0.5, 1)).toBe(0);
	});
});

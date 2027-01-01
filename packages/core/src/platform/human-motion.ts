import type { Point, Rect } from "../types/index.js";
import { type DragProfile, lognormalProgress, smoothstepProgress } from "./drag-profile.js";

export type GesturePhase = "begin" | "change" | "end";

export interface PinchStep {
	readonly phase: GesturePhase;
	readonly magnification: number;
}

export interface HumanCurveOptions {
	readonly profile?: DragProfile | undefined;
	readonly bounds?: Rect | undefined;
	readonly bowRatio?: number | undefined;
	readonly maxBowPx?: number | undefined;
	readonly seed?: number | undefined;
}

const DEFAULT_BOW_RATIO = 0.1;
const DEFAULT_MAX_BOW_PX = 42;
const MIN_ARC_DISTANCE_PX = 12;
const MAX_PINCH_SCALE = 10;
const MAX_PINCH_DURATION_MS = 30_000;
const DEFAULT_PINCH_DURATION_MS = 260;
const PINCH_FRAME_MS = 16;

function clampToRect(point: Point, bounds: Rect | undefined): Point {
	if (bounds === undefined || bounds.width <= 0 || bounds.height <= 0) {
		return point;
	}
	return {
		x: Math.max(bounds.x, Math.min(bounds.x + bounds.width - 1, point.x)),
		y: Math.max(bounds.y, Math.min(bounds.y + bounds.height - 1, point.y)),
	};
}

function deterministicSign(from: Point, to: Point, seed?: number): number {
	const hash = Math.sin(from.x * 12.9898 + from.y * 78.233 + to.x * 37.719 + to.y * 93.131 + (seed ?? 0)) * 43758.5453;
	return hash - Math.floor(hash) >= 0.5 ? 1 : -1;
}

export function humanCurvePoint(from: Point, to: Point, t: number, options: HumanCurveOptions = {}): Point {
	const clampedT = Math.min(1, Math.max(0, t));
	if (clampedT <= 0) return { x: Math.round(from.x), y: Math.round(from.y) };
	if (clampedT >= 1) return { x: Math.round(to.x), y: Math.round(to.y) };

	const dx = to.x - from.x;
	const dy = to.y - from.y;
	const distance = Math.hypot(dx, dy);
	const u = options.profile === "smoothstep" ? smoothstepProgress(clampedT) : lognormalProgress(clampedT);

	if (distance < MIN_ARC_DISTANCE_PX) {
		return clampToRect(
			{
				x: Math.round(from.x + dx * u),
				y: Math.round(from.y + dy * u),
			},
			options.bounds,
		);
	}

	const bowRatio = options.bowRatio ?? DEFAULT_BOW_RATIO;
	const maxBow = options.maxBowPx ?? DEFAULT_MAX_BOW_PX;
	const bow = Math.min(maxBow, distance * bowRatio) * deterministicSign(from, to, options.seed);
	const perpX = -dy / distance;
	const perpY = dx / distance;
	const ctrlX = (from.x + to.x) * 0.5 + perpX * bow;
	const ctrlY = (from.y + to.y) * 0.5 + perpY * bow;

	const oneMinusU = 1 - u;
	const rawX = oneMinusU * oneMinusU * from.x + 2 * oneMinusU * u * ctrlX + u * u * to.x;
	const rawY = oneMinusU * oneMinusU * from.y + 2 * oneMinusU * u * ctrlY + u * u * to.y;

	return clampToRect({ x: Math.round(rawX), y: Math.round(rawY) }, options.bounds);
}

export function humanPath(from: Point, to: Point, steps: number, options: HumanCurveOptions = {}): Point[] {
	const count = Math.max(1, Math.floor(steps));
	const points: Point[] = [];
	for (let step = 1; step <= count; step += 1) {
		points.push(humanCurvePoint(from, to, step / count, options));
	}
	return points;
}

export function pinchEventPlan(scale: number, durationMs: number = DEFAULT_PINCH_DURATION_MS): PinchStep[] {
	if (!Number.isFinite(scale) || scale <= 0 || scale > MAX_PINCH_SCALE) {
		throw new RangeError(`pinch scale must be finite and between (0, ${MAX_PINCH_SCALE}]`);
	}
	if (!Number.isFinite(durationMs) || durationMs < 0 || durationMs > MAX_PINCH_DURATION_MS) {
		throw new RangeError(`pinch duration must be finite and between 0 and ${MAX_PINCH_DURATION_MS} ms`);
	}
	const totalDelta = scale - 1;
	if (Math.abs(totalDelta) < 1e-6) {
		return [];
	}
	const stepCount = durationMs === 0 ? 2 : Math.max(3, Math.min(48, Math.ceil(durationMs / PINCH_FRAME_MS)));
	const steps: PinchStep[] = [];
	let delivered = 0;
	for (let index = 1; index <= stepCount; index += 1) {
		const cumulative = index === stepCount ? totalDelta : totalDelta * lognormalProgress(index / stepCount);
		const delta = cumulative - delivered;
		delivered = cumulative;
		const phase: GesturePhase = index === 1 ? "begin" : index === stepCount ? "end" : "change";
		steps.push({ phase, magnification: delta });
	}
	return steps;
}

export function humanScrollTimings(stepCount: number, baseStepMs = 14): number[] {
	if (!Number.isFinite(stepCount) || stepCount <= 0) return [];
	const count = Math.floor(stepCount);
	const clampedBase = Math.max(1, baseStepMs);
	const delays: number[] = [];
	for (let i = 0; i < count; i += 1) {
		const ratio = count === 1 ? 0 : i / (count - 1);
		const decel = 0.75 + 0.65 * ratio * ratio;
		delays.push(Math.max(1, Math.round(clampedBase * decel)));
	}
	return delays;
}

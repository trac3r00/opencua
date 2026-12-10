import { type Point, type Rect, ToolFailure } from "@opencua/core";
import type { PixelSample } from "./deferred-settle.js";
import type { InputGate, InputMethod } from "./input-gate.js";

/** What the agent saw at the point it is about to act on: the reference every check compares the live screen with. */
export interface ToctouReference {
	readonly pid: number;
	readonly windowId: number;
	/** Screen coordinates of the input. */
	readonly point: Point;
	/** The grayscale patch centered on `point` at observation; without one the patch check is skipped. */
	readonly patch?: PixelSample;
	/** The accessibility element the input aims at; without one the element check is skipped. */
	readonly element?: RetainedElement;
}

export interface RetainedElement {
	readonly handle: string;
	readonly role: string;
	readonly bounds: Rect;
}

export interface WindowAtPoint {
	readonly pid: number;
	readonly windowId: number;
}

type Probe<T> = T | null | Promise<T | null>;

/** The live reads the checks take, each a few milliseconds: the screen, the window stack and the accessibility tree. */
export interface ToctouDeps {
	/** The grayscale patch of the given size centered on `point` as the display shows it now. */
	capturePatch(point: Point, size: { readonly width: number; readonly height: number }): Probe<PixelSample>;
	/** The frontmost window at `point` that takes clicks; click-through overlays (the agent's own cursor) are skipped. */
	windowAt(point: Point): Probe<WindowAtPoint>;
	resolveElement(handle: string): Probe<{ readonly role: string; readonly bounds: Rect }>;
	now?(): number;
}

export interface ToctouOptions {
	/** The structural similarity the patch must keep; a caret blink or hover tint stays above it. */
	readonly ssimThreshold?: number;
	readonly boundsTolerancePx?: number;
	/** The time the three checks are meant to take; a slower run is reported, not refused. */
	readonly budgetMs?: number;
}

export const TOCTOU_SSIM_THRESHOLD = 0.85;
export const TOCTOU_BOUNDS_TOLERANCE_PX = 4;
export const TOCTOU_BUDGET_MS = 50;

export type ToctouTrip =
	| { readonly check: "patch"; readonly reason: "changed"; readonly ssim: number }
	| { readonly check: "patch"; readonly reason: "unreadable" }
	| { readonly check: "z-order"; readonly reason: "occluded"; readonly front: WindowAtPoint }
	| { readonly check: "z-order"; readonly reason: "no-window" }
	| { readonly check: "ax-handle"; readonly reason: "gone" }
	| { readonly check: "ax-handle"; readonly reason: "role-changed"; readonly observed: string; readonly live: string }
	| { readonly check: "ax-handle"; readonly reason: "bounds-shifted"; readonly shiftPx: number };

export type ToctouCheck = ToctouTrip["check"];

export type ToctouDecision = {
	readonly checked: readonly ToctouCheck[];
	readonly elapsedMs: number;
	readonly overBudget: boolean;
} & ({ readonly verdict: "clear" } | { readonly verdict: "blocked"; readonly trips: readonly ToctouTrip[] });

/** Input that commits at a screen point: what a cover-up or a shifted layout can redirect. */
const POINT_METHODS: ReadonlySet<InputMethod> = new Set<InputMethod>([
	"click",
	"rightClick",
	"middleClick",
	"doubleClick",
	"drag",
	"scroll",
	"pressAtPosition",
]);

const SSIM_C1 = (0.01 * 255) ** 2;
const SSIM_C2 = (0.03 * 255) ** 2;

/** Single-scale SSIM of two equal-size grayscale patches over one window; patches of different sizes score 0. */
export function patchSsim(a: PixelSample, b: PixelSample): number {
	if (a.width !== b.width || a.height !== b.height) return 0;
	const count = a.width * a.height;
	if (count === 0) return 1;
	let sumA = 0;
	let sumB = 0;
	for (let index = 0; index < count; index += 1) {
		sumA += a.gray[index] ?? 0;
		sumB += b.gray[index] ?? 0;
	}
	const meanA = sumA / count;
	const meanB = sumB / count;
	let varianceA = 0;
	let varianceB = 0;
	let covariance = 0;
	for (let index = 0; index < count; index += 1) {
		const da = (a.gray[index] ?? 0) - meanA;
		const db = (b.gray[index] ?? 0) - meanB;
		varianceA += da * da;
		varianceB += db * db;
		covariance += da * db;
	}
	varianceA /= count;
	varianceB /= count;
	covariance /= count;
	return (
		((2 * meanA * meanB + SSIM_C1) * (2 * covariance + SSIM_C2)) /
		((meanA * meanA + meanB * meanB + SSIM_C1) * (varianceA + varianceB + SSIM_C2))
	);
}

async function patchTrip(
	reference: ToctouReference & { readonly patch: PixelSample },
	deps: ToctouDeps,
	threshold: number,
): Promise<ToctouTrip | undefined> {
	const live = await deps.capturePatch(reference.point, reference.patch);
	if (live === null) return { check: "patch", reason: "unreadable" };
	const ssim = patchSsim(reference.patch, live);
	return ssim < threshold ? { check: "patch", reason: "changed", ssim } : undefined;
}

async function zOrderTrip(reference: ToctouReference, deps: ToctouDeps): Promise<ToctouTrip | undefined> {
	const front = await deps.windowAt(reference.point);
	if (front === null) return { check: "z-order", reason: "no-window" };
	const covered = front.pid !== reference.pid || front.windowId !== reference.windowId;
	return covered ? { check: "z-order", reason: "occluded", front } : undefined;
}

async function elementTrip(
	element: RetainedElement,
	deps: ToctouDeps,
	tolerancePx: number,
): Promise<ToctouTrip | undefined> {
	const live = await deps.resolveElement(element.handle);
	if (live === null) return { check: "ax-handle", reason: "gone" };
	if (live.role !== element.role) {
		return { check: "ax-handle", reason: "role-changed", observed: element.role, live: live.role };
	}
	const shiftPx = Math.max(
		Math.abs(live.bounds.x - element.bounds.x),
		Math.abs(live.bounds.y - element.bounds.y),
		Math.abs(live.bounds.width - element.bounds.width),
		Math.abs(live.bounds.height - element.bounds.height),
	);
	return shiftPx > tolerancePx ? { check: "ax-handle", reason: "bounds-shifted", shiftPx } : undefined;
}

/**
 * Compare the live screen with `reference` right before dispatch: the patch under the point (local only, so an
 * animation elsewhere in the window never trips it), the window in front at the point, and the retained element. All
 * three run together and every one that trips is reported, so the agent learns everything that moved at once.
 */
export async function decideToctou(
	reference: ToctouReference,
	deps: ToctouDeps,
	options: ToctouOptions = {},
): Promise<ToctouDecision> {
	const now = deps.now ?? ((): number => performance.now());
	const started = now();
	const { patch, element } = reference;
	const checks: { readonly check: ToctouCheck; readonly run: Promise<ToctouTrip | undefined> }[] = [
		{ check: "z-order", run: zOrderTrip(reference, deps) },
	];
	if (patch !== undefined) {
		checks.push({
			check: "patch",
			run: patchTrip({ ...reference, patch }, deps, options.ssimThreshold ?? TOCTOU_SSIM_THRESHOLD),
		});
	}
	if (element !== undefined) {
		checks.push({
			check: "ax-handle",
			run: elementTrip(element, deps, options.boundsTolerancePx ?? TOCTOU_BOUNDS_TOLERANCE_PX),
		});
	}
	const trips = (await Promise.all(checks.map(({ run }) => run))).filter((trip) => trip !== undefined);
	const elapsedMs = now() - started;
	const timing = {
		checked: checks.map(({ check }) => check),
		elapsedMs,
		overBudget: elapsedMs > (options.budgetMs ?? TOCTOU_BUDGET_MS),
	};
	return trips.length === 0 ? { ...timing, verdict: "clear" } : { ...timing, verdict: "blocked", trips };
}

function describeTrip(trip: ToctouTrip): string {
	switch (trip.reason) {
		case "changed":
			return `the pixels under the point changed (SSIM ${trip.ssim.toFixed(3)})`;
		case "unreadable":
			return "the pixels under the point could not be read";
		case "occluded":
			return `window ${trip.front.windowId} of pid ${trip.front.pid} now covers the point`;
		case "no-window":
			return "no window is at the point any more";
		case "gone":
			return "the target element is gone";
		case "role-changed":
			return `the target element is now a ${trip.live}, not a ${trip.observed}`;
		case "bounds-shifted":
			return `the target element moved or resized by ${trip.shiftPx}px`;
		default:
			return trip satisfies never;
	}
}

export function toctouBlocked(
	reference: ToctouReference,
	decision: ToctouDecision & { readonly verdict: "blocked" },
): ToolFailure {
	return new ToolFailure(
		`the target changed between observation and dispatch: ${decision.trips.map(describeTrip).join("; ")}. Nothing was sent`,
		{
			code: "TOCTOU_BLOCKED",
			delivery: "not_sent",
			retry: "safe",
			hint: "Nothing was sent. Observe the window again and act on the fresh observation; if something covers the target, wait for it to go or ask the user.",
			evidence: {
				pid: reference.pid,
				window_id: reference.windowId,
				point: reference.point,
				tripped: decision.trips,
				elapsed_ms: Math.round(decision.elapsedMs),
			},
		},
	);
}

export interface ToctouGate extends InputGate {
	/** What the next point input to `reference.pid` must still match; replaces an earlier reference for that app. */
	arm(reference: ToctouReference): void;
}

/**
 * The pre-dispatch guard: a point input to an app with an armed reference is checked at send time, the last moment
 * before it goes out, and refused (TOCTOU_BLOCKED) when any check trips. A reference serves one dispatch, cleared or
 * refused; input to an app with none, and input that commits at no point, passes as it would without the gate.
 */
export function createToctouGate(deps: ToctouDeps, options: ToctouOptions = {}): ToctouGate {
	const armed = new Map<number, ToctouReference>();
	return {
		arm(reference) {
			armed.set(reference.pid, reference);
		},
		preflight: () => ({ ok: true }),
		async send(method, target, send) {
			if (target === undefined || !POINT_METHODS.has(method)) return await send();
			const reference = armed.get(target.pid);
			if (reference === undefined) return await send();
			armed.delete(target.pid);
			const decision = await decideToctou(reference, deps, options);
			if (decision.verdict === "blocked") throw toctouBlocked(reference, decision);
			return await send();
		},
	};
}

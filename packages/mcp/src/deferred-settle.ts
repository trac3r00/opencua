import { type AxEventWaiter, createAxEventWaiter, waitForAxQuiet } from "@opencua/core";

/**
 * How long a deferred outcome waits for the app's own accessibility change events before it is
 * reported: events inside the budget say the input landed, silence says only that nothing was
 * seen. The quiet window keeps a burst of notifications from being cut short.
 */
export const DEFERRED_SETTLE_QUIET_MS = 15;
export const DEFERRED_SETTLE_DEADLINE_MS = 100;

/** The pixel probe runs at 10 Hz: one grayscale sample per interval, compared with the one before it. */
export const PIXEL_PROBE_INTERVAL_MS = 100;
/** A pixel-watched settle needs a change and then a quiet interval, so it gets several intervals, not one. */
export const PIXEL_SETTLE_DEADLINE_MS = 500;
/** At most this fraction of pixels (0.04%) may change between two samples for the screen to count as quiescent. */
export const PIXEL_QUIESCENCE_THRESHOLD = 0.0004;
/** A change narrower or shorter than this many pixels is a blinking caret, not the app reacting. */
export const CARET_MAX_PX = 6;
/** A grayscale step this small is antialiasing or compression noise, not a changed pixel. */
const PIXEL_NOISE_DELTA = 8;

export interface DeferredOutcomeSettle {
	readonly events: number;
	readonly settleMs: number;
	/** What the pixel probe saw; present only when one was given. */
	readonly pixels?: PixelSettle;
}

/** One grayscale frame of a window, row-major, one byte per pixel: what the probe reads instead of a GPU capture. */
export interface PixelSample {
	readonly width: number;
	readonly height: number;
	readonly gray: Uint8Array;
}

export interface PixelSettle {
	readonly samples: number;
	/** Some interval changed more than the threshold, or brought accessibility events. */
	readonly changed: boolean;
	/** A change was followed by a quiet interval: the app reacted and is done drawing. */
	readonly settled: boolean;
	readonly lastChangedFraction: number;
}

export type AxWaiterFactory = (pid: number) => AxEventWaiter | null;

export interface DeferredSettleOptions {
	readonly waiterFactory?: AxWaiterFactory;
	readonly now?: () => number;
	readonly quietMs?: number;
	readonly deadlineMs?: number;
	/** Reads the target window's grayscale frame; null when it cannot be read, which ends the pixel watch. */
	readonly pixelProbe?: () => PixelSample | null;
	readonly quiescenceThreshold?: number;
	/** Blocks between pixel samples when no accessibility waiter paces them; a test passes a fake clock's advance. */
	readonly sleep?: (milliseconds: number) => void;
}

const NOTHING_SEEN: DeferredOutcomeSettle = { events: 0, settleMs: 0 };

/**
 * The stand-in for a result read on a deferred call: dispatch returned, so watch the app's own
 * accessibility notifications for a bounded window. Blocking, like the write-settle fence - it
 * runs on the caller's turn, never in parallel with another action on the same app. With a pixel
 * probe, the window's grayscale frames are watched too, at 10 Hz, so an app that draws without
 * accessibility events (a canvas, a game) still reports when it reacted and finished.
 */
export function settleDeferredOutcome(pid: number, options: DeferredSettleOptions = {}): DeferredOutcomeSettle {
	const now = options.now ?? ((): number => performance.now());
	const waiter = (options.waiterFactory ?? createAxEventWaiter)(pid);
	const probe = options.pixelProbe;
	if (waiter === null && probe === undefined) {
		return NOTHING_SEEN;
	}
	try {
		if (probe !== undefined) {
			return settleOnPixels(probe, waiter, { ...options, now });
		}
		return waiter === null ? NOTHING_SEEN : settleOnAxEvents(waiter, now, options);
	} catch {
		// no-excuse-ok: catch - the input already went out; a failed watch reports nothing seen, never an error.
		return NOTHING_SEEN;
	} finally {
		waiter?.release();
	}
}

function settleOnAxEvents(
	waiter: AxEventWaiter,
	now: () => number,
	options: DeferredSettleOptions,
): DeferredOutcomeSettle {
	const quietMs = options.quietMs ?? DEFERRED_SETTLE_QUIET_MS;
	const deadlineMs = options.deadlineMs ?? DEFERRED_SETTLE_DEADLINE_MS;
	const started = now();
	let events = 0;
	while (events === 0) {
		const remaining = deadlineMs - (now() - started);
		if (remaining <= 0) {
			break;
		}
		events += waiter.drain(Math.min(remaining, quietMs));
	}
	if (events > 0) {
		const budget = deadlineMs - (now() - started);
		events += waitForAxQuiet(waiter, { quietMs, deadlineMs: budget, now }).events;
	}
	return { events, settleMs: Math.round(now() - started) };
}

/**
 * Sample the frame once per interval until a change (pixels or accessibility events) is followed by an interval with
 * neither, or the deadline passes. An accessibility waiter paces the samples and counts events in the same wait.
 */
function settleOnPixels(
	probe: () => PixelSample | null,
	waiter: AxEventWaiter | null,
	options: DeferredSettleOptions & { readonly now: () => number },
): DeferredOutcomeSettle {
	const { now } = options;
	const threshold = options.quiescenceThreshold ?? PIXEL_QUIESCENCE_THRESHOLD;
	const deadlineMs = options.deadlineMs ?? PIXEL_SETTLE_DEADLINE_MS;
	const sleep = options.sleep ?? blockFor;
	const started = now();
	let previous = probe();
	if (previous === null) {
		return NOTHING_SEEN;
	}
	let events = 0;
	let samples = 1;
	let changed = false;
	let settled = false;
	let lastChangedFraction = 0;
	while (!settled) {
		const remaining = deadlineMs - (now() - started);
		if (remaining <= 0) break;
		const wait = Math.min(remaining, PIXEL_PROBE_INTERVAL_MS);
		let seen = 0;
		if (waiter === null) sleep(wait);
		else seen = waiter.drain(wait);
		events += seen;
		const current = probe();
		if (current === null) break;
		samples += 1;
		lastChangedFraction = changedPixelFraction(previous, current);
		previous = current;
		const active = seen > 0 || lastChangedFraction > threshold;
		settled = changed && !active;
		changed ||= active;
	}
	return {
		events,
		settleMs: Math.round(now() - started),
		pixels: { samples, changed, settled, lastChangedFraction },
	};
}

/**
 * The fraction of pixels that changed between two frames, ignoring noise-sized steps and a change whose bounding box
 * is narrower or shorter than a caret. Frames of different sizes changed entirely.
 */
export function changedPixelFraction(before: PixelSample, after: PixelSample, caretMaxPx = CARET_MAX_PX): number {
	if (before.width !== after.width || before.height !== after.height) return 1;
	const total = before.width * before.height;
	if (total === 0) return 0;
	let count = 0;
	let left = before.width;
	let right = -1;
	let top = before.height;
	let bottom = -1;
	for (let index = 0; index < total; index += 1) {
		if (Math.abs((before.gray[index] ?? 0) - (after.gray[index] ?? 0)) <= PIXEL_NOISE_DELTA) continue;
		count += 1;
		const x = index % before.width;
		const y = Math.floor(index / before.width);
		left = Math.min(left, x);
		right = Math.max(right, x);
		top = Math.min(top, y);
		bottom = Math.max(bottom, y);
	}
	if (count === 0) return 0;
	const caret = right - left + 1 < caretMaxPx || bottom - top + 1 < caretMaxPx;
	return caret ? 0 : count / total;
}

/** The default pause between samples with no waiter to pace them: this function blocks by contract. */
function blockFor(milliseconds: number): void {
	Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

export interface AxElementSnapshot {
	readonly role: string;
	readonly title?: string | undefined;
	readonly value?: string | undefined;
}

/** Wait until an element matching every given field exists, or until none does. */
export interface AxCondition {
	readonly until: "exists" | "gone";
	readonly role?: string;
	readonly titleContains?: string;
	readonly valueEquals?: string;
}

export interface AxConditionOutcome {
	readonly met: boolean;
	readonly elapsedMs: number;
	readonly reads: number;
	readonly match?: AxElementSnapshot;
}

export interface AxConditionOptions {
	readonly deadlineMs?: number;
	/** The longest wait between two reads when nothing signals a change. */
	readonly pollMs?: number;
	readonly now?: () => number;
	/** Resolves on the app's next accessibility change, or after `timeoutMs`; defaults to a timer. */
	readonly waitForChange?: (timeoutMs: number) => Promise<void>;
}

export const AX_CONDITION_DEADLINE_MS = 2000;
export const AX_CONDITION_POLL_MS = 50;

function matches(element: AxElementSnapshot, condition: AxCondition): boolean {
	return (
		(condition.role === undefined || element.role === condition.role) &&
		(condition.titleContains === undefined || (element.title ?? "").includes(condition.titleContains)) &&
		(condition.valueEquals === undefined || element.value === condition.valueEquals)
	);
}

/**
 * Read `probe` until `condition` holds or the deadline passes: the first read is immediate, and every later read
 * follows the app's next accessibility change (or the poll bound), so an injected change signal and clock make the
 * wait sleep-free.
 */
export async function waitForAxCondition(
	probe: () => readonly AxElementSnapshot[] | Promise<readonly AxElementSnapshot[]>,
	condition: AxCondition,
	options: AxConditionOptions = {},
): Promise<AxConditionOutcome> {
	const now = options.now ?? ((): number => performance.now());
	const deadlineMs = options.deadlineMs ?? AX_CONDITION_DEADLINE_MS;
	const pollMs = options.pollMs ?? AX_CONDITION_POLL_MS;
	const waitForChange = options.waitForChange ?? delay;
	const started = now();
	let reads = 0;
	while (true) {
		const match = (await probe()).find((element) => matches(element, condition));
		reads += 1;
		const elapsedMs = Math.round(now() - started);
		if (condition.until === "exists" && match !== undefined) return { met: true, elapsedMs, reads, match };
		if (condition.until === "gone" && match === undefined) return { met: true, elapsedMs, reads };
		const remaining = deadlineMs - (now() - started);
		if (remaining <= 0) return { met: false, elapsedMs, reads };
		await waitForChange(Math.min(remaining, pollMs));
	}
}

function delay(milliseconds: number): Promise<void> {
	return new Promise((resolve) => {
		setTimeout(resolve, milliseconds).unref();
	});
}

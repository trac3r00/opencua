import { Worker } from "node:worker_threads";
import {
	type FocusRestoreToken,
	frontProcessSerialNumber,
	processSerialNumbersMatch,
	restoreFrontProcessNoWindows,
} from "./macos-ffi/skylight.js";
import { keyboardBusy } from "./macos-focus-keyboard.js";
import { hidPhysicalInputProbe } from "./macos-physical-intent.js";
import { type PhysicalInputProbe, SWITCH_SLACK_MILLISECONDS, createDeliberateSwitchDetector } from "./person-switch.js";

/**
 * While the target holds the front the person's keystrokes land in it, so the watcher polls on a
 * short interval for the first stretch and keeps one late check for slow activations. Timers are
 * unref'd and polling stops after the window, so the cost is bounded.
 */
const FOCUS_POLL_INTERVAL_MILLISECONDS = 10;
const FOCUS_POLL_WINDOW_MILLISECONDS = 300;
const FOCUS_LATE_CHECK_MILLISECONDS = 800;
/** A click or a Command-Tab can start after the poll window ends, so the devices are sampled until the late check. */
const FOCUS_DEVICE_SAMPLE_INTERVAL_MILLISECONDS = 50;

interface WatchLease {
	readonly startedAt: number;
	readonly cancelled: Int32Array;
}

// A new front owner invalidates even jobs already posted to the worker. Watches on the same physical
// desktop for the same owner may cover parallel targets, but must all yield to an observed user switch.
const owners = new WeakMap<PhysicalInputProbe, { previous: Buffer; cancelled: Int32Array }>();

function leaseFor(previous: Buffer, probe: PhysicalInputProbe, startedAt: number): WatchLease {
	let owner = owners.get(probe);
	if (owner !== undefined && !processSerialNumbersMatch(owner.previous, previous)) {
		Atomics.store(owner.cancelled, 0, 1);
	}
	if (owner === undefined || Atomics.load(owner.cancelled, 0) !== 0) {
		owner = { previous, cancelled: new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT)) };
		owners.set(probe, owner);
	}
	return { startedAt, cancelled: owner.cancelled };
}

export interface FocusWatchOptions {
	/** Physical keyboard and mouse state; the HID system state unless a test supplies one. */
	readonly physicalInput?: PhysicalInputProbe;
	readonly nowMilliseconds?: () => number;
	readonly lease?: WatchLease;
}

/**
 * Send the person's app back as soon as the target takes the front. It never fights the person:
 * once the front is neither the target nor the app it started from (they switched apps), or the
 * target took the front with something showing the person at it (a mouse button or switch key down,
 * the pointer moving, or resting on the Dock or on a window of the target: see person-switch.ts), it
 * stops for good. This runs on this thread's timers; use {@link startFocusStealWatch} to keep it off
 * a busy event loop.
 */
export function watchForFocusSteal(guard: FocusRestoreToken, options: FocusWatchOptions = {}): void {
	const now = options.nowMilliseconds ?? Date.now;
	const probe = options.physicalInput ?? hidPhysicalInputProbe;
	const lease = options.lease ?? leaseFor(guard.previousPsn, probe, now());
	const elapsed = now() - lease.startedAt;
	if (elapsed < 0 || elapsed >= FOCUS_LATE_CHECK_MILLISECONDS || Atomics.load(lease.cancelled, 0) !== 0) return;
	const detector = createDeliberateSwitchDetector(probe, now);
	/** When the front was last seen held by the app the watch started from. */
	let elsewhereAt = lease.startedAt;
	const timers: NodeJS.Timeout[] = [];
	let stopped = false;
	const stop = (): void => {
		stopped = true;
		for (const timer of timers) {
			clearInterval(timer);
			clearTimeout(timer);
		}
	};
	const current = (): boolean => {
		const age = now() - lease.startedAt;
		// Allow ordinary timer jitter, not a fresh watch window after a stalled event loop.
		return (
			!stopped &&
			Atomics.load(lease.cancelled, 0) === 0 &&
			age >= 0 &&
			age <= FOCUS_LATE_CHECK_MILLISECONDS + FOCUS_DEVICE_SAMPLE_INTERVAL_MILLISECONDS
		);
	};
	const check = (): void => {
		const front = current() ? frontProcessSerialNumber() : null;
		if (front === null) {
			stop();
		} else if (processSerialNumbersMatch(front, guard.targetPsn)) {
			if (
				detector.signal(guard.targetPid, elsewhereAt - SWITCH_SLACK_MILLISECONDS) !== undefined ||
				(options.physicalInput === undefined && keyboardBusy())
			) {
				Atomics.store(lease.cancelled, 0, 1);
				stop();
				return;
			}
			// The pointer hit test can enumerate windows while the person switches or another watch starts.
			const latest = frontProcessSerialNumber();
			if (latest === null || !processSerialNumbersMatch(latest, guard.targetPsn) || !current()) {
				stop();
			} else {
				restoreFrontProcessNoWindows(guard);
			}
		} else if (!processSerialNumbersMatch(front, guard.previousPsn)) {
			stop();
		} else {
			elsewhereAt = now();
		}
	};
	const poller = setInterval(() => {
		detector.sample();
		check();
	}, FOCUS_POLL_INTERVAL_MILLISECONDS);
	const deviceSampler = setInterval(detector.sample, FOCUS_DEVICE_SAMPLE_INTERVAL_MILLISECONDS);
	timers.push(
		poller,
		deviceSampler,
		setTimeout(() => clearInterval(poller), Math.max(0, FOCUS_POLL_WINDOW_MILLISECONDS - elapsed)),
		setTimeout(() => {
			check();
			stop();
		}, FOCUS_LATE_CHECK_MILLISECONDS - elapsed),
	);
	for (const timer of timers) {
		timer.unref();
	}
}

export interface FocusWatchJob {
	readonly previousPsn: Uint8Array;
	readonly targetPsn: Uint8Array;
	readonly targetPid?: number;
	readonly lease: WatchLease;
}

/**
 * The process that handles input spends long stretches inside synchronous native calls (an
 * accessibility walk after the action, say), and a timer on that thread cannot fire until the loop
 * is free: measured, the target kept the front for the whole stretch. A worker thread has a loop of
 * its own, so the watch runs there; if the worker cannot start, the watch falls back to this thread.
 */
let worker: Worker | undefined;
let workerReady = false;
let workerFailed = false;

function startWorker(): Worker {
	const created = new Worker(new URL("./macos-focus-watch-worker.js", import.meta.url));
	created.unref();
	created.once("message", () => {
		workerReady = true;
	});
	const fail = (): void => {
		workerFailed = true;
		workerReady = false;
		worker = undefined;
	};
	created.once("error", fail);
	created.once("exit", fail);
	return created;
}

export function startFocusStealWatch(guard: FocusRestoreToken): void {
	const lease = leaseFor(guard.previousPsn, hidPhysicalInputProbe, Date.now());
	if (workerFailed) {
		watchForFocusSteal(guard, { lease });
		return;
	}
	worker ??= startWorker();
	if (!workerReady) {
		// This job belongs to the local watcher for its entire lifetime. Queuing it in the
		// worker too would create a second detector that could undo a deliberate app switch.
		watchForFocusSteal(guard, { lease });
		return;
	}
	const job: FocusWatchJob = {
		lease,
		previousPsn: guard.previousPsn,
		targetPsn: guard.targetPsn,
		...(guard.targetPid === undefined ? {} : { targetPid: guard.targetPid }),
	};
	worker.postMessage(job);
}

import type { AppState, GuardedComputerInterface } from "@opencua/core";
import type { Verification } from "./tool-result.js";

export interface VerificationRead {
	readonly state: AppState;
	readonly verification: Verification;
}

interface PollOptions {
	readonly computer: GuardedComputerInterface;
	readonly pid: number;
	readonly timeoutMs: number;
	readonly initial: (VerificationRead & { readonly startedAt: number }) | undefined;
	readonly window: () => Promise<{ readonly windowId?: number }>;
	readonly probe: boolean;
	readonly assertOpen: () => void;
	readonly check: (state: AppState, deadline: number | undefined) => Promise<Verification>;
	/** Asked of each new read, before its checks: true ends the wait at that read whatever they say. */
	readonly undecidable?: ((state: AppState) => boolean) | undefined;
}

const POLL_MS = 150;
const EVENT_TICK_MS = 20;

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Pump pending notifications without blocking other apps' lanes in the native run loop. */
export async function waitForVerificationChange(
	computer: GuardedComputerInterface,
	pid: number,
	deadline: number,
): Promise<void> {
	const until = Math.min(deadline, Date.now() + POLL_MS);
	if (until <= Date.now()) return;
	const fallback = () => {
		const remaining = until - Date.now();
		return remaining > 0 ? delay(remaining) : undefined;
	};
	try {
		const watch = computer.watchVerificationChanges?.(pid);
		if (!watch) return fallback();
		try {
			for (;;) {
				const remaining = until - Date.now();
				if (remaining <= 0) return;
				await delay(Math.min(EVENT_TICK_MS, remaining));
				if (Date.now() >= until || watch.drain(0) > 0) return;
			}
		} finally {
			watch.release();
		}
	} catch {
		return fallback();
	}
}

export async function pollVerification(options: PollOptions): Promise<VerificationRead> {
	const { initial, pid, timeoutMs, computer, assertOpen } = options;
	const deadline = (initial?.startedAt ?? Date.now()) + timeoutMs;
	let last: VerificationRead | undefined = initial;
	let undecidable = false;
	for (;;) {
		if (last) {
			if (last.verification.verified || undecidable || Date.now() >= deadline) return last;
			assertOpen();
			await waitForVerificationChange(computer, pid, deadline);
		}
		assertOpen();
		if (last && Date.now() >= deadline) return last;
		const window = await options.window();
		if (timeoutMs > 0 && Date.now() >= deadline) {
			if (last) return last;
			throw new Error("verification deadline expired before an initial observation");
		}
		const state = await computer.getAppState(pid, {
			requireWindow: true,
			includeScreenshot: false,
			allowOcrFallback: false,
			settleMs: 0,
			...window,
			...(options.probe ? { probe: true } : {}),
		});
		assertOpen();
		undecidable = options.undecidable?.(state) === true;
		last = { state, verification: await options.check(state, timeoutMs > 0 ? deadline : undefined) };
	}
}

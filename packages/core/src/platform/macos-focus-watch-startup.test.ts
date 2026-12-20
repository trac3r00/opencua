import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { vi } from "@opencua/test-support";

const mocks = vi.hoisted(() => {
	const workerHandlers = new Map<string, () => void>();
	const port = { on: vi.fn(), postMessage: vi.fn() };
	const worker = {
		once: vi.fn((event: string, handler: () => void) => {
			workerHandlers.set(event, handler);
			return worker;
		}),
		postMessage: vi.fn(),
		unref: vi.fn(),
	};
	const previousPsn = Buffer.alloc(8, 1);
	const targetPsn = Buffer.alloc(8, 2);
	const state: { front: Buffer } = { front: previousPsn };
	const intent = { deliberate: false, seconds: 10, key: -1 };
	return {
		frontProcessSerialNumber: vi.fn(() => state.front),
		intent,
		port,
		previousPsn,
		processSerialNumbersMatch: (left: Buffer, right: Buffer) => left.equals(right),
		restoreFrontProcessNoWindows: vi.fn(),
		state,
		targetPsn,
		worker,
		workerHandlers,
	};
});

vi.mock("node:worker_threads", () => ({ Worker: vi.fn(() => mocks.worker), parentPort: mocks.port }));
vi.mock("./macos-ffi/skylight.js", () => ({
	frontProcessSerialNumber: mocks.frontProcessSerialNumber,
	processSerialNumbersMatch: mocks.processSerialNumbersMatch,
	restoreFrontProcessNoWindows: mocks.restoreFrontProcessNoWindows,
}));
vi.mock("./macos-ffi/event-flags.js", () => ({ readHidKeyDown: (key: number) => key === mocks.intent.key }));
vi.mock("./macos-physical-intent.js", () => ({
	hidPhysicalInputProbe: {},
	secondsSinceKeyDown: () => mocks.intent.seconds,
	TYPING_PAUSE_SECONDS: 0.8,
}));
vi.mock("./person-switch.js", () => ({
	SWITCH_SLACK_MILLISECONDS: 300,
	createDeliberateSwitchDetector: () => ({
		signal: () => (mocks.intent.deliberate ? "mouse_button" : undefined),
		sample: vi.fn(),
	}),
}));

describe("#given a focus watch whose worker has not reported ready", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.resetModules();
		mocks.workerHandlers.clear();
		mocks.worker.once.mockClear();
		mocks.worker.postMessage.mockClear();
		mocks.port.on.mockClear();
		mocks.frontProcessSerialNumber.mockClear();
		mocks.restoreFrontProcessNoWindows.mockClear();
		mocks.state.front = mocks.previousPsn;
		mocks.intent.deliberate = false;
		mocks.intent.seconds = 10;
		mocks.intent.key = -1;
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it.each(["held", "recent", "unknown"])("never restores over a keyboard signal: %s", async (kind) => {
		const { startFocusStealWatch } = await import("./macos-focus-watch.js");
		startFocusStealWatch({ previousPsn: mocks.previousPsn, targetPsn: mocks.targetPsn });
		mocks.state.front = mocks.targetPsn;
		if (kind === "held") mocks.intent.key = 11;
		if (kind === "recent") mocks.intent.seconds = 0.1;
		if (kind === "unknown") mocks.intent.seconds = Number.POSITIVE_INFINITY;
		await vi.advanceTimersByTimeAsync(10);
		mocks.intent.key = -1;
		mocks.intent.seconds = 10;
		await vi.runAllTimersAsync();
		expect(mocks.restoreFrontProcessNoWindows).not.toHaveBeenCalled();
	});

	it("invalidates the startup watch when the worker takes a job with a new front owner", async () => {
		const { startFocusStealWatch } = await import("./macos-focus-watch.js");
		startFocusStealWatch({ previousPsn: mocks.previousPsn, targetPsn: mocks.targetPsn });
		mocks.workerHandlers.get("message")?.();
		startFocusStealWatch({ previousPsn: Buffer.alloc(8, 3), targetPsn: mocks.targetPsn });
		mocks.state.front = mocks.targetPsn;
		await vi.advanceTimersByTimeAsync(10);
		expect(mocks.worker.postMessage).toHaveBeenCalledTimes(1);
		expect(mocks.restoreFrontProcessNoWindows).not.toHaveBeenCalled();
	});

	it("rejects superseded and expired jobs even if worker delivery was delayed", async () => {
		const { startFocusStealWatch } = await import("./macos-focus-watch.js");
		await import("./macos-focus-watch-worker.js");
		const receive = mocks.port.on.mock.calls[0]?.[1];
		const guard = { previousPsn: mocks.previousPsn, targetPsn: mocks.targetPsn };
		startFocusStealWatch(guard);
		mocks.workerHandlers.get("message")?.();
		await vi.runAllTimersAsync();
		startFocusStealWatch(guard);
		startFocusStealWatch({ ...guard, previousPsn: Buffer.alloc(8, 3) });
		mocks.state.front = mocks.targetPsn;
		receive(structuredClone(mocks.worker.postMessage.mock.calls[0]?.[0]));
		await vi.advanceTimersByTimeAsync(900);
		receive(structuredClone(mocks.worker.postMessage.mock.calls[1]?.[0]));
		await vi.advanceTimersByTimeAsync(10);
		expect(mocks.restoreFrontProcessNoWindows).not.toHaveBeenCalled();
	});

	it("a current worker job can restore; a user veto also reaches its overlapping local watch", async () => {
		const { startFocusStealWatch } = await import("./macos-focus-watch.js");
		await import("./macos-focus-watch-worker.js");
		const receive = mocks.port.on.mock.calls[0]?.[1];
		const guard = { previousPsn: mocks.previousPsn, targetPsn: mocks.targetPsn };
		startFocusStealWatch(guard);
		mocks.workerHandlers.get("message")?.();
		await vi.advanceTimersByTimeAsync(5);
		startFocusStealWatch(guard);
		receive(structuredClone(mocks.worker.postMessage.mock.calls[0]?.[0]));
		await vi.advanceTimersByTimeAsync(5);
		mocks.state.front = mocks.targetPsn;
		await vi.advanceTimersByTimeAsync(5);
		expect(mocks.restoreFrontProcessNoWindows).toHaveBeenCalledTimes(1);
		mocks.intent.key = 0;
		await vi.advanceTimersByTimeAsync(5);
		mocks.intent.key = -1;
		await vi.runAllTimersAsync();
		expect(mocks.restoreFrontProcessNoWindows).toHaveBeenCalledTimes(1);
	});

	it("#when the target takes focus before worker readiness #then local protection restores the previous app", async () => {
		const { startFocusStealWatch } = await import("./macos-focus-watch.js");
		startFocusStealWatch({ previousPsn: mocks.previousPsn, targetPsn: mocks.targetPsn });

		mocks.state.front = mocks.targetPsn;
		await vi.advanceTimersByTimeAsync(10);

		expect(mocks.restoreFrontProcessNoWindows).toHaveBeenCalledWith({
			previousPsn: mocks.previousPsn,
			targetPsn: mocks.targetPsn,
		});
	});

	it("#when a third app becomes frontmost before readiness #then local protection leaves it alone", async () => {
		const { startFocusStealWatch } = await import("./macos-focus-watch.js");
		startFocusStealWatch({ previousPsn: mocks.previousPsn, targetPsn: mocks.targetPsn });

		mocks.state.front = Buffer.alloc(8, 3);
		await vi.advanceTimersByTimeAsync(10);

		expect(mocks.restoreFrontProcessNoWindows).not.toHaveBeenCalled();
	});

	it("#when the person deliberately switches to the target #then local protection leaves it in front", async () => {
		const { startFocusStealWatch } = await import("./macos-focus-watch.js");
		startFocusStealWatch({ previousPsn: mocks.previousPsn, targetPsn: mocks.targetPsn });

		mocks.intent.deliberate = true;
		mocks.state.front = mocks.targetPsn;
		await vi.advanceTimersByTimeAsync(10);

		expect(mocks.restoreFrontProcessNoWindows).not.toHaveBeenCalled();
	});

	it("#when the worker fails before readiness #then local protection remains active", async () => {
		const { startFocusStealWatch } = await import("./macos-focus-watch.js");
		startFocusStealWatch({ previousPsn: mocks.previousPsn, targetPsn: mocks.targetPsn });
		mocks.workerHandlers.get("error")?.();

		mocks.state.front = mocks.targetPsn;
		await vi.advanceTimersByTimeAsync(10);

		expect(mocks.restoreFrontProcessNoWindows).toHaveBeenCalledWith({
			previousPsn: mocks.previousPsn,
			targetPsn: mocks.targetPsn,
		});
	});

	it("#when startup protection sees a deliberate switch before readiness #then no queued worker can undo it", async () => {
		const { startFocusStealWatch } = await import("./macos-focus-watch.js");
		startFocusStealWatch({ previousPsn: mocks.previousPsn, targetPsn: mocks.targetPsn });
		mocks.intent.deliberate = true;
		mocks.state.front = mocks.targetPsn;
		await vi.advanceTimersByTimeAsync(10);

		mocks.workerHandlers.get("message")?.();
		await vi.runAllTimersAsync();

		expect(mocks.worker.postMessage).not.toHaveBeenCalled();
		expect(mocks.restoreFrontProcessNoWindows).not.toHaveBeenCalled();
	});

	it("#when a ready worker fails after the startup watch expires #then the next job installs local protection", async () => {
		const { startFocusStealWatch } = await import("./macos-focus-watch.js");
		const guard = { previousPsn: mocks.previousPsn, targetPsn: mocks.targetPsn };
		startFocusStealWatch(guard);
		mocks.workerHandlers.get("message")?.();
		await vi.runAllTimersAsync();
		mocks.frontProcessSerialNumber.mockClear();
		mocks.worker.postMessage.mockClear();

		mocks.workerHandlers.get("error")?.();
		startFocusStealWatch(guard);
		mocks.state.front = mocks.targetPsn;
		await vi.advanceTimersByTimeAsync(10);

		expect(mocks.restoreFrontProcessNoWindows).toHaveBeenCalledWith(guard);
		expect(mocks.worker.postMessage).not.toHaveBeenCalled();
	});
});

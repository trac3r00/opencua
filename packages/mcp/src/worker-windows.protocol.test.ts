import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type InputObservation, hasCursorLanes } from "@opencua/core";
import { CursorKeyedObservations } from "../../core/src/platform/cursor-observations.js";
import { registerOwnedSurface, setSurfaceBinaryForTesting } from "../../core/src/platform/owned-surfaces.js";
import { GuardedSession } from "./guarded-session.js";
import { Deferred, FakeGuardedComputer } from "./protocol-test-harness.js";
import { workerManagementRequestSchema } from "./tool-schemas.js";
import { WorkerCoordinator } from "./worker-coordinator.js";

/**
 * An app with several windows: a read names its window, and observations and element ids are kept per cursor as the
 * native driver keeps them (an element id resolves in the tree its cursor read last).
 */
class WindowedComputer extends FakeGuardedComputer {
	private readonly windowObservations = new CursorKeyedObservations<InputObservation>(hasCursorLanes);
	private readonly elementWalks = new CursorKeyedObservations<number>(hasCursorLanes);
	/** Each element-id write, with the window whose tree its id resolved in. */
	readonly elementWrites: { readonly value: string; readonly windowId: number | undefined }[] = [];
	private reads = 0;

	override async getAppState(...args: Parameters<FakeGuardedComputer["getAppState"]>) {
		const options = args[1];
		const state = await super.getAppState(...args);
		if (options?.includeAccessibilityTree !== false && options?.probe !== true) {
			this.reads += 1;
			this.elementWalks.set(state.pid, options?.windowId ?? this.windowId);
			this.windowObservations.set(state.pid, {
				generation: this.reads,
				pid: state.pid,
				bundleId: state.bundleId,
				windowId: options?.windowId ?? this.windowId,
				windowBounds: { ...this.windowBounds },
				screenshotViewport: { width: 500, height: 400, bounds: { ...this.windowBounds } },
				// A diff-only read omits the tree from the state; the ids it observed are the base fake's.
				observedElementIds: super.getInputObservation(state.pid)?.observedElementIds ?? new Set(),
			});
		}
		return state;
	}

	override getInputObservation(targetPid: number): InputObservation | undefined {
		return this.windowObservations.get(targetPid);
	}

	override async setValue(pid: number, id: number, value: string): Promise<void> {
		this.elementWrites.push({ value, windowId: this.elementWalks.get(pid) });
		await super.setValue(pid, id, value);
	}
}

function windowed(): { readonly computer: WindowedComputer; readonly coordinator: WorkerCoordinator } {
	const computer = new WindowedComputer();
	computer.delivery = "background";
	return { computer, coordinator: new WorkerCoordinator(new GuardedSession(computer), computer) };
}

function tokenOf(worker: { readonly observation_token?: string | undefined } | undefined): string {
	if (worker?.observation_token === undefined) throw new Error("the worker needs an observation token");
	return worker.observation_token;
}

describe("#given one window of an app #when a second worker asks for it #then it is refused", () => {
	it("#given two workers on the same window in one batch #when assigned #then the batch is refused and nothing is held", async () => {
		const { coordinator } = windowed();
		try {
			await expect(
				coordinator.assign([
					{ worker_id: "one", task: "read", app: "Finder", window_id: 71 },
					{ worker_id: "two", task: "write", app: "Finder", window_id: 71 },
				]),
			).rejects.toThrow(/window 71 of app "Finder" is already owned by worker "one"/);
			expect(coordinator.status()).toEqual([]);
		} finally {
			await coordinator.close();
		}
	});

	it("#given a worker on a window #when another worker asks for that window later #then it is refused as a conflict", async () => {
		const { coordinator } = windowed();
		try {
			await coordinator.assign([{ worker_id: "one", task: "read", app: "Finder", window_id: 71 }]);
			const refused = coordinator.assign([{ worker_id: "two", task: "write", app: "Finder", window_id: 71 }]);
			await expect(refused).rejects.toMatchObject({ code: "WORKER_CONFLICT" });
			await expect(refused).rejects.toThrow(/window 71 of app "Finder" is already owned by worker "one"/);
		} finally {
			await coordinator.close();
		}
	});
});

describe("#given an assignment without a window #when another worker asks for the same app #then the whole app stays one worker's", () => {
	it.each([
		["the whole app first", { window_id: undefined }, { window_id: 72 }],
		["a window first", { window_id: 72 }, { window_id: undefined }],
		["both whole-app", { window_id: undefined }, { window_id: undefined }],
	])("#given %s #when the second is assigned #then it is refused", async (_, first, second) => {
		const { coordinator } = windowed();
		try {
			await coordinator.assign([{ worker_id: "one", task: "read", app: "Finder", ...first }]);
			await expect(
				coordinator.assign([{ worker_id: "two", task: "write", app: "Finder", ...second }]),
			).rejects.toThrow(/already owned by worker "one"/);
		} finally {
			await coordinator.close();
		}
	});
});

describe("#given two windows of one app #when a worker is assigned to each #then each observes and acts only in its own window", () => {
	it("#given windows 71 and 72 #when both workers observe and run #then reads, tokens and input stay on each worker's window", async () => {
		const { computer, coordinator } = windowed();
		try {
			const assigned = await coordinator.assign([
				{ worker_id: "left", task: "fill the left window", app: "Finder", window_id: 71 },
				{ worker_id: "right", task: "fill the right window", app: "Finder", window_id: 72 },
			]);
			expect(assigned.map(({ worker_id, window_id }) => ({ worker_id, window_id }))).toEqual([
				{ worker_id: "left", window_id: 71 },
				{ worker_id: "right", window_id: 72 },
			]);
			expect(computer.stateOptions.map((options) => options?.windowId).sort()).toEqual([71, 72]);
			const rightToken = tokenOf(assigned[1]);

			const left = await coordinator.run("left", tokenOf(assigned[0]), [{ type: "click", x: 10, y: 10 }], undefined);
			const right = await coordinator.run("right", rightToken, [{ type: "click", x: 20, y: 20 }], undefined);
			expect(right.result.isError).not.toBe(true);
			await coordinator.run("left", tokenOf(left), [{ type: "click", x: 30, y: 30 }], undefined);

			expect(computer.targetedInputs.map(({ pid, windowId }) => ({ pid, windowId }))).toEqual([
				{ pid: 1234, windowId: 71 },
				{ pid: 1234, windowId: 72 },
				{ pid: 1234, windowId: 71 },
			]);
			expect(coordinator.status().map(({ worker_id, window_id }) => ({ worker_id, window_id }))).toEqual([
				{ worker_id: "left", window_id: 71 },
				{ worker_id: "right", window_id: 72 },
			]);

			computer.stateOptions.length = 0;
			await coordinator.observe("right");
			expect(computer.stateOptions.map((options) => options?.windowId)).toEqual([72]);
		} finally {
			await coordinator.close();
		}
	});

	it("#given both workers observed in turn #when each sets a field by element_index #then each write resolves in its own window", async () => {
		const { computer, coordinator } = windowed();
		try {
			const [left, right] = await coordinator.assign([
				{ worker_id: "left", task: "fill the left window", app: "Finder", window_id: 71 },
				{ worker_id: "right", task: "fill the right window", app: "Finder", window_id: 72 },
			]);

			const leftRun = await coordinator.run(
				"left",
				tokenOf(left),
				[{ type: "set_value", element_index: "20", value: "left" }],
				undefined,
			);
			const rightRun = await coordinator.run(
				"right",
				tokenOf(right),
				[{ type: "set_value", element_index: "20", value: "right" }],
				undefined,
			);
			const again = await coordinator.run(
				"left",
				tokenOf(leftRun),
				[{ type: "set_value", element_index: "20", value: "left again" }],
				undefined,
			);
			expect(again.result.isError).not.toBe(true);

			expect(rightRun.result.isError).not.toBe(true);
			expect(computer.elementWrites).toEqual([
				{ value: "left", windowId: 71 },
				{ value: "right", windowId: 72 },
				{ value: "left again", windowId: 71 },
			]);
		} finally {
			await coordinator.close();
		}
	});

	it("#given a released window worker #when that window is assigned again #then it is free", async () => {
		const { coordinator } = windowed();
		try {
			await coordinator.assign([{ worker_id: "one", task: "read", app: "Finder", window_id: 71 }]);
			coordinator.release("one");
			const [again] = await coordinator.assign([{ worker_id: "two", task: "read", app: "Finder", window_id: 71 }]);
			expect(again?.window_id).toBe(71);
		} finally {
			await coordinator.close();
		}
	});
});

describe("#given two window workers of one app #when both type at once #then their keystrokes never interleave", () => {
	it("#given the left worker is mid-keystroke #when the right worker types #then the right keystroke starts only after the left one ends", async () => {
		const { computer, coordinator } = windowed();
		try {
			const [left, right] = await coordinator.assign([
				{ worker_id: "left", task: "type left", app: "Finder", window_id: 71 },
				{ worker_id: "right", task: "type right", app: "Finder", window_id: 72 },
			]);
			const events: string[] = [];
			const leftTyping = new Deferred<void>();
			const rightPreflight = new Deferred<void>();
			computer.inputGate = async (effect) => {
				const text = effect.kind === "type" ? effect.text : effect.kind;
				events.push(`start ${text}`);
				if (text === "left") {
					leftTyping.resolve(undefined);
					// The right worker has passed its own checks; one macrotask lets its keystroke go out if nothing holds it.
					await rightPreflight.promise;
					await new Promise<void>((resolve) => setImmediate(resolve));
				}
				events.push(`end ${text}`);
			};

			const leftRun = coordinator.run("left", tokenOf(left), [{ type: "type_text", text: "left" }], undefined);
			await leftTyping.promise;
			computer.preflightEntered = rightPreflight;
			const rightRun = coordinator.run("right", tokenOf(right), [{ type: "type_text", text: "right" }], undefined);
			const results = await Promise.all([leftRun, rightRun]);

			expect(results.map(({ result }) => result.isError === true)).toEqual([false, false]);
			expect(events).toEqual(["start left", "end left", "start right", "end right"]);
		} finally {
			await coordinator.close();
		}
	});
});

describe("#given two window workers of one app #when one clicks while the other types #then the click waits for the typing to end", () => {
	it("#given the left worker is mid-keystroke #when the right worker clicks #then the click starts only after the keystroke ends", async () => {
		const { computer, coordinator } = windowed();
		try {
			const [left, right] = await coordinator.assign([
				{ worker_id: "left", task: "type left", app: "Finder", window_id: 71 },
				{ worker_id: "right", task: "click right", app: "Finder", window_id: 72 },
			]);
			const events: string[] = [];
			const leftTyping = new Deferred<void>();
			const rightPreflight = new Deferred<void>();
			computer.inputGate = async (effect) => {
				const text = effect.kind === "type" ? effect.text : effect.kind;
				events.push(`start ${text}`);
				if (text === "left") {
					leftTyping.resolve(undefined);
					// The right worker has passed its own checks; one macrotask lets its click go out if nothing holds it.
					await rightPreflight.promise;
					await new Promise<void>((resolve) => setImmediate(resolve));
				}
				events.push(`end ${text}`);
			};

			const leftRun = coordinator.run("left", tokenOf(left), [{ type: "type_text", text: "left" }], undefined);
			await leftTyping.promise;
			computer.preflightEntered = rightPreflight;
			const rightRun = coordinator.run("right", tokenOf(right), [{ type: "click", x: 20, y: 20 }], undefined);
			const results = await Promise.all([leftRun, rightRun]);

			expect(results.map(({ result }) => result.isError === true)).toEqual([false, false]);
			expect(events).toEqual(["start left", "end left", "start click", "end click"]);
			expect(computer.targetedInputs.map(({ effect, windowId }) => ({ kind: effect.kind, windowId }))).toEqual([
				{ kind: "type", windowId: 71 },
				{ kind: "click", windowId: 72 },
			]);
		} finally {
			await coordinator.close();
		}
	});
});

describe("#given an opencua-owned surface #when two workers ask for its one window #then the second is refused", () => {
	let stateDir: string;
	let previousStateDir: string | undefined;

	beforeEach(() => {
		stateDir = realpathSync(mkdtempSync(join(tmpdir(), "opencua-window-workers-")));
		previousStateDir = process.env["OPENCUA_STATE_DIR"];
		process.env["OPENCUA_STATE_DIR"] = stateDir;
		setSurfaceBinaryForTesting(process.execPath);
		registerOwnedSurface({ pid: process.pid, title: "canvas", url: "http://127.0.0.1/" });
	});

	afterEach(() => {
		setSurfaceBinaryForTesting(undefined);
		if (previousStateDir === undefined) Reflect.deleteProperty(process.env, "OPENCUA_STATE_DIR");
		else process.env["OPENCUA_STATE_DIR"] = previousStateDir;
		rmSync(stateDir, { recursive: true, force: true });
	});

	it("#given two whole-window workers on the surface #when assigned #then the second is refused", async () => {
		class SurfaceComputer extends WindowedComputer {
			override async listApps() {
				return (await super.listApps()).map((app) => (app.name === "Finder" ? { ...app, pid: process.pid } : app));
			}
		}
		const computer = new SurfaceComputer();
		const coordinator = new WorkerCoordinator(new GuardedSession(computer), computer);
		try {
			await expect(
				coordinator.assign([
					{ worker_id: "painter-1", task: "left half", app: "Finder" },
					{ worker_id: "painter-2", task: "right half", app: "Finder" },
				]),
			).rejects.toThrow(/already owned by worker "painter-1"/);
		} finally {
			await coordinator.close();
		}
	});
});

describe("#given the manage_workers schema #when an assignment is parsed #then window_id is a window id and region is gone", () => {
	const assign = (fields: Record<string, unknown>) =>
		workerManagementRequestSchema.safeParse({
			op: "assign",
			assignments: [{ worker_id: "one", task: "read", app: "Finder", ...fields }],
		}).success;

	it.each([
		["a WindowServer window id", { window_id: 71 }, true],
		["no window", {}, true],
		["window id 0", { window_id: 0 }, false],
		["a fractional window id", { window_id: 1.5 }, false],
		["a region", { region: { x: 0, y: 0, width: 10, height: 10 } }, false],
	])("#given %s #when parsed #then accepted is %p", (_, fields, accepted) => {
		expect(assign(fields)).toBe(accepted);
	});
});

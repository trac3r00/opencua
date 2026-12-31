import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type InputObservation, hasCursorLanes } from "@opencua/core";
import { CursorKeyedObservations } from "../../core/src/platform/cursor-observations.js";
import { registerOwnedSurface, setSurfaceBinaryForTesting } from "../../core/src/platform/owned-surfaces.js";
import { GuardedSession } from "./guarded-session.js";
import { createHarness, jsonPayload, jsonText } from "./protocol-client-harness.js";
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
	/** Simulate a driver falling back to the key window even though the read named a different one. */
	readonly redirects = new Map<number, number>();
	/** Each element-id write, with the window whose tree its id resolved in. */
	readonly elementWrites: { readonly value: string; readonly windowId: number | undefined }[] = [];
	private reads = 0;

	override async getAppState(...args: Parameters<FakeGuardedComputer["getAppState"]>) {
		const options = args[1];
		const state = await super.getAppState(...args);
		if (options?.includeAccessibilityTree !== false && options?.probe !== true) {
			this.reads += 1;
			const requested = options?.windowId ?? this.windowId;
			const windowId = this.redirects.get(requested) ?? requested;
			this.elementWalks.set(state.pid, windowId);
			this.windowObservations.set(state.pid, {
				generation: this.reads,
				pid: state.pid,
				bundleId: state.bundleId,
				windowId,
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

it("checks a cold window owner's exact identity before falling back to the app list", async () => {
	const computer = new WindowedComputer();
	computer.delivery = "background";
	const apps = await computer.listApps();
	let listings = 0;
	computer.listApps = async () => {
		listings++;
		return apps;
	};
	const session = new GuardedSession(
		Object.assign(computer, {
			appWithPid: async (pid: number) => apps.find((app) => app.pid === pid),
			screenStack: () => ({
				frontPid: 5678,
				windows: [
					{
						id: 71,
						layer: 0,
						ownerPid: 1234,
						appPid: 1234,
						ownerName: "Finder",
						title: "",
						bounds: computer.windowBounds,
					},
				],
			}),
		}),
	);
	try {
		await session.observe({ app: "Finder", windowId: 71, diffOnly: false });
		expect(listings).toBe(0);
		await session.observe({ app: "Other", windowId: 71, diffOnly: false });
		expect(listings).toBe(1);
		expect(computer.getInputObservation(5678)?.pid).toBe(5678);
	} finally {
		await session.close();
	}
});

it("keeps each window's observed ids through parallel script reads and writes", async () => {
	const computer = new WindowedComputer();
	computer.delivery = "background";
	const harness = await createHarness(computer);
	try {
		const result = await harness.client.callTool({
			name: "run_script",
			arguments: {
				code: `
					const docs = [71, 72].map(window => apple.app("Finder", { window }));
					await Promise.all(docs.map(doc => doc.observe()));
					await Promise.all(docs.map((doc, i) => doc.setValue(20, "doc-" + i)));
				`,
			},
		});
		expect(result.isError).not.toBe(true);
		expect(computer.elementWrites).toEqual([
			{ value: "doc-0", windowId: 71 },
			{ value: "doc-1", windowId: 72 },
		]);
		expect(hasCursorLanes(1234)).toBe(false);
	} finally {
		await harness.close();
	}
});

it("sends input to a second window while the first one's outcome is still being read", async () => {
	const secondWritten = new Deferred<void>();
	const computer = new (class extends WindowedComputer {
		override async getAppState(...args: Parameters<FakeGuardedComputer["getAppState"]>) {
			if (this.elementWrites.length > 0 && args[1]?.windowId === 71) await secondWritten.promise;
			return super.getAppState(...args);
		}
		override async setValue(pid: number, id: number, value: string): Promise<void> {
			await super.setValue(pid, id, value);
			if (value === "second") secondWritten.resolve();
		}
	})();
	computer.delivery = "background";
	const harness = await createHarness(computer);
	try {
		const result = await harness.client.callTool({
			name: "run_script",
			arguments: {
				timeout_ms: 3_000,
				code: `
					const [first, second] = [71, 72].map(window => apple.app("Finder", { window }));
					await Promise.all([first.observe(), second.observe()]);
					await Promise.all([first.setValue(20, "first"), second.setValue(20, "second")]);
				`,
			},
		});
		expect(jsonPayload(result)).toMatchObject({ ok: true });
	} finally {
		await harness.close();
	}
});

it("keeps another window's input out of a batch until its last step", async () => {
	const computer = new (class extends WindowedComputer {
		override async setValue(pid: number, id: number, value: string): Promise<void> {
			await super.setValue(pid, id, value);
			await new Promise((resolve) => setTimeout(resolve, 5));
		}
	})();
	computer.delivery = "background";
	const harness = await createHarness(computer);
	try {
		const result = await harness.client.callTool({
			name: "run_script",
			arguments: {
				code: `
					const [first, second] = [71, 72].map(window => apple.app("Finder", { window }));
					await Promise.all([first.observe(), second.observe()]);
					const write = value => ({ type: "set_value", element_index: "20", value });
					await Promise.all([first.batch([write("one"), write("two"), write("three")]), second.setValue(20, "other")]);
				`,
			},
		});
		expect(jsonPayload(result)).toMatchObject({ ok: true });
		const batch = computer.elementWrites.map(({ value }) => value).filter((value) => value !== "other");
		expect(batch).toEqual(["one", "two", "three"]);
		expect([0, 3]).toContain(computer.elementWrites.findIndex(({ value }) => value === "other"));
	} finally {
		await harness.close();
	}
});

it("lets another window's input out while a batch that only waits is waiting for what it changes", async () => {
	const computer = new (class extends WindowedComputer {
		override async setValue(pid: number, id: number, value: string): Promise<void> {
			await super.setValue(pid, id, value);
			this.elementLabelOverrides.set(9, "Ready");
		}
	})();
	computer.delivery = "background";
	const harness = await createHarness(computer);
	try {
		const result = await harness.client.callTool({
			name: "run_script",
			arguments: {
				code: `
					const [first, second] = [71, 72].map(window => apple.app("Finder", { window }));
					await Promise.all([first.observe(), second.observe()]);
					const ready = { type: "wait_for", target: { label: "Ready" }, timeout_ms: 2000 };
					await Promise.all([first.batch([ready, ready]), second.setValue(20, "go")]);
				`,
			},
		});
		expect(jsonPayload(result)).toMatchObject({ ok: true });
		expect(computer.elementWrites).toEqual([{ value: "go", windowId: 72 }]);
	} finally {
		await harness.close();
	}
});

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
	const pair = [
		{ worker_id: "left", task: "edit left", app: "Finder", window_id: 71 },
		{ worker_id: "right", task: "edit right", app: "Finder", window_id: 72 },
	];

	it("rejects manage_workers when the shown window disagrees with the input window", async () => {
		const computer = new WindowedComputer();
		computer.delivery = "background";
		computer.stateExtras = { windowId: 71 };
		const harness = await createHarness(computer);
		try {
			const result = await harness.client.callTool({
				name: "manage_workers",
				arguments: { op: "assign", assignments: pair },
			});
			expect(result.isError).toBe(true);
			expect(jsonText(result)).toContain("input window 72 and state window 71");
			const status = await harness.client.callTool({ name: "manage_workers", arguments: { op: "status" } });
			expect(JSON.parse(jsonText(status))).toEqual([]);
		} finally {
			await harness.close();
		}
	});

	it("allows a guarded refresh to follow the assigned document's own dialog", async () => {
		const { computer, coordinator } = windowed();
		const dialog = { windowId: 80, title: "Open", role: "AXDialog" };
		try {
			computer.stateExtras = { windowId: 71, focusedDialog: { ...dialog, ownerWindowId: 71 } };
			await coordinator.assign(pair.slice(0, 1));
			computer.stateExtras = { windowId: 80, focusedDialog: dialog };
			const refreshed = await coordinator.observe("left");
			expect(jsonPayload(refreshed.result)["followed_window"]).toMatchObject({ window_id: 80 });
			const run = await coordinator.run("left", tokenOf(refreshed), [{ type: "click", x: 10, y: 10 }], undefined);
			expect(run.result.isError).not.toBe(true);
			expect(computer.targetedInputs.map(({ windowId }) => windowId)).toEqual([80]);
		} finally {
			await coordinator.close();
		}
	});

	it("rolls back both assignments when distinct requests resolve to the same input window", async () => {
		const { computer, coordinator } = windowed();
		try {
			computer.redirects.set(72, 71);
			await expect(coordinator.assign(pair)).rejects.toMatchObject({
				code: "WORKER_CONFLICT",
				delivery: "not_sent",
			});
			expect(coordinator.status()).toEqual([]);
			expect(hasCursorLanes(1234)).toBe(false);
			computer.redirects.clear();
			expect(await coordinator.assign(pair)).toHaveLength(2);
		} finally {
			await coordinator.close();
		}
	});

	it("refuses a redirected refresh without invalidating the sibling's concurrent observation", async () => {
		const { computer, coordinator } = windowed();
		try {
			await coordinator.assign(pair);
			computer.redirects.set(71, 72);
			const [left, right] = await Promise.allSettled([coordinator.observe("left"), coordinator.observe("right")]);
			expect(left).toMatchObject({ status: "rejected", reason: { code: "WORKER_CONFLICT", delivery: "not_sent" } });
			expect(coordinator.status()[0]?.observation_token).toBeUndefined();
			if (right.status === "rejected") throw right.reason;
			const click = [{ type: "click", x: 20, y: 20 }] as const;
			const run = await coordinator.run("right", tokenOf(right.value), click, undefined);
			expect(run.result.isError).not.toBe(true);
			expect(computer.targetedInputs.map(({ windowId }) => windowId)).toEqual([72]);
		} finally {
			await coordinator.close();
		}
	});

	it("finishes a sibling run during a blocked outcome read but refuses competing claims and swapped tokens", async () => {
		const { computer, coordinator } = windowed();
		const reading = new Deferred<void>();
		const finish = new Deferred<void>();
		try {
			const [left, right] = await coordinator.assign(pair);
			const click = [{ type: "click", x: 20, y: 20 }] as const;
			computer.stateGate = finish;
			computer.onStateCall = () => {
				computer.onStateCall = undefined;
				reading.resolve();
			};
			const pending = coordinator.run("left", tokenOf(left), click, undefined);
			await reading.promise;
			await expect(coordinator.run("right", tokenOf(left), click, undefined)).rejects.toThrow(/not belong/);
			for (const window_id of [71, undefined]) {
				await expect(
					coordinator.assign([{ worker_id: "rival", app: "1234", task: "edit", window_id }], "other"),
				).rejects.toMatchObject({ code: "WORKER_CONFLICT" });
			}
			const done = await coordinator.run("right", tokenOf(right), click, undefined);
			expect(done.result.isError).not.toBe(true);
			expect(coordinator.status().map(({ busy }) => busy)).toEqual([true, false]);
			finish.resolve();
			const resumed = await pending;
			expect(resumed.result.isError).not.toBe(true);
			expect(tokenOf(resumed)).not.toBe(tokenOf(done));
			expect(computer.targetedInputs.map(({ windowId }) => windowId)).toEqual([71, 72]);
		} finally {
			if (coordinator.status()[0]?.busy) finish.resolve();
			await coordinator.close();
		}
	});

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

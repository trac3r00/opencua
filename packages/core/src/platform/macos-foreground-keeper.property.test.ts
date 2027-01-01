import { expect, it, mock } from "bun:test";

import { forAllAsync, gen } from "@opencua/test-support";

interface FakeWindow {
	readonly id: number;
	readonly ownerPid: number;
	readonly layer: number;
	readonly bounds: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
}

interface KeeperOptions {
	readonly restore: (pid: number, unopposed: () => boolean, thief: number) => Promise<boolean>;
}

const state: {
	windows: FakeWindow[];
	front: () => number | undefined;
	events: string[];
	captured: KeeperOptions | undefined;
} = {
	windows: [],
	front: () => undefined,
	events: [],
	captured: undefined,
};

mock.module("./macos-ffi/skylight.js", () => ({
	frontProcessPid: () => state.front(),
	setFrontProcessOfWindowNoWindows: (id: number) => {
		state.events.push(`set:${id}`);
		return true;
	},
}));
mock.module("./macos-ffi/window-list.js", () => ({
	listWindows: () => state.windows,
}));
mock.module("./macos-ffi/workspace.js", () => ({
	getRunningApplications: () => [],
}));
mock.module("./macos-ffi/event-flags.js", () => ({ readHidKeyDown: () => false }));
mock.module("./macos-physical-intent.js", () => ({
	secondsSinceKeyDown: () => 10,
	TYPING_PAUSE_SECONDS: 0.8,
	hidPhysicalInputProbe: {
		mouseButtonDown: () => false,
		switchKeyDown: () => false,
		pointer: () => ({ x: 0, y: 0 }),
		targetAt: () => undefined,
	},
}));
mock.module("../computer/input-scope.js", () => ({
	onInputTarget: () => undefined,
}));
mock.module("./foreground-keeper.js", () => ({
	ForegroundKeeper: class {
		constructor(options: KeeperOptions) {
			state.captured = options;
		}
		noteInput(): () => void {
			return () => undefined;
		}
	},
}));

const { startNativeForegroundKeeper } = await import("./macos-foreground-keeper.js");

it("#given a thief that takes the front back after the first hand-back #when something shows the person at it by then #then the front is not handed back a second time", async () => {
	startNativeForegroundKeeper();
	const restore = state.captured?.restore;
	if (restore === undefined) throw new Error("keeper options not captured");
	state.windows = [{ id: 7, ownerPid: 42, layer: 0, bounds: { x: 0, y: 0, width: 100, height: 100 } }];
	state.front = () => 43;
	state.events = [];
	const original = globalThis.setTimeout;
	const fake = (handler: () => void, ms?: number): number => {
		state.events.push(`wait:${ms ?? 0}`);
		queueMicrotask(handler);
		return 0;
	};
	globalThis.setTimeout = fake as unknown as typeof setTimeout;
	let result: boolean;
	try {
		result = await restore(42, () => state.events.length === 0, 43);
	} finally {
		globalThis.setTimeout = original;
	}

	expect(state.events).toEqual(["set:7", "wait:25"]);
	expect(result).toBe(false);
});

it("#given a launching app that takes the front back after each of k re-asserts #when restorePersonApp runs #then it re-asserts once per 25 ms poll and returns true after k+1 calls within 24 (fix dd2f857)", async () => {
	startNativeForegroundKeeper();
	const options = state.captured;
	if (options === undefined) throw new Error("keeper options not captured");
	const restore = options.restore;
	const run = await forAllAsync(
		gen.tuple(gen.int(0, 30), gen.int(1, 99999), gen.int(1, 1_000_000)),
		async ([k, pid, windowId]) => {
			const other = pid + 1;
			const bounds = { x: 0, y: 0, width: 100, height: 100 };
			state.windows = [
				{ id: windowId + 1, ownerPid: other, layer: 0, bounds },
				{ id: windowId + 2, ownerPid: pid, layer: 25, bounds },
				{ id: windowId, ownerPid: pid, layer: 0, bounds },
			];
			let checks = 0;
			state.front = () => {
				checks += 1;
				return checks <= k ? other : pid;
			};
			state.events = [];
			const original = globalThis.setTimeout;
			const fake = (handler: () => void, ms?: number): number => {
				state.events.push(`wait:${ms ?? 0}`);
				queueMicrotask(handler);
				return 0;
			};
			globalThis.setTimeout = fake as unknown as typeof setTimeout;
			let result: boolean;
			try {
				result = await restore(pid, () => true, other);
			} finally {
				globalThis.setTimeout = original;
			}
			const calls = Math.min(k + 1, 24);
			const expected: string[] = [];
			for (let index = 0; index < calls; index += 1) expected.push(`set:${windowId}`, "wait:25");
			expect(state.events).toEqual(expected);
			expect(result).toBe(k < 24);
		},
		{ cases: 124 },
	);
	expect(run.cases).toBe(124);
});

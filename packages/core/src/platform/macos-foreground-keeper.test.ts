import { afterEach, beforeEach, expect, it } from "bun:test";
import { vi } from "@opencua/test-support";

const person = 10;
const target = 20;
const desk = {
	front: person as number | undefined,
	owner: person,
	seconds: 10,
	key: -1,
	onList: () => {},
	accept: true,
};
const writes: number[] = [];
const reopen = vi.fn(() => {
	throw new Error("A queued reopen cannot check who has focus at delivery");
});
vi.mock("node:child_process", () => ({ spawn: reopen }));
vi.mock("../computer/input-scope.js", () => ({ onInputTarget: () => undefined }));
vi.mock("./macos-ffi/skylight.js", () => ({
	frontProcessPid: () => desk.front,
	setFrontProcessOfWindowNoWindows: (id: number) => {
		writes.push(id);
		return desk.accept;
	},
}));
vi.mock("./macos-ffi/window-list.js", () => ({
	listWindows: () => {
		desk.onList();
		return [{ ownerPid: desk.owner, id: 42, layer: 0 }];
	},
}));
vi.mock("./macos-ffi/workspace.js", () => ({
	getRunningApplications: () => [{ pid: person, bundleId: "fake.person" }],
}));
vi.mock("./macos-ffi/event-flags.js", () => ({ readHidKeyDown: (code: number) => desk.key === code }));
vi.mock("./macos-physical-intent.js", () => ({
	secondsSinceKeyDown: () => desk.seconds,
	TYPING_PAUSE_SECONDS: 0.8,
	hidPhysicalInputProbe: {
		mouseButtonDown: () => false,
		switchKeyDown: () => false,
		pointer: () => ({ x: 0, y: 0 }),
		targetAt: () => undefined,
	},
}));

const { startNativeForegroundKeeper } = await import("./macos-foreground-keeper.js");
let keeper: ReturnType<typeof startNativeForegroundKeeper>;

beforeEach(() => {
	vi.useFakeTimers();
	writes.length = 0;
	reopen.mockClear();
	desk.front = person;
	desk.owner = person;
	desk.seconds = 10;
	desk.key = -1;
	desk.onList = () => {};
	desk.accept = true;
	keeper = startNativeForegroundKeeper();
	keeper.noteOpened(target, person);
	desk.front = target;
});

afterEach(() => {
	keeper.stop();
	vi.useRealTimers();
});

it.each(["front", "held letter", "recent key", "unknown keyboard"])(
	"rechecks %s after listing windows, before the first native write",
	async (change) => {
		desk.onList = () => {
			if (change === "front") desk.front = 30;
			if (change === "held letter") desk.key = 0;
			if (change === "recent key") desk.seconds = 0.3;
			if (change === "unknown keyboard") desk.seconds = Number.POSITIVE_INFINITY;
		};
		const check = keeper.check();
		await vi.advanceTimersByTimeAsync(25);
		expect(writes).toEqual([]);
		await check;
	},
);

it.each(["third app", "unknown front", "held letter", "released key", "reassigned window", "stop"])(
	"does not reassert over %s during the 25 ms wait",
	async (change) => {
		const check = keeper.check();
		expect(writes).toEqual([42]);
		if (change === "third app") desk.front = 30;
		if (change === "unknown front") desk.front = undefined;
		if (change === "held letter") desk.key = 6;
		if (change === "released key") desk.seconds = 0.2;
		if (change === "reassigned window") desk.owner = 30;
		if (change === "stop") keeper.stop();
		await vi.advanceTimersByTimeAsync(25);
		expect(writes).toEqual([42]);
		expect((await check)?.ok).toBe(false);
		expect(reopen).not.toHaveBeenCalled();
	},
);

it("never queues an unguarded LaunchServices activation if WindowServer declines", async () => {
	desk.accept = false;
	expect((await keeper.check())?.ok).toBe(false);
	expect(writes).toEqual([42]);
	expect(reopen).not.toHaveBeenCalled();
});

it("does not retry after a third app is observed for just one read, even if the target returns", async () => {
	const check = keeper.check();
	desk.front = 30;
	desk.onList = () => {
		desk.front = target;
	};
	await vi.advanceTimersByTimeAsync(25);
	expect(writes).toEqual([42]);
	expect((await check)?.ok).toBe(false);
	desk.front = target;
	await vi.advanceTimersByTimeAsync(100);
	expect(writes).toEqual([42]);
});

it("still retries an unopposed launch and stops when the person has the front", async () => {
	const check = keeper.check();
	await vi.advanceTimersByTimeAsync(25);
	desk.front = person;
	await vi.advanceTimersByTimeAsync(25);
	expect(await check).toEqual({ thief: target, restored: person, ok: true });
	expect(writes).toEqual([42, 42]);
});

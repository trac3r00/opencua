import { expect, it } from "bun:test";
import { WindowStateController, type WindowStateHost } from "./macos-window-state.js";

const original = { x: -900, y: 40, width: 640, height: 480 };
const desktop = { x: -1000, y: 0, width: 1000, height: 800 };
const usable = { ...desktop, y: 30, height: 720 };
const target = { pid: 42, bundleId: "app.test", windowId: 71, windowBounds: original };

function setup() {
	let minimized = false;
	let frame = original;
	const writes: unknown[] = [];
	const host: WindowStateHost = {
		presence: () => ({ present: false, away: "idle", thresholdSeconds: 300 }),
		minimized: () => minimized,
		minimize: (pid, id, value) => {
			writes.push([pid, id, value]);
			minimized = value;
		},
		bounds: () => frame,
		screens: () => [
			{ frame: { ...desktop, x: 0 }, visible: { ...usable, x: 0 } },
			{ frame: desktop, visible: usable },
		],
		setFrame: async (pid, id, requested, guard) => {
			guard(frame);
			writes.push([pid, id, requested]);
			frame = requested;
			return { requested, applied: frame, verified: true, attempts: 1 };
		},
		delay: async () => {},
	};
	return { controller: new WindowStateController(host), host, writes };
}

it("uses the secondary display's usable frame, then restores the same window, not another app or window", async () => {
	const { controller, writes } = setup();
	expect(await controller.change(target, "maximize")).toMatchObject({ verified: true, frame: { applied: usable } });
	const enlarged = { ...target, windowBounds: usable };
	for (const other of [{ pid: 9 }, { bundleId: "other" }, { windowId: 99 }]) {
		await expect(controller.change({ ...enlarged, ...other }, "restore")).rejects.toThrow(/saved/);
	}
	expect(await controller.change(enlarged, "restore")).toMatchObject({ verified: true, frame: { applied: original } });
	expect(writes).toEqual([
		[42, 71, usable],
		[42, 71, original],
	]);
});

it("de-minimizes first, retaining the pre-maximize frame for a separate restore", async () => {
	const { controller, writes } = setup();
	await controller.change(target, "maximize");
	const enlarged = { ...target, windowBounds: usable };
	expect(await controller.change(enlarged, "minimize")).toMatchObject({ verified: true, minimized: true });
	expect(await controller.change({ ...enlarged, minimized: true }, "restore")).toMatchObject({
		verified: true,
		minimized: false,
	});
	await controller.change(enlarged, "restore");
	expect(writes).toEqual([
		[42, 71, usable],
		[42, 71, true],
		[42, 71, false],
		[42, 71, original],
	]);
});

it("never repeats an ignored AX write and does not infer success from a lost window", async () => {
	const { controller, host, writes } = setup();
	host.minimized = () => false;
	expect(await controller.change(target, "minimize")).toMatchObject({ dispatched: true, verified: false });
	expect(writes).toHaveLength(1);
	host.minimized = () => undefined;
	await expect(controller.change(target, "minimize")).rejects.toThrow(/minimized/);
	expect(writes).toHaveLength(1);
});

it("does not authorize a retry when the app times out answering a minimize write", async () => {
	const { controller, host, writes } = setup();
	host.minimize = () => {
		writes.push("attempt");
		throw new Error("AX response timed out");
	};
	await expect(controller.change(target, "minimize")).rejects.toMatchObject({
		delivery: "unknown",
		retry: "unsafe",
	});
	expect(writes).toEqual(["attempt"]);
});

it("does not report a successful resize when the first native write failed without an answer", async () => {
	const { controller, host } = setup();
	host.setFrame = async (_pid, _id, _requested, guard) => {
		guard(original);
		throw new Error("AX response timed out");
	};
	await expect(controller.change(target, "maximize")).rejects.toMatchObject({
		delivery: "unknown",
		retry: "unsafe",
	});
});

it("will not override a new user layout or restore onto a disconnected display", async () => {
	const { controller, host, writes } = setup();
	await controller.change(target, "maximize");
	const moved = { ...usable, x: -850 };
	host.bounds = () => moved;
	await expect(controller.change({ ...target, windowBounds: moved }, "restore")).rejects.toThrow(/changed/);
	host.bounds = () => usable;
	host.screens = () => [];
	await expect(controller.change({ ...target, windowBounds: usable }, "restore")).rejects.toThrow(/display/);
	expect(writes).toHaveLength(1);
});

it("refuses an ambiguous display, stale bounds, a changed minimized state and an intervening person", async () => {
	const { controller, host, writes } = setup();
	const split = { ...original, x: -320 };
	host.bounds = () => split;
	await expect(controller.change({ ...target, windowBounds: split }, "maximize")).rejects.toThrow(/display/);
	await expect(controller.change(target, "minimize")).rejects.toThrow(/changed/);
	host.bounds = () => original;
	await expect(controller.change({ ...target, minimized: true }, "restore")).rejects.toThrow(/changed/);
	host.presence = () => ({ present: true, thresholdSeconds: 300 });
	await expect(controller.change(target, "minimize")).rejects.toThrow(/person/);
	expect(writes).toEqual([]);
});

it("does not call a clamped resize maximized", async () => {
	const { controller, host } = setup();
	host.setFrame = async (_pid, _id, requested, guard) => {
		guard(original);
		return { requested, applied: original, verified: true, attempts: 2, clamped: true };
	};
	expect(await controller.change(target, "maximize")).toMatchObject({ dispatched: true, verified: false });
});

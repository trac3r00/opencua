import { describe, expect, it } from "bun:test";
import type { Rect } from "@opencua/core";
import { type CleanupDeps, CleanupLedger } from "./cleanup-ledger.js";

const NOTES = { pid: 10, name: "Notes", bundleId: "com.apple.Notes" };
const CHROME = { pid: 20, name: "Google Chrome", bundleId: "com.google.Chrome" };
const FINDER_PID = 30;
const ORIGINAL: Rect = { x: 100, y: 100, width: 800, height: 600 };

function host(front?: number): {
	readonly deps: CleanupDeps;
	readonly quit: number[];
	readonly frames: { pid: number; windowId: number; frame: Rect }[];
	readonly running: Set<number>;
	readonly cancelled: [number, number][];
	/** Panel window ids that are no longer open, and those whose Cancel cannot be pressed. */
	readonly closedPanels: Set<number>;
	readonly stuckPanels: Set<number>;
	readonly unseenPanels: Map<number, { windowId: number; title: string }[]>;
} {
	const quit: number[] = [];
	const frames: { pid: number; windowId: number; frame: Rect }[] = [];
	const running = new Set([NOTES.pid, CHROME.pid, FINDER_PID]);
	const cancelled: [number, number][] = [];
	const closedPanels = new Set<number>();
	const stuckPanels = new Set<number>();
	const unseenPanels = new Map<number, { windowId: number; title: string }[]>();
	return {
		quit,
		frames,
		running,
		cancelled,
		closedPanels,
		stuckPanels,
		unseenPanels,
		deps: {
			cancelPanel: (pid, windowId) => {
				if (closedPanels.has(windowId)) return "closed";
				cancelled.push([pid, windowId]);
				return stuckPanels.has(windowId) ? "failed" : "cancelled";
			},
			stalePanels: (pid) => unseenPanels.get(pid) ?? [],
			nameOf: (pid) => (pid === FINDER_PID ? "Finder" : `pid ${pid}`),
			frontmostPid: () => front,
			isRunning: (pid) => running.has(pid),
			quit: (pid) => {
				quit.push(pid);
				return true;
			},
			setFrame: async (pid, windowId, frame) => {
				frames.push({ pid, windowId, frame });
				return true;
			},
		},
	};
}

describe("#given a task holding the apps it drove #when it cleans up #then the task ends before anything is restored or quit", () => {
	it("runs every task-end hook first, keeps going past a failing one, and stops calling a removed hook", async () => {
		const ledger = new CleanupLedger();
		const { deps, quit } = host();
		const order: string[] = [];
		ledger.noteLaunched(NOTES);
		ledger.onTaskEnd(() => {
			order.push(`ended before quit: ${String(quit.length === 0)}`);
			throw new Error("overlay gone");
		});
		const remove = ledger.onTaskEnd(() => order.push("second hook"));

		await ledger.cleanUp(deps);
		remove();
		ledger.endTask();

		expect(order).toEqual(["ended before quit: true", "second hook", "ended before quit: false"]);
		expect(quit).toEqual([NOTES.pid]);
	});
});

describe("#given Open and Save panels this server's actions opened and left open", () => {
	it("#when it cleans up #then each one still open is cancelled, and the panels its app still keeps unseen are reported", async () => {
		const ledger = new CleanupLedger();
		const { deps, cancelled, closedPanels, stuckPanels, unseenPanels } = host();
		ledger.notePanel({ pid: FINDER_PID, windowId: 501 });
		ledger.notePanel({ pid: FINDER_PID, windowId: 502 });
		ledger.notePanel({ pid: FINDER_PID, windowId: 504 });
		closedPanels.add(504);
		stuckPanels.add(502);
		unseenPanels.set(FINDER_PID, [
			{ windowId: 502, title: "Save" },
			{ windowId: 503, title: "Open" },
		]);

		expect(ledger.empty).toBe(false);
		const report = await ledger.cleanUp(deps);

		expect(cancelled).toEqual([
			[FINDER_PID, 501],
			[FINDER_PID, 502],
		]);
		expect(report.cancelledPanels).toEqual([
			{ app: "Finder", windowId: 501, ok: true },
			{ app: "Finder", windowId: 502, ok: false },
		]);
		expect(report.leftPanels).toEqual([{ app: "Finder", windowIds: [502, 503] }]);
		expect(ledger.empty).toBe(true);
	});
});

describe("#given apps OpenCUA launched and windows it moved #when it cleans up #then the desktop is put back", () => {
	it("restores a moved window to its frame before the first move and quits the apps it launched", async () => {
		const ledger = new CleanupLedger();
		const { deps, quit, frames } = host();
		ledger.noteLaunched(NOTES);
		ledger.noteFrameChange({ pid: FINDER_PID, windowId: 7, original: ORIGINAL });
		ledger.noteFrameChange({ pid: FINDER_PID, windowId: 7, original: { x: 0, y: 0, width: 10, height: 10 } });

		const report = await ledger.cleanUp(deps);

		expect(frames).toEqual([{ pid: FINDER_PID, windowId: 7, frame: ORIGINAL }]);
		expect(quit).toEqual([NOTES.pid]);
		expect(report).toEqual({
			restoredFrames: [{ app: "Finder", windowId: 7, ok: true }],
			quit: [{ app: "Notes", ok: true }],
			kept: [],
		});
		expect(ledger.empty).toBe(true);
	});

	it("does not restore windows of an app it is about to quit", async () => {
		const ledger = new CleanupLedger();
		const { deps, frames, quit } = host();
		ledger.noteLaunched(CHROME);
		ledger.noteFrameChange({ pid: CHROME.pid, windowId: 9, original: ORIGINAL });

		await ledger.cleanUp(deps);

		expect(frames).toEqual([]);
		expect(quit).toEqual([CHROME.pid]);
	});

	it("keeps and restores a launched app that comes to the front during another restore", async () => {
		const ledger = new CleanupLedger();
		const { deps, frames, quit } = host();
		ledger.noteLaunched(CHROME);
		ledger.noteFrameChange({ pid: CHROME.pid, windowId: 9, original: ORIGINAL });
		ledger.noteFrameChange({ pid: FINDER_PID, windowId: 7, original: ORIGINAL });
		deps.frontmostPid = () => (frames.length === 0 ? FINDER_PID : CHROME.pid);

		await ledger.cleanUp(deps);
		await ledger.cleanUp(deps);

		expect(quit).toEqual([]);
		expect(frames).toEqual([
			{ pid: FINDER_PID, windowId: 7, frame: ORIGINAL },
			{ pid: CHROME.pid, windowId: 9, frame: ORIGINAL },
		]);
	});

	it("keeps the app the person has in front and any app named in keep, and can close the one in front later", async () => {
		const ledger = new CleanupLedger();
		const { deps, quit } = host(CHROME.pid);
		ledger.noteLaunched(NOTES);
		ledger.noteLaunched(CHROME);

		const first = await ledger.cleanUp(deps, ["notes"]);

		expect(quit).toEqual([]);
		expect(first.kept).toEqual([
			{ app: "Notes", reason: "kept" },
			{ app: "Google Chrome", reason: "in use: the person has it in front" },
		]);
		expect(ledger.empty).toBe(false);

		const later = host();
		await ledger.cleanUp(later.deps);
		expect(later.quit).toEqual([CHROME.pid]);
	});

	it("forgets an app that already quit, without asking it to quit", async () => {
		const ledger = new CleanupLedger();
		const { deps, quit, running } = host();
		ledger.noteLaunched(NOTES);
		running.delete(NOTES.pid);

		const report = await ledger.cleanUp(deps);

		expect(quit).toEqual([]);
		expect(report.quit).toEqual([]);
		expect(ledger.empty).toBe(true);
	});

	it("#given apps and windows kept by an explicit clean-up #when the client disconnects later #then that clean-up leaves them", async () => {
		const ledger = new CleanupLedger();
		const first = host();
		ledger.noteLaunched(NOTES);
		ledger.noteLaunched(CHROME);
		ledger.noteFrameChange({ pid: FINDER_PID, windowId: 7, original: ORIGINAL });

		await ledger.cleanUp(first.deps, ["Notes", "Finder"]);
		const onDisconnect = host();
		const report = await ledger.cleanUp(onDisconnect.deps);

		expect(first.quit).toEqual([CHROME.pid]);
		expect(onDisconnect.quit).toEqual([]);
		expect(onDisconnect.frames).toEqual([]);
		expect(report).toEqual({ restoredFrames: [], quit: [], kept: [] });
		expect(ledger.empty).toBe(true);
	});
});

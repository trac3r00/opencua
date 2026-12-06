import { describe, expect, it } from "bun:test";
import type { Rect } from "@opencua/core";
import { forAllAsync, gen } from "@opencua/test-support";
import { type CleanupDeps, CleanupLedger } from "./cleanup-ledger.js";

const rectGen = gen.map(
	gen.tuple<[number, number, number, number]>(
		gen.int(-5000, 5000),
		gen.int(-5000, 5000),
		gen.int(0, 4000),
		gen.int(0, 4000),
	),
	([x, y, width, height]): Rect => ({ x, y, width, height }),
);

function okDeps(
	front: number | undefined,
	names: ReadonlyMap<number, string>,
	frames: { pid: number; windowId: number }[],
): CleanupDeps {
	return {
		nameOf: (pid) => names.get(pid) ?? `pid ${pid}`,
		cancelPanel: () => "closed",
		stalePanels: () => [],
		frontmostPid: () => front,
		isRunning: () => true,
		quit: () => true,
		setFrame: async (pid, windowId) => {
			frames.push({ pid, windowId });
			return true;
		},
	};
}

describe("cleanup-ledger properties", () => {
	it.failing(
		"#given ledgers and deps whose methods may throw or reject #when cleanUp runs #then it never rejects (invariant inv-1246)",
		async () => {
			const scenario = gen.record({
				launched: gen.array(gen.int(1, 8), { max: 5 }),
				moved: gen.array(gen.tuple<[number, number]>(gen.int(1, 8), gen.int(0, 3)), { max: 5 }),
				nameThrows: gen.bool(0.3),
				runningThrows: gen.bool(0.3),
				quitThrows: gen.bool(0.3),
				frontThrows: gen.bool(0.3),
				setFrameMode: gen.pick(["ok", "throw", "reject"] as const),
			});
			const run = await forAllAsync(scenario, async (s) => {
				const ledger = new CleanupLedger();
				for (const pid of s.launched) ledger.noteLaunched({ pid, name: `App${pid}`, bundleId: `b.${pid}` });
				for (const [pid, windowId] of s.moved)
					ledger.noteFrameChange({ pid, windowId, original: { x: 0, y: 0, width: 1, height: 1 } });
				const deps: CleanupDeps = {
					nameOf: (pid) => {
						if (s.nameThrows) throw new Error("nameOf");
						return `pid ${pid}`;
					},
					cancelPanel: () => "closed",
					stalePanels: () => [],
					frontmostPid: () => {
						if (s.frontThrows) throw new Error("front");
						return undefined;
					},
					isRunning: () => {
						if (s.runningThrows) throw new Error("isRunning");
						return true;
					},
					quit: () => {
						if (s.quitThrows) throw new Error("quit");
						return true;
					},
					setFrame: (): Promise<boolean> => {
						if (s.setFrameMode === "throw") throw new Error("setFrame");
						if (s.setFrameMode === "reject") return Promise.reject(new Error("setFrame"));
						return Promise.resolve(true);
					},
				};
				let rejected = false;
				await ledger.cleanUp(deps).catch(() => {
					rejected = true;
				});
				expect(rejected).toBe(false);
			});
			expect(run.cases).toBe(200);
		},
	);

	it.failing(
		"#given a launched app with a moved window kept because it is in front #when cleanUp runs twice with it still in front #then its window frame is restored (invariant inv-1248)",
		async () => {
			const run = await forAllAsync(
				gen.tuple<[number, number, Rect]>(gen.int(1, 100000), gen.int(0, 1000), rectGen),
				async ([pid, windowId, original]) => {
					const ledger = new CleanupLedger();
					ledger.noteLaunched({ pid, name: "Editor", bundleId: "com.example.editor" });
					ledger.noteFrameChange({ pid, windowId, original });
					const frames: { pid: number; windowId: number }[] = [];
					const deps = okDeps(pid, new Map(), frames);
					await ledger.cleanUp(deps);
					await ledger.cleanUp(deps);
					expect(frames).toContainEqual({ pid, windowId });
				},
			);
			expect(run.cases).toBe(200);
		},
	);
});

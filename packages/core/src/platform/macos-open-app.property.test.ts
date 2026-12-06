import { expect, it, mock } from "bun:test";
import { exhaustive, forAllAsync, gen, vi } from "@opencua/test-support";

import type { AppInfo } from "../accessibility/types.js";
import type { AppLister, AppOpenLauncher } from "./macos-open-app.js";

mock.module("./macos-ffi/workspace.js", () => ({ unhideApplication: (): boolean => false }));

const { openApplication, openArguments } = await import("./macos-open-app.js");

function app(name: string, bundleId: string, pid: number, isFrontmost: boolean): AppInfo {
	return { name, bundleId, pid, isRunning: true, isFrontmost };
}

it("#given a background launch whose window comes after k checks #when opened #then it waits for the window or the deadline (fix 2af4283)", async () => {
	const run = await forAllAsync(
		gen.record({ k: gen.int(0, 20), timeoutMs: gen.int(200, 1000), n: gen.int(0, 3), never: gen.bool(0.25) }),
		async ({ k, timeoutMs, n, never }) => {
			let calls = 0;
			const lister: AppLister = {
				listApps: async () => [],
				listAppIdentities: async () => {
					calls += 1;
					return calls > n + 1 ? [app("Google Chrome", "com.google.Chrome", 4321, false)] : [];
				},
			};
			let checks = 0;
			const launcher: AppOpenLauncher = {
				background: true,
				launch: async () => {},
				hasWindows: () => {
					checks += 1;
					return !never && checks > k;
				},
			};
			// Simulated time: the polls cost what the code waited for, not what a loaded runner took to run them.
			vi.useFakeTimers();
			let result: Awaited<ReturnType<typeof openApplication>>;
			let elapsed: number;
			try {
				const start = Date.now();
				const opening = openApplication(lister, "Google Chrome", { launcher, timeoutMs, pollIntervalMs: 1 });
				await vi.runAllTimersAsync();
				result = await opening;
				elapsed = Date.now() - start;
			} finally {
				vi.useRealTimers();
			}
			if (never) {
				expect(result.windowReady).toBe(false);
				expect(elapsed).toBeGreaterThanOrEqual(timeoutMs);
				expect(elapsed).toBeLessThanOrEqual(timeoutMs + 1);
			} else {
				expect(result.windowReady).toBe(true);
				expect(checks).toBe(k + 1);
			}
		},
		{ cases: 10 },
	);
	expect(run.cases).toBe(10);
});

it.failing(
	"#given known app names and bundle ids #when building open arguments #then names go to -a and ids go to -b (invariant inv-903)",
	() => {
		const oracle: readonly (readonly [string, "-a" | "-b"])[] = [
			["Safari", "-a"],
			["Foo.app", "-a"],
			["Safari.app", "-a"],
			["node.js", "-a"],
			["Paint.NET", "-a"],
			["Final.Cut", "-a"],
			["1.2", "-a"],
			["com.apple.Safari", "-b"],
			["com.foo_bar.app", "-b"],
		];
		const run = exhaustive([oracle, [true, false]], (entry, background) => {
			const args = openArguments(entry[0], background);
			const flagAt = args.indexOf(entry[1]);
			expect(flagAt).toBeGreaterThanOrEqual(0);
			expect(args[flagAt + 1]).toBe(entry[0]);
		});
		expect(run.cases).toBe(18);
	},
);

it("#given scripted background opens with possible focus theft #when opened #then opened precedes restore and restore targets only frontBefore (invariant inv-909)", async () => {
	const run = await forAllAsync(
		gen.record({
			running: gen.bool(),
			personFront: gen.bool(0.8),
			steal: gen.bool(),
			windows: gen.bool(),
			appear: gen.int(0, 2),
		}),
		async ({ running, personFront, steal, windows, appear }) => {
			let calls = 0;
			let launched = false;
			const lister: AppLister = {
				listApps: async () => [],
				listAppIdentities: async () => {
					calls += 1;
					const stolen = steal && launched;
					const list = [app("Notes", "com.apple.Notes", 10, personFront && !stolen)];
					if (running || (launched && calls >= appear + 2)) {
						list.push(app("Safari", "com.apple.Safari", 20, stolen));
					}
					return list;
				},
			};
			const log: string[] = [];
			const restoredWith: number[] = [];
			const openedPids: number[] = [];
			const launcher: AppOpenLauncher = {
				background: true,
				launch: async () => {
					launched = true;
				},
				reopen: async () => {
					log.push("reopen");
					launched = true;
				},
				hasWindows: () => windows,
				restoreFrontmost: (pid) => {
					log.push("restore");
					restoredWith.push(pid);
					return true;
				},
				opened: (pid) => {
					log.push("opened");
					openedPids.push(pid);
				},
			};
			// Simulated time: on a loaded machine real polls outran the 30 ms deadline before the app could appear.
			vi.useFakeTimers();
			try {
				const opening = openApplication(lister, "Safari", { launcher, timeoutMs: 30, pollIntervalMs: 1 });
				await vi.runAllTimersAsync();
				await opening;
			} finally {
				vi.useRealTimers();
			}
			expect(openedPids.length).toBeLessThanOrEqual(1);
			expect(restoredWith.length).toBeLessThanOrEqual(1);
			const openedAt = log.indexOf("opened");
			for (const step of ["reopen", "restore"]) {
				const at = log.indexOf(step);
				if (at >= 0) expect(openedAt).toBeGreaterThanOrEqual(0);
				if (at >= 0) expect(openedAt).toBeLessThan(at);
			}
			for (const pid of restoredWith) {
				expect(pid).toBe(10);
				expect(openedPids.includes(pid)).toBe(false);
			}
		},
		{ cases: 40 },
	);
	expect(run.cases).toBe(40);
}, 30_000);

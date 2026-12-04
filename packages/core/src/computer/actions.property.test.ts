import { describe, expect, it } from "bun:test";
import type { Gen } from "@opencua/test-support";
import { forAllAsync, vi } from "@opencua/test-support";

import { withTargetedApp } from "./actions.js";
import { currentInputScope } from "./input-scope.js";
import type { ComputerInterface } from "./interface.js";

function fakeComputer(): ComputerInterface {
	return {
		capabilities: {
			supportsScreenshot: true,
			supportsInput: true,
			supportsAccessibility: true,
			supportsClipboard: true,
		},
		screenshot: vi.fn(),
		setTarget: vi.fn(),
		move: vi.fn(),
		click: vi.fn(),
		rightClick: vi.fn(),
		middleClick: vi.fn(),
		doubleClick: vi.fn(),
		type: vi.fn(),
		key: vi.fn(),
		scroll: vi.fn(),
		drag: vi.fn(),
		getCursorPosition: vi.fn(),
		getScreenSize: vi.fn(),
		getAppState: vi.fn(),
		getScreenshotViewport: vi.fn(),
		listApps: vi.fn(),
		setValue: vi.fn(),
		selectText: vi.fn(),
		performAction: vi.fn(),
		pressAtPosition: vi.fn(),
		typeIntoFocused: vi.fn(),
		assertObservationCurrent: vi.fn(),
		close: vi.fn(),
	};
}

interface Step {
	readonly ticks: number;
	readonly timer: boolean;
}

interface Flow {
	readonly pid: number;
	readonly steps: readonly Step[];
}

const BOUNDARY_PIDS = [1, 2, 3, 77, 65535, 2147483647, Number.MAX_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER];

const flowsGen: Gen<Flow[]> = (random, size) => {
	const count = random.int(2, 8);
	const pids: number[] = [];
	while (pids.length < count) {
		const pid = random.bool(0.4) ? random.pick(BOUNDARY_PIDS) : random.int(1, 1_000_000 + size);
		if (!pids.includes(pid)) pids.push(pid);
	}
	return pids.map((pid) => ({
		pid,
		steps: Array.from({ length: random.int(0, 4 + Math.min(size, 4)) }, () => ({
			ticks: random.int(0, 5),
			timer: random.bool(0.15),
		})),
	}));
};

async function yieldStep(step: Step): Promise<void> {
	if (step.timer) {
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
	}
	for (let tick = 0; tick < step.ticks; tick += 1) {
		await Promise.resolve();
	}
}

describe("withTargetedApp properties", () => {
	it("#given overlapping withTargetedApp calls with distinct pids #when their actions interleave at await points #then every read of the scope target pid equals the action's own pid (fix dfcc346)", async () => {
		const run = await forAllAsync(
			flowsGen,
			async (flows) => {
				const computer = fakeComputer();
				const mismatches: Array<{ expected: number; actual: number | undefined }> = [];
				const check = (pid: number): void => {
					const actual = currentInputScope()?.target?.pid;
					if (actual !== pid) mismatches.push({ expected: pid, actual });
				};
				await Promise.all(
					flows.map((flow) =>
						withTargetedApp(computer, flow.pid, async () => {
							check(flow.pid);
							for (const step of flow.steps) {
								await yieldStep(step);
								check(flow.pid);
							}
							return flow.pid;
						}),
					),
				);
				expect(mismatches).toEqual([]);
			},
			{ cases: 100 },
		);
		expect(run.cases).toBe(100);
	});
});

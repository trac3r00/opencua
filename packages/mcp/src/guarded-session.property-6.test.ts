import { describe, expect, it, mock } from "bun:test";
import type { AppState, GuardedComputerInterface, InputObservation } from "@opencua/core";
import { exhaustive } from "@opencua/test-support";

const realCore = await import("@opencua/core");
mock.module("@opencua/core", () => ({
	...realCore,
	resolveAppPid: async () => 42,
}));
const { GuardedSession } = await import("./guarded-session.js");

const PID = 42;
const bounds = { x: 0, y: 0, width: 800, height: 600 };

function fakeObservation(): InputObservation {
	const observation = {
		pid: PID,
		bundleId: "com.example.app",
		windowId: 7,
		windowBounds: bounds,
		screenshotViewport: { width: 800, height: 600, bounds },
		observedElementIds: new Set<number>([0]),
	};
	return observation as unknown as InputObservation;
}

function fakeComputer(observation: InputObservation): GuardedComputerInterface {
	const computer = {
		delivery: "background",
		getAppState: async (_pid: number, options: { readonly includeAccessibilityTree?: boolean }) => {
			const skipped = options.includeAccessibilityTree === false;
			const state = {
				pid: PID,
				bundleId: "com.example.app",
				appName: "App",
				windowTitle: "W",
				windowBounds: bounds,
				screenshotWidth: 800,
				screenshotHeight: 600,
				screenshotBase64: "",
				frontmost: true,
				elements: skipped
					? []
					: [
							{
								id: 0,
								role: "AXButton",
								label: "OK",
								value: null,
								frame: { x: 10, y: 10, width: 20, height: 20 },
								actions: ["AXPress"],
							},
						],
				...(skipped ? { treeSkipped: true } : {}),
			};
			return state as unknown as AppState;
		},
		getInputObservation: () => observation,
		close: async () => undefined,
	};
	return computer as unknown as GuardedComputerInterface;
}

type Combo = readonly [
	boolean,
	boolean | undefined,
	number | undefined,
	boolean | undefined,
	number | undefined,
	boolean | undefined,
];

describe("GuardedSession.observe token and reusable read", () => {
	it("#given every combination of observe flags #when observe runs against a fake computer #then a token exists only for tree reads and a reusable read only for default-shaped tree reads (invariant inv-1305)", async () => {
		const combos: Combo[] = [];
		const run = exhaustive<
			[
				boolean,
				boolean | undefined,
				number | undefined,
				boolean | undefined,
				number | undefined,
				boolean | undefined,
			]
		>(
			[
				[false, true],
				[undefined, true, false],
				[undefined, 10],
				[undefined, true],
				[undefined, 0],
				[undefined, true],
			],
			(...combo) => {
				combos.push(combo);
				return true;
			},
		);
		expect(run.cases).toBe(96);
		let checked = 0;
		for (const [diffOnly, tree, maxElements, menuBar, subtreeOf, visibleOnly] of combos) {
			const session = new GuardedSession(fakeComputer(fakeObservation()));
			await session.observe({
				app: "App",
				diffOnly,
				includeScreenshot: false,
				...(tree === undefined ? {} : { includeAccessibilityTree: tree }),
				...(maxElements === undefined ? {} : { maxElements }),
				...(menuBar === undefined ? {} : { includeMenuBar: menuBar }),
				...(subtreeOf === undefined ? {} : { subtreeOf }),
				...(visibleOnly === undefined ? {} : { visibleOnly }),
			});
			const tokenIssued = session["tokenByPid"].size > 0;
			expect(tokenIssued).toBe(tree !== false);
			const remembered = session["reusableReads"].has(PID);
			expect(remembered).toBe(
				tokenIssued && maxElements === undefined && menuBar === undefined && subtreeOf === undefined,
			);
			checked += 1;
		}
		expect(checked).toBe(96);
	});
});

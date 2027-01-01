import { expect, it, mock } from "bun:test";
import type { AXTreeElement, AppState, AppStateOptions, DragOptions, MacOSHostComputer } from "@opencua/core";
import { AppApprovalStore, type StopStatusSource, currentInputScope, describeUserStop } from "@opencua/core/light";
import { Command } from "commander";
import { registerBuddyActionCommand } from "./buddy-action.js";

const APP = { bundleId: "com.example.buddy", pid: 123 };
const WINDOW_ID = 42;
const PRESS_ARGS = [APP.bundleId, "Run", "Complete"] as const;
const STOPPED = { stopped: true, stoppedAt: "2026-12-11T00:00:00Z", source: "cli", reason: "test stop" } as const;
const BOUNDS = { x: -200, y: 50, width: 50, height: 40 };

function element(id: number, label: string | null, overrides: Partial<AXTreeElement> = {}): AXTreeElement {
	return {
		id,
		label,
		value: null,
		role: "AXButton",
		actions: ["AXPress"],
		children: [],
		frame: { x: 5, y: 5, width: 20, height: 10 },
		...overrides,
	};
}

function state(elements: AXTreeElement[], overrides: Partial<AppState> = {}): AppState {
	return {
		...APP,
		app: "Buddy fixture",
		frontmost: false,
		axAvailable: true,
		elements,
		screenshotBase64: "",
		screenshotWidth: 100,
		screenshotHeight: 80,
		display: { width: 100, height: 80, scaleFactor: 1 },
		observationKey: "window-observation",
		windowId: WINDOW_ID,
		...overrides,
	};
}

type TestDeps = NonNullable<Parameters<typeof registerBuddyActionCommand>[1]>;

function fixture(snapshots: readonly AppState[], overrides: TestDeps = {}) {
	const output: string[] = [];
	const program = new Command()
		.exitOverride()
		.configureOutput({ writeErr: () => {} })
		.option("--json")
		.option("--no-cursor")
		.option("--target-pid <pid>")
		.option("--target-bundle-id <id>");
	let reads = 0;
	const targets: unknown[] = [];
	const recordTarget = () => targets.push(currentInputScope()?.target);
	const computer = {
		getAppState: mock(async (pid: number, options?: AppStateOptions) => {
			const snapshot = snapshots[reads++];
			if (pid !== APP.pid || snapshot === undefined) throw new Error("Unexpected fake observation");
			if (options?.includeScreenshot !== false || options.includeMenuBar !== false || options.visibleOnly !== true) {
				throw new Error("Expected a visible AX-only observation");
			}
			if (options.maxElements !== undefined && snapshot.elements.length >= options.maxElements) {
				return { ...snapshot, elements: snapshot.elements.slice(0, options.maxElements), elementsTruncated: true };
			}
			return snapshot;
		}),
		assertObservationCurrent: mock((_pid: number, _key: string) => {}),
		performAction: mock(async (_pid: number, _id: number, _action: string) => {
			recordTarget();
		}),
		setValue: mock(async (_pid: number, _id: number, _value: string) => {
			recordTarget();
		}),
		isWebElement: mock(async () => true),
		elementHitAt: mock<MacOSHostComputer["elementHitAt"]>(async () => ({ hit: "target" })),
		drag: mock(async (_options: DragOptions) => {
			recordTarget();
		}),
		close: mock(async () => {}),
	};
	const createComputer = mock<NonNullable<TestDeps["createComputer"]>>(async ({ delivery }) => {
		if (delivery !== "background") throw new Error("Expected background delivery");
		return computer;
	});
	registerBuddyActionCommand(program, {
		runningApps: async () => [APP],
		stop: { status: () => ({ stopped: false }) },
		approval: new AppApprovalStore([APP.bundleId]),
		createComputer,
		pause: async () => {},
		write: (line) => output.push(line),
		...overrides,
	});
	return {
		output,
		targets,
		createComputer,
		computer,
		run: (args: readonly string[], globalArgs = ["--json"]) =>
			program.parseAsync([...globalArgs, "buddy-action", ...args], { from: "user" }),
	};
}

it.each(["label", "value"] as const)(
	"presses once and verifies a new exact AX %s in the same window",
	async (field) => {
		const before = state([element(4, "Run"), element(5, "run"), element(6, "Run now")]);
		const text = element(9, null, { role: "AXStaticText", actions: [], [field]: "Complete" });
		const { run, computer, output } = fixture([before, before, state([text])]);

		await run(PRESS_ARGS);

		expect(computer.assertObservationCurrent.mock.calls).toEqual([[APP.pid, "window-observation"]]);
		expect(computer.performAction.mock.calls).toEqual([[APP.pid, 4, "AXPress"]]);
		expect(computer.getAppState.mock.calls.map(([, options]) => options?.windowId)).toEqual([
			undefined,
			WINDOW_ID,
			WINDOW_ID,
		]);
		expect(computer.close).toHaveBeenCalledTimes(1);
		expect(output).toHaveLength(1);
		expect(JSON.parse(output.join(""))).toEqual({
			ok: true,
			mode: "press",
			verified: true,
			bundleId: APP.bundleId,
			buttonLabel: "Run",
			expectedVisibleText: "Complete",
		});
	},
);

it("can press a button past element 512 in a complete window read capped at 4096", async () => {
	const earlier = Array.from({ length: 700 }, (_, id) => element(id, null, { role: "AXGroup", actions: [] }));
	const { run, computer, output } = fixture([
		state([...earlier, element(700, "Run")]),
		state([element(701, "Complete")]),
	]);

	await run(PRESS_ARGS);

	expect(computer.getAppState.mock.calls.map(([, options]) => options?.maxElements)).toEqual([4096, 4096]);
	expect(computer.performAction.mock.calls).toEqual([[APP.pid, 700, "AXPress"]]);
	expect(JSON.parse(output.join(""))).toMatchObject({ verified: true });
});

it("maps demo buttons from Retina window pixels to global points without exposing secure fields", async () => {
	const { run, output } = fixture([
		state([element(1, "Play"), element(2, "Private", { secure: true })], {
			windowBounds: { x: -200, y: 50, width: 50, height: 40 },
		}),
	]);
	await run(["--observe", "--frames", "--", APP.bundleId]);
	expect(JSON.parse(output.join("")).frames).toEqual([{ label: "Play", x: -197.5, y: 52.5, width: 10, height: 5 }]);
});

it("adds only unique visible semantic controls alongside button frames and emits no AX values", async () => {
	const nodes = [
		element(1, "Run"),
		element(2, "Notes", { role: "AXTextArea", value: "private draft" }),
		element(3, "Choose", { role: "AXMenuItem", value: "private menu value" }),
		element(4, "Card", { role: "AXRow", value: "private row value" }),
		element(5, "Archive", { role: "AXList", children: [17] }),
		element(6, "Native", { role: "AXTextField" }),
		element(7, "Passphrase", { role: "AXTextField", secure: true, children: [8] }),
		element(8, "Secure descendant", { role: "AXTextArea" }),
		element(9, "Duplicate", { role: "AXMenuItem" }),
		element(10, "Duplicate", { role: "AXMenuItem", actions: [] }),
		element(11, "Hidden", { role: "AXMenuItem", frame: { x: 101, y: 0, width: 10, height: 10 } }),
		element(12, null, { role: "AXTextArea", value: "private unlabeled value" }),
		element(13, "Search", { role: "AXTextField" }),
		element(14, null, { role: "AXWebArea", children: [13] }),
		element(15, "Menu bar", { role: "AXMenuBar", children: [16] }),
		element(16, "Menu bar item", { role: "AXMenuItem" }),
		element(17, "Ambiguous container", { role: "AXGroup", children: [4] }),
		element(18, "Ambiguous container", { role: "AXGroup" }),
		element(19, "Workspace", { role: "AXGroup", children: [5] }),
	];
	const { run, output, targets } = fixture([state(nodes, { windowBounds: BOUNDS })]);

	await run(["--observe", "--frames", "--", APP.bundleId]);

	const frame = { x: -197.5, y: 52.5, width: 10, height: 5 };
	expect(JSON.parse(output.join(""))).toEqual({
		ok: true,
		mode: "observe",
		bundleId: APP.bundleId,
		buttonLabels: ["Run"],
		windowId: WINDOW_ID,
		frames: [{ label: "Run", ...frame }],
		controls: [
			{ kind: "field", label: "Notes", ...frame },
			{ kind: "menu", label: "Choose", ...frame },
			{ kind: "drag", label: "Card", ...frame, parentLabels: ["Archive", "Workspace"] },
			{ kind: "drag", label: "Archive", ...frame, parentLabels: ["Workspace"] },
			{ kind: "field", label: "Search", ...frame },
			{ kind: "drag", label: "Workspace", ...frame, parentLabels: [] },
		],
	});
	expect(targets).toEqual([]);
});

it.each(["  New note\nsecond line  ", ""])("sets and verifies the exact field value %j", async (expected) => {
	const field = element(4, "Notes", { role: "AXTextArea", actions: [], value: "Old note" });
	const wrongField = element(5, "Other field", { role: "AXTextArea", value: expected });
	const { run, computer, output, targets } = fixture([
		state([field]),
		state([field, wrongField]),
		state([{ ...field, id: 7, value: expected }]),
	]);

	await run(["--kind", "field", "--", APP.bundleId, "Notes", expected]);

	expect(computer.setValue.mock.calls).toEqual([[APP.pid, 4, expected]]);
	expect(computer.getAppState).toHaveBeenCalledTimes(3);
	expect(targets).toEqual([{ pid: APP.pid, windowId: WINDOW_ID }]);
	expect(JSON.parse(output.join(""))).toEqual({
		ok: true,
		mode: "field",
		verified: true,
		bundleId: APP.bundleId,
		buttonLabel: "Notes",
		expectedVisibleText: expected,
	});
});

it.each([
	["native", [element(4, "Name", { role: "AXTextField" })], /eligible visible field/],
	["secure", [element(4, "Name", { role: "AXTextArea", secure: true })], /eligible visible field/],
	["unchanged", [element(4, "Name", { role: "AXTextArea", value: "New" })], /already has/],
] as const)("refuses a %s field without writing", async (_name, elements, error) => {
	const { run, computer, output } = fixture([state([...elements])]);

	await expect(run(["--kind", "field", "--", APP.bundleId, "Name", "New"])).rejects.toThrow(error);

	expect(computer.setValue).not.toHaveBeenCalled();
	expect(output).toEqual([]);
});

it.each([true, false])("writes a single-line field only if live AX confirms it is a web field: %s", async (web) => {
	const search = element(4, "Search", { role: "AXTextField" });
	const page = element(5, null, { role: "AXWebArea", children: [4] });
	const { run, computer, output } = fixture([state([search, page]), state([{ ...search, value: "New" }, page])]);
	computer.isWebElement.mockResolvedValueOnce(web);

	const replay = run(["--kind", "field", "--", APP.bundleId, "Search", "New"]);

	if (web) {
		await replay;
		expect(computer.setValue.mock.calls).toEqual([[APP.pid, 4, "New"]]);
		expect(JSON.parse(output.join(""))).toMatchObject({ verified: true });
	} else {
		await expect(replay).rejects.toThrow(/changing focus/);
		expect(computer.setValue).not.toHaveBeenCalled();
	}
});

it("presses only the visible menu item and verifies new text", async () => {
	const { run, computer, output, targets } = fixture([
		state([
			element(3, "Choose"),
			element(4, "Choose", { role: "AXMenuItem" }),
			element(5, "Choose", { role: "AXMenuItem", frame: { x: 0, y: 80, width: 20, height: 10 } }),
		]),
		state([element(6, null, { role: "AXStaticText", value: "Selected" })]),
	]);

	await run(["--kind", "menu", "--", APP.bundleId, "Choose", "Selected"]);

	expect(computer.performAction.mock.calls).toEqual([[APP.pid, 4, "AXPress"]]);
	expect(targets).toEqual([{ pid: APP.pid, windowId: WINDOW_ID }]);
	expect(JSON.parse(output.join(""))).toEqual({
		ok: true,
		mode: "menu",
		verified: true,
		bundleId: APP.bundleId,
		buttonLabel: "Choose",
		expectedVisibleText: "Selected",
	});
});

it.each([
	["button", [element(4, "Choose")], /visible AXMenuItem/],
	["submenu", [element(4, "Choose", { role: "AXMenuItem", children: [5] })], /visible AXMenuItem/],
	[
		"already visible result",
		[element(4, "Choose", { role: "AXMenuItem" }), element(5, "Selected")],
		/already visible/,
	],
] as const)("does not press a menu with a %s", async (_name, elements, error) => {
	const { run, computer } = fixture([state([...elements])]);

	await expect(run(["--kind", "menu", "--", APP.bundleId, "Choose", "Selected"])).rejects.toThrow(error);

	expect(computer.performAction).not.toHaveBeenCalled();
});

const CARD = element(4, "Card", { role: "AXRow" });
const ARCHIVE = element(5, "Archive", { role: "AXList", frame: { x: 50, y: 20, width: 40, height: 20 } });
const DRAG_ARGS = ["--kind", "drag", "--", APP.bundleId, "Card", "Archive"] as const;

it("sends one window-scoped drag and verifies the named source moved under the destination", async () => {
	const { run, computer, createComputer, output, targets } = fixture([
		state([CARD, ARCHIVE], { windowBounds: BOUNDS }),
		state(
			[
				{ ...ARCHIVE, id: 8, children: [9] },
				{ ...CARD, id: 9, frame: { ...CARD.frame, x: 55, y: 25 } },
			],
			{ windowBounds: BOUNDS },
		),
	]);

	await run(DRAG_ARGS);

	expect(createComputer).toHaveBeenCalledWith(expect.objectContaining({ disableBackgroundActivation: true }));
	expect(computer.drag.mock.calls).toEqual([[{ from: { x: -192.5, y: 55 }, to: { x: -165, y: 65 } }]]);
	expect(targets).toEqual([{ pid: APP.pid, windowId: WINDOW_ID }]);
	expect(JSON.parse(output.join(""))).toEqual({
		ok: true,
		mode: "drag",
		verified: true,
		bundleId: APP.bundleId,
		buttonLabel: "Card",
		expectedVisibleText: "Archive",
	});
});

it.each([
	["missing destination", [CARD]],
	["ambiguous source", [CARD, ARCHIVE, { ...CARD, id: 6 }]],
	["source already in destination", [CARD, element(5, "Archive", { ...ARCHIVE, children: [4] })]],
] as const)("refuses drag without a verifiable move: %s", async (_name, elements) => {
	const { run, computer } = fixture([state([...elements], { windowBounds: BOUNDS })]);

	await expect(run(DRAG_ARGS)).rejects.toThrow(/eligible visible drag|verifiable AX move/);

	expect(computer.drag).not.toHaveBeenCalled();
});

it("refuses a drag when the app AX hit-test cannot confirm the destination", async () => {
	const { run, computer } = fixture([state([CARD, ARCHIVE], { windowBounds: BOUNDS })]);
	computer.elementHitAt.mockResolvedValueOnce({ hit: "target" }).mockResolvedValueOnce({ hit: "unknown" });

	await expect(run(DRAG_ARGS)).rejects.toThrow(/endpoints/);

	expect(computer.drag).not.toHaveBeenCalled();
});

it("does not verify a drag from geometry or unrelated text changes and never repeats the drag", async () => {
	const before = state([CARD, ARCHIVE], { windowBounds: BOUNDS });
	const after = state(
		[{ ...CARD, frame: ARCHIVE.frame }, ARCHIVE, element(6, "Moved to Archive", { role: "AXStaticText" })],
		{ windowBounds: BOUNDS },
	);
	const { run, computer, output } = fixture([before, after, after, after]);

	await expect(run(DRAG_ARGS)).rejects.toThrow(/could not verify/);

	expect(computer.drag).toHaveBeenCalledTimes(1);
	expect(output).toEqual([]);
});

it("returns a verified window for the next step and honors the cursor setting", async () => {
	for (const cursor of [true, false]) {
		const { run, createComputer, output } = fixture([state([element(1, "Run")]), state([element(2, "Complete")])]);
		await run(["--receipt-window", "--", ...PRESS_ARGS], cursor ? ["--json"] : ["--json", "--no-cursor"]);
		expect(createComputer).toHaveBeenCalledWith(expect.objectContaining({ cursorRequested: cursor }));
		expect(JSON.parse(output.join(""))).toMatchObject({ verified: true, windowId: WINDOW_ID });
	}
});

it("binds the initial observation, press and readback to --window-id", async () => {
	const { run, computer, targets } = fixture([state([element(4, "Run")]), state([element(5, "Complete")])]);

	await run(["--window-id", String(WINDOW_ID), "--", ...PRESS_ARGS]);

	expect(computer.getAppState.mock.calls.map(([, options]) => options?.windowId)).toEqual([WINDOW_ID, WINDOW_ID]);
	expect(targets).toEqual([{ pid: APP.pid, windowId: WINDOW_ID }]);
});

it("rejects a different initial window before pressing", async () => {
	const { run, computer } = fixture([state([element(4, "Run")])]);

	await expect(run(["--window-id", "43", "--", ...PRESS_ARGS])).rejects.toThrow(/target window changed/);

	expect(computer.performAction).not.toHaveBeenCalled();
});

it("observes only compact, unambiguous button labels without acting, even while stopped", async () => {
	const controls = [
		element(1, "  Run  ", { value: "never emit AX values" }),
		element(2, "Warning", { role: "AXStaticText" }),
		element(3, "Control\nCode"),
		element(4, "Password", { secure: true }),
		element(5, "Offscreen", { frame: { x: 101, y: 0, width: 10, height: 10 } }),
		element(6, "No press", { actions: [] }),
		element(7, "Duplicate"),
		element(8, "Duplicate"),
		element(9, "x".repeat(161)),
		...Array.from({ length: 40 }, (_, index) => element(10 + index, `Button ${index}`)),
	];
	const { run, computer, output } = fixture([state(controls)], { stop: { status: () => STOPPED } });

	await run(["--observe", APP.bundleId]);

	expect(computer.performAction).not.toHaveBeenCalled();
	expect(computer.getAppState).toHaveBeenCalledTimes(1);
	expect(JSON.parse(output.join(""))).toEqual({
		ok: true,
		mode: "observe",
		bundleId: APP.bundleId,
		buttonLabels: ["  Run  ", ...Array.from({ length: 31 }, (_, index) => `Button ${index}`)],
	});
});

it.each([
	["ambiguous buttons", [element(4, "Run"), element(5, "Run")], /exactly one visible AXButton/],
	["unsupported actions", [element(4, "Run", { actions: ["AXShowMenu"] })], /exactly one visible AXButton/],
	["a value but no exact button label", [element(4, "run", { value: "Run" })], /exactly one visible AXButton/],
	["existing expected text", [element(4, "Run"), element(5, "Complete")], /already visible/],
] as const)("refuses %s before sending any action", async (_name, elements, error) => {
	const { run, computer, output } = fixture([state([...elements])]);

	await expect(run(PRESS_ARGS)).rejects.toThrow(error);

	expect(computer.performAction).not.toHaveBeenCalled();
	expect(computer.close).toHaveBeenCalledTimes(1);
	expect(output).toEqual([]);
});

it("does not treat unrelated, partial, unframed or secure text as verification or retry the press", async () => {
	const before = state([element(4, "Run")]);
	const unrelated = state([
		element(5, "Complete now"),
		element(6, "complete"),
		element(7, "Complete", { frame: { x: 0, y: 0, width: 0, height: 0 } }),
		element(8, null, { value: "Complete", secure: true }),
	]);
	const { run, computer, output } = fixture([before, unrelated, unrelated, unrelated]);

	await expect(run(PRESS_ARGS)).rejects.toThrow(/could not verify/);

	expect(computer.performAction).toHaveBeenCalledTimes(1);
	expect(computer.getAppState).toHaveBeenCalledTimes(4);
	expect(output).toEqual([]);
});

it.each([
	["a different window", { windowId: 43 }, /target window changed/],
	["a different app", { bundleId: "com.example.other" }, /target app changed/],
	["a truncated tree", { elementsTruncated: true }, /AX tree truncated/],
] as const)(
	"does not verify readback from %s even if the expected text is present",
	async (_name, overrides, error) => {
		const { run, computer, output } = fixture([
			state([element(4, "Run")]),
			state([element(5, "Complete")], overrides),
		]);

		await expect(run(PRESS_ARGS)).rejects.toThrow(error);

		expect(computer.performAction).toHaveBeenCalledTimes(1);
		expect(computer.close).toHaveBeenCalledTimes(1);
		expect(output).toEqual([]);
	},
);

it.each([
	["missing window", { windowless: true }, /missing target window/],
	["truncated tree", { elementsTruncated: true }, /AX tree truncated.*4096/],
	["timed-out tree", { elementsTruncated: true, readTimedOut: true }, /AX tree read timed out/],
	[
		"unavailable accessibility",
		{ axAvailable: false, axUnavailable: "accessibility-permission" },
		/AX window content unavailable.*accessibility-permission/,
	],
] as const)("reports %s distinctly and refuses to press even a matching button", async (_name, flags, error) => {
	const { run, computer, output } = fixture([state([element(4, "Run")], flags)]);

	await expect(run(PRESS_ARGS)).rejects.toThrow(error);

	expect(computer.performAction).not.toHaveBeenCalled();
	expect(output).toEqual([]);
});

it("checks the machine stop switch again after observing and before pressing", async () => {
	let checked = false;
	const stop: StopStatusSource = {
		status: () => {
			if (checked) return STOPPED;
			checked = true;
			return { stopped: false };
		},
	};
	const { run, computer, output } = fixture([state([element(4, "Run")])], { stop });

	await expect(run(PRESS_ARGS)).rejects.toThrow(describeUserStop(STOPPED));

	expect(computer.getAppState).toHaveBeenCalledTimes(1);
	expect(computer.performAction).not.toHaveBeenCalled();
	expect(output).toEqual([]);
});

it.each([
	["stop", PRESS_ARGS, { stop: { status: () => STOPPED } }, describeUserStop(STOPPED)],
	["approval before action", PRESS_ARGS, { approval: new AppApprovalStore([]) }, /needs your approval/],
	[
		"approval before observation",
		["--observe", APP.bundleId],
		{ approval: new AppApprovalStore([]) },
		/needs your approval/,
	],
	[
		"exact bundle ID",
		["com.example", "Run", "Complete"],
		{ approval: new AppApprovalStore() },
		/exactly one running app/,
	],
	[
		"unique running process",
		PRESS_ARGS,
		{ runningApps: async () => [APP, { ...APP, pid: 124 }] },
		/exactly one running app/,
	],
	["nonempty readback", [APP.bundleId, "Run", " "], {}, /expectedVisibleText/],
	["observe arity", ["--observe", APP.bundleId, "Run"], {}, /bundleId alone/],
	["kind with standalone observe", ["--observe", "--kind", "field", APP.bundleId], {}, /no --kind/],
	["unknown kind", ["--kind", "click", ...PRESS_ARGS], {}, /--kind must be/],
	["invalid window ID", ["--window-id", "4.2", ...PRESS_ARGS], {}, /positive WindowServer ID/],
	["excess arguments", [...PRESS_ARGS, "extra"], {}, /too many arguments/],
	["no arbitrary action option", [...PRESS_ARGS, "--action", "AXRaise"], {}, /unknown option/],
] as const)("enforces %s before opening an AX session", async (_name, args, deps, error) => {
	const { run, createComputer, output } = fixture([], deps);

	await expect(run(args)).rejects.toThrow(error);

	expect(createComputer).not.toHaveBeenCalled();
	expect(output).toEqual([]);
});

it.each([
	[[], /requires --json/],
	[["--json", "--target-pid", "999"], /positional bundleId/],
] as const)("refuses an unsafe global invocation with flags %j", async (flags, error) => {
	const { run, createComputer, output } = fixture([]);

	await expect(run(PRESS_ARGS, [...flags])).rejects.toThrow(error);

	expect(createComputer).not.toHaveBeenCalled();
	expect(output).toEqual([]);
});

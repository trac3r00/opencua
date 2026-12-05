import { beforeEach, describe, expect, it } from "bun:test";
import { forAllAsync, vi } from "@opencua/test-support";
import type { Gen } from "@opencua/test-support";

interface TestWindow {
	readonly id: number;
	readonly owner: { readonly processId: number };
	readonly bounds: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
}

interface Pt {
	readonly x: number;
	readonly y: number;
}

interface MouseCall {
	readonly kind: string;
	readonly position: Pt;
	readonly targetPid?: number | undefined;
	readonly targetWindow?: { readonly id: number } | undefined;
}

interface Guard {
	readonly previousPsn: Buffer;
	readonly targetPsn: Buffer;
}

const state = vi.hoisted(() => ({
	log: [] as string[],
	mouse: [] as MouseCall[],
	windows: [] as TestWindow[],
	guard: null as Guard | null,
}));

const spies = vi.hoisted(() => ({
	activateWindowWithoutRaise: vi.fn(() => true),
	activateApplication: vi.fn(() => true),
	setProcessAppActive: vi.fn((_psn: Buffer, windowId: number, active: boolean) => {
		state.log.push(`active:${String(active)}:${String(windowId)}`);
		return true;
	}),
	postMouseEvent: vi.fn((call: MouseCall) => {
		state.mouse.push(call);
		state.log.push(`mouse:${call.kind}:${String(call.position.x)},${String(call.position.y)}`);
	}),
	postScrollEvent: vi.fn(() => {
		state.log.push("scroll");
	}),
	postKeyboardEvent: vi.fn(),
	postUnicodeText: vi.fn(),
	getCurrentCursorPosition: vi.fn(() => ({ x: 1, y: 2 })),
	warpCursorPosition: vi.fn(),
}));

vi.mock("get-windows", () => ({ openWindows: () => Promise.resolve(state.windows) }));
vi.mock("./macos-ffi/lock-screen.js", () => ({ isScreenLocked: () => false }));
const actualWorkspace = { ...(await import("./macos-ffi/workspace.js")) };
vi.mock("./macos-ffi/workspace.js", () => ({ ...actualWorkspace, activateApplication: spies.activateApplication }));
vi.mock("./macos-ffi/skylight.js", () => ({
	focusGuardFor: () => state.guard,
	setProcessAppActive: spies.setProcessAppActive,
	frontProcessSerialNumber: () => null,
	activateWindowWithoutRaise: spies.activateWindowWithoutRaise,
}));
vi.mock("./macos-ffi/coregraphics.js", () => ({
	K_CG_EVENT_FLAG_MASK_ALTERNATE: 0x00080000,
	K_CG_EVENT_FLAG_MASK_COMMAND: 0x00100000,
	K_CG_EVENT_FLAG_MASK_CONTROL: 0x00040000,
	K_CG_EVENT_FLAG_MASK_SHIFT: 0x00020000,
	getCurrentCursorPosition: spies.getCurrentCursorPosition,
	postKeyboardEvent: spies.postKeyboardEvent,
	postMouseEvent: spies.postMouseEvent,
	postScrollEvent: spies.postScrollEvent,
	postUnicodeText: spies.postUnicodeText,
	warpCursorPosition: spies.warpCursorPosition,
}));

const input = await import("./macos-input.js");
const { setOpenWindowsSourceForTesting } = await import("./macos-open-windows.js");
setOpenWindowsSourceForTesting(() => undefined);
input.setFocusStealWatcherForTesting(() => undefined);
input.setOnscreenWindowIdsSourceForTesting(() => state.windows.map((window) => window.id));
input.setScreenLayoutSourceForTesting(() => ({
	displays: [{ x: 0, y: 0, width: 1200, height: 1000 }],
	windows: state.windows.map((window) => window.bounds),
}));

type Modifier = "command" | "shift" | "option" | "control";

type Op =
	| { readonly kind: "click"; readonly at: Pt; readonly button: "left" | "right" | "middle" }
	| { readonly kind: "doubleClick"; readonly at: Pt }
	| { readonly kind: "drag"; readonly from: Pt; readonly to: Pt }
	| { readonly kind: "scroll"; readonly at: Pt };

interface Scenario {
	readonly pid: number;
	readonly windows: TestWindow[];
	readonly op: Op;
	readonly modifiers: Modifier[];
}

function scenarioGen(withScroll: boolean, withModifiers: boolean): Gen<Scenario> {
	return (random) => {
		const pid = random.pick([1, 2, 100, 4242, 99999, random.int(3, 60000)]);
		const target: TestWindow = {
			id: random.int(500, 600),
			owner: { processId: pid },
			bounds: {
				x: random.int(0, 500),
				y: random.int(0, 500),
				width: random.int(20, 400),
				height: random.int(20, 400),
			},
		};
		const others: TestWindow[] = Array.from({ length: random.int(0, 3) }, (_, index) => ({
			id: 700 + index,
			owner: { processId: random.bool() ? pid : pid + 1 },
			bounds: {
				x: random.int(0, 900),
				y: random.int(0, 900),
				width: random.int(0, 300),
				height: random.int(0, 300),
			},
		}));
		const inside = (): Pt => ({
			x: random.int(target.bounds.x + 1, target.bounds.x + target.bounds.width - 1),
			y: random.int(target.bounds.y + 1, target.bounds.y + target.bounds.height - 1),
		});
		const kinds: Op["kind"][] = withScroll
			? ["click", "doubleClick", "drag", "scroll"]
			: ["click", "doubleClick", "drag"];
		const kind = random.pick(kinds);
		let op: Op;
		if (kind === "click") op = { kind, at: inside(), button: random.pick(["left", "right", "middle"] as const) };
		else if (kind === "doubleClick") op = { kind, at: inside() };
		else if (kind === "drag") op = { kind, from: inside(), to: inside() };
		else op = { kind, at: inside() };
		const all: Modifier[] = ["command", "shift", "option", "control"];
		const modifiers = withModifiers ? all.filter(() => random.bool()) : [];
		return { pid, windows: [target, ...others], op, modifiers };
	};
}

function startOf(op: Op): Pt {
	return op.kind === "drag" ? op.from : op.at;
}

async function run(scenario: Scenario): Promise<void> {
	state.windows = scenario.windows;
	state.log.length = 0;
	state.mouse.length = 0;
	const controller = new input.MacOSInputController(
		scenario.pid,
		undefined,
		() => false,
		undefined,
		"background",
		true,
	);
	try {
		const op = scenario.op;
		const modifiers = scenario.modifiers.length === 0 ? undefined : scenario.modifiers;
		if (op.kind === "click") await controller.click(op.at, op.button, modifiers);
		else if (op.kind === "doubleClick") await controller.doubleClick(op.at, modifiers);
		else if (op.kind === "drag")
			await controller.drag(
				modifiers === undefined
					? { from: op.from, to: op.to, duration: 0 }
					: { from: op.from, to: op.to, duration: 0, modifiers },
			);
		else
			await controller.scroll(
				modifiers === undefined
					? { direction: "down", amount: 1, position: op.at }
					: { direction: "down", amount: 1, position: op.at, modifiers },
			);
	} finally {
		controller.close();
	}
}

function checkTargeted(scenario: Scenario): void {
	const pidIds = scenario.windows
		.filter((window) => window.owner.processId === scenario.pid)
		.map((window) => window.id);
	expect(spies.activateWindowWithoutRaise).not.toHaveBeenCalled();
	expect(state.mouse.length).toBeGreaterThan(0);
	expect(state.mouse[0]?.kind).toBe("down");
	for (const event of state.mouse) {
		expect(event.targetPid).toBe(scenario.pid);
		expect(pidIds).toContain(event.targetWindow?.id ?? -1);
	}
}

describe("#given a background MacOSInputController with a target pid", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		state.guard = null;
	});

	it("#given targeted gestures #when run against faked modules #then no window is keyed and each starts with down carrying the pid and its window (fix 1734fc0)", async () => {
		const result = await forAllAsync(
			scenarioGen(false, false),
			async (scenario) => {
				spies.activateWindowWithoutRaise.mockClear();
				await run(scenario);
				checkTargeted(scenario);
			},
			{ cases: 40 },
		);
		expect(result.cases).toBe(40);
	});

	it("#given targeted pointer operations #when run on a pid controller #then nothing activates and only the operation's own events are posted (fix b764068)", async () => {
		const result = await forAllAsync(
			scenarioGen(false, false),
			async (scenario) => {
				spies.activateWindowWithoutRaise.mockClear();
				await run(scenario);
				checkTargeted(scenario);
				const kinds = state.mouse.map((event) => event.kind);
				if (scenario.op.kind === "click") expect(kinds).toEqual(["down", "up"]);
				else expect(kinds.includes("move")).toBe(false);
				expect(kinds[kinds.length - 1]).toBe("up");
			},
			{ cases: 40 },
		);
		expect(result.cases).toBe(40);
	});

	it("#given an app behind the frontmost one #when any background gesture runs with any modifiers #then the app is told active before the first gesture event, wheel only when modified (fix 338c832)", async () => {
		const result = await forAllAsync(
			scenarioGen(true, true),
			async (scenario) => {
				state.guard = { previousPsn: Buffer.alloc(8, 1), targetPsn: Buffer.alloc(8, 2) };
				spies.activateApplication.mockClear();
				await run(scenario);
				const start = startOf(scenario.op);
				const activeAt = state.log.findIndex((entry) => entry.startsWith("active:true:"));
				const gestureAt =
					scenario.op.kind === "scroll"
						? state.log.indexOf("scroll")
						: state.log.findIndex(
								(entry) =>
									entry.startsWith("mouse:") && entry.endsWith(`:${String(start.x)},${String(start.y)}`),
							);
				expect(gestureAt).toBeGreaterThanOrEqual(0);
				const wantsActivation = scenario.op.kind !== "scroll" || scenario.modifiers.length > 0;
				if (wantsActivation) {
					expect(activeAt).toBeGreaterThanOrEqual(0);
					expect(activeAt).toBeLessThan(gestureAt);
				} else {
					expect(activeAt).toBe(-1);
				}
				expect(spies.activateApplication).not.toHaveBeenCalled();
			},
			{ cases: 40 },
		);
		expect(result.cases).toBe(40);
	});
});

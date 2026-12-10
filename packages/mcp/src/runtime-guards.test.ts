import { describe, expect, it } from "bun:test";
import { type GuardedComputerInterface, MacroExecutor, type MacroMatch } from "@opencua/core";
import {
	type RuntimeGuardFlags,
	runtimeGuardFlagsFromEnvironment,
	withRuntimeGuards,
	withTaskGovernance,
} from "./runtime-guards.js";
import type { ReversibilityVerdict } from "./task-governance.js";
import type { ToctouDeps, WindowAtPoint } from "./toctou-gate.js";

const PID = 42;
const POINT = { x: 120, y: 80 };

function fakeComputer(options: { readonly menus?: boolean } = {}): {
	readonly sent: string[];
	readonly computer: GuardedComputerInterface;
} {
	const sent: string[] = [];
	const record =
		(method: string) =>
		async (..._args: unknown[]): Promise<void> => {
			sent.push(method);
		};
	const computer = {
		preflightInput: async () => ({ ok: true }),
		getInputObservation: () => undefined,
		click: record("click"),
		type: record("type"),
		key: record("key"),
		pressAtPosition: async (): Promise<boolean> => {
			sent.push("pressAtPosition");
			return true;
		},
		...(options.menus === false
			? {}
			: {
					invokeMenu: async (_pid: number, path: readonly string[]): Promise<{ readonly path: string }> => {
						sent.push(`invokeMenu:${path.join(">")}`);
						return { path: path.join(">") };
					},
				}),
	};
	return { sent, computer: computer as unknown as GuardedComputerInterface };
}

async function invokeMenu(computer: GuardedComputerInterface, path: readonly string[]): Promise<unknown> {
	const method: unknown = Reflect.get(computer, "invokeMenu");
	if (typeof method !== "function") throw new Error("the computer has no invokeMenu");
	return await Reflect.apply(method, computer, [PID, path]);
}

const OFF: RuntimeGuardFlags = { toctouGate: false, taskGovernance: false, speculativeMacros: false };
const ON: RuntimeGuardFlags = { toctouGate: true, taskGovernance: true, speculativeMacros: true };

describe("runtimeGuardFlagsFromEnvironment", () => {
	it("#given no guard variables #when the flags are read #then every guard is off", () => {
		expect(runtimeGuardFlagsFromEnvironment({})).toEqual(OFF);
	});

	it.each(["1", "true", "on", " On ", "TRUE"])(
		"#given every guard variable set to %p #then every guard is on",
		(value) => {
			const env = {
				OPENCUA_TOCTOU_GATE: value,
				OPENCUA_TASK_GOVERNANCE: value,
				OPENCUA_SPECULATIVE_MACROS: value,
			};
			expect(runtimeGuardFlagsFromEnvironment(env)).toEqual(ON);
		},
	);

	it.each(["0", "off", "false", "", "yes"])(
		"#given every guard variable set to %p #then every guard is off",
		(value) => {
			const env = {
				OPENCUA_TOCTOU_GATE: value,
				OPENCUA_TASK_GOVERNANCE: value,
				OPENCUA_SPECULATIVE_MACROS: value,
			};
			expect(runtimeGuardFlagsFromEnvironment(env)).toEqual(OFF);
		},
	);

	it("#given one guard variable on #then only that guard is on", () => {
		expect(runtimeGuardFlagsFromEnvironment({ OPENCUA_TASK_GOVERNANCE: "1" })).toEqual({
			...OFF,
			taskGovernance: true,
		});
	});
});

describe("withTaskGovernance", () => {
	it("#given reversible input #when it is sent #then it reaches the computer once and nothing is blocked", async () => {
		const { sent, computer } = fakeComputer();
		const blocked: ReversibilityVerdict[] = [];
		const governed = withTaskGovernance(computer, { onBlocked: (verdict) => blocked.push(verdict) });
		await governed.type("hello");
		await governed.key("n", { modifiers: ["command"] });
		await invokeMenu(governed, ["File", "New Note"]);
		expect(sent).toEqual(["type", "key", "invokeMenu:File>New Note"]);
		expect(blocked).toEqual([]);
	});

	it("#given a pointer press that names no label #when it is sent #then it passes and its result comes back", async () => {
		const { sent, computer } = fakeComputer();
		const governed = withTaskGovernance(computer);
		await governed.click(POINT);
		expect(await governed.pressAtPosition(PID, POINT)).toBe(true);
		expect(sent).toEqual(["click", "pressAtPosition"]);
	});

	it("#given a shortcut that deletes without the Trash #when it is sent unconfirmed #then nothing is sent and the consequence is reported", async () => {
		const { sent, computer } = fakeComputer();
		const blocked: ReversibilityVerdict[] = [];
		const governed = withTaskGovernance(computer, { onBlocked: (verdict) => blocked.push(verdict) });
		await expect(governed.key("delete", { modifiers: ["command", "option"] })).rejects.toMatchObject({
			code: "CONFIRMATION_REQUIRED",
			delivery: "not_sent",
			retry: "never",
			evidence: {
				tool: "press_keys",
				tier: "irreversible",
				consequence: "Pressing cmd+delete+option deletes the selection for good.",
			},
		});
		expect(sent).toEqual([]);
		expect(blocked).toEqual([expect.objectContaining({ tier: "irreversible", requiresConfirmation: true })]);
	});

	it("#given a menu item that sends #when it is invoked unconfirmed #then it is refused with the press's consequence", async () => {
		const { sent, computer } = fakeComputer();
		const governed = withTaskGovernance(computer);
		await expect(invokeMenu(governed, ["Message", "Send"])).rejects.toMatchObject({
			code: "CONFIRMATION_REQUIRED",
			evidence: {
				tool: "invoke_menu",
				args: { pid: PID, path: ["Message", "Send"] },
				consequence: 'Pressing "Send" commits it; it cannot be undone from here.',
			},
		});
		expect(sent).toEqual([]);
	});

	it("#given the person confirmed the consequence #when irreversible input is sent #then it goes out", async () => {
		const { sent, computer } = fakeComputer();
		const asked: string[] = [];
		const governed = withTaskGovernance(computer, {
			confirm: (verdict) => {
				asked.push(verdict.consequence);
				return true;
			},
		});
		expect(await invokeMenu(governed, ["Message", "Send"])).toEqual({ path: "Message>Send" });
		expect(sent).toEqual(["invokeMenu:Message>Send"]);
		expect(asked).toHaveLength(1);
	});

	it("#given a computer without an optional input method #when it is governed #then the method stays absent", () => {
		const { computer } = fakeComputer({ menus: false });
		expect(Reflect.get(withTaskGovernance(computer), "invokeMenu")).toBeUndefined();
	});
});

function screenWith(front: WindowAtPoint): ToctouDeps & { readonly reads: string[] } {
	const reads: string[] = [];
	return {
		reads,
		capturePatch: () => null,
		windowAt: () => {
			reads.push("windowAt");
			return front;
		},
		resolveElement: () => null,
		now: () => 0,
	};
}

function newNoteMacro(): MacroExecutor {
	const executor = new MacroExecutor();
	executor.register({
		id: "new-note",
		anchor: { tool: "invoke_menu", args: { path: ["File", "New Note"] } },
		suffix: [
			{ tool: "get_app_state", args: {}, effect: "read-only" },
			{ tool: "type_text", args: { text: "title" }, effect: "reversible" },
		],
	});
	return executor;
}

describe("withRuntimeGuards", () => {
	it("#given every guard off #when the computer is guarded #then it is the very same object with no handles", () => {
		const { computer } = fakeComputer();
		const guards = withRuntimeGuards(computer, {
			flags: OFF,
			toctouDeps: screenWith({ pid: PID, windowId: 7 }),
			macroExecutor: newNoteMacro(),
		});
		expect(guards).toEqual({ computer });
		expect(guards.computer).toBe(computer);
	});

	it("#given the TOCTOU and macro flags on without their dependencies #then the computer is not wrapped", () => {
		const { computer } = fakeComputer();
		const guards = withRuntimeGuards(computer, { flags: { ...ON, taskGovernance: false } });
		expect(guards).toEqual({ computer });
		expect(guards.computer).toBe(computer);
	});

	it("#given every guard on #when input is sent #then each layer runs once in order and reports its outcome", async () => {
		const { sent, computer } = fakeComputer();
		const screen = screenWith({ pid: 999, windowId: 3 });
		const matches: MacroMatch[] = [];
		const executor = newNoteMacro();
		const guards = withRuntimeGuards(computer, {
			flags: ON,
			toctouDeps: screen,
			macroExecutor: executor,
			onMacroMatch: (match) => matches.push(match),
		});
		expect(guards.macroExecutor).toBe(executor);
		const gate = guards.toctouGate;
		if (gate === undefined) throw new Error("the TOCTOU gate is on but was not returned");

		gate.arm({ pid: PID, windowId: 7, point: POINT });
		await expect(guards.computer.pressAtPosition(PID, POINT)).rejects.toMatchObject({ code: "TOCTOU_BLOCKED" });
		expect(sent).toEqual([]);

		await expect(invokeMenu(guards.computer, ["Message", "Send"])).rejects.toMatchObject({
			code: "CONFIRMATION_REQUIRED",
		});
		expect(sent).toEqual([]);
		expect(matches).toEqual([]);

		await invokeMenu(guards.computer, ["File", "New Note"]);
		expect(await guards.computer.pressAtPosition(PID, POINT)).toBe(true);
		expect(sent).toEqual(["invokeMenu:File>New Note", "pressAtPosition"]);
		expect(screen.reads).toEqual(["windowAt"]);
		expect(matches).toEqual([
			{
				macroId: "new-note",
				bindings: {},
				speculativeSuffix: [
					{ tool: "get_app_state", args: {}, effect: "read-only" },
					{ tool: "type_text", args: { text: "title" }, effect: "reversible" },
				],
				stop: "suffix-complete",
				remainingSteps: 0,
			},
		]);
	});

	it("#given only governance on #when reversible input is sent #then it reaches the computer exactly once", async () => {
		const { sent, computer } = fakeComputer();
		const guards = withRuntimeGuards(computer, { flags: { ...OFF, taskGovernance: true } });
		expect(guards.computer).not.toBe(computer);
		expect(guards.toctouGate).toBeUndefined();
		await guards.computer.type("x");
		expect(sent).toEqual(["type"]);
	});
});

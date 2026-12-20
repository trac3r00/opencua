import { describe, expect, it, mock } from "bun:test";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { GuardedComputerInterface, InputObservation } from "@opencua/core";
import { exhaustive, forAllAsync, gen } from "@opencua/test-support";
import type { GuardedSession } from "./guarded-session.js";
import type { RunStep } from "./tool-schemas.js";

const coreCalls: string[] = [];
let personPresent = false;

const actualCore = await import("@opencua/core");
const actualLedger = await import("./cleanup-ledger.js");

mock.module("@opencua/core", () => ({
	...actualCore,
	readUserPresence: () => ({
		present: personPresent,
		thresholdSeconds: 300,
		away: personPresent ? undefined : "idle",
	}),
	invokeMenu: async () => {
		coreCalls.push("invokeMenu");
		return { resolvedPath: ["core"], action: "core" };
	},
	readClipboard: () => {
		coreCalls.push("readClipboard");
		return { types: ["core"] };
	},
	setWindowFrame: async () => {
		coreCalls.push("setWindowFrame");
		return { requested: { x: 0, y: 0, width: 1, height: 1 }, applied: null, verified: false, attempts: 0 };
	},
	writeClipboard: () => {
		coreCalls.push("writeClipboard");
		return { written: "core" };
	},
}));

mock.module("./cleanup-ledger.js", () => ({
	...actualLedger,
	cleanupLedger: { noteFrameChange: () => undefined },
}));

const { dispatchPowerStep, registerPowerTools } = await import("./power-tools.js");

it("does not move a window over the person's desktop while they are present", async () => {
	personPresent = true;
	coreCalls.length = 0;
	try {
		const step = { type: "set_window_frame", x: 0, y: 0, width: 800, height: 600 } as const;
		await expect(dispatchPowerStep({} as GuardedComputerInterface, step, 42, observation)).rejects.toMatchObject({
			code: "USER_PRESENT_WOULD_RAISE",
			delivery: "not_sent",
		});
		await expect(
			dispatchPowerStep(goodComputer() as unknown as GuardedComputerInterface, step, 42, observation),
		).rejects.toMatchObject({ code: "USER_PRESENT_WOULD_RAISE", delivery: "not_sent" });
		expect(coreCalls).toEqual([]);
	} finally {
		personPresent = false;
	}
});

it("stops between position and size without declaring a partial write safe to replay", () => {
	const guard = actualLedger.frameWriteGuard();
	guard();
	personPresent = true;
	try {
		expect(guard).toThrow(expect.objectContaining({ delivery: "sent", retry: "unsafe" }));
	} finally {
		personPresent = false;
	}
});

type Handler = (input: unknown) => Promise<unknown>;
interface Schema {
	safeParse(value: unknown): { success: boolean; data?: unknown };
}
interface Registered {
	readonly schema: Schema;
	readonly handler: Handler;
}

const observation = {
	windowId: 7,
	windowBounds: { x: 10, y: 20, width: 300, height: 200 },
} as unknown as InputObservation;

function goodComputer(): Record<string, unknown> {
	return {
		invokeMenu: async () => ({ resolvedPath: ["File"], action: "press" }),
		setWindowFrame: async () => ({
			requested: { x: 1, y: 2, width: 3, height: 4 },
			applied: null,
			verified: true,
			attempts: 1,
		}),
		writeClipboard: () => ({ written: "stub" }),
		readClipboard: () => ({ types: ["stub"] }),
	};
}

function setup(computer: Record<string, unknown>, result: Record<string, unknown>) {
	const tools = new Map<string, Registered>();
	const actions: unknown[] = [];
	const server = {
		registerTool: (name: string, config: { inputSchema: Schema }, handler: Handler) => {
			tools.set(name, { schema: config.inputSchema, handler });
		},
	};
	const session = {
		mutate: async (
			_token: string,
			_app: string,
			_preflight: () => undefined,
			action: (pid: number, obs: InputObservation) => Promise<unknown>,
		) => {
			actions.push(await action(42, observation));
			return result;
		},
	};
	registerPowerTools(
		server as unknown as McpServer,
		session as unknown as GuardedSession,
		computer as unknown as GuardedComputerInterface,
	);
	return { tools, actions };
}

function tool(tools: Map<string, Registered>, name: string): Registered {
	const found = tools.get(name);
	if (found === undefined) throw new Error(`tool ${name} not registered`);
	return found;
}

const base = { app: "A", observation_token: "t" };
const toolInputs: Record<string, unknown> = {
	invoke_menu: { ...base, path: ["File"] },
	set_window_frame: { ...base, x: 1, y: 2, width: 3, height: 4 },
	clipboard_write: { ...base, text: "x" },
	clipboard_clear: { ...base },
};

describe("power-tools properties", () => {
	it("#given a mutate result carrying isError or structuredContent #when a power tool appends its report #then the returned result still carries those fields (invariant inv-1461)", async () => {
		const run = await forAllAsync(
			gen.record({
				tool: gen.pick(["invoke_menu", "set_window_frame", "clipboard_write", "clipboard_clear"]),
				isError: gen.bool(),
				structured: gen.bool(),
				effect: gen.pick(["confirmed", "observed_change", "unverifiable", "none"]),
				texts: gen.array(gen.string()),
			}),
			async (value) => {
				// A mutate result opens with the action's JSON; anything after it is free text.
				const action = JSON.stringify({ app: "Notes", effect: value.effect });
				const result: Record<string, unknown> = {
					content: [action, ...value.texts].map((text) => ({ type: "text", text })),
				};
				if (value.isError) result["isError"] = true;
				if (value.structured) result["structuredContent"] = { k: 1 };
				const { tools } = setup(goodComputer(), result);
				const out = (await tool(tools, value.tool).handler(toolInputs[value.tool])) as Record<string, unknown>;
				expect(out["isError"]).toBe(result["isError"]);
				expect(out["structuredContent"]).toEqual(result["structuredContent"]);
			},
			{ cases: 100 },
		);
		expect(run.cases).toBe(100);
	});

	it("#given any combination of text image_path file_path #when parsed by the clipboard_write schema and dispatched #then accepted inputs never hit the clipboardInput throw and others are rejected (invariant inv-1462)", async () => {
		const field = gen.pick<string | undefined>([undefined, "", "/tmp/x.png", "rel/é😀"]);
		const run = await forAllAsync(
			gen.tuple(field, field, field),
			async ([text, imagePath, filePath]) => {
				const input: Record<string, unknown> = { ...base };
				if (text !== undefined) input["text"] = text;
				if (imagePath !== undefined) input["image_path"] = imagePath;
				if (filePath !== undefined) input["file_path"] = filePath;
				const defined = [text, imagePath, filePath].filter((v) => v !== undefined).length;
				const { tools } = setup(goodComputer(), { content: [] });
				const writeTool = tool(tools, "clipboard_write");
				const parsed = writeTool.schema.safeParse(input);
				expect(parsed.success).toBe(defined === 1);
				if (parsed.success) {
					await writeTool.handler(parsed.data);
					const step = { ...input, type: "clipboard_write" } as unknown as RunStep;
					const dispatched = await dispatchPowerStep(
						goodComputer() as unknown as GuardedComputerInterface,
						step,
						42,
						observation,
					);
					expect(dispatched).toBeDefined();
				}
			},
			{ cases: 64 },
		);
		expect(run.cases).toBe(64);
	});

	it.failing(
		"#given a computer extension method that returns nullish #when a power step or tool runs #then the core fallback is never invoked (invariant inv-1464)",
		async () => {
			const run = await forAllAsync(
				gen.tuple(
					gen.pick(["invokeMenu", "setWindowFrame", "writeClipboard", "readClipboard"]),
					gen.pick<null | undefined>([undefined, null]),
				),
				async ([method, returned]) => {
					coreCalls.length = 0;
					const computer = goodComputer();
					computer[method] = () => returned;
					const asComputer = computer as unknown as GuardedComputerInterface;
					if (method === "readClipboard") {
						const { tools } = setup(computer, { content: [] });
						await tool(tools, "clipboard_read").handler({});
					} else {
						const steps: Record<string, unknown> = {
							invokeMenu: { type: "invoke_menu", path: ["File"] },
							setWindowFrame: { type: "set_window_frame", x: 1, y: 2, width: 3, height: 4 },
							writeClipboard: { type: "clipboard_write", text: "x" },
						};
						await dispatchPowerStep(asComputer, steps[method] as RunStep, 42, observation);
					}
					expect(coreCalls).toEqual([]);
				},
				{ cases: 40 },
			);
			expect(run.cases).toBe(40);
		},
	);

	it("#given every step type discriminant #when dispatchPowerStep runs with a full stub computer #then only the three power steps return the same route and delivery as their standalone tools (invariant inv-1467)", async () => {
		const types = [
			"invoke_menu",
			"set_window_frame",
			"clipboard_write",
			"clipboard_read",
			"clipboard_clear",
			"click",
			"type_text",
			"press_key",
			"scroll",
			"wait",
			"",
		] as const;
		const fields: Record<string, Record<string, unknown>> = {
			invoke_menu: { path: ["File"] },
			set_window_frame: { x: 1, y: 2, width: 3, height: 4 },
			clipboard_write: { text: "x" },
		};
		const dispatched = new Map<string, unknown>();
		const standalone = new Map<string, unknown>();
		for (const type of types) {
			const step = { type, ...(fields[type] ?? {}) } as unknown as RunStep;
			const out = await dispatchPowerStep(
				goodComputer() as unknown as GuardedComputerInterface,
				step,
				42,
				observation,
			);
			dispatched.set(type, out === undefined ? undefined : { route: out.route, delivery: out.delivery });
			if (fields[type] !== undefined) {
				const { tools, actions } = setup(goodComputer(), { content: [] });
				await tool(tools, type).handler(toolInputs[type]);
				standalone.set(type, actions[0]);
			}
		}
		const expected: Record<string, unknown> = {
			invoke_menu: { route: "accessibility", delivery: "background" },
			set_window_frame: { route: "synthetic_events", delivery: "background" },
			clipboard_write: { route: "synthetic_events", delivery: "not_applicable" },
		};
		const run = exhaustive([types], (type) => {
			const want = expected[type];
			expect(dispatched.get(type)).toEqual(want);
			if (want !== undefined) expect(standalone.get(type)).toEqual(want);
		});
		expect(run.cases).toBe(types.length);
	});
});

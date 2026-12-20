import { describe, expect, it, mock } from "bun:test";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { GuardedComputerInterface } from "@opencua/core";
import { exhaustive } from "@opencua/test-support";
import { MUTATION_CONTRACT } from "./desktop-mutation-tools.js";
import type { GuardedSession } from "./guarded-session.js";
import type { ScreenSession } from "./screen-session.js";
import type { SystemUiSession } from "./system-ui-session.js";

const clickActions: unknown[] = [];

mock.module("@opencua/core", () => ({
	parseElementIndex: (value: unknown) => Number(value),
	parseKeyChord: () => ({ key: "", modifiers: [] }),
	systemUiTargetOf: () => undefined,
}));
mock.module("./screen-session.js", () => ({
	screenTargetOf: () => undefined,
	handOffToWindow: () => Promise.reject(new Error("no screen in this test")),
}));
mock.module("./guarded-session.js", () => ({
	assertEditableElement: () => undefined,
	validateElement: () => undefined,
	validateKeyboardTarget: () => undefined,
}));
mock.module("./mutation-actions.js", () => ({
	click: (...args: unknown[]) => {
		clickActions.push(args[4]);
		return Promise.resolve({ route: "pointer", delivery: "background" });
	},
	clickResolvedTarget: () => Promise.resolve({}),
	drag: () => Promise.resolve({}),
	performSecondaryAction: async (
		computer: { performAction(pid: number, index: number, action: string): Promise<void> },
		pid: number,
		index: number,
		action: string,
	) => {
		await computer.performAction(pid, index, action);
		return { route: "accessibility", delivery: "background" };
	},
	pressKeys: () => Promise.resolve({}),
	pinch: () => Promise.resolve({}),
	scroll: () => Promise.resolve({}),
	selectText: () => Promise.resolve({}),
	typeText: () => Promise.resolve({}),
	validateClick: () => undefined,
	validateDrag: () => undefined,
	validatePinch: () => undefined,
}));
mock.module("./step-actions.js", () => ({
	createRunStepDriver: () => ({}),
	expectFromInput: () => undefined,
}));
mock.module("./tool-schemas.js", () => ({
	clickSchema: {},
	clickTargetSchema: {},
	dragSchema: {},
	keySequenceEntries: (keys: unknown) => (Array.isArray(keys) ? keys : typeof keys === "string" ? [keys] : []),
	parseRunSteps: () => [],
	performSecondaryActionSchema: {},
	macosPinchSchema: {},
	pressKeysSchema: {},
	runStepsSchema: {},
	scrollSchema: {},
	selectTextSchema: {},
	setFieldsSchema: {},
	setValueSchema: {},
	typeTextSchema: {},
}));

const { elementQueryFromInput, registerDesktopMutationTools } = await import("./desktop-mutation-tools.js");

type Handler = (input: Record<string, unknown>, extra: unknown) => Promise<unknown>;
interface Registered {
	readonly name: string;
	readonly config: { readonly description?: string; readonly annotations?: unknown };
	readonly handler: Handler;
}
interface SessionCall {
	readonly method: string;
	readonly args: readonly unknown[];
}
type ActionCallback = (pid: number, observation: unknown, elements: unknown) => Promise<unknown>;

const CONTRACT = MUTATION_CONTRACT;

function setup(elements: unknown, invokeActions: boolean) {
	const tools: Registered[] = [];
	const calls: SessionCall[] = [];
	const computerCalls: string[] = [];
	const server = {
		registerTool: (name: string, config: Registered["config"], handler: Handler) => {
			tools.push({ name, config, handler });
		},
	};
	const record =
		(method: string) =>
		(...args: unknown[]) => {
			calls.push({ method, args });
			if (invokeActions && method === "mutate") {
				const action = args[3] as ActionCallback;
				action(42, {}, elements).catch(() => undefined);
			}
			return Promise.resolve({});
		};
	const session = {
		mutate: record("mutate"),
		clickTarget: record("clickTarget"),
		setFields: record("setFields"),
		runSteps: record("runSteps"),
	};
	const computer = {
		performAction: () => {
			computerCalls.push("performAction");
			return Promise.resolve();
		},
		setValue: () => {
			computerCalls.push("setValue");
			return Promise.resolve();
		},
	};
	registerDesktopMutationTools(
		server as unknown as McpServer,
		session as unknown as GuardedSession,
		computer as unknown as GuardedComputerInterface,
		{} as unknown as SystemUiSession,
		{} as unknown as ScreenSession,
	);
	const tool = (name: string): Handler => {
		const found = tools.find((entry) => entry.name === name);
		if (found === undefined) throw new Error(`missing tool ${name}`);
		return found.handler;
	};
	return { tools, calls, computerCalls, tool };
}

interface QueryInput {
	role?: string | undefined;
	label?: string | undefined;
	label_contains?: string | undefined;
	value_contains?: string | undefined;
	text?: string | undefined;
}

interface FakeElements {
	readonly get: (key: unknown) => { actions: string[] } | undefined;
}

describe("desktop-mutation-tools properties", () => {
	it("#given any presence pattern of query fields #when elementQueryFromInput maps them #then output keys are exactly the camelCase images of defined inputs (invariant inv-1277)", () => {
		const domain = ["absent", "", "x", "undef"] as const;
		type Choice = (typeof domain)[number];
		const pairs = [
			["role", "role"],
			["label", "label"],
			["label_contains", "labelContains"],
			["value_contains", "valueContains"],
			["text", "text"],
		] as const;
		const run = exhaustive<[Choice, Choice, Choice, Choice, Choice]>(
			[domain, domain, domain, domain, domain],
			(...choices) => {
				const input: QueryInput = {};
				const expected: [string, string][] = [];
				pairs.forEach(([from, to], position) => {
					const choice = choices[position];
					if (choice === undefined || choice === "absent") return;
					const value = choice === "undef" ? undefined : choice;
					input[from] = value;
					if (value !== undefined) expected.push([to, value]);
				});
				const actual = Object.entries(elementQueryFromInput(input)).sort((a, b) => a[0].localeCompare(b[0]));
				expect(actual).toEqual(expected.sort((a, b) => a[0].localeCompare(b[0])));
			},
		);
		expect(run.cases).toBe(1024);
	});

	it("#given click inputs crossed with element maps #when the click handler runs #then screenPoints tracks element_index absence and actions come only from a present element (invariant inv-1282)", () => {
		const element = { actions: ["AXPress"] };
		const missing: FakeElements = { get: () => undefined };
		const present: FakeElements = { get: () => element };
		const run = exhaustive<[string | undefined, boolean, FakeElements | undefined]>(
			[
				[undefined, "1"],
				[false, true],
				[undefined, missing, present],
			],
			(elementIndex, coords, elements) => {
				clickActions.length = 0;
				const { calls, tool } = setup(elements, true);
				const input: Record<string, unknown> = { observation_token: "tok", app: "A" };
				if (elementIndex !== undefined) input["element_index"] = elementIndex;
				if (coords) {
					input["x"] = 5;
					input["y"] = 6;
				}
				void tool("click")(input, {});
				const options = calls[0]?.args[4] as { screenPoints?: boolean } | undefined;
				expect(options?.screenPoints).toBe(elementIndex === undefined);
				expect(clickActions.length).toBe(1);
				const expected = elementIndex !== undefined && elements === present ? element.actions : undefined;
				expect(clickActions[0]).toBe(expected);
			},
		);
		expect(run.cases).toBe(12);
	});

	it("#given full_state and include_screenshot values #when click_target and type_text build options #then both map only literal true to true and agree (invariant inv-1279)", () => {
		const values: readonly unknown[] = [undefined, false, true, "true", 1];
		const run = exhaustive<[unknown, unknown]>([values, values], (fullState, includeScreenshot) => {
			const { calls, tool } = setup(undefined, false);
			const input: Record<string, unknown> = { observation_token: "tok", app: "A", text: "t", query: {} };
			if (fullState !== undefined) input["full_state"] = fullState;
			if (includeScreenshot !== undefined) input["include_screenshot"] = includeScreenshot;
			void tool("click_target")(input, {});
			void tool("type_text")(input, {});
			const target = calls.find((call) => call.method === "clickTarget")?.args[0] as
				| { fullState?: boolean; includeScreenshot?: boolean }
				| undefined;
			const mutate = calls.find((call) => call.method === "mutate")?.args[4] as
				| { fullState?: boolean; includeScreenshot?: boolean }
				| undefined;
			expect(target?.fullState).toBe(fullState === true);
			expect(target?.includeScreenshot).toBe(includeScreenshot === true);
			expect(mutate?.fullState).toBe(target?.fullState);
			expect(mutate?.includeScreenshot).toBe(target?.includeScreenshot);
		});
		expect(run.cases).toBe(25);
	});

	it("#given the registered mutation tools #when each is inspected and invoked #then names, annotations, contract suffix and token wiring hold without computer calls (invariant inv-1284)", () => {
		const names = [
			"click",
			"click_target",
			"perform_secondary_action",
			"set_value",
			"set_fields",
			"run_steps",
			"select_text",
			"drag",
			"scroll",
			"pinch",
			"type_text",
			"press_keys",
		];
		const run = exhaustive<[string]>([names], (name) => {
			const { tools, calls, computerCalls, tool } = setup(undefined, false);
			expect(tools.length).toBe(12);
			expect(tools.filter((entry) => entry.name === name).length).toBe(1);
			const entry = tools.find((candidate) => candidate.name === name);
			expect(entry?.config.annotations).toEqual({ readOnlyHint: false, destructiveHint: true });
			expect(entry?.config.description?.endsWith(` ${CONTRACT}`)).toBe(true);
			const input: Record<string, unknown> = {
				observation_token: "tok",
				app: "A",
				element_index: "1",
				value: "v",
				text: "t",
				scale: 1.5,
				action: "AXShowMenu",
				steps: [],
				updates: [],
				query: {},
			};
			void tool(name)(input, { signal: new AbortController().signal, sendNotification: () => Promise.resolve() });
			expect(calls.length).toBe(1);
			if (name !== "click_target") {
				expect(calls[0]?.args[0]).toBe("tok");
				expect(calls[0]?.args[1]).toBe("A");
			}
			expect(computerCalls.length).toBe(0);
		});
		expect(run.cases).toBe(12);
	});
});

import { afterEach, describe, expect, it } from "bun:test";
import { vi } from "@opencua/test-support";
import { createHarness, observe } from "./protocol-client-harness.js";
import type { Effect } from "./protocol-test-harness.js";
import { compactStepSchema, compactStepsSchema, parseRunSteps, runStepSchema } from "./tool-schemas.js";

/** Budgets for the serialized tools/list answer, so tool-list bloat cannot creep back. */
const LEAN_BUDGET_BYTES = 8_850;
/** The default list: what one agent drives apps with. A recorded benchmark run called no tool outside it. */
const STANDARD_BUDGET_BYTES = 23_900;
// Measured revisions of the 32,000 cap: run_hands + get_tool_usage (34,556 bytes on 2026-10-25), then the named
// cursor-owner fields on manage_workers (36,097 bytes on 2026-10-31), then the single `surface` tool for opencua-owned
// windows (36,978 bytes on 2026-11-04), then the click `context` flag for windows several cursors share (37,078 bytes on
// 2026-11-04), then the per-worker `region` on manage_workers assignments (37,381 bytes on 2026-11-07), the
// surface `listen` op (37,459 bytes on 2026-11-07), `surface` pointers and the built-in opencua:board (37,617 bytes
// on 2026-11-08), then worker `session_id` and `release_session` (38,145 bytes on 2026-11-08), then run_applescript
// and press_keys taking one combo string (38,719 bytes on 2026-11-17), then run_hands `chunks` (39,728 bytes on
// 2026-11-20), then expect checks naming their element by `target`, published on all six tools that take an expect
// block (41,196 bytes on 2026-12-03), then run_hands per-lane `intent` and per-chunk `expect` (42,429 bytes on
// 2026-12-04; the chunk expect is published loosely and checked strictly, like steps), then record_window, a new tool
// for window video and audio (43,320 bytes on 2026-12-04). The full list still omits the repeated per-type step
// schema. Lowered on 2026-12-05, when the list stopped carrying what the SDK writes into every schema and no client
// reads ($schema, safe-integer bounds, the default execution block): 42,736 bytes became 38,785 (lean: 9,190); then
// click's hover_first (38,895 bytes on 2026-12-05). Lowered again on 2026-12-05 for what a model carried on every turn
// of a benchmark run without using it: a step publishes what only a step has and takes a short [type, ...args] form,
// and no schema says a string is non-empty or an object closed (the server checks both): 36,179 bytes (lean: 8,811).
// The default is now the standard list, 22,708 bytes. Then the open_url step and its `url` field (36,296 bytes on
// 2026-12-06; standard 22,825), then list_displays, in the full list only (36,552 bytes on 2026-12-06), then the
// `virtual_space` tool, also full only (37,066 bytes on 2026-12-06), then the single `phone` tool for iPhone/iPad
// control adapted from agent-iphone, full only (38,541 bytes on 2026-12-10), then `enter_saved_password`, full only
// (38,832 bytes on 2026-12-25).
const FULL_BUDGET_BYTES = 38_850;

let closeHarness: (() => Promise<void>) | undefined;

afterEach(async () => {
	vi.unstubAllEnvs();
	if (closeHarness !== undefined) {
		await closeHarness();
		closeHarness = undefined;
	}
});

function inputEffects(effects: readonly Effect[]): readonly Effect[] {
	return effects.filter((effect) => effect.kind !== "close");
}

function errorText(result: unknown): string {
	if (typeof result !== "object" || result === null || !("content" in result) || !Array.isArray(result.content)) {
		throw new Error("tool result content must be an array");
	}
	return result.content
		.map((item: unknown) =>
			typeof item === "object" && item !== null && "text" in item && typeof item.text === "string" ? item.text : "",
		)
		.join("\n");
}

describe("tools/list #given run_steps' published step schema #when a client reads wait_for's timeout_ms #then it states the limit the server enforces", () => {
	it("publishes a 10000 ms maximum", async () => {
		const harness = await createHarness(undefined, undefined, undefined, {
			serverOptions: { toolset: "full" },
		});
		closeHarness = harness.close;

		const runSteps = (await harness.client.listTools()).tools.find((tool) => tool.name === "run_steps");

		expect(runSteps?.inputSchema.properties?.["steps"]).toMatchObject({
			items: { anyOf: [{ type: "array" }, { properties: { timeout_ms: { maximum: 10_000 } } }] },
		});
	});
});

describe("tools/list #given the schema boilerplate the SDK writes #when the tools are listed #then what no client reads is left out", () => {
	it("carries no $schema, no safe-integer bound and no default execution block, and keeps real bounds", async () => {
		const harness = await createHarness(undefined, undefined, undefined, {
			serverOptions: { toolset: "full" },
		});
		closeHarness = harness.close;

		const listed = JSON.stringify(await harness.client.listTools());

		expect(listed).not.toContain("$schema");
		expect(listed).not.toContain(String(Number.MAX_SAFE_INTEGER));
		expect(listed).not.toContain('"taskSupport":"forbidden"');
		expect(listed).toContain('"maximum":10000');
		expect(listed).toContain('"exclusiveMinimum":0');
	});
});

describe("tools/list #given each toolset profile #when serialized #then it stays within its byte budget", () => {
	it("keeps the lean list within budget", async () => {
		const harness = await createHarness(undefined, undefined, undefined, {
			serverOptions: { toolset: "lean" },
		});
		closeHarness = harness.close;

		const bytes = Buffer.byteLength(JSON.stringify(await harness.client.listTools()));

		expect(bytes).toBeLessThanOrEqual(LEAN_BUDGET_BYTES);
	});

	it("keeps the standard list, the default, within budget", async () => {
		const harness = await createHarness(undefined, undefined, undefined, {
			serverOptions: { toolset: "standard" },
		});
		closeHarness = harness.close;

		const bytes = Buffer.byteLength(JSON.stringify(await harness.client.listTools()));

		expect(bytes).toBeLessThanOrEqual(STANDARD_BUDGET_BYTES);
	});

	it("keeps the full list within budget", async () => {
		const harness = await createHarness(undefined, undefined, undefined, {
			serverOptions: { toolset: "full" },
		});
		closeHarness = harness.close;

		const bytes = Buffer.byteLength(JSON.stringify(await harness.client.listTools()));

		expect(bytes).toBeLessThanOrEqual(FULL_BUDGET_BYTES);
	});
});

describe("compact step schema #given the published run_steps and run_parallel schemas #when listed #then one flat step covers every step type", () => {
	it("lists every strict step type once and does not repeat fields per type", async () => {
		const harness = await createHarness(undefined, undefined, undefined, {
			serverOptions: { toolset: "full" },
		});
		closeHarness = harness.close;
		const tools = new Map((await harness.client.listTools()).tools.map((tool) => [tool.name, tool]));

		const strictTypes = runStepSchema.options.map((option) => option.shape.type.value).sort();
		const compactTypes = [...compactStepSchema.shape.type.options].sort();
		expect(compactTypes).toEqual(strictTypes);

		const stepsSchema = tools.get("run_steps")?.inputSchema.properties?.["steps"];
		expect(JSON.stringify(stepsSchema)).not.toContain("oneOf");
		expect(JSON.stringify(stepsSchema)).not.toContain('anyOf":[{"type":"object"');
		// The step shape is published once, on run_steps: run_parallel and run_worker refer to it. A field the tool a
		// step's type names already publishes (click's click_count) is not published again on the step.
		expect(JSON.stringify(stepsSchema).split('"target":{').length - 1).toBe(1);
		expect(JSON.stringify(stepsSchema)).not.toContain('"click_count"');
		expect(JSON.stringify(tools.get("run_parallel")?.inputSchema)).not.toContain('"click_count"');
		expect(JSON.stringify(tools.get("run_worker")?.inputSchema)).not.toContain('"click_count"');
	});

	it("keeps a click's context flag through the compact step, so a shared window can re-apply the pick", () => {
		const [step] = parseRunSteps(
			compactStepsSchema.parse([{ type: "click", x: 1, y: 2, context: true }]),
			"run_steps",
		);

		expect(step).toMatchObject({ type: "click", context: true });
	});
});

describe("run_steps #given a step the strict schema refuses #when the call arrives #then nothing dispatches and the error names the step", () => {
	it("refuses an out-of-range wait_for timeout and names its index, without running the valid step before it", async () => {
		const harness = await createHarness();
		closeHarness = harness.close;
		const token = await observe(harness);

		const result = await harness.client.callTool({
			name: "run_steps",
			arguments: {
				app: "Finder",
				observation_token: token,
				steps: [
					{ type: "set_value", element_index: "20", value: "alpha" },
					{ type: "wait_for", target: { label: "Note" }, timeout_ms: 60_000 },
				],
			},
		});

		expect(result.isError).toBe(true);
		expect(errorText(result)).toMatch(/"steps",\s*1,\s*"timeout_ms"/);
		expect(errorText(result)).toContain("10000");
		expect(inputEffects(harness.computer.effects)).toEqual([]);
	});

	it("refuses a step missing the field its type requires", async () => {
		const harness = await createHarness();
		closeHarness = harness.close;
		const token = await observe(harness);

		const result = await harness.client.callTool({
			name: "run_steps",
			arguments: {
				app: "Finder",
				observation_token: token,
				steps: [{ type: "set_value", element_index: "20" }],
			},
		});

		expect(result.isError).toBe(true);
		expect(errorText(result)).toContain("steps[0] (set_value)");
		expect(inputEffects(harness.computer.effects)).toEqual([]);
	});

	it("refuses a click that names its element both ways", async () => {
		const harness = await createHarness();
		closeHarness = harness.close;
		const token = await observe(harness);

		const result = await harness.client.callTool({
			name: "run_steps",
			arguments: {
				app: "Finder",
				observation_token: token,
				steps: [{ type: "click", element_index: "9", target: { label: "Open" } }],
			},
		});

		expect(result.isError).toBe(true);
		expect(inputEffects(harness.computer.effects)).toEqual([]);
	});

	it("refuses an unknown step type and a bad enum value before dispatch", async () => {
		const harness = await createHarness();
		closeHarness = harness.close;
		const token = await observe(harness);

		const unknownType = await harness.client.callTool({
			name: "run_steps",
			arguments: { app: "Finder", observation_token: token, steps: [{ type: "teleport" }] },
		});
		const badButton = await harness.client.callTool({
			name: "run_steps",
			arguments: {
				app: "Finder",
				observation_token: token,
				steps: [{ type: "click", element_index: "9", mouse_button: "back" }],
			},
		});

		expect(unknownType.isError).toBe(true);
		expect(badButton.isError).toBe(true);
		expect(inputEffects(harness.computer.effects)).toEqual([]);
	});

	it("still runs a valid step sent through the compact schema", async () => {
		const harness = await createHarness();
		closeHarness = harness.close;
		const token = await observe(harness);

		const result = await harness.client.callTool({
			name: "run_steps",
			arguments: {
				app: "Finder",
				observation_token: token,
				steps: [{ type: "set_value", target: { role: "textfield", label: "Note" }, value: "hello" }],
			},
		});

		expect(result.isError).not.toBe(true);
		expect(inputEffects(harness.computer.effects)).toEqual([{ kind: "setValue", pid: 1234, id: 20, value: "hello" }]);
	});
});

describe("run_steps #given steps written short #when the call arrives #then each runs as the step it stands for", () => {
	it("runs [type, element, value] and [type, target] steps in order", async () => {
		const harness = await createHarness();
		closeHarness = harness.close;
		const token = await observe(harness);

		const result = await harness.client.callTool({
			name: "run_steps",
			arguments: {
				app: "Finder",
				observation_token: token,
				steps: [
					["set_value", "20", "alpha"],
					["set_value", { role: "textfield", label: "Note" }, "beta"],
					["set_value", 20, "gamma"],
				],
			},
		});

		expect(result.isError).not.toBe(true);
		expect(inputEffects(harness.computer.effects)).toEqual([
			{ kind: "setValue", pid: 1234, id: 20, value: "alpha" },
			{ kind: "setValue", pid: 1234, id: 20, value: "beta" },
			{ kind: "setValue", pid: 1234, id: 20, value: "gamma" },
		]);
	});

	it("writes out a menu path, a wait and keys the way the object form names them", () => {
		const steps = parseRunSteps(
			[
				["invoke_menu", "File", "Save…"],
				["wait_for", "Save", 2000],
				["wait_for", { label: "Save As:" }],
				["press_keys", "cmd+s"],
				["type_text", "bench"],
				["click", { role: "Button", label: "Save" }],
			],
			"run_steps",
		);

		expect(steps).toEqual([
			{ type: "invoke_menu", path: ["File", "Save…"] },
			{ type: "wait_for", window_title: "Save", timeout_ms: 2000 },
			{ type: "wait_for", target: { label: "Save As:" } },
			{ type: "press_keys", keys: "cmd+s" },
			{ type: "type_text", text: "bench" },
			{ type: "click", target: { role: "Button", label: "Save" } },
		]);
	});

	it("refuses a short step it cannot write out, by its place, and sends nothing", async () => {
		const harness = await createHarness();
		closeHarness = harness.close;
		const token = await observe(harness);

		const tooMany = await harness.client.callTool({
			name: "run_steps",
			arguments: {
				app: "Finder",
				observation_token: token,
				steps: [
					["set_value", "20", "alpha"],
					["click", "9", "extra"],
				],
			},
		});
		const noShortForm = await harness.client.callTool({
			name: "run_steps",
			arguments: { app: "Finder", observation_token: token, steps: [["drag", 1, 2, 3, 4]] },
		});

		expect(tooMany.isError).toBe(true);
		expect(errorText(tooMany)).toContain("steps[1]");
		expect(noShortForm.isError).toBe(true);
		expect(errorText(noShortForm)).toContain("steps[0]");
		expect(inputEffects(harness.computer.effects)).toEqual([]);
	});
});

describe("run_parallel #given a batch with an invalid step #when the call arrives #then no batch dispatches", () => {
	it("refuses the whole call and names the batch and step", async () => {
		const harness = await createHarness();
		closeHarness = harness.close;
		harness.computer.delivery = "background";
		const finderToken = await observe(harness, "Finder");
		const otherToken = await observe(harness, "Other");

		const result = await harness.client.callTool({
			name: "run_parallel",
			arguments: {
				batches: [
					{
						app: "Finder",
						observation_token: finderToken,
						steps: [{ type: "set_value", element_index: "20", value: "f" }],
					},
					{
						app: "Other",
						observation_token: otherToken,
						steps: [{ type: "wait_for", target: { label: "Note" }, timeout_ms: 60_000 }],
					},
				],
			},
		});

		expect(result.isError).toBe(true);
		expect(errorText(result)).toContain("batches[1].steps[0] (wait_for)");
		expect(inputEffects(harness.computer.effects)).toEqual([]);
	});

	it("still drives every batch when all steps are valid", async () => {
		const harness = await createHarness();
		closeHarness = harness.close;
		harness.computer.delivery = "background";
		const finderToken = await observe(harness, "Finder");
		const otherToken = await observe(harness, "Other");

		const result = await harness.client.callTool({
			name: "run_parallel",
			arguments: {
				batches: [
					{
						app: "Finder",
						observation_token: finderToken,
						steps: [{ type: "set_value", element_index: "20", value: "f" }],
					},
					{
						app: "Other",
						observation_token: otherToken,
						steps: [{ type: "set_value", element_index: "20", value: "o" }],
					},
				],
			},
		});

		expect(result.isError).not.toBe(true);
		expect(harness.computer.effects).toContainEqual({ kind: "setValue", pid: 1234, id: 20, value: "f" });
		expect(harness.computer.effects).toContainEqual({ kind: "setValue", pid: 5678, id: 20, value: "o" });
	});
});

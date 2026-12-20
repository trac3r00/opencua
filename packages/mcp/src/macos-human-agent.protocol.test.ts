import { afterEach, describe, expect, it } from "bun:test";
import { type AppState, InputInterrupted, type PinchOptions, ToolFailure } from "@opencua/core";
import { createHarness, jsonPayload, observe } from "./protocol-client-harness.js";
import { FakeGuardedComputer } from "./protocol-test-harness.js";
import { compactStepSchema } from "./tool-schemas.js";

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
	await close?.();
	close = undefined;
});

const app = "Finder";
const missing = { label: "Uploading" };

async function session() {
	const zooms: PinchOptions[] = [];
	const computer = Object.assign(new FakeGuardedComputer(), {
		pinch: async (options: PinchOptions) => {
			zooms.push(options);
		},
	});
	computer.elementFrames.set(9, { x: 320, y: 190, width: 60, height: 80 });
	const host = await createHarness(computer);
	close = host.close;
	const call = async (name: string, args: Record<string, unknown>) => host.client.callTool({ name, arguments: args });
	const guarded = async (name: string, args: Record<string, unknown>) =>
		call(name, { app, observation_token: await observe(host), ...args });
	const script = async (code: string, read_only = false) =>
		jsonPayload(await call("run_script", { code: `const a = apple.app("Finder"); ${code}`, read_only }));
	return { host, computer, zooms, call, guarded, script };
}

describe("evidence before continuing a macOS task", () => {
	it.each(["run_steps", "run_hands"])("preserves uncertainty when %s also loses the outcome read", async (tool) => {
		const { computer, guarded } = await session();
		computer.pinch = async () => {
			computer.stateError = new Error("outcome unavailable");
			throw new ToolFailure("post failed", {
				code: "GESTURE_DELIVERY_FAILED",
				delivery: "unknown",
				retry: "unsafe",
				hint: "check the viewer",
			});
		};
		const steps = [{ type: "pinch", x: 4, y: 5, scale: 2 }];
		const reply = jsonPayload(await guarded(tool, tool === "run_steps" ? { steps } : { pointer: steps }));
		expect(reply["actionDispatched"]).toBeUndefined();
		expect(reply).toMatchObject({ disposition: { delivery: "unknown", retry: "unsafe" } });
		expect(JSON.stringify(reply)).toContain("GESTURE_DELIVERY_FAILED");
	});

	it("does not claim input if a window request was refused and read-back failed", async () => {
		const { computer, guarded } = await session();
		Object.assign(computer, {
			changeWindowState: async () => {
				computer.stateError = new Error("outcome unavailable");
				throw new ToolFailure("blocked", {
					code: "USER_PRESENT_WOULD_RAISE",
					delivery: "not_sent",
					retry: "never",
					hint: "user is present",
				});
			},
		});
		const reply = jsonPayload(await guarded("run_steps", { steps: [{ type: "window_state", action: "minimize" }] }));
		expect(reply).toMatchObject({ actionDispatched: false, disposition: { delivery: "not_sent", retry: "never" } });
	});

	it("preserves the posted event count when input is cancelled mid-gesture", async () => {
		const { computer, guarded } = await session();
		const failure = {
			code: "INPUT_INTERRUPTED",
			delivery: "sent",
			retry: "unsafe",
			hint: "Verify before retrying",
			evidence: { posted: 1 },
		} as const;
		computer.pinch = async () => {
			throw new InputInterrupted("cancelled", failure);
		};
		const point = { x: 20, y: 10, scale: 1.5 };
		const steps = [{ type: "pinch", ...point }];
		const failed = { status: "failed", input_dispatched: true, failure };
		expect(jsonPayload(await guarded("run_steps", { steps }))).toMatchObject({
			actionDispatched: true,
			effect: "partial",
			runSteps: { steps: [failed] },
		});
		expect(jsonPayload(await guarded("run_hands", { pointer: steps }))).toMatchObject({
			actionDispatched: true,
			effect: "partial",
			hands: { lanes: [{ steps: [failed] }] },
		});
		const { code, ...disposition } = failure;
		expect(jsonPayload(await guarded("pinch", point))).toMatchObject({ actionDispatched: true, code, disposition });
	});

	it.each(["sent", "unknown"] as const)("does not replay %s gestures", async (delivery) => {
		const { computer, guarded, script } = await session();
		let attempts = 0;
		computer.pinch = async () => {
			attempts++;
			throw new ToolFailure("gesture interrupted", {
				code: "GESTURE_DELIVERY_FAILED",
				delivery,
				retry: "unsafe",
				hint: "verify first",
			});
		};
		const gesture = { type: "pinch", scale: 1.5, x: 20, y: 10 };
		const failed = { status: "failed", failure: { delivery, retry: "unsafe" } };
		const batch = jsonPayload(await guarded("run_steps", { steps: [gesture, gesture] }));
		const hands = jsonPayload(await guarded("run_hands", { pointer: [gesture, gesture] }));
		expect(batch).toMatchObject({ runSteps: { stoppedEarly: true, steps: [failed] } });
		expect(hands).toMatchObject({ hands: { lanes: [{ status: "failed", steps: [failed] }] } });
		for (const reply of [batch, hands]) {
			expect(reply["actionDispatched"]).toBe(delivery === "sent" ? true : undefined);
			expect(reply["effect"]).toBe(delivery === "sent" ? "partial" : "unverifiable");
		}
		const run = await script("await a.pinch(1.5);");
		expect(run["ok"]).toBe(false);
		expect(run["actionDispatched"]).not.toBe(false);
		expect(attempts).toBe(3);
	});

	it.each<Partial<AppState>>([
		{ elementsTruncated: true },
		{ axAvailable: false, axUnavailable: "accessibility-permission" },
		{ treeSkipped: true },
		{ treeOmitted: true },
		{ readTimedOut: true },
		{ windowContentUnavailable: true },
		{ unboundWindow: { windowId: 71, title: "Unavailable" } },
	])("does not certify absence on a partial read: %j", async (flags) => {
		const { computer, host, call } = await session();
		const token = await observe(host);
		computer.stateExtras = flags;
		const result = await call("verify_state", {
			app,
			observation_token: token,
			checks: [{ target: missing, exists: false }],
		});
		expect(jsonPayload(result)).toMatchObject({
			verified: false,
			checks: [{ verified: false, actual: expect.stringContaining("incomplete") }],
		});
		expect(computer.stateOptions.at(-1)).toMatchObject({ includeScreenshot: false, allowOcrFallback: false });
	});

	it("stops before typing when a truncated tree cannot prove the dialog disappeared", async () => {
		const { computer, host, call } = await session();
		const token = await observe(host);
		computer.elementsTruncated = true;
		const result = await call("run_steps", {
			app,
			observation_token: token,
			steps: [
				{ type: "wait_for", target: missing, gone: true, timeout_ms: 20 },
				{ type: "type_text", text: "next" },
			],
		});
		expect(computer.effects).toEqual([]);
		expect(JSON.stringify(jsonPayload(result))).toContain("incomplete");
	});

	it("accepts a visible match in a partial tree and absence in a complete tree", async () => {
		const { computer, guarded } = await session();
		computer.elementsTruncated = true;
		const seen = await guarded("verify_state", { checks: [{ target: { label: "Open" } }] });
		expect(jsonPayload(seen)["verified"]).toBe(true);
		computer.elementsTruncated = false;
		const gone = await guarded("verify_state", { checks: [{ target: missing, exists: false }] });
		expect(jsonPayload(gone)["verified"]).toBe(true);
	});

	it("does not turn zero checks into a verified outcome", async () => {
		const { guarded } = await session();
		const result = await guarded("verify_state", { checks: [] });
		expect(jsonPayload(result)["verified"]).not.toBe(true);
	});

	it("resumes the batch once a complete read really shows absence", async () => {
		const { computer, host, call } = await session();
		const token = await observe(host);
		let reads = 0;
		computer.onStateCall = () => {
			computer.elementsTruncated = ++reads === 1;
		};
		let readsBeforeTyping = 0;
		computer.inputGate = async () => {
			readsBeforeTyping = reads;
		};
		await call("run_steps", {
			app,
			observation_token: token,
			steps: [
				{ type: "wait_for", target: missing, gone: true, timeout_ms: 1000 },
				{ type: "type_text", text: "next" },
			],
		});
		expect(readsBeforeTyping).toBeGreaterThanOrEqual(2);
		expect(computer.effects).toEqual([{ kind: "type", text: "next" }]);
	});
});

describe("guarded non-click gestures", () => {
	it("hovers a named control without pressing it, then zooms at an observed point", async () => {
		const { computer, zooms, script } = await session();
		const result = await script(`
			await a.hover({label: "Open"});
			await a.observe();
			await a.pinch(1.5, {x: 20, y: 10}, {durationMs: 120});
			return "done";`);
		expect(result).toMatchObject({ ok: true, value: "done" });
		expect(computer.effects).toEqual([{ kind: "move", point: { x: 350, y: 230 } }]);
		expect(computer.targetedInputs[0]?.pid).toBe(1234);
		expect(zooms).toEqual([{ scale: 1.5, position: { x: 340, y: 170 }, duration: 120 }]);
	});

	it("exposes the same step builders in a guarded batch and checks the window bounds", async () => {
		const { computer, zooms, script } = await session();
		const result = await script(`
			await a.observe();
			await a.batch([apple.steps.hover({x: 10, y: 20}), apple.steps.pinch(0.75, 9)]);
			return "done";`);
		expect(result).toMatchObject({ ok: true, value: "done" });
		expect(computer.preflightOptions[0]?.requireSameBounds).toBe(true);
		expect(computer.effects).toEqual([{ kind: "move", point: { x: 320, y: 190 } }]);
		expect(zooms).toEqual([{ scale: 0.75, position: { x: 350, y: 230 } }]);
	});

	it("can zoom at the window centre with no cached id", async () => {
		const { zooms, script } = await session();
		expect(await script("await a.pinch(2); return true;")).toMatchObject({ ok: true, value: true });
		expect(zooms).toEqual([{ scale: 2 }]);
	});

	it("guards pointer-only hands against window movement", async () => {
		const { guarded, computer } = await session();
		const result = await guarded("run_hands", { pointer: [{ type: "hover", x: 1, y: 2 }] });
		expect(result.isError).not.toBe(true);
		expect(computer.preflightOptions[0]?.requireSameBounds).toBe(true);
		expect(computer.effects).toEqual([{ kind: "move", point: { x: 302, y: 154 } }]);
	});

	it("rejects conflicting standalone zoom targets rather than silently choosing an element", async () => {
		const { guarded, zooms } = await session();
		const result = await guarded("pinch", { scale: 2, element_index: "9", x: 5, y: 2 });
		expect(result.isError).toBe(true);
		expect(zooms).toEqual([]);
	});

	it("never drops an invalid selector to zoom the centre or hover an unrelated control", async () => {
		const { guarded, zooms, script, computer } = await session();
		const result = await guarded("pinch", { scale: 2, target: { label: "Missing" } });
		expect(result.isError).toBe(true);
		for (const code of [
			"await a.hover({role:'AXButton', label:123})",
			"await a.pinch(2, {role:'AXButton', index:'1'})",
			"await a.hover({x:10,y:20,role:'AXButton'})",
		]) {
			expect(await script(code)).toMatchObject({ ok: false, actionDispatched: false });
		}
		expect(zooms).toEqual([]);
		expect(computer.effects).toEqual([]);
	});

	it("does not dispatch hover or zoom in read-only scripts or without a current observation", async () => {
		const { computer, zooms, script } = await session();
		for (const code of ["await a.hover(9)", "await a.pinch(2, {x:10,y:10})"]) {
			expect(await script(code)).toMatchObject({ ok: false, refused: "needs-observation", actionDispatched: false });
			expect(await script(`await a.observe(); ${code}`, true)).toMatchObject({
				ok: false,
				refused: "read-only",
				actionDispatched: false,
			});
		}
		expect(computer.effects).toEqual([]);
		expect(zooms).toEqual([]);
	});

	it("rejects a whole batch before input for invalid or ambiguous gesture targets", async () => {
		const { guarded, computer, zooms } = await session();
		for (const step of [
			{ type: "hover" },
			{ type: "hover", x: 1 },
			{ type: "hover", x: 1, y: 2, element_index: "9" },
			{ type: "pinch", scale: 0 },
			{ type: "pinch", scale: 2, y: 20 },
			{ type: "pinch", scale: 1.1, target: missing, x: 1, y: 1 },
		]) {
			const result = await guarded("run_steps", { steps: [{ type: "type_text", text: "early" }, step] });
			expect(result.isError).toBe(true);
		}
		expect(computer.effects).toEqual([]);
		expect(zooms).toEqual([]);
	});

	it("does not type a prefix before an unsupported pinch", async () => {
		const host = await createHarness();
		close = host.close;
		const result = await host.client.callTool({
			name: "run_steps",
			arguments: {
				app,
				observation_token: await observe(host),
				steps: [
					{ type: "type_text", text: "early" },
					{ type: "pinch", scale: 1.2 },
				],
			},
		});
		expect(host.computer.effects).toEqual([]);
		expect(result.isError).toBe(true);
		expect(JSON.stringify(jsonPayload(result))).toContain("UNSUPPORTED_OPERATION");
	});
});

it.each(["lean", "standard", "full"] as const)(
	"lists only %s tools and the script step types on demand",
	async (toolset) => {
		const host = await createHarness(undefined, undefined, undefined, {
			serverOptions: { toolset, replies: "compact" },
		});
		close = host.close;
		const names = (await host.client.listTools()).tools.map((tool) => tool.name);
		const report = async (detail: boolean) =>
			jsonPayload(await host.client.callTool({ name: "get_capabilities", arguments: { detail } }));
		expect((await report(false))["actions"]).toBeUndefined();
		const detailed = await report(true);
		expect(detailed["actions"]).toEqual({
			tools: expect.arrayContaining(names),
			step_types: [...compactStepSchema.shape.type.options],
		});
		const actions = detailed["actions"];
		if (typeof actions !== "object" || actions === null || !("tools" in actions)) throw new Error("missing tools");
		expect(actions.tools).toHaveLength(names.length);
	},
);

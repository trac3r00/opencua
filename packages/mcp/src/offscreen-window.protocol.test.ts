import { afterEach, describe, expect, it } from "bun:test";
import type { InputObservation, PreflightOptions, PreflightResult } from "@opencua/core";
import { createHarness, jsonPayload } from "./protocol-client-harness.js";
import { FakeGuardedComputer } from "./protocol-test-harness.js";

let closeHarness: (() => Promise<void>) | undefined;

afterEach(async () => {
	await closeHarness?.();
	closeHarness = undefined;
});

describe("get_app_state #given a window no display shows, read over accessibility #when it is observed #then the reply says where it is and why the image is missing", () => {
	it("presses one minimized button by AX only and never substitutes a pointer or keyboard", async () => {
		class Minimized extends FakeGuardedComputer {
			override getInputObservation(pid: number) {
				const observed = super.getInputObservation(pid);
				return observed && { ...observed, minimized: true as const };
			}
			override async preflightInput(
				expected: InputObservation,
				options?: PreflightOptions,
			): Promise<PreflightResult> {
				if (options?.minimizedPress !== 9) return { ok: false, reason: "window-missing" };
				return super.preflightInput(expected, options);
			}
		}
		const computer = new Minimized();
		computer.delivery = "background";
		computer.postActionSummary = { added: 0, removed: 0, changed: 0 };
		computer.stateExtras = { windowOffscreen: "minimized", screenshotUnavailable: "window-minimized" };
		const harness = await createHarness(computer);
		closeHarness = harness.close;
		const call = async (name: string, args: Record<string, unknown>) => {
			const app = "Finder";
			const state = jsonPayload(await harness.client.callTool({ name: "get_app_state", arguments: { app } }));
			return harness.client.callTool({
				name,
				arguments: { app, observation_token: state["observation_token"], ...args },
			});
		};
		const element = { element_index: "9" };
		for (const extra of [
			{ hover_first: true },
			{ mouse_button: "right" },
			{ click_count: 2 },
			{ modifiers: ["shift"] },
		]) {
			await call("click", { ...element, ...extra });
		}
		await call("click", { x: 20, y: 30 });
		const step = { type: "click", ...element };
		await call("run_steps", { steps: [step, step] });
		for (const lanes of [
			{ pointer: [step, step] },
			{ pointer: [step], keyboard: [{ type: "press_keys", keys: "return" }] },
			{ chunks: [{ pointer: [step] }, { pointer: [step] }] },
			{ pointer: [{ ...step, click_count: 2 }] },
			{ pointer: [{ ...step, mouse_button: "right" }] },
			{ pointer: [{ ...step, context: true }] },
			{ pointer: [{ type: "click", x: 20, y: 30 }] },
		]) {
			const result = await call("run_hands", lanes);
			expect(jsonPayload(result)).toMatchObject({
				actionDispatched: false,
				effect: "refused",
				disposition: { delivery: "not_sent" },
			});
		}
		expect(computer.effects).toEqual([]);
		const single = await call("click", element);
		const batch = await call("run_steps", { steps: [{ type: "click", target: { label: "Open" } }] });
		const hands = await call("run_hands", { pointer: [step], outcome: "live" });
		for (const reply of [single, batch, hands]) {
			expect(jsonPayload(reply)).toMatchObject({ actionDispatched: true, effect: "unverifiable" });
			expect(jsonPayload(reply)["escalation"]).toBeUndefined();
		}
		const press = { kind: "performAction", pid: 1234, id: 9, action: "AXPress" } as const;
		expect(computer.effects).toEqual([press, press, press]);
		computer.performActionError = new Error("AXUIElementPerformAction failed with AXError -25205");
		await call("click", element);
		await call("run_hands", { pointer: [step] });
		expect(computer.effects).toEqual([press, press, press]);
	});

	it("marks a minimized window and explains the missing capture", async () => {
		const computer = new FakeGuardedComputer();
		computer.stateExtras = { windowOffscreen: "minimized", screenshotUnavailable: "window-minimized" };
		const harness = await createHarness(computer);
		closeHarness = harness.close;

		const payload = jsonPayload(
			await harness.client.callTool({ name: "get_app_state", arguments: { profile: "full", app: "Finder" } }),
		);

		expect(payload["windowOffscreen"]).toBe("minimized");
		expect(typeof payload["windowOffscreenNote"]).toBe("string");
		expect(typeof payload["screenshotNote"]).toBe("string");
		expect(payload["windowSpace"]).toBeUndefined();
		expect(typeof payload["observation_token"]).toBe("string");
	});

	it("marks a window on another Space whose tree was read", async () => {
		const computer = new FakeGuardedComputer();
		computer.stateExtras = { windowOffscreen: "other-space" };
		const harness = await createHarness(computer);
		closeHarness = harness.close;

		const payload = jsonPayload(
			await harness.client.callTool({ name: "get_app_state", arguments: { profile: "full", app: "Finder" } }),
		);

		expect(payload["windowOffscreen"]).toBe("other-space");
		expect(payload["windowSpace"]).toBe("other");
		expect(typeof payload["windowOffscreenNote"]).toBe("string");
		expect(payload["windowSpaceNote"]).toBeUndefined();
	});

	it("marks an off-display window of an unhidden app as offscreen without claiming the app is hidden", async () => {
		const computer = new FakeGuardedComputer();
		computer.stateExtras = { windowOffscreen: "offscreen" };
		const harness = await createHarness(computer);
		closeHarness = harness.close;

		const payload = jsonPayload(
			await harness.client.callTool({ name: "get_app_state", arguments: { profile: "full", app: "Finder" } }),
		);

		expect(payload["windowOffscreen"]).toBe("offscreen");
		expect(String(payload["windowOffscreenNote"])).toContain("off-display");
		expect(String(payload["windowOffscreenNote"])).not.toContain("because its app is hidden");
	});
});

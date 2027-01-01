import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DeviceCtlSimctlBackend, MockPhoneBackend, PhoneClient } from "@opencua/core";
import { createHarness, jsonPayload } from "./protocol-client-harness.js";
import { FakeGuardedComputer } from "./protocol-test-harness.js";

let closeHarness: (() => Promise<void>) | undefined;
const tempDirs: string[] = [];

function tempLeasePath(): string {
	const dir = mkdtempSync(join(tmpdir(), "opencua-mcp-phone-"));
	tempDirs.push(dir);
	return join(dir, "lease.json");
}

afterEach(async () => {
	await closeHarness?.();
	closeHarness = undefined;
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
	}
});

describe("phone MCP tool (adapted from agent-iphone)", () => {
	it("registers phone tool only in full toolset and keeps lean/standard compact", async () => {
		const stdHarness = await createHarness(new FakeGuardedComputer(), undefined, undefined, {
			serverOptions: { toolset: "standard" },
		});
		closeHarness = stdHarness.close;
		const stdNames = (await stdHarness.client.listTools()).tools.map((t) => t.name);
		expect(stdNames).not.toContain("phone");
		await stdHarness.close();
		closeHarness = undefined;

		const fullHarness = await createHarness(new FakeGuardedComputer(), undefined, undefined, {
			serverOptions: {
				toolset: "full",
				phoneClient: new PhoneClient({ mock: true, leasePath: tempLeasePath() }),
			},
		});
		closeHarness = fullHarness.close;
		const fullNames = (await fullHarness.client.listTools()).tools.map((t) => t.name);
		expect(fullNames).toContain("phone");
	});

	it("drives an iPad through devices, status, observe, find, guarded act, batch, lock, pause, and doctor", async () => {
		const backend = new MockPhoneBackend({ deviceClass: "ipad" });
		const phoneClient = new PhoneClient({ backend, allowControl: true, leasePath: tempLeasePath() });
		const harness = await createHarness(new FakeGuardedComputer(), undefined, undefined, {
			serverOptions: { toolset: "full", phoneClient },
		});
		closeHarness = harness.close;

		const devices = jsonPayload(await harness.client.callTool({ name: "phone", arguments: { op: "devices" } }));
		expect(devices["count"]).toBe(1);

		const status = jsonPayload(await harness.client.callTool({ name: "phone", arguments: { op: "status" } }));
		expect(status["deviceClass"]).toBe("ipad");
		expect(status["controlEnabled"]).toBe(true);

		const obsResult = await harness.client.callTool({
			name: "phone",
			arguments: { op: "observe", args: { include_screenshot: true } },
		});
		const obs = jsonPayload(obsResult);
		expect(obs["deviceClass"]).toBe("ipad");
		expect(typeof obs["observationId"]).toBe("string");
		expect(Array.isArray(obs["elements"])).toBe(true);

		const found = jsonPayload(
			await harness.client.callTool({
				name: "phone",
				arguments: { op: "find", args: { selector: 'label~="Wi" role=switch' } },
			}),
		);
		expect(found["count"]).toBe(1);

		const riskyRefused = await harness.client.callTool({
			name: "phone",
			arguments: { op: "act", args: { action: "tap", target: "Pay Now" } },
		});
		expect(riskyRefused.isError).toBe(true);
		expect(jsonPayload(riskyRefused)["code"]).toBe("APPROVAL_REQUIRED");

		const batch = jsonPayload(
			await harness.client.callTool({
				name: "phone",
				arguments: {
					op: "batch",
					args: {
						steps: [
							{ action: "tap", target: "@e3", expected_observation_id: obs["observationId"] },
							{ action: "rotate", direction: "landscape_right" },
						],
						observe_after: true,
					},
				},
			}),
		);
		expect(batch["ok"]).toBe(true);
		expect((batch["observation"] as Record<string, unknown>)["orientation"]).toBe("landscape_right");

		const acquired = jsonPayload(
			await harness.client.callTool({
				name: "phone",
				arguments: { op: "lock", args: { lock_op: "acquire", session_key: "sess-1", owner: "qa-agent" } },
			}),
		);
		expect(acquired["ok"]).toBe(true);

		const paused = jsonPayload(
			await harness.client.callTool({ name: "phone", arguments: { op: "pause", args: { reason: "user" } } }),
		);
		expect(paused["paused"]).toBe(true);
		const refusedWhilePaused = await harness.client.callTool({
			name: "phone",
			arguments: { op: "act", args: { action: "home" } },
		});
		expect(refusedWhilePaused.isError).toBe(true);
		expect(jsonPayload(refusedWhilePaused)["code"]).toBe("PAUSED_BY_HUMAN");

		const resumed = jsonPayload(
			await harness.client.callTool({ name: "phone", arguments: { op: "pause", args: { resume: true } } }),
		);
		expect(resumed["paused"]).toBe(false);

		const doctor = jsonPayload(await harness.client.callTool({ name: "phone", arguments: { op: "doctor" } }));
		expect(doctor["ok"]).toBe(true);
	});

	it("stops before a dependent action when a sent action missed its screen expectation", async () => {
		const phoneClient = new PhoneClient({ mock: true, allowControl: true, leasePath: tempLeasePath() });
		const harness = await createHarness(new FakeGuardedComputer(), undefined, undefined, {
			serverOptions: { toolset: "full", phoneClient },
		});
		closeHarness = harness.close;
		const steps = [
			{ action: "home", expect_text: "missing destination", expect_timeout_ms: 0 },
			{ action: "tap", target: "Pay Now" },
		];
		const reply = await harness.client.callTool({ name: "phone", arguments: { op: "batch", args: { steps } } });
		expect(jsonPayload(reply)).toMatchObject({ ok: false, stoppedAtStep: 0, results: [{ outcome: "sent" }] });
	});

	it("reports not_sent before dispatch and stays uncertain once the backend was asked to act", async () => {
		const backend = new MockPhoneBackend();
		const phoneClient = new PhoneClient({ backend, allowControl: true, leasePath: tempLeasePath() });
		const harness = await createHarness(new FakeGuardedComputer(), undefined, undefined, {
			serverOptions: { toolset: "full", phoneClient },
		});
		closeHarness = harness.close;
		const call = async (op: string, args: Record<string, unknown> = {}) =>
			jsonPayload(await harness.client.callTool({ name: "phone", arguments: { op, args } }));
		const notSent = { ok: false, disposition: { delivery: "not_sent" } };
		const unknown = { ok: false, disposition: { delivery: "unknown", retry: "never" } };

		expect(await call("act")).toMatchObject(notSent);
		expect(await call("batch", { steps: [] })).toMatchObject(notSent);
		expect(await call("act", { action: "type_text" })).toMatchObject(notSent);
		for (const bad of [
			{ expect_text: null },
			{ expect_text: null, expectText: "Settings" },
			{ expect_text: "Settings", expectText: null },
			{ expect_text: "Settings", expect_timeout_ms: null },
			{ expect_text: "Settings", expect_timeout_ms: null, expectTimeoutMs: 0 },
		]) {
			expect(await call("act", { action: "home", ...bad })).toMatchObject({ ...notSent, code: "INVALID_ARGUMENT" });
		}
		expect(backend.recordedActions).toEqual([]);
		expect(await call("act", { action: "home", expectText: "SpringBoard", expectTimeoutMs: 0 })).toMatchObject({
			ok: true,
			outcome: "verified",
		});

		backend.pressKey = async () => {
			throw new Error("Connection lost");
		};
		expect(await call("act", { action: "press_key", key: "return" })).toMatchObject(unknown);
		const steps = [{ action: "home" }, { action: "press_key", key: "return" }];
		expect(await call("batch", { steps })).toMatchObject({ ...unknown, results: [{ outcome: "sent" }] });
		expect(await call("batch", { steps: [{ action: "home" }, { action: "type_text" }] })).toMatchObject({
			disposition: { delivery: "sent", retry: "never" },
			results: [{ outcome: "sent" }],
		});

		const snapshot = backend.getSnapshot.bind(backend);
		backend.getSnapshot = async () => {
			throw new Error("Disconnected");
		};
		expect(await call("status")).toMatchObject(notSent);
		expect(await call("observe")).toMatchObject(notSent);
		expect(await call("act", { action: "home" })).toMatchObject(notSent);

		const sentBefore = backend.recordedActions.length;
		backend.getSnapshot = async () => {
			if (backend.recordedActions.length > sentBefore) throw new Error("Disconnected");
			return snapshot();
		};
		expect(await call("act", { action: "home", observe_after: true })).toMatchObject(unknown);
		expect(backend.recordedActions).toHaveLength(sentBefore + 1);
	});

	it("reports not_sent when the simulator backend has no touch input", async () => {
		const simulator = { udid: "SIM-1", name: "iPhone 18 Pro", state: "Booted" };
		const simulators = JSON.stringify({ devices: { "iOS-27-0": [simulator] } });
		const backend = new DeviceCtlSimctlBackend({
			exec: async (_, args) => ({ stdout: args.includes("simctl") ? simulators : "", stderr: "" }),
		});
		const phoneClient = new PhoneClient({ backend, allowControl: true, leasePath: tempLeasePath() });
		const harness = await createHarness(new FakeGuardedComputer(), undefined, undefined, {
			serverOptions: { toolset: "full", phoneClient },
		});
		closeHarness = harness.close;
		const reply = await harness.client.callTool({
			name: "phone",
			arguments: { op: "act", args: { action: "tap", x: 10, y: 10 } },
		});
		expect(jsonPayload(reply)).toMatchObject({
			code: "UNSUPPORTED_ACTION",
			disposition: { delivery: "not_sent" },
		});
	});

	it("refuses mutations by default when allowControl is false", async () => {
		const phoneClient = new PhoneClient({ mock: true, allowControl: false, leasePath: tempLeasePath() });
		const harness = await createHarness(new FakeGuardedComputer(), undefined, undefined, {
			serverOptions: { toolset: "full", phoneClient },
		});
		closeHarness = harness.close;

		const res = await harness.client.callTool({
			name: "phone",
			arguments: { op: "act", args: { action: "home" } },
		});
		expect(res.isError).toBe(true);
		expect(jsonPayload(res)["code"]).toBe("CONTROL_DISABLED");
	});
});

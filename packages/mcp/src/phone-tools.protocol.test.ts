import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MockPhoneBackend, PhoneClient } from "@opencua/core";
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

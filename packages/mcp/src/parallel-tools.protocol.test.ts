import { afterEach, describe, expect, it, mock } from "bun:test";
import { currentCursorIdentity, currentInputScope } from "@opencua/core";
import { createHarness, jsonPayload, observe } from "./protocol-client-harness.js";
import { Deferred, FakeGuardedComputer } from "./protocol-test-harness.js";

let closeHarness: (() => Promise<void>) | undefined;

class RestartingFinder extends FakeGuardedComputer {
	reads = 0;

	async listAppIdentities() {
		const first = ++this.reads === 1;
		const apps = await super.listApps();
		return first ? apps.filter((app) => app.pid !== 1234) : apps;
	}
}

function batch(app: string, token: string, value: string) {
	return { app, observation_token: token, steps: [{ type: "set_value", element_index: "20", value }] };
}

afterEach(async () => {
	if (closeHarness !== undefined) {
		await closeHarness();
		closeHarness = undefined;
	}
});

describe("observe_apps #given two approved apps #when both are observed in one call #then each answers with its own token", () => {
	it("#given one missing app #when targets are resolved #then retains the other app's observation", async () => {
		const harness = await createHarness();
		closeHarness = harness.close;
		const apps = await harness.computer.listApps();
		const list = mock(async () => [...apps, { name: "Docker", bundleId: "com.docker", pid: 7890, isRunning: true }]);
		harness.computer.listApps = list;

		const targets = ["Finder", "Missing", "Dock"];
		const result = await harness.client.callTool({ name: "observe_apps", arguments: { apps: targets } });

		expect(result.isError).not.toBe(true);
		expect(jsonPayload(result)).toMatchObject({
			apps: [
				{ app: "Finder", ok: true, result: { observation_token: expect.any(String) } },
				{ app: "Missing", ok: false, error: 'No running app matched "Missing"' },
				{ app: "Dock", ok: false, error: expect.stringContaining("system UI target, not an app") },
			],
		});
		expect(list).toHaveBeenCalledTimes(1);
	});

	it("shares a synchronous inventory failure without blocking numeric observations", async () => {
		const harness = await createHarness();
		closeHarness = harness.close;
		const list = mock(() => {
			throw new Error("inventory unavailable");
		});
		harness.computer.listApps = list;
		const apps = ["Finder", "Other", "1234"];
		const result = await harness.client.callTool({ name: "observe_apps", arguments: { apps } });

		expect(jsonPayload(result)).toMatchObject({
			apps: [{ error: "inventory unavailable" }, { error: "inventory unavailable" }, { ok: true }],
		});
		expect(list).toHaveBeenCalledTimes(1);
	});

	it("does not retry a missing name against its numeric sibling until the next request", async () => {
		const computer = new RestartingFinder();
		const harness = await createHarness(computer);
		closeHarness = harness.close;
		const request = { name: "observe_apps", arguments: { apps: ["Finder", "1234"] } };

		expect(jsonPayload(await harness.client.callTool(request))).toMatchObject({
			apps: [
				{ app: "Finder", ok: false, error: 'No running app matched "Finder"' },
				{ app: "1234", ok: true, result: { pid: 1234 } },
			],
		});
		expect(computer.reads).toBe(1);
		expect((await harness.client.callTool(request)).isError).toBe(true);
		expect(computer.reads).toBe(2);
		expect(computer.stateOptions).toHaveLength(1);
	});

	it("returns one entry per app, text-only by default", async () => {
		const harness = await createHarness();
		closeHarness = harness.close;

		const result = await harness.client.callTool({ name: "observe_apps", arguments: { apps: ["Finder", "Other"] } });

		expect(result.isError).not.toBe(true);
		expect(jsonPayload(result)).toMatchObject({
			apps: [
				{ app: "Finder", ok: true, result: { observation_token: expect.any(String) } },
				{ app: "Other", ok: true, result: { observation_token: expect.any(String) } },
			],
		});
		expect(harness.computer.stateOptions.every((options) => options?.includeScreenshot === false)).toBe(true);
		expect(jsonPayload(result)).toMatchObject({
			apps: [{ result: { element_rows: expect.any(Array) } }, { result: { element_rows: expect.any(Array) } }],
		});
	});
});

describe("run_parallel #given batches for two apps #when they run in one call #then both apps are driven", () => {
	it("skips a missing batch without spending its token or stopping its sibling", async () => {
		const computer = new RestartingFinder();
		const harness = await createHarness(computer);
		closeHarness = harness.close;
		const finder = await observe(harness, "1234");
		const other = await observe(harness, "5678");

		const batches = [batch("Finder", finder, "never"), batch("Other", other, "o")];
		const result = await harness.client.callTool({ name: "run_parallel", arguments: { batches } });

		expect(jsonPayload(result)).toMatchObject({
			batches: [
				{ app: "Finder", ok: false, error: 'No running app matched "Finder"' },
				{ app: "Other", ok: true },
			],
		});
		expect(computer.effects).toEqual([{ kind: "setValue", pid: 5678, id: 20, value: "o" }]);
		const valid = await harness.client.callTool({ name: "run_steps", arguments: batch("1234", finder, "retry") });
		expect(valid.isError).not.toBe(true);
		expect(computer.effects).toContainEqual({ kind: "setValue", pid: 1234, id: 20, value: "retry" });
		expect(computer.reads).toBe(1);
	});

	it("keeps distinct virtual cursors while independent input lanes overlap", async () => {
		const harness = await createHarness();
		harness.computer.delivery = "background";
		const entered = new Deferred<void>();
		const finish = new Deferred<void>();
		const cursors = new Map<number | undefined, string | undefined>();
		let running: Promise<unknown> | undefined;
		try {
			const finderToken = await observe(harness, "Finder");
			const otherToken = await observe(harness, "Other");
			harness.computer.inputGate = async () => {
				cursors.set(currentInputScope()?.target?.pid, currentCursorIdentity());
				if (cursors.size === 2) entered.resolve();
				await finish.promise;
			};
			running = harness.client.callTool({
				name: "run_parallel",
				arguments: {
					batches: [
						{ app: "Finder", observation_token: finderToken, steps: [{ type: "type_text", text: "one" }] },
						{ app: "Other", observation_token: otherToken, steps: [{ type: "type_text", text: "two" }] },
					],
				},
			});
			const deadline = AbortSignal.timeout(2_000);
			await Promise.race([
				entered.promise,
				new Promise<never>((_resolve, reject) => {
					deadline.addEventListener("abort", () => reject(new Error("parallel lanes did not overlap")), {
						once: true,
					});
				}),
			]);
			expect(cursors.get(1234)).toEqual(expect.any(String));
			expect(cursors.get(5678)).toEqual(expect.any(String));
			expect(cursors.get(1234)).not.toBe(cursors.get(5678));
		} finally {
			finish.resolve();
			try {
				const result = await running;
				if (result !== undefined)
					expect(jsonPayload(result)).toMatchObject({
						batches: [{ ok: true }, { ok: true }],
					});
			} finally {
				await harness.close();
			}
		}
	});

	it("#given PID aliases #when batches overlap #then refuses before dispatch and preserves the token", async () => {
		const harness = await createHarness();
		closeHarness = harness.close;
		harness.computer.delivery = "background";
		const token = await observe(harness, "Finder");

		const result = await harness.client.callTool({
			name: "run_parallel",
			arguments: {
				batches: [
					{ app: "Finder", observation_token: token, steps: [{ type: "type_text", text: "never" }] },
					{ app: "1234", observation_token: token, steps: [{ type: "type_text", text: "never" }] },
				],
			},
		});

		expect(result.isError).toBe(true);
		expect(harness.computer.effects).toEqual([]);
		const retry = batch("Finder", token, "still valid");
		const valid = await harness.client.callTool({ name: "run_steps", arguments: retry });
		expect(valid.isError).not.toBe(true);
		expect(harness.computer.effects).toEqual([{ kind: "setValue", pid: 1234, id: 20, value: "still valid" }]);
	});

	it.each([
		{ apps: ["Finder", "1234"], reads: 1 },
		{ apps: ["01234", "1234"], reads: 0 },
	])("refuses observation aliases without issuing immediately stale tokens: %j", async ({ apps, reads }) => {
		const harness = await createHarness();
		closeHarness = harness.close;
		const list = mock(harness.computer.listApps.bind(harness.computer));
		harness.computer.listApps = list;

		const result = await harness.client.callTool({ name: "observe_apps", arguments: { apps } });

		expect(result.isError).toBe(true);
		expect(harness.computer.stateOptions).toEqual([]);
		expect(list).toHaveBeenCalledTimes(reads);
	});

	it("dispatches each batch to its own app and answers per batch", async () => {
		const harness = await createHarness();
		closeHarness = harness.close;
		harness.computer.delivery = "background";
		const finderToken = await observe(harness, "Finder");
		const otherToken = await observe(harness, "Other");

		const batches = [batch("Finder", finderToken, "f"), batch("Other", otherToken, "o")];
		const result = await harness.client.callTool({ name: "run_parallel", arguments: { batches } });

		expect(harness.computer.effects).toContainEqual({ kind: "setValue", pid: 1234, id: 20, value: "f" });
		expect(harness.computer.effects).toContainEqual({ kind: "setValue", pid: 5678, id: 20, value: "o" });
		expect(jsonPayload(result)).toMatchObject({
			batches: [
				{ app: "Finder", ok: true, result: { runSteps: { completed: 1 } } },
				{ app: "Other", ok: true, result: { runSteps: { completed: 1 } } },
			],
		});
	});

	it("reports a batch with a stale token without stopping the other", async () => {
		const harness = await createHarness();
		closeHarness = harness.close;
		harness.computer.delivery = "background";
		const finderToken = await observe(harness, "Finder");

		const result = await harness.client.callTool({
			name: "run_parallel",
			arguments: {
				batches: [
					batch("Finder", finderToken, "f"),
					{ app: "Other", observation_token: "not-a-token", steps: [{ type: "type_text", text: "never" }] },
				],
			},
		});

		expect(result.isError).not.toBe(true);
		expect(harness.computer.effects).toContainEqual({ kind: "setValue", pid: 1234, id: 20, value: "f" });
		expect(harness.computer.effects.some((effect) => effect.kind === "type")).toBe(false);
		expect(jsonPayload(result)).toMatchObject({
			batches: [
				{ app: "Finder", ok: true },
				{ app: "Other", ok: false },
			],
		});
	});

	it("refuses two batches for the same app", async () => {
		const harness = await createHarness();
		closeHarness = harness.close;
		const token = await observe(harness, "Finder");

		const result = await harness.client.callTool({
			name: "run_parallel",
			arguments: {
				batches: [
					{ app: "Finder", observation_token: token, steps: [{ type: "type_text", text: "a" }] },
					{ app: "Finder", observation_token: token, steps: [{ type: "type_text", text: "b" }] },
				],
			},
		});

		expect(result.isError).toBe(true);
		expect(harness.computer.effects.filter((effect) => effect.kind !== "close")).toEqual([]);
	});
});

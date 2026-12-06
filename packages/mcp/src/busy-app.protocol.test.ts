import { afterEach, describe, expect, it } from "bun:test";
import { appNotAnswering } from "@opencua/core";
import type { InvokeMenuResult } from "@opencua/core";
import { createHarness, jsonPayload, observe } from "./protocol-client-harness.js";
import { FakeGuardedComputer } from "./protocol-test-harness.js";

let closeHarness: (() => Promise<void>) | undefined;

afterEach(async () => {
	if (closeHarness !== undefined) {
		await closeHarness();
		closeHarness = undefined;
	}
});

const STALE = [
	{ windowId: 501, title: "Save" },
	{ windowId: 502, title: "Open" },
];

/** TextEdit busy laying out the Save panels earlier runs left: its menu bar goes unanswered. */
class BusyMenuApp extends FakeGuardedComputer {
	override async invokeMenu(): Promise<InvokeMenuResult> {
		throw appNotAnswering(1234, STALE, "invoke_menu");
	}
}

async function start(computer: FakeGuardedComputer) {
	const harness = await createHarness(computer);
	closeHarness = harness.close;
	return harness;
}

describe("#given an app that does not answer accessibility before anything is pressed", () => {
	it("#when invoke_menu times out reading its menu bar #then it is APP_BUSY, not sent, safe to retry, naming the stale panels", async () => {
		const harness = await start(new BusyMenuApp());
		const token = await observe(harness);

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "invoke_menu",
				arguments: { app: "Finder", observation_token: token, path: ["File", "Save"] },
			}),
		);

		expect(payload).toMatchObject({
			code: "APP_BUSY",
			retry: "safe",
			disposition: { delivery: "not_sent", evidence: { stale_panels: [501, 502] } },
		});
		expect(String(payload["error"])).toContain("2 stale Open/Save panels");
	});

	it("#when a run_script's only action is an observation that times out #then nothing was sent and it is APP_BUSY, safe to retry", async () => {
		const computer = new FakeGuardedComputer();
		computer.stateError = appNotAnswering(1234, STALE);
		const harness = await start(computer);

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "run_script",
				arguments: { code: 'const app = apple.app("Finder"); await app.observe(); return 1;' },
			}),
		);

		expect(payload).toMatchObject({ code: "APP_BUSY", retry: "safe", disposition: { delivery: "not_sent" } });
	});

	it("#when a run_script fails on a plain error after only reading #then nothing was sent, so a retry is safe", async () => {
		const computer = new FakeGuardedComputer();
		computer.stateError = new Error("the walk failed");
		const harness = await start(computer);

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "run_script",
				arguments: { code: 'const app = apple.app("Finder"); await app.observe(); return 1;' },
			}),
		);

		expect(payload).toMatchObject({ retry: "safe", disposition: { delivery: "not_sent" } });
	});

	it("#when a run_script fails after input went out #then the retry is not called safe", async () => {
		const computer = new FakeGuardedComputer();
		const harness = await start(computer);

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "run_script",
				arguments: {
					code: 'const app = apple.app("Finder"); await app.observe(); await app.setValue(20, "x"); throw new Error("later");',
				},
			}),
		);

		expect(payload["retry"]).not.toBe("safe");
		expect(payload["disposition"]).not.toMatchObject({ delivery: "not_sent" });
	});
});

import { afterEach, describe, expect, it } from "bun:test";
import type { AppInfo } from "@opencua/core";
import { createHarness, jsonPayload } from "./protocol-client-harness.js";
import { FakeGuardedComputer } from "./protocol-test-harness.js";

class CountingComputer extends FakeGuardedComputer {
	usageReads = 0;
	identityReads = 0;

	override async listApps(): Promise<AppInfo[]> {
		this.usageReads += 1;
		return (await super.listApps()).map((app) => ({
			...app,
			lastUsedDate: "2026-12-10 01:00:00 +0000",
			useCount: 3,
		}));
	}

	async listAppIdentities(): Promise<AppInfo[]> {
		this.identityReads += 1;
		return await super.listApps();
	}
}

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
	await close?.();
	close = undefined;
});

describe("list_apps #given the reply style #when apps are listed #then usage is read only for a reply that shows it", () => {
	it("lists name, bundle id and pid in a compact reply without asking for usage", async () => {
		const computer = new CountingComputer();
		const harness = await createHarness(computer, undefined, undefined, { serverOptions: { replies: "compact" } });
		close = harness.close;

		const payload = jsonPayload(await harness.client.callTool({ name: "list_apps", arguments: {} }));

		expect(payload["apps"]).toEqual(["Finder\tcom.apple.finder\t1234", "Other\tcom.example.other\t5678"]);
		expect(computer.identityReads).toBe(1);
		expect(computer.usageReads).toBe(0);
	});

	it("reads usage for a verbose reply, which shows it", async () => {
		const computer = new CountingComputer();
		const harness = await createHarness(computer, undefined, undefined, { serverOptions: { replies: "verbose" } });
		close = harness.close;

		const result = await harness.client.callTool({ name: "list_apps", arguments: {} });

		expect(computer.usageReads).toBe(1);
		expect(JSON.stringify(result)).toContain("useCount");
	});
});

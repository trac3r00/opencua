import { describe, expect, it } from "bun:test";
import type { AppInfo } from "@opencua/core";
import { GuardedSession } from "./guarded-session.js";
import { FakeGuardedComputer } from "./protocol-test-harness.js";

class CountingComputer extends FakeGuardedComputer {
	listings = 0;
	running: AppInfo[] = [
		{ name: "Finder", bundleId: "com.apple.finder", pid: 1234, isRunning: true },
		{ name: "Other", bundleId: "com.example.other", pid: 5678, isRunning: true },
	];

	override async listApps() {
		this.listings += 1;
		return this.running;
	}

	async appWithPid(pid: number): Promise<AppInfo | undefined> {
		return this.running.find((app) => app.pid === pid);
	}
}

describe("#given a session that resolved an app before #when it names the app again #then every running app is listed again only when it must be", () => {
	it("asks about the one process for an exact name and for an exact bundle id", async () => {
		const computer = new CountingComputer();
		const session = new GuardedSession(computer);

		await session.observe({ app: "Finder", diffOnly: false });
		await session.observe({ app: "finder", diffOnly: false });
		await session.observe({ app: "Finder", diffOnly: false });
		expect(computer.listings).toBe(1);

		await session.observe({ app: "com.apple.finder", diffOnly: false });
		await session.observe({ app: "com.apple.finder", diffOnly: false });
		expect(computer.listings).toBe(2);
	});

	it("lists the apps again once the process is no longer the app that was named", async () => {
		const computer = new CountingComputer();
		const session = new GuardedSession(computer);
		await session.observe({ app: "Finder", diffOnly: false });

		computer.running = [{ name: "Finder Helper", bundleId: "com.example.helper", pid: 1234, isRunning: true }];
		await session.observe({ app: "Finder", diffOnly: false });

		expect(computer.listings).toBe(2);
	});

	it("lists the apps every time for a partial name, because a closer match may have started", async () => {
		const computer = new CountingComputer();
		const session = new GuardedSession(computer);

		await session.observe({ app: "find", diffOnly: false });
		await session.observe({ app: "find", diffOnly: false });

		expect(computer.listings).toBe(2);
	});
});

import { afterEach, describe, expect, it } from "bun:test";
import { type InvokeMenuResult, userPresentWouldRaise } from "@opencua/core";
import { createHarness, jsonPayload, observe } from "./protocol-client-harness.js";
import { FakeGuardedComputer } from "./protocol-test-harness.js";

let closeHarness: (() => Promise<void>) | undefined;

afterEach(async () => {
	if (closeHarness !== undefined) {
		await closeHarness();
		closeHarness = undefined;
	}
});

class FinderBehindThePerson extends FakeGuardedComputer {
	nextCommandRaisesWhileAway = false;
	private ranWhileAway = false;

	override async invokeMenu(pid: number, path: readonly string[]): Promise<InvokeMenuResult> {
		const answer = await super.invokeMenu(pid, path);
		this.ranWhileAway ||= this.nextCommandRaisesWhileAway;
		return answer;
	}

	leaveUnreportedAwayRun(): void {
		this.ranWhileAway = true;
	}

	takeUserAway(_pid: number): boolean {
		const ran = this.ranWhileAway;
		this.ranWhileAway = false;
		return ran;
	}
}

async function rename(computer: FinderBehindThePerson): Promise<Record<string, unknown>> {
	const harness = await createHarness(computer);
	closeHarness = harness.close;
	const token = await observe(harness);
	return jsonPayload(
		await harness.client.callTool({
			name: "invoke_menu",
			arguments: { app: "Finder", observation_token: token, path: ["File", "Rename"] },
		}),
	);
}

describe("#given the person away from the Mac", () => {
	it("#when a command runs a path that brings the app's window over theirs #then the reply says user_away", async () => {
		const computer = new FinderBehindThePerson();
		computer.nextCommandRaisesWhileAway = true;

		expect(await rename(computer)).toMatchObject({ user_away: true });
	});

	it("#when the command runs no such path #then the reply carries no user_away, even if an earlier call left one unreported", async () => {
		const computer = new FinderBehindThePerson();
		computer.leaveUnreportedAwayRun();

		expect("user_away" in (await rename(computer))).toBe(false);
	});
});

describe("#given the person at the Mac", () => {
	it("#when the command could only run over their app #then the reply is a refusal: nothing sent, safe to retry", async () => {
		const harness = await createHarness();
		closeHarness = harness.close;
		const token = await observe(harness);
		harness.computer.inputError = userPresentWouldRaise(
			"File > Rename",
			{ present: true, idleSeconds: 4.2, thresholdSeconds: 60 },
			"editor",
		);

		const result = await harness.client.callTool({
			name: "invoke_menu",
			arguments: { app: "Finder", observation_token: token, path: ["File", "Rename"] },
		});

		expect(result.isError).toBe(true);
		expect(jsonPayload(result)).toMatchObject({
			code: "USER_PRESENT_WOULD_RAISE",
			retry: "safe",
			disposition: { delivery: "not_sent", evidence: { idle_s: 4, away_after_s: 60, shows: "editor" } },
		});
	});
});

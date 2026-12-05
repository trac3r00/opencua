import { describe, expect, it } from "bun:test";
import { UNANSWERED_ACTION_COOLDOWN_MILLISECONDS, UnansweredAccessibility } from "./ax-unanswered.js";

const PID = 4242;
const TIMEOUT = new Error(
	"AXUIElementPerformAction failed with AXError -25204 - the app did not answer within the accessibility messaging timeout",
);

function clock(start = 1_000) {
	const time = { now: start };
	return { time, guard: new UnansweredAccessibility(() => time.now) };
}

describe("#given an accessibility action the app left unanswered past the messaging timeout", () => {
	it("#when another accessibility action to that app follows #then it is refused before it runs, as not sent", async () => {
		const { guard } = clock();
		await expect(
			guard.run(PID, "AXPress", async () => {
				throw TIMEOUT;
			}),
		).rejects.toBe(TIMEOUT);
		let ran = false;

		await expect(
			guard.run(PID, "AXPress", async () => {
				ran = true;
			}),
		).rejects.toMatchObject({ code: "AX_ACTION_UNANSWERED", delivery: "not_sent", retry: "safe" });
		expect(ran).toBe(false);
	});

	it("#when the action is for another app #then it runs", async () => {
		const { guard } = clock();
		await guard
			.run(PID, "AXPress", async () => {
				throw TIMEOUT;
			})
			.catch(() => undefined);

		await expect(guard.run(PID + 1, "AXPress", async () => "pressed")).resolves.toBe("pressed");
	});

	it("#when the cooldown has passed #then the next action runs", async () => {
		const { time, guard } = clock();
		await guard
			.run(PID, "AXPress", async () => {
				throw TIMEOUT;
			})
			.catch(() => undefined);
		time.now += UNANSWERED_ACTION_COOLDOWN_MILLISECONDS;

		await expect(guard.run(PID, "AXPress", async () => "pressed")).resolves.toBe("pressed");
	});

	it("#when the action failed for another reason #then nothing is held back", async () => {
		const { guard } = clock();
		await guard
			.run(PID, "AXPress", async () => {
				throw new Error("AXUIElementPerformAction failed with AXError -25205");
			})
			.catch(() => undefined);

		await expect(guard.run(PID, "AXPress", async () => "pressed")).resolves.toBe("pressed");
	});
});

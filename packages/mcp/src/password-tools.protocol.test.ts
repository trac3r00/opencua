import { afterEach, describe, expect, it } from "bun:test";
import type { PasswordFillAnswer } from "@opencua/core";
import { createHarness, jsonPayload } from "./protocol-client-harness.js";

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
	await close?.();
	close = undefined;
});

async function enter(answer: PasswordFillAnswer, stopped = false) {
	const asked: number[] = [];
	const harness = await createHarness(undefined, undefined, undefined, {
		...(stopped
			? {
					stopSwitch: {
						status: () => ({ stopped: true, stoppedAt: "2026-12-25T00:00:00Z", reason: "t", source: "api" }),
					},
				}
			: {}),
		serverOptions: {
			toolset: "full",
			passwordFiller: async (windowId) => {
				asked.push(windowId);
				return answer;
			},
		},
	});
	close = harness.close;
	const result = await harness.client.callTool({ name: "enter_saved_password", arguments: { window_id: 42 } });
	return { asked, payload: jsonPayload(result) };
}

describe("enter_saved_password #given a password window #when the agent asks for the saved password", () => {
	it("#then the helper is asked for that window and the reply says only whether it was entered", async () => {
		const { asked, payload } = await enter({ filled: true });

		expect(asked).toEqual([42]);
		expect(payload).toMatchObject({ filled: true });
	});

	it("#then without Touch ID the person is asked to enter it", async () => {
		const { payload } = await enter({ filled: false, reason: "touch-id-unavailable" });

		expect(payload).toMatchObject({ filled: false, reason: "touch-id-unavailable" });
		expect(String(payload["next"])).toContain("Ask the person");
	});

	it("#then nothing is asked while the person has stopped computer use", async () => {
		const { asked } = await enter({ filled: true }, true);

		expect(asked).toEqual([]);
	});
});

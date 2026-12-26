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
		expect(payload).toEqual({
			filled: true,
			trace_id: expect.any(String),
			timing_ms: {
				bytes: expect.any(Number),
				format: expect.any(Number),
				handler: expect.any(Number),
				total: expect.any(Number),
			},
		});
	});

	it("#then without Touch ID the person is asked to enter it", async () => {
		const { payload } = await enter({ filled: false, reason: "touch-id-unavailable" });

		expect(payload).toMatchObject({ filled: false, reason: "touch-id-unavailable" });
		expect(String(payload["next"])).toContain("Ask the person");
	});

	it("#then nothing is asked while the person has stopped computer use", async () => {
		const { asked, payload } = await enter({ filled: true }, true);

		expect(asked).toEqual([]);
		expect(payload).toMatchObject({ actionDispatched: false, effect: "refused", reason: "user-stopped" });
	});

	it("cancels a pending approval if the person stops during it", async () => {
		let stopped = false;
		const harness = await createHarness(undefined, undefined, undefined, {
			stopSwitch: {
				status: () =>
					stopped
						? { stopped: true, stoppedAt: "2026-12-25T00:00:00Z", reason: "stop", source: "api" }
						: { stopped: false },
			},
			serverOptions: {
				toolset: "full",
				passwordFiller: async (_windowId, signal) => {
					if (!signal) throw new Error("missing cancellation signal");
					stopped = true;
					await new Promise<void>((resolve, reject) => {
						const timer = setTimeout(() => reject(new Error("approval was not cancelled")), 1500);
						signal.addEventListener(
							"abort",
							() => {
								clearTimeout(timer);
								resolve();
							},
							{ once: true },
						);
					});
					return { filled: false, reason: "cancelled" };
				},
			},
		});
		close = harness.close;
		const reply = await harness.client.callTool({ name: "enter_saved_password", arguments: { window_id: 42 } });
		expect(jsonPayload(reply)).toMatchObject({ filled: false, reason: "user-stopped" });
	});
});

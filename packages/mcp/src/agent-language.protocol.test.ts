import { afterEach, describe, expect, it } from "bun:test";
import { withFreshObservation } from "./fresh-observation.js";
import { createHarness, jsonPayload } from "./protocol-client-harness.js";

let closeHarness: (() => Promise<void>) | undefined;

afterEach(async () => {
	await closeHarness?.();
	closeHarness = undefined;
});

async function start() {
	const harness = await createHarness();
	closeHarness = harness.close;
	return harness;
}

describe("#given a failed call #when an agent reads the answer #then it says what to do next, once, without contradicting itself", () => {
	it("#when open_app is called with app instead of name #then the suggestion names the missing argument", async () => {
		const harness = await start();

		const payload = jsonPayload(await harness.client.callTool({ name: "open_app", arguments: { app: "Finder" } }));

		expect(payload).toMatchObject({ code: "INVALID_ARGUMENT", retry: "never" });
		expect(payload["suggestion"]).toContain("name: required string, missing");
	});

	it("#when a token is unknown #then the message says once, in whole sentences, that nothing went out and what to do", async () => {
		const harness = await start();

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "click",
				arguments: { app: "Finder", observation_token: "00000000-0000-0000-0000-000000000000", element_index: "9" },
			}),
		);
		const message = String(payload["message"]);

		expect(payload).toMatchObject({ code: "STALE_REF", actionDispatched: false });
		expect(message.match(/observe the app again/gi)?.length).toBe(1);
		expect(message.match(/Nothing was (sent|dispatched)/g)?.length).toBe(1);
		expect(message).not.toMatch(/[a-z] Nothing was/);
		expect(message).toMatch(/[.!?]$/);
	});

	it("#when the server observed again for the caller #then the message stops asking for another observation", async () => {
		const refusal = {
			ok: false,
			code: "STALE_REF",
			retry: "safe",
			needsExplicitObservation: true,
			message:
				"observation token is unknown to this server. Nothing was sent; observe the app again for a fresh token.",
		};
		const answered = await withFreshObservation(
			{ name: "click", args: { app: "Finder" } },
			{ isError: true, content: [{ type: "text", text: JSON.stringify(refusal) }] },
			async () => ({
				content: [{ type: "text", text: JSON.stringify({ observation_token: "fresh", app: "Finder" }) }],
			}),
		);
		const payload = JSON.parse(String((answered.content[0] as { text: string }).text));

		expect(payload).toMatchObject({
			observation_token: "fresh",
			suggestion: expect.stringContaining("Observed again for you"),
		});
		expect(payload.message).toBe("observation token is unknown to this server. Nothing was sent.");
	});
});

import { expect, it } from "bun:test";
import { createHarness, jsonPayload, observe } from "./protocol-client-harness.js";

it("binds each run_parallel element ref to its own token before dispatching any batch", async () => {
	const harness = await createHarness();
	try {
		const first = await observe(harness, "Finder");
		const second = await observe(harness, "Other");
		const batch = (app: string, token: string, ref: string) => ({
			app,
			observation_token: token,
			steps: [{ type: "set_value", element_index: `@${ref}:e20`, value: app }],
		});
		const run = (ref: string) =>
			harness.client.callTool({
				name: "run_parallel",
				arguments: { batches: [batch("Finder", first, first), batch("Other", second, ref)] },
			});
		const crossed = await run(first);
		expect(crossed.isError).toBe(true);
		expect(jsonPayload(crossed)["code"]).toBe("STALE_REF");
		expect(harness.computer.effects).toEqual([]);
		const valid = await run(second);
		expect(valid.isError).not.toBe(true);
		expect(harness.computer.effects).toHaveLength(2);
		expect(harness.computer.effects).toEqual(
			expect.arrayContaining([
				{ kind: "setValue", pid: 1234, id: 20, value: "Finder" },
				{ kind: "setValue", pid: 5678, id: 20, value: "Other" },
			]),
		);
	} finally {
		await harness.close();
	}
});

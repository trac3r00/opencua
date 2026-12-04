import { describe, expect, it } from "bun:test";
import { exhaustive } from "@opencua/test-support";
import { ToolFailure, appNotRunning } from "./tool-failure.js";

const messages: readonly string[] = ["", "x", "Safari", "é한😀", 'line\nbreak\t"quoted"', "a".repeat(5000)];

const factories: readonly ((message: string) => ToolFailure)[] = [appNotRunning];

describe("tool-failure properties", () => {
	it("#given every factory that builds a ToolFailure and any message #when the failure is built #then retry safe implies delivery not_sent (invariant inv-225)", () => {
		const run = exhaustive<[(message: string) => ToolFailure, string]>([factories, messages], (factory, message) => {
			const failure = factory(message);
			expect(failure).toBeInstanceOf(ToolFailure);
			expect(failure.message).toBe(message);
			expect(failure.retry !== "safe" || failure.delivery === "not_sent").toBe(true);
		});
		expect(run.cases).toBe(factories.length * messages.length);
	});
});

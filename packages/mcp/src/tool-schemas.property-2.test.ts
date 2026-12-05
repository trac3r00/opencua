import { describe, expect, it } from "bun:test";
import { exhaustive } from "@opencua/test-support";
import { clickSchema, dragSchema, pressKeysSchema, runParallelSchema, selectTextSchema } from "./tool-schemas.js";

const batch = (app: string): { app: string; observation_token: string; steps: unknown[] } => ({
	app,
	observation_token: "t",
	steps: [{ type: "type_text", text: "x" }],
});

describe("tool-schemas property 2", () => {
	it("#given batch arrays of length 0 to 8 with distinct apps #when runParallelSchema parses them #then exactly lengths 2 through 6 are accepted (invariant inv-1638)", () => {
		const run = exhaustive([[0, 1, 2, 3, 4, 5, 6, 7, 8]], (length: number) => {
			const batches = Array.from({ length }, (_, index) => batch(`app${index}`));
			const parsed = runParallelSchema.safeParse({ batches });
			expect(parsed.success).toBe(length >= 2 && length <= 6);
		});
		expect(run.cases).toBe(9);
	});

	it("#given the click, drag, press_keys and select_text schemas #when checking the keys their ActionInput types omit #then each schema declares app, observation_token and full_state (invariant inv-1640)", () => {
		const shapes: readonly (readonly string[])[] = [
			Object.keys(clickSchema.shape),
			Object.keys(dragSchema.shape),
			Object.keys(pressKeysSchema.shape),
			Object.keys(selectTextSchema.shape),
		];
		const run = exhaustive(
			[shapes, ["app", "observation_token", "full_state"]],
			(keys: readonly string[], key: string) => {
				expect(keys).toContain(key);
			},
		);
		expect(run.cases).toBe(12);
	});
});

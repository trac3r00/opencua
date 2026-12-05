import { describe, expect, it, mock } from "bun:test";
import type { ComputerInterface, KeyModifierName, ScrollOptions } from "@opencua/core";
import { forAllAsync, gen } from "@opencua/test-support";

const realCore = await import("@opencua/core");

const calls: string[] = [];

mock.module("@opencua/core", () => ({
	...realCore,
	withTargetedApp: async (_computer: unknown, _pid: number, run: () => Promise<void>): Promise<void> => {
		await run();
	},
	scrollElement: async (): Promise<void> => {
		calls.push("scrollElement");
	},
	normalizeModifiers: (modifiers: ReadonlyArray<string> | undefined): string[] =>
		modifiers === undefined ? [] : [...new Set(modifiers)],
}));

const { scroll } = await import("./mutation-actions.js");

type Case = {
	readonly pages: number;
	readonly height: number;
	readonly modifiers: string[];
	readonly direction: ScrollOptions["direction"];
};

const pagesGen = gen.oneOf<number>(
	gen.pick([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0, -0, -1, 0.5, 1, 2, 1e308, -1e308]),
	gen.float(-1000, 1000),
	gen.int(-50, 50),
);

const caseGen = gen.record<Case>({
	pages: pagesGen,
	height: gen.oneOf<number>(gen.pick([Number.MIN_VALUE, 0.001, 1, 1e6]), gen.float(0.0001, 1e6)),
	modifiers: gen.array(gen.pick(["command", "shift", "option", "control"]), { min: 1, max: 4 }),
	direction: gen.pick<ScrollOptions["direction"]>(["up", "down", "left", "right"]),
});

function fakeComputer(delivery: "attended" | "background", height: number, amounts: number[]): ComputerInterface {
	const computer = {
		delivery,
		elementFrame: async () => ({ x: 10, y: 20, width: 100, height }),
		scroll: async (options: { readonly amount: number }) => {
			calls.push("scroll");
			amounts.push(options.amount);
		},
		performAction: async () => {
			calls.push("performAction");
		},
		pressAtPosition: async () => {
			calls.push("pressAtPosition");
			return true;
		},
		click: async () => {
			calls.push("click");
		},
		move: async () => {
			calls.push("move");
		},
	};
	return computer as unknown as ComputerInterface;
}

describe("scroll", () => {
	it.failing(
		"#given any numeric pages and frame height #when scroll runs attended or background with modifiers #then the attended amount is a finite positive integer and background dispatches nothing before throwing (invariant inv-1403)",
		async () => {
			const run = await forAllAsync(caseGen, async (value) => {
				calls.length = 0;
				const amounts: number[] = [];
				await scroll(fakeComputer("attended", value.height, amounts), 42, 3, {
					direction: value.direction,
					pages: value.pages,
				});
				expect(amounts.length).toBe(1);
				const amount = amounts[0] ?? Number.NaN;
				expect(Number.isFinite(amount)).toBe(true);
				expect(Number.isInteger(amount)).toBe(true);
				expect(amount > 0).toBe(true);
				calls.length = 0;
				const modifiers = value.modifiers as unknown as ReadonlyArray<KeyModifierName>;
				let message = "";
				try {
					await scroll(fakeComputer("background", value.height, []), 42, 3, {
						direction: value.direction,
						pages: value.pages,
						modifiers,
					});
				} catch (error: unknown) {
					message = error instanceof Error ? error.message : String(error);
				}
				expect(message.startsWith("scroll with modifiers is refused")).toBe(true);
				expect(calls).toEqual([]);
			});
			expect(run.cases).toBe(200);
		},
	);
});

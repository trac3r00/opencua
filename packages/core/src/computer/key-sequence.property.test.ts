import { describe, expect, it } from "bun:test";
import { exhaustive, forAllAsync, gen, vi } from "@opencua/test-support";

import type { ComputerInterface } from "./interface.js";
import { pressKeySequence } from "./key-sequence.js";

function createComputer(): ComputerInterface {
	return {
		capabilities: {
			supportsScreenshot: true,
			supportsInput: true,
			supportsAccessibility: true,
			supportsClipboard: true,
		},
		screenshot: vi.fn<ComputerInterface["screenshot"]>(),
		setTarget: vi.fn<ComputerInterface["setTarget"]>(),
		move: vi.fn<ComputerInterface["move"]>(),
		click: vi.fn<ComputerInterface["click"]>(),
		rightClick: vi.fn<ComputerInterface["rightClick"]>(),
		middleClick: vi.fn<ComputerInterface["middleClick"]>(),
		doubleClick: vi.fn<ComputerInterface["doubleClick"]>(),
		type: vi.fn<ComputerInterface["type"]>(),
		key: vi.fn<ComputerInterface["key"]>().mockResolvedValue(undefined),
		scroll: vi.fn<ComputerInterface["scroll"]>(),
		drag: vi.fn<ComputerInterface["drag"]>(),
		getCursorPosition: vi.fn<ComputerInterface["getCursorPosition"]>(),
		getScreenSize: vi.fn<ComputerInterface["getScreenSize"]>(),
		getAppState: vi.fn<ComputerInterface["getAppState"]>(),
		getScreenshotViewport: vi.fn<ComputerInterface["getScreenshotViewport"]>().mockResolvedValue(undefined),
		listApps: vi.fn<ComputerInterface["listApps"]>(),
		setValue: vi.fn<ComputerInterface["setValue"]>(),
		selectText: vi.fn<ComputerInterface["selectText"]>(),
		performAction: vi.fn<ComputerInterface["performAction"]>(),
		pressAtPosition: vi.fn<ComputerInterface["pressAtPosition"]>(),
		typeIntoFocused: vi.fn<ComputerInterface["typeIntoFocused"]>(),
		assertObservationCurrent: vi.fn(),
		close: vi.fn<ComputerInterface["close"]>(),
	};
}

async function outcome(promise: Promise<void>): Promise<string | undefined> {
	try {
		await promise;
		return undefined;
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

describe("#given pressKeySequence #when checked by properties #then invariants hold", () => {
	it.failing(
		"#given a sequence with one invalid later hold #when pressing #then rejection happens before any key press (invariant inv-215)",
		async () => {
			const run = await forAllAsync(
				gen.tuple(
					gen.int(2, 6),
					gen.int(0, 1000),
					gen.pick([Number.NaN, -1, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]),
				),
				async ([length, seed, bad]) => {
					const badIndex = 1 + (seed % (length - 1));
					const entries = Array.from({ length }, (_, index) =>
						index === badIndex ? { key: "Return", holdSeconds: bad } : { key: "Return" },
					);
					const computer = createComputer();
					const message = await outcome(pressKeySequence(computer, entries));
					expect(message).toBeDefined();
					expect(vi.mocked(computer.key).mock.calls.length).toBe(0);
				},
				{ cases: 100 },
			);
			expect(run.cases).toBe(100);
		},
	);

	it.failing(
		"#given a huge finite hold #when pressing #then holdMilliseconds is a safe integer within setTimeout range (invariant inv-218)",
		async () => {
			const run = await forAllAsync(
				gen.tuple(gen.oneOf(gen.float(0, 1e6), gen.pick([1e306, Number.MAX_VALUE, 2147484, 9.1e12])), gen.bool()),
				async ([seconds, perEntry]) => {
					const computer = createComputer();
					if (perEntry) {
						await pressKeySequence(computer, [{ key: "Return", holdSeconds: seconds }]);
					} else {
						await pressKeySequence(computer, [{ key: "Return" }], { holdSeconds: seconds });
					}
					const hold = vi.mocked(computer.key).mock.calls[0]?.[1]?.holdMilliseconds;
					expect(Number.isSafeInteger(hold)).toBe(true);
					expect(hold ?? Number.POSITIVE_INFINITY).toBeLessThanOrEqual(2147483647);
				},
				{ cases: 100 },
			);
			expect(run.cases).toBe(100);
		},
	);

	it("#given entries and option timings #when pressing #then empty entries error first and invalid options are rejected (invariant inv-219)", async () => {
		const values = [undefined, 0, 1, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY];
		const combos: [boolean, number | undefined, number | undefined][] = [];
		const listed = exhaustive([[true, false], values, values], (empty, hold, interval) => {
			combos.push([empty, hold, interval]);
		});
		expect(listed.cases).toBe(98);
		let index = 0;
		const run = await forAllAsync(
			() => {
				const combo = combos[index % combos.length];
				index += 1;
				return combo;
			},
			async (combo) => {
				if (combo === undefined) throw new Error("missing combo");
				const [empty, hold, interval] = combo;
				const options: { holdSeconds?: number; intervalSeconds?: number } = {};
				if (hold !== undefined) options.holdSeconds = hold;
				if (interval !== undefined) options.intervalSeconds = interval;
				const computer = createComputer();
				const message = await outcome(pressKeySequence(computer, empty ? [] : [{ key: "Return" }], options));
				const valid = (v: number | undefined): boolean => v === undefined || (Number.isFinite(v) && v >= 0);
				if (empty) {
					expect(message).toBe("press_keys requires at least one key");
				} else if (!valid(hold) || !valid(interval)) {
					expect(message ?? "").toContain("must be a finite non-negative number");
				} else {
					expect(message).toBeUndefined();
				}
			},
			{ cases: 98 },
		);
		expect(run.cases).toBe(98);
	});
});

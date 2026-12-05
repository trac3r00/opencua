import { afterEach, describe, expect, it, mock } from "bun:test";
import { exhaustive, forAll, gen } from "@opencua/test-support";

mock.module("./macos-ffi/accessibility.js", () => ({
	focusedWindowIdForPid: () => null,
}));
mock.module("./macos-ffi/coregraphics.js", () => ({
	getCurrentCursorPosition: () => ({ x: 0, y: 0 }),
	warpCursorPosition: () => undefined,
}));
mock.module("./macos-ffi/skylight.js", () => ({
	beginFocusWithoutRaise: () => null,
	frontProcessSerialNumber: () => null,
	processSerialNumbersMatch: () => false,
	restoreFrontProcessNoWindows: () => undefined,
}));

const gesture = await import("./macos-targeted-gesture.js");

const getters = [
	["OPENCUA_GESTURE_FOCUS_SETTLE_MS", gesture.gestureFocusSettleMilliseconds],
	["OPENCUA_GESTURE_HOVER_MS", gesture.gestureHoverMilliseconds],
	["OPENCUA_GESTURE_PRIMER_TO_CLICK_MS", gesture.gesturePrimerToClickMilliseconds],
	["OPENCUA_GESTURE_CLICK_DRAIN_MS", gesture.gestureClickDrainMilliseconds],
] as const;

const initialTiming = getters.map(([key]) => [key, process.env[key]] as const);

afterEach(() => {
	for (const [key, value] of initialTiming) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

const envValue = gen.oneOf<string | undefined>(
	gen.pick<string | undefined>([
		undefined,
		"",
		"1e21",
		"9007199254740993",
		"2147483648",
		"2147483647",
		"99999999999",
		"0x10",
		"1e3",
		" 5 ",
		"-0",
		"1.0",
		"Infinity",
		"NaN",
		"-3",
		"0",
		"40",
		"😀",
	]),
	gen.string({ chars: "0123456789", min: 1, max: 25 }),
	gen.string(),
);

describe("gesture timing properties", () => {
	it.failing(
		"#given any env value for a gesture timing variable #when reading its getter #then a non-negative safe integer at most 2^31-1 is returned (invariant inv-926)",
		() => {
			const run = forAll(gen.tuple(gen.int(0, 3), envValue), ([index, value]) => {
				const entry = getters[index];
				if (entry === undefined) throw new Error("bad index");
				const [key, getter] = entry;
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
				const result = getter();
				expect(Number.isSafeInteger(result)).toBe(true);
				expect(result).toBeGreaterThanOrEqual(0);
				expect(result).toBeLessThanOrEqual(2147483647);
			});
			expect(run.cases).toBe(200);
		},
	);

	it("#given all focus observation combinations #when calling needsActivationEngagement #then it is false only when both match (invariant inv-929)", () => {
		const run = exhaustive<[boolean, boolean]>(
			[
				[false, true],
				[false, true],
			],
			(front, focused) => {
				const expected = !(front === true && focused === true);
				expect(
					gesture.needsActivationEngagement({
						frontProcessMatchesTarget: front,
						focusedWindowMatchesTarget: focused,
					}),
				).toBe(expected);
			},
		);
		expect(run.cases).toBe(4);
	});
});

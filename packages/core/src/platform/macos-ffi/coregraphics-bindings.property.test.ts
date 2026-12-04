import { describe, expect, it, mock } from "bun:test";
import { forAll, gen } from "@opencua/test-support";

const scrollCalls: unknown[][] = [];

const fakeFunc = (name: string): ((...args: unknown[]) => unknown) => {
	return (...args: unknown[]): unknown => {
		if (name === "CGEventCreateScrollWheelEvent") {
			scrollCalls.push(args);
			return { kind: "event" };
		}
		if (name === "CGEventSourceCreate") return { kind: "source" };
		if (name === "CGEventCreate") return { kind: "event" };
		if (name === "clock_gettime_nsec_np") return 0n;
		if (name === "CGEventGetLocation") return { x: 0, y: 0 };
		return undefined;
	};
};

mock.module("./koffi.js", () => ({
	koffi: {
		load: () => ({ func: (name: string) => fakeFunc(name) }),
		struct: () => ({}),
		pointer: () => ({}),
		opaque: () => ({}),
	},
}));

mock.module("./corefoundation.js", () => ({
	cfRelease: () => undefined,
}));

mock.module("../../computer/host-interaction-policy.js", () => ({
	requireAttendedHostDelivery: () => undefined,
}));

const { createScrollEvent } = await import("./coregraphics-bindings.js");

const INT32_MIN = -(2 ** 31);
const INT32_MAX = 2 ** 31 - 1;

const deltaGen = gen.oneOf<number>(
	gen.pick([0, -0, 1, -1, 0.5, -0.5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]),
	gen.pick([178956970, -178956970, 178956971, -178956971, 1e12, -1e12, Number.MAX_VALUE, -Number.MAX_VALUE]),
	gen.float(-1000, 1000),
	gen.float(-1e10, 1e10),
);

describe("createScrollEvent", () => {
	it.failing(
		"#given any pair of scroll deltas #when createScrollEvent builds the wheel event #then wheel1 and wheel2 are finite int32 integers (invariant inv-641)",
		() => {
			const run = forAll(gen.tuple<[number, number]>(deltaGen, deltaGen), ([deltaX, deltaY]) => {
				scrollCalls.length = 0;
				createScrollEvent(deltaX, deltaY);
				const call = scrollCalls[0];
				expect(call).toBeDefined();
				const wheel1 = call?.[3];
				const wheel2 = call?.[4];
				for (const wheel of [wheel1, wheel2]) {
					expect(typeof wheel).toBe("number");
					const value = typeof wheel === "number" ? wheel : Number.NaN;
					expect(Number.isInteger(value)).toBe(true);
					expect(value >= INT32_MIN && value <= INT32_MAX).toBe(true);
				}
			});
			expect(run.cases).toBe(200);
		},
	);
});

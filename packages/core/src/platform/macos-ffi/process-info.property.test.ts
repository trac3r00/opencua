import { afterAll, beforeAll, describe, expect, it, mock } from "bun:test";
import { exhaustive, forAll, gen } from "@opencua/test-support";
import type { Gen } from "@opencua/test-support";

const STRUCT_BYTES = 136;
const state = { sec: 0n, usec: 0n, fill: -1 };

const fakePidInfo = (_pid: number, _flavor: number, _argument: number, buffer: Buffer, bufferSize: number): number => {
	if (bufferSize < STRUCT_BYTES || buffer.byteLength < STRUCT_BYTES) return 0;
	if (state.fill >= 0) {
		buffer.fill(state.fill);
	} else {
		buffer.writeBigUInt64LE(state.sec, 120);
		buffer.writeBigUInt64LE(state.usec, 128);
	}
	return STRUCT_BYTES;
};

mock.module("./koffi.js", () => ({
	koffi: {
		load: () => ({
			func: () => fakePidInfo,
		}),
	},
}));

const { processStartTime } = await import("./process-info.js");

const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");

beforeAll(() => {
	Object.defineProperty(process, "platform", { value: "darwin", configurable: true });
});

afterAll(() => {
	if (originalPlatform !== undefined) Object.defineProperty(process, "platform", originalPlatform);
});

const MAX_U64 = (1n << 64n) - 1n;

const secGen: Gen<bigint> = gen.oneOf<bigint>(
	gen.pick([0n, 1n, 100n, 1_700_000_000n, MAX_U64, MAX_U64 - 1n]),
	gen.map(
		gen.tuple(gen.int(0, 0xffffffff), gen.int(0, 0xffffffff)),
		([high, low]) => (BigInt(high) << 32n) | BigInt(low),
	),
);

const usecGen: Gen<bigint> = gen.oneOf<bigint>(
	gen.pick([0n, 1n, 5n, 50n, 500n, 99_999n, 100_000n, 123_456n, 999_999n]),
	gen.map(gen.int(0, 999_999), (value) => BigInt(value)),
);

describe("processStartTime", () => {
	it("#given any kernel start instant (sec, usec) #when processStartTime formats it #then splitting the string on the dot recovers exactly that pair so distinct instants never collide (invariant inv-735)", () => {
		const run = forAll(
			gen.tuple(secGen, usecGen, gen.int(1, 2_147_483_647)),
			([sec, usec, pid]) => {
				state.fill = -1;
				state.sec = sec;
				state.usec = usec;
				const text = processStartTime(pid);
				expect(text).toBeDefined();
				const parts = (text ?? "").split(".");
				expect(parts.length).toBe(2);
				expect(BigInt(parts[0] ?? "x")).toBe(sec);
				expect(BigInt(parts[1] ?? "x")).toBe(usec);
			},
			{ cases: 300 },
		);
		expect(run.cases).toBe(300);
	});

	it("#given any buffer contents and valid pid #when processStartTime reads both start fields #then it never throws and returns a seconds.microseconds string (invariant inv-737)", () => {
		const run = exhaustive(
			[
				[1, 2, 99_999, 2_147_483_647],
				[0x00, 0x01, 0x7f, 0xff],
			],
			(pid: number, fill: number) => {
				state.fill = fill;
				const text = processStartTime(pid);
				expect(text).toBeDefined();
				expect(/^\d+\.\d+$/.test(text ?? "")).toBe(true);
			},
		);
		expect(run.cases).toBe(16);
	});
});

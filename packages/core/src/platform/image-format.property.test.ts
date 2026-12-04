import { describe, expect, it } from "bun:test";
import { forAll, gen } from "@opencua/test-support";
import type { Gen } from "@opencua/test-support";
import { parseImageDimensions } from "./image-format.js";

const PNG_SIG: readonly number[] = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const byte: Gen<number> = gen.int(0, 255);
const bytes = (min: number, max: number): Gen<number[]> => gen.array(byte, { min, max });

const fakeSof: readonly number[] = [0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x07, 0x00, 0x09, 0x03];
const payloadGen: Gen<number[]> = gen.map(
	gen.array(gen.oneOf<number[]>(bytes(0, 6), gen.constant([...fakeSof]), gen.constant([0xff, 0x00])), {
		min: 0,
		max: 4,
	}),
	(parts) => parts.flat(),
);
const segmentGen: Gen<number[]> = gen.map(
	gen.record<{ marker: number; payload: number[] }>({
		marker: gen.pick([0xe0, 0xe1, 0xe2, 0xed, 0xee, 0xef, 0xdb, 0xfe]),
		payload: payloadGen,
	}),
	({ marker, payload }) => {
		const length = payload.length + 2;
		return [0xff, marker, (length >> 8) & 0xff, length & 0xff, ...payload];
	},
);
const segmentsGen: Gen<number[]> = gen.map(gen.array(segmentGen, { min: 0, max: 4 }), (list) => list.flat());
const anomalyGen: Gen<number[]> = gen.pick<number[]>([[], [0xff], [0xff, 0xd0], [0xff, 0xd7], [0xff, 0x01]]);
const dimGen: Gen<number> = gen.int(1, 65535);

function sofBytes(height: number, width: number): number[] {
	return [0xff, 0xc0, 0x00, 0x11, 0x08, (height >> 8) & 0xff, height & 0xff, (width >> 8) & 0xff, width & 0xff];
}

describe("image-format properties", () => {
	it.failing(
		"#given a buffer with PNG signature and arbitrary header bytes #when parsed #then width and height are positive and at most 2^31-1 (invariant inv-482)",
		() => {
			const run = forAll(gen.tuple<[number[], number[]]>(bytes(16, 16), bytes(0, 8)), ([header, tail]) => {
				const dims = parseImageDimensions(Buffer.from([...PNG_SIG, ...header, ...tail]));
				for (const value of [dims.width, dims.height]) {
					expect(Number.isInteger(value)).toBe(true);
					expect(value).toBeGreaterThan(0);
					expect(value).toBeLessThanOrEqual(2 ** 31 - 1);
				}
			});
			expect(run.cases).toBe(200);
		},
	);

	it.failing(
		"#given SOI plus fill bytes or standalone markers and segments with SOF lookalikes in payload #when parsed #then the real SOF dimensions are returned (invariant inv-486)",
		() => {
			const run = forAll(
				gen.record<{ anomaly: number[]; segments: number[]; height: number; width: number }>({
					anomaly: anomalyGen,
					segments: segmentsGen,
					height: dimGen,
					width: dimGen,
				}),
				({ anomaly, segments, height, width }) => {
					const data = Buffer.from([
						0xff,
						0xd8,
						...anomaly,
						...segments,
						...sofBytes(height, width),
						0x03,
						...new Array<number>(10).fill(0),
					]);
					expect(parseImageDimensions(data)).toEqual({ width, height });
				},
			);
			expect(run.cases).toBe(200);
		},
	);

	it.failing(
		"#given a PNG signature followed by arbitrary chunk header bytes #when parsing succeeds #then the first chunk is IHDR with length 13 (invariant inv-483)",
		() => {
			const run = forAll(bytes(16, 16), (header) => {
				const data = Buffer.from([...PNG_SIG, ...header]);
				let parsed = true;
				try {
					parseImageDimensions(data);
				} catch {
					parsed = false;
				}
				if (parsed) {
					expect(data.readUInt32BE(8)).toBe(13);
					expect(data.subarray(12, 16).toString("latin1")).toBe("IHDR");
				}
			});
			expect(run.cases).toBe(200);
		},
	);

	it.failing(
		"#given SOI plus valid segments and a SOF ending right after the width #when parsed #then the SOF dimensions are returned (invariant inv-487)",
		() => {
			const run = forAll(
				gen.record<{ segments: number[]; height: number; width: number }>({
					segments: segmentsGen,
					height: dimGen,
					width: dimGen,
				}),
				({ segments, height, width }) => {
					const data = Buffer.from([0xff, 0xd8, ...segments, ...sofBytes(height, width)]);
					expect(parseImageDimensions(data)).toEqual({ width, height });
				},
			);
			expect(run.cases).toBe(200);
		},
	);
});

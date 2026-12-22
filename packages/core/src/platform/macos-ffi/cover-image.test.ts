import { describe, expect, it } from "bun:test";
import { crc32, deflateSync } from "node:zlib";
import { parseImageDimensions } from "../image-format.js";
import { coverImageRegions } from "./screenshot.js";

const WIDTH = 60;
const HEIGHT = 40;
const REGION = { x: 10, y: 5, width: 20, height: 8 };

function chunk(type: string, body: Buffer): Buffer {
	const named = Buffer.concat([Buffer.from(type), body]);
	const size = Buffer.alloc(4);
	size.writeUInt32BE(body.length);
	const check = Buffer.alloc(4);
	check.writeUInt32BE(crc32(named));
	return Buffer.concat([size, named, check]);
}

function whitePngWithDotsAt(dots: readonly (readonly [number, number])[]): Buffer {
	const header = Buffer.alloc(13);
	header.writeUInt32BE(WIDTH, 0);
	header.writeUInt32BE(HEIGHT, 4);
	header.set([8, 2, 0, 0, 0], 8);
	const stride = WIDTH * 3 + 1;
	const rows = Buffer.alloc(stride * HEIGHT, 0xff);
	for (let y = 0; y < HEIGHT; y += 1) rows[y * stride] = 0;
	for (const [x, y] of dots) rows.fill(0, y * stride + 1 + x * 3, y * stride + 4 + x * 3);
	const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	return Buffer.concat([
		signature,
		chunk("IHDR", header),
		chunk("IDAT", deflateSync(rows)),
		chunk("IEND", Buffer.alloc(0)),
	]);
}

const cover = (image: Buffer, regions = [REGION]): Buffer => coverImageRegions(image, regions, "png", 72);

describe("covering part of an image", () => {
	it("leaves nothing of what the region held, up to its last row and column", () => {
		const blank = cover(whitePngWithDotsAt([]));
		for (const dot of [
			[10, 5],
			[29, 12],
			[20, 8],
		] as const) {
			expect(cover(whitePngWithDotsAt([dot])).equals(blank)).toBe(true);
		}
		expect(blank.equals(cover(whitePngWithDotsAt([]), []))).toBe(false);
	});

	it("keeps what is outside the region, also at the same distance from the bottom", () => {
		const blank = cover(whitePngWithDotsAt([]));
		for (const dot of [
			[20, 3],
			[20, 15],
			[20, HEIGHT - 9],
			[7, 8],
			[33, 8],
		] as const) {
			expect(cover(whitePngWithDotsAt([dot])).equals(blank)).toBe(false);
		}
	});

	it("keeps the size of the image, for a region past its edge too", () => {
		const image = cover(whitePngWithDotsAt([]), [{ x: 50, y: 30, width: 40, height: 40 }]);
		expect(parseImageDimensions(image)).toEqual({ width: WIDTH, height: HEIGHT });
	});
});

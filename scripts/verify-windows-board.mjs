// Read only the non-interlaced, 8-bit RGB/RGBA PNGs used by the Windows fixtures.
import assert from "node:assert/strict";
import { inflateSync } from "node:zlib";

function paeth(left, above, corner) {
	const a = Math.abs(above - corner);
	const b = Math.abs(left - corner);
	const c = Math.abs(left + above - 2 * corner);
	if (a <= b && a <= c) return left;
	return b <= c ? above : corner;
}

export function pixels(base64, width, height) {
	assert.ok(base64 && base64.length <= 16_000_000, "missing or oversized fixture screenshot");
	const png = Buffer.from(base64, "base64");
	assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
	assert.equal(png.toString("ascii", 12, 16), "IHDR");
	assert.equal(png.readUInt32BE(16), width);
	assert.equal(png.readUInt32BE(20), height);
	assert.equal(png[24], 8);
	assert.equal(png[28], 0);
	assert.ok(png[25] === 2 || png[25] === 6, "expected RGB or RGBA screenshot");
	const channels = png[25] === 2 ? 3 : 4;
	const stride = 1 + channels * width;
	const parts = [];
	for (let offset = 8; offset < png.length; ) {
		const size = png.readUInt32BE(offset);
		const type = png.toString("ascii", offset + 4, offset + 8);
		assert.ok(offset + size + 12 <= png.length, "truncated screenshot");
		if (type === "IDAT") parts.push(png.subarray(offset + 8, offset + 8 + size));
		offset += size + 12;
		if (type === "IEND") break;
	}
	const raw = inflateSync(Buffer.concat(parts), { maxOutputLength: height * stride });
	assert.equal(raw.length, height * stride);
	for (let row = 0; row < raw.length; row += stride) {
		const filter = raw[row];
		assert.ok(filter <= 4, "invalid PNG row filter");
		for (let i = row + 1; filter && i < row + stride; i++) {
			const left = i > row + channels ? raw[i - channels] : 0;
			const above = row ? raw[i - stride] : 0;
			const corner = row && i > row + channels ? raw[i - stride - channels] : 0;
			const predictor =
				filter === 1
					? left
					: filter === 2
						? above
						: filter === 3
							? Math.floor((left + above) / 2)
							: paeth(left, above, corner);
			raw[i] = (raw[i] + predictor) & 255;
		}
	}
	return (x, y) => {
		const at = y * stride + 1 + x * channels;
		if (channels === 4) assert.equal(raw[at + 3], 255, "transparent board");
		return raw.subarray(at, at + 3);
	};
}

// The toolbar's counter can change without a single pixel being painted on the canvas.
export function boardMatches(image, stroke) {
	const { image: base64, screenshotWidth: width, screenshotHeight: height } = image;
	assert.equal(width, 800);
	assert.equal(height, 600);
	const pixel = pixels(base64, width, height);
	for (const x of [240, 320, 400, 480, 560]) {
		const y = Math.round(300 + ((x - 200) * 150) / 400);
		if (!pixel(x, y).every((v) => (stroke ? v < 65 : v > 240))) return false;
		if (!pixel(x, y - 50).every((v) => v > 240) || !pixel(x, y + 50).every((v) => v > 240)) return false;
	}
	return true;
}

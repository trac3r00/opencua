import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { overlayBinaryPath } from "./cursor-overlay.js";

// The overlay renders offscreen with --snapshot and never orders a window front, so this reads real native pixels
// without drawing on the desktop. OPENCUA_TEST_OVERLAY_BINARY points the check at another build of the helper.
const binary = process.env["OPENCUA_TEST_OVERLAY_BINARY"] ?? overlayBinaryPath();
const directory = mkdtempSync(join(tmpdir(), "opencua-overlay-snapshot-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

type Rgb = readonly [number, number, number];
interface Snapshot {
	readonly width: number;
	readonly height: number;
	/** Opaque-enough pixels as [x, y, rgb]. */
	readonly pixels: readonly (readonly [number, number, Rgb])[];
}

let shots = 0;
function snapshot(color?: string, label?: string): Snapshot {
	shots += 1;
	const path = join(directory, `${shots}.bmp`);
	const args = [
		...(color === undefined ? [] : ["--color", color]),
		...(label === undefined ? [] : ["--label", label]),
		"--snapshot",
		path,
	];
	const result = Bun.spawnSync([binary ?? "missing-cursor-overlay", ...args]);
	expect(result.exitCode).toBe(0);
	const bmp = readFileSync(path);
	const offset = bmp.readUInt32LE(10);
	const width = bmp.readInt32LE(18);
	const rows = bmp.readInt32LE(22);
	expect(bmp.readUInt16LE(28)).toBe(32);
	const height = Math.abs(rows);
	const pixels: [number, number, Rgb][] = [];
	for (let y = 0; y < height; y += 1) {
		const row = rows < 0 ? y : height - 1 - y;
		for (let x = 0; x < width; x += 1) {
			const index = offset + (row * width + x) * 4;
			const alpha = bmp[index + 3] ?? 0;
			if (alpha < 200) continue;
			pixels.push([x, y, [bmp[index + 2] ?? 0, bmp[index + 1] ?? 0, bmp[index] ?? 0]]);
		}
	}
	return { width, height, pixels };
}

function near(actual: Rgb, expected: Rgb): boolean {
	return actual.every((channel, index) => Math.abs(channel - (expected[index] ?? 0)) <= 28);
}

function rgb(hex: string, scale = 1): Rgb {
	return [0, 2, 4].map((offset) =>
		Math.round(Number.parseInt(hex.slice(offset, offset + 2), 16) * scale),
	) as unknown as Rgb;
}

function count(shot: Snapshot, color: Rgb, area: (x: number, y: number) => boolean = () => true): number {
	return shot.pixels.filter(([x, y, pixel]) => area(x, y) && near(pixel, color)).length;
}

describe.skipIf(process.platform !== "darwin" || binary === undefined)(
	"#given a cursor color #when the overlay draws offscreen #then the cursor, window outline and badge all wear it",
	() => {
		it("paints the arrow, the highlight ring and the window frame in the worker's color, with no Cua blue left", () => {
			const shot = snapshot("ff8800");
			const fill = rgb("ff8800");
			const left = (x: number) => x < shot.width * 0.33;
			const arrow = (x: number, y: number) => left(x) && y < shot.height * 0.5;
			// The arrow is small (about 125 opaque pixels, most of the rest its white edge), so its fill is checked as a share.
			expect(count(shot, fill, arrow)).toBeGreaterThan(shot.pixels.filter(([x, y]) => arrow(x, y)).length * 0.3);
			expect(count(shot, fill, (x, y) => left(x) && y > shot.height * 0.5)).toBeGreaterThan(500);
			expect(count(shot, fill, (x) => !left(x))).toBeGreaterThan(1_000);
			expect(count(shot, rgb("5ec0e8"))).toBe(0);
		});

		it("darkens the badge behind its white label so it reads on a light color", () => {
			const shot = snapshot("ffd400");
			const top = (y: number) => y < shot.height * 0.25;
			expect(count(shot, rgb("ffd400", 0.55), (x, y) => x > shot.width * 0.6 && top(y))).toBeGreaterThan(300);
		});

		it("draws the purpose label as a darkened pill right beside the arrow", () => {
			const pill = rgb("ff8800", 0.55);
			const plain = snapshot("ff8800");
			const shot = snapshot("ff8800", "Fill the signup form");
			// Every opaque pixel in the plain shot's top-left is the arrow (fill, edge and their antialiasing).
			const arrowPixels = plain.pixels.filter(([x, y]) => x < plain.width * 0.33 && y < plain.height * 0.5);
			const arrowRight = Math.max(...arrowPixels.map(([x]) => x));
			const besideArrow = (x: number, y: number) => x > arrowRight && x < shot.width * 0.6 && y < shot.height * 0.5;
			expect(count(plain, pill, besideArrow)).toBe(0);

			const pillPixels = shot.pixels.filter(([x, y, pixel]) => besideArrow(x, y) && near(pixel, pill));
			expect(pillPixels.length).toBeGreaterThan(300);
			const pillLeft = Math.min(...pillPixels.map(([x]) => x));
			expect(pillLeft - arrowRight).toBeLessThan(shot.width * 0.05);
			const arrowTop = Math.min(...arrowPixels.map(([, y]) => y));
			const arrowBottom = Math.max(...arrowPixels.map(([, y]) => y));
			const pillTop = Math.min(...pillPixels.map(([, y]) => y));
			expect(pillTop).toBeGreaterThanOrEqual(arrowTop);
			expect(pillTop).toBeLessThan(arrowBottom);
		});

		it("cuts a long label at 48 characters with an ellipsis", () => {
			const pill = rgb("ff8800", 0.55);
			const right = (shot: Snapshot) =>
				Math.max(
					...shot.pixels
						.filter(([x, y, pixel]) => x < shot.width * 0.6 && y < shot.height * 0.5 && near(pixel, pill))
						.map(([x]) => x),
				);
			const long = right(snapshot("ff8800", "a".repeat(300)));
			expect(long).toBe(right(snapshot("ff8800", `${"a".repeat(47)}…`)));
			expect(long).toBeGreaterThan(right(snapshot("ff8800", "a".repeat(20))));
		});

		it("keeps Cua blue for a cursor started without a color or with a malformed one", () => {
			for (const shot of [snapshot(), snapshot("zz12")]) {
				expect(count(shot, rgb("5ec0e8"))).toBeGreaterThan(1_000);
			}
		});
	},
);

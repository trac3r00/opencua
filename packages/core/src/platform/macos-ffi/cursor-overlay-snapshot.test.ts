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

// Snapshot mode only draws and exits (no socket, no lock), so the same arguments give the same pixels: each set is
// rendered once, and the helper processes start concurrently instead of one cold AppKit start after another.
const shots = new Map<string, Promise<Snapshot>>();
function snapshot(color?: string, label?: string, mode?: "keyboard"): Promise<Snapshot> {
	const args = [
		...(color === undefined ? [] : ["--color", color]),
		...(label === undefined ? [] : ["--label", label]),
		...(mode === undefined ? [] : ["--mode", mode]),
	];
	const key = JSON.stringify(args);
	const cached = shots.get(key);
	if (cached !== undefined) return cached;
	const shot = render(args, join(directory, `${shots.size + 1}.bmp`));
	shots.set(key, shot);
	return shot;
}

async function render(args: readonly string[], path: string): Promise<Snapshot> {
	const helper = Bun.spawn([binary ?? "missing-cursor-overlay", ...args, "--snapshot", path], {
		stdout: "ignore",
		stderr: "inherit",
	});
	expect(await helper.exited).toBe(0);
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

/** The pixels in `color` of the cursor itself: the shot's top-left, left of where a label would start. */
function cursorPixels(shot: Snapshot, color: Rgb): Snapshot["pixels"] {
	return shot.pixels.filter(([x, y, pixel]) => x < shot.width * 0.145 && y < shot.height * 0.5 && near(pixel, color));
}

function box(pixels: Snapshot["pixels"]): { left: number; right: number; top: number; bottom: number } {
	const xs = pixels.map(([x]) => x);
	const ys = pixels.map(([, y]) => y);
	return { left: Math.min(...xs), right: Math.max(...xs), top: Math.min(...ys), bottom: Math.max(...ys) };
}

/** Where the leftmost run of at least 20 neighbouring pixels in `color` on one row starts, inside `area`. */
function solidRunLeft(shot: Snapshot, color: Rgb, area: (x: number, y: number) => boolean): number {
	const byRow = new Map<number, number[]>();
	for (const [x, y, pixel] of shot.pixels) {
		if (area(x, y) && near(pixel, color)) byRow.set(y, [...(byRow.get(y) ?? []), x]);
	}
	let left = Number.POSITIVE_INFINITY;
	for (const xs of byRow.values()) {
		let start = 0;
		for (let index = 1; index <= xs.length; index += 1) {
			if (index < xs.length && xs[index] === (xs[index - 1] ?? 0) + 1) continue;
			if (index - start >= 20) left = Math.min(left, xs[start] ?? left);
			start = index;
		}
	}
	return left;
}

describe.concurrent.skipIf(process.platform !== "darwin" || binary === undefined)(
	"#given a cursor color #when the overlay draws offscreen #then the cursor, window outline and badge all wear it",
	() => {
		it("paints the arrow, the highlight ring and the window frame in the worker's color, with no Cua blue left", async () => {
			const shot = await snapshot("ff8800");
			const fill = rgb("ff8800");
			const left = (x: number) => x < shot.width * 0.33;
			const arrow = (x: number, y: number) => left(x) && y < shot.height * 0.5;
			// The arrow is small (about 125 opaque pixels, most of the rest its white edge), so its fill is checked as a share.
			expect(count(shot, fill, arrow)).toBeGreaterThan(shot.pixels.filter(([x, y]) => arrow(x, y)).length * 0.3);
			expect(count(shot, fill, (x, y) => left(x) && y > shot.height * 0.5)).toBeGreaterThan(500);
			expect(count(shot, fill, (x) => !left(x))).toBeGreaterThan(1_000);
			expect(count(shot, rgb("5ec0e8"))).toBe(0);
		});

		it("darkens the badge behind its white label so it reads on a light color", async () => {
			const shot = await snapshot("ffd400");
			const top = (y: number) => y < shot.height * 0.25;
			expect(count(shot, rgb("ffd400", 0.55), (x, y) => x > shot.width * 0.6 && top(y))).toBeGreaterThan(300);
		});

		it("draws the purpose label as a darkened pill right beside the arrow", async () => {
			const pill = rgb("ff8800", 0.55);
			const [plain, shot] = await Promise.all([snapshot("ff8800"), snapshot("ff8800", "Fill the signup form")]);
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

		it("cuts a long label at 48 characters with an ellipsis", async () => {
			const pill = rgb("ff8800", 0.55);
			const right = (shot: Snapshot) =>
				Math.max(
					...shot.pixels
						.filter(([x, y, pixel]) => x < shot.width * 0.6 && y < shot.height * 0.5 && near(pixel, pill))
						.map(([x]) => x),
				);
			const [long, ellipsis, short] = await Promise.all([
				snapshot("ff8800", "a".repeat(300)),
				snapshot("ff8800", `${"a".repeat(47)}…`),
				snapshot("ff8800", "a".repeat(20)),
			]);
			expect(right(long)).toBe(right(ellipsis));
			expect(right(long)).toBeGreaterThan(right(short));
		});

		it("draws a keyboard badge in place of the arrow while the keyboard acts", async () => {
			const fill = rgb("ff8800");
			const [plain, shot] = await Promise.all([snapshot("ff8800"), snapshot("ff8800", undefined, "keyboard")]);
			const arrow = box(cursorPixels(plain, fill));
			const scale = shot.width / 680;
			// The hotspot the arrow's tip had: 48 points into the cursor view, which sits 10 points in and 14 down.
			const hotspot = { x: 58 * scale, y: 62 * scale };
			const fromHotspot = (x: number, y: number) => Math.hypot(x - hotspot.x, y - hotspot.y);
			const badge = box(cursorPixels(shot, fill).filter(([x, y]) => fromHotspot(x, y) > 4 * scale));
			// A keyboard about 30 points wide and 17 tall (the fill inside its outline): far wider than the arrow.
			expect((badge.right - badge.left) / scale).toBeGreaterThan(24);
			expect((badge.right - badge.left) / scale).toBeLessThan(36);
			expect((badge.bottom - badge.top) / scale).toBeGreaterThan(13);
			expect((badge.bottom - badge.top) / scale).toBeLessThan(24);
			expect(badge.right - badge.left).toBeGreaterThan((arrow.right - arrow.left) * 1.8);
			// It hangs below and right of the hotspot, where the arrow's body was.
			expect(badge.left).toBeGreaterThan(hotspot.x);
			expect(badge.top).toBeGreaterThan(hotspot.y);
			// Its keys are white, in three rows with the fill between them.
			const inset = 3 * scale;
			const keyRows = new Set<number>();
			for (const [x, y, pixel] of shot.pixels) {
				if (
					x > badge.left + inset &&
					x < badge.right - inset &&
					y > badge.top + inset &&
					y < badge.bottom - inset &&
					near(pixel, [255, 255, 255])
				) {
					keyRows.add(y);
				}
			}
			const rows = [...keyRows].sort((a, b) => a - b);
			expect(rows.filter((y, index) => index === 0 || y - (rows[index - 1] ?? y) > 1).length).toBe(3);
			// A dot in the cursor's colour marks the exact point the keys go to.
			expect(count(shot, fill, (x, y) => fromHotspot(x, y) <= 2 * scale)).toBeGreaterThan(0);
		});

		it("keeps the purpose label beside the keyboard badge, never over it", async () => {
			const fill = rgb("ff8800");
			const [plain, shot, arrowWithLabel] = await Promise.all([
				snapshot("ff8800", undefined, "keyboard"),
				snapshot("ff8800", "Save the draft", "keyboard"),
				snapshot("ff8800", "Save the draft"),
			]);
			const badge = box(cursorPixels(plain, fill));
			// The pill is found by a solid run of its colour; the badge's antialiased edges are never that long.
			const pill = rgb("ff8800", 0.55);
			const top = (x: number, y: number) => x < shot.width * 0.6 && y < shot.height * 0.5;
			const pillLeft = solidRunLeft(shot, pill, top);
			expect(pillLeft).toBeGreaterThan(badge.right);
			expect(pillLeft).toBeGreaterThan(solidRunLeft(arrowWithLabel, pill, top));
			expect(pillLeft - badge.right).toBeLessThan(shot.width * 0.03);
			expect(cursorPixels(shot, fill).length).toBe(cursorPixels(plain, fill).length);
		});

		it("keeps Cua blue for a cursor started without a color or with a malformed one", async () => {
			for (const shot of await Promise.all([snapshot(), snapshot("zz12")])) {
				expect(count(shot, rgb("5ec0e8"))).toBeGreaterThan(1_000);
			}
		});
	},
);

import { afterAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// permission-drag --snapshot draws a mock System Settings window and its list from the given frames, with the panel
// where its placement puts it, offscreen: no window is ordered front and System Settings is never read. Frames are
// x,y,w,h in display coordinates (y down).
const binary = fileURLToPath(new URL("../../native/permission-drag", import.meta.url));
const directory = mkdtempSync(join(tmpdir(), "opencua-drag-snapshot-"));
const app = join(directory, "opencua-mcp.app");
mkdirSync(app);
afterAll(() => rmSync(directory, { recursive: true, force: true }));
// Each render starts the real helper cold; the Intel CI runners took over 5 s for one. The limit only catches a hang.
setDefaultTimeout(30_000);

type Frame = readonly [x: number, y: number, width: number, height: number];
interface Snapshot {
	readonly placement: string;
	readonly panel: Frame;
	/** The brightness (0 to 255) of the pixel at a point in display coordinates. */
	readonly brightness: (x: number, y: number) => number;
}

let shots = 0;
async function snapshot(args: readonly string[]): Promise<Snapshot> {
	shots += 1;
	const path = join(directory, `${shots}.bmp`);
	const helper = Bun.spawn(
		[binary, "--app", app, "--title", "Drag this into the list above", ...args, "--snapshot", path],
		{
			stdout: "pipe",
			stderr: "inherit",
		},
	);
	const [exitCode, stdout] = await Promise.all([helper.exited, new Response(helper.stdout).text()]);
	expect(exitCode).toBe(0);
	const report = JSON.parse(stdout) as { placement: string; panel: Frame; canvas: Frame };
	const bmp = readFileSync(path);
	const offset = bmp.readUInt32LE(10);
	const width = bmp.readInt32LE(18);
	const rows = bmp.readInt32LE(22);
	expect(bmp.readUInt16LE(28)).toBe(32);
	const height = Math.abs(rows);
	const [canvasX, canvasY, canvasWidth] = report.canvas;
	const scale = width / canvasWidth;
	return {
		placement: report.placement,
		panel: report.panel,
		brightness: (x, y) => {
			const column = Math.round((x - canvasX) * scale);
			const line = Math.round((y - canvasY) * scale);
			const row = rows < 0 ? line : height - 1 - line;
			const index = offset + (row * width + column) * 4;
			return ((bmp[index] ?? 0) + (bmp[index + 1] ?? 0) + (bmp[index + 2] ?? 0)) / 3;
		},
	};
}

/** The first and last point from `from` to `to`, in whole points, where `bright` holds. */
function run(from: number, to: number, bright: (at: number) => boolean): readonly [first: number, last: number] {
	const points = Array.from({ length: to - from + 1 }, (_, index) => from + index).filter(bright);
	return [points[0] ?? Number.NaN, points.at(-1) ?? Number.NaN];
}

const WINDOW = "100,80,715,650";
const LIST: Frame = [335, 250, 460, 132];
// The panel's body in the light appearance is white; the mock window, its list and the desktop are all darker.
const body = (level: number) => level > 250;

describe.skipIf(process.platform !== "darwin")(
	"#given a privacy list with three rows #when the drag panel is drawn offscreen #then it is the list's next row",
	() => {
		it("draws the row exactly as wide as the list and right under its last row", async () => {
			const shot = await snapshot(["--window", WINDOW, "--list", LIST.join(","), "--rows", "3"]);
			const [x, y, width, height] = shot.panel;
			expect(shot.placement).toBe("row");
			expect([x, y, width, height]).toEqual([LIST[0], LIST[1] + LIST[3], LIST[2], 44]);

			// Across the row's middle line, the body reaches the list's left and right edges and stops there.
			const middle = y + height / 2;
			const [left, right] = run(x - 20, x + width + 20, (at) => body(shot.brightness(at, middle)));
			expect(left).toBeGreaterThanOrEqual(x);
			expect(left).toBeLessThanOrEqual(x + 3);
			expect(right).toBeLessThanOrEqual(x + width);
			expect(right).toBeGreaterThanOrEqual(x + width - 3);

			// Down a column clear of the icon, the name and the instruction, it starts at the last row's lower edge.
			const column = x + width * 0.4;
			const [top, bottom] = run(y - 20, y + height + 20, (at) => body(shot.brightness(column, at)));
			expect(top).toBeGreaterThanOrEqual(y);
			expect(top).toBeLessThanOrEqual(y + 3);
			expect(bottom).toBeLessThanOrEqual(y + height);
			expect(bottom).toBeGreaterThanOrEqual(y + height - 3);
		});

		it("draws a dark row in the dark appearance", async () => {
			const shot = await snapshot([
				"--window",
				WINDOW,
				"--list",
				LIST.join(","),
				"--rows",
				"3",
				"--appearance",
				"dark",
			]);
			const [x, y, width, height] = shot.panel;
			expect(shot.brightness(x + width * 0.4, y + height / 2)).toBeLessThan(70);
		});
	},
);

describe.skipIf(process.platform !== "darwin")(
	"#given no list frame #when the drag panel is drawn offscreen #then it is the card under the window",
	() => {
		it("draws the card below the window's lower edge, pointing up at it", async () => {
			const shot = await snapshot(["--window", WINDOW]);
			const [x, y, width, height] = shot.panel;
			expect(shot.placement).toBe("card");
			// The arrow's tip reaches 6 points into the window, whose lower edge is at 730.
			expect(y).toBe(724);

			// The card is the lower 76 points; the mock desktop around it is mid grey.
			const card = (level: number) => level > 200;
			const middle = y + height - 38;
			const [left, right] = run(x - 20, x + width + 20, (at) => card(shot.brightness(at, middle)));
			expect(left).toBeGreaterThanOrEqual(x);
			expect(left).toBeLessThanOrEqual(x + 3);
			expect(right).toBeLessThanOrEqual(x + width);
			expect(right).toBeGreaterThanOrEqual(x + width - 3);
		});
	},
);

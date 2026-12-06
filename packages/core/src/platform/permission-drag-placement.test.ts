import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// native/test/permission-drag-placement.m includes permission-drag.m and prints what its placement and visibility
// decisions answer for made-up frames, so nothing here opens a window or reads System Settings. Frames are x,y,w,h
// in display coordinates (origin at the top left of the primary display, y down), as Accessibility reports them.
const nativeDirectory = fileURLToPath(new URL("../../native/", import.meta.url));
let scratch: string | undefined;
let binary: string;

async function run(command: readonly string[]): Promise<{ exitCode: number; stdout: string; stderr: string }> {
	const child = Bun.spawn([...command], { stdout: "pipe", stderr: "pipe" });
	const [exitCode, stdout, stderr] = await Promise.all([
		child.exited,
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
	]);
	return { exitCode, stdout, stderr };
}

beforeAll(async () => {
	scratch = await mkdtemp(join(tmpdir(), "permission-drag-placement-"));
	binary = join(scratch, "permission-drag-placement");
	const compiled = await run([
		"clang",
		"-fobjc-arc",
		"-Wall",
		"-Werror",
		join(nativeDirectory, "test/permission-drag-placement.m"),
		"-framework",
		"Cocoa",
		"-o",
		binary,
	]);
	expect(compiled).toEqual({ exitCode: 0, stdout: "", stderr: "" });
}, 60_000);

afterAll(async () => {
	if (scratch !== undefined) await rm(scratch, { recursive: true, force: true });
});

async function decisions(): Promise<Record<string, string>> {
	const result = await run([binary]);
	expect(result.exitCode).toBe(0);
	expect(result.stderr).toBe("");
	return Object.fromEntries(
		result.stdout
			.trim()
			.split("\n")
			.map((line) => line.split("=")),
	);
}

describe.skipIf(process.platform !== "darwin")(
	"#given the app list of a privacy pane #when the drag panel is placed #then it is the list's next row, inside the window",
	() => {
		it("sits right under the last row, as wide as the list, and as tall as its rows within bounds", async () => {
			expect(await decisions()).toMatchObject({
				rows: "row 335,382,460,44",
				"tall-rows": "row 335,466,460,60",
				"short-rows": "row 335,316,460,40",
			});
		});

		it("sits under an empty list, leaving the whole list free to drop on", async () => {
			expect(await decisions()).toMatchObject({ empty: "row 335,310,460,44" });
		});

		it("stays inside what the pane shows when the list is taller than the window or scrolled away", async () => {
			expect(await decisions()).toMatchObject({
				"taller-than-window": "row 335,686,460,44",
				"scrolled-past": "row 335,132,460,44",
			});
		});

		it("sits under the box of a list that scrolls in a box of its own, never over the rows in it", async () => {
			expect(await decisions()).toMatchObject({
				"own-scroll-box": "row 335,350,460,44",
				"box-as-wide-as-list": "1",
				"box-is-not-the-pane": "0",
			});
		});

		it("stays on the screen when the window reaches past its bottom or right edge", async () => {
			expect(await decisions()).toMatchObject({
				"screen-bottom": "row 335,786,460,44",
				"screen-right": "row 335,382,365,44",
			});
		});

		it("follows the window to a second display and converts to that display's Cocoa coordinates", async () => {
			expect(await decisions()).toMatchObject({
				"display-of-left-window": "1",
				"display-of-primary-window": "0",
				"display-of-straddling-window": "1",
				"display-of-lost-window": "0",
				"two-displays": "row -1265,402,460,44",
				"two-displays-cocoa": "-1265,536,460,44",
				"two-displays-left-display-cocoa": "-1920,0,1920,1080",
				"flip-twice": "-1265,402,460,44",
			});
		});
	},
);

describe.skipIf(process.platform !== "darwin")(
	"#given a list that cannot be read or shown #when the drag panel is placed #then it is the card under the right-hand pane",
	() => {
		it("hangs under the window while there is room, else inside its lower edge, and never below the screen", async () => {
			expect(await decisions()).toMatchObject({
				"unread-room-below": "card 393,724,360,112",
				"unread-no-room": "card 393,602,360,112",
				"screen-bottom-unread": "card 393,718,360,112",
				"list-off-screen": "card 132,602,360,112",
			});
		});
	},
);

describe.skipIf(process.platform !== "darwin")(
	"#given what was read of System Settings #when the panel decides whether to show #then it follows the pane and the list",
	() => {
		it("takes the topmost table of the pane as the list of apps, never the sidebar or a table too narrow for the row", async () => {
			expect(await decisions()).toMatchObject({
				"list-right-of-splitter": "2",
				"list-without-splitter": "2",
				"list-sidebar-only": "-1",
				"list-too-narrow": "-1",
			});
		});

		it("hides on another pane and under a sheet, and shows again on the pane it was started for", async () => {
			expect(await decisions()).toMatchObject({
				"pane-first": "show",
				"pane-other": "hide",
				"pane-other-with-list": "hide",
				"pane-back": "show",
				"pane-sheet": "hide",
			});
		});

		it("takes the pane that arrives right after it started as its own, and any pane when no list was ever read", async () => {
			expect(await decisions()).toMatchObject({
				"loading-before": "show",
				"loading-arrived": "show",
				"loading-left": "hide",
				"unread-any-pane": "show",
			});
		});

		it("finishes once a list read without the app names it in two readings in a row", async () => {
			expect(await decisions()).toMatchObject({
				"names-exact": "1",
				"names-case-and-space": "1",
				"names-other": "0",
				"names-none": "0",
				"added-before": "show",
				"added-once": "show",
				"added-redrawn": "show",
				"added-again": "show",
				"added-twice": "finish",
			});
		});

		it("hides at a list that names the app from the start, and is still there for the pane the guide opens next", async () => {
			expect(await decisions()).toMatchObject({
				"listed-from-start": "hide",
				"listed-still": "hide",
				"next-pane-arrived": "show",
				"next-pane-dropped": "show",
				"next-pane-added": "finish",
			});
		});

		it("stays at a list that may name an earlier build's entry", async () => {
			expect(await decisions()).toMatchObject({
				"earlier-build-listed": "show",
				"earlier-build-still-listed": "show",
			});
		});
	},
);

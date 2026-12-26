import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const nativeDirectory = fileURLToPath(new URL("../../../native/", import.meta.url));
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
	scratch = await mkdtemp(join(tmpdir(), "cursor-overlay-stack-"));
	binary = join(scratch, "cursor-overlay-stack");
	const compiled = await run([
		"clang",
		"-fobjc-arc",
		"-Wall",
		"-Werror",
		join(nativeDirectory, "test/cursor-overlay-stack.m"),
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

describe("#given a background cursor marker #when choosing where to stack it #then it sits only above its own app", () => {
	it("stacks above the target window that holds the marker, and hides a frame whose window closed", async () => {
		expect(await decisions()).toMatchObject({
			"cursor-dialog": "7",
			"cursor-main": "8",
			"cursor-side": "11",
			"cursor-outside": "7",
			"frame-main": "8",
			"frame-closed": "0",
			absent: "0",
			"user-front": "5",
			empty: "0",
			"zero-pid": "0",
			malformed: "9",
		});
	});

	it("sits on a permission request or a palette that holds it, at that window's level, and nowhere once it is outside", async () => {
		expect(await decisions()).toMatchObject({
			"cursor-prompt": "12 level 8",
			"cursor-off-prompt": "0",
			"cursor-toward-prompt": "50",
			"cursor-palette": "13",
		});
	});

	it("rides on its app's window frame where that frame is in front, and on a sheet in front of the frame", async () => {
		expect(await decisions()).toMatchObject({
			"cursor-on-frame": "50",
			"cursor-on-sheet": "7",
			"cursor-beside-frame": "8",
		});
	});
});

describe("#given a window frame #when its window moves, resizes or is restacked #then the frame follows the window", () => {
	it("takes the window's live bounds and stays put while it is directly above the window", async () => {
		expect(await decisions()).toMatchObject({
			"follow-resized": "shown 140,60,640,480 above 8 level 0 placed",
			"follow-own-between": "shown 100,100,800,600 above 8 level 0 placed",
			"follow-covered": "shown 100,100,800,600 above 8 level 0 placed",
		});
	});

	it("leaves another session's frame on the same window alone instead of trading places with it", async () => {
		expect(await decisions()).toMatchObject({
			"follow-shared-front": "shown 100,100,800,600 above 8 level 0 placed",
			"follow-shared-behind": "shown 100,100,800,600 above 8 level 0 placed",
		});
	});

	it("is ordered above the window again when the window was raised over it or another window got between", async () => {
		expect(await decisions()).toMatchObject({
			"follow-raised": "shown 100,100,800,600 above 8 level 0 reorder",
			"follow-floating": "shown 100,100,800,600 above 8 level 0 reorder",
			"follow-new": "shown 100,100,800,600 above 8 level 0 reorder",
			"follow-stranger": "shown 100,100,800,600 above 8 level 0 reorder",
		});
	});

	it("goes above a Save panel's service window and takes a modal panel's level", async () => {
		expect(await decisions()).toMatchObject({
			"follow-panel": "shown 300,200,300,150 above 30 level 0 reorder",
			"follow-panel-under": "shown 300,200,300,150 above 30 level 0 reorder",
			"follow-panel-placed": "shown 300,200,300,150 above 30 level 0 placed",
			"follow-panel-level": "shown 300,200,300,150 above 30 level 8 reorder",
			"follow-service-window": "shown 300,200,300,150 above 30 level 0 reorder",
			"follow-modal": "shown 300,200,300,150 above 40 level 8 reorder",
		});
	});

	it("hides only while its window is off the screen", async () => {
		expect(await decisions()).toMatchObject({
			"follow-closed": "hidden 0,0,0,0 above 0 level 0 reorder",
			"follow-none": "hidden 0,0,0,0 above 0 level 0 reorder",
		});
	});
});

import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ActivityFeed } from "../platform/activity-feed.js";
import {
	LassoCancelledError,
	type LassoSelection,
	buildBuddyRequest,
	lastLassoPath,
	parseLassoOutput,
} from "./assistant.js";

describe("parseLassoOutput #given what buddy-hud --lasso printed", () => {
	it("#when it printed a rectangle, a cancel, or nothing usable #then the selection or null comes back", () => {
		const rows: readonly (readonly [string, LassoSelection | null])[] = [
			[
				'{"x":10.5,"y":20,"width":300,"height":120,"displayId":69734208}\n',
				{ x: 10.5, y: 20, width: 300, height: 120, displayId: 69734208 },
			],
			['log line\n{"x":1,"y":2,"width":3,"height":4}\n\n', { x: 1, y: 2, width: 3, height: 4 }],
			['{"cancelled":true}\n', { x: 0, y: 0, width: 0, height: 0, cancelled: true }],
			['{"x":1,"y":2,"width":0,"height":4}', null],
			['{"x":"1","y":2,"width":3,"height":4}', null],
			["{not json", null],
			["", null],
		];
		for (const [stdout, expected] of rows) {
			expect([stdout, parseLassoOutput(stdout)]).toEqual([stdout, expected]);
		}
	});
});

describe("buildBuddyRequest #given a lassoed region", () => {
	let stateDir = "";
	afterEach(() => {
		if (stateDir !== "") rmSync(stateDir, { recursive: true, force: true });
		stateDir = "";
	});

	const selection: LassoSelection = { x: 100, y: 200, width: 320, height: 90, displayId: 1 };

	function setup(): { readonly dir: string; readonly feed: ActivityFeed } {
		stateDir = mkdtempSync(join(tmpdir(), "buddy-assistant-"));
		return {
			dir: stateDir,
			feed: new ActivityFeed(join(stateDir, "hud"), { now: () => 1_000, isAlive: () => true }),
		};
	}

	it("#when every read succeeds #then the bundle holds the capture, its text and the elements, and is saved", async () => {
		const { dir, feed } = setup();
		const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
		const bundle = await buildBuddyRequest(
			selection,
			{
				stateDir: dir,
				feed,
				harness: "Codex",
				now: () => new Date("2026-12-10T01:02:03.000Z"),
				captureRegion: async (region) => (region === selection ? png : new Uint8Array()),
				recognizeText: async (image) => (image === png ? "Total: 42" : "wrong image"),
				readAxAtRegion: async () => "AXButton Pay",
			},
			"what is the total?",
		);
		expect(bundle).toEqual({
			selection,
			capturedAt: "2026-12-10T01:02:03.000Z",
			imageBase64: Buffer.from(png).toString("base64"),
			ocrText: "Total: 42",
			axSummary: "AXButton Pay",
			prompt: "what is the total?",
			harness: "Codex",
		});
		expect(JSON.parse(readFileSync(lastLassoPath(dir), "utf8"))).toEqual(bundle);
		expect(feed.read().state).toBe("done");
	});

	it("#when no platform reads are given #then the bundle is the selection with empty text", async () => {
		const { dir, feed } = setup();
		const bundle = await buildBuddyRequest(selection, { stateDir: dir, feed });
		expect(bundle).toMatchObject({ selection, ocrText: "", axSummary: "" });
		expect(bundle.imageBase64).toBeUndefined();
	});

	it("#when the capture fails #then the error reaches the caller, the pill shows it, and nothing is saved", async () => {
		const { dir, feed } = setup();
		const failing = buildBuddyRequest(selection, {
			stateDir: dir,
			feed,
			captureRegion: async () => {
				throw new Error("screen recording denied");
			},
		});
		await expect(failing).rejects.toThrow("screen recording denied");
		expect(feed.read().state).toBe("error");
		expect(existsSync(lastLassoPath(dir))).toBe(false);
	});

	it("#when the person cancelled the lasso #then nothing is read or saved", async () => {
		const { dir, feed } = setup();
		let captured = false;
		const cancelled = buildBuddyRequest(
			{ x: 0, y: 0, width: 0, height: 0, cancelled: true },
			{
				stateDir: dir,
				feed,
				captureRegion: async () => {
					captured = true;
					return new Uint8Array();
				},
			},
		);
		await expect(cancelled).rejects.toBeInstanceOf(LassoCancelledError);
		expect(captured).toBe(false);
		expect(existsSync(lastLassoPath(dir))).toBe(false);
	});
});

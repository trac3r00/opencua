import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ActivityFeed } from "@opencua/core/light";
import { Command } from "commander";
import { type BuddyReads, registerBuddyCommands } from "./buddy-commands.js";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);

let stateDir = "";
afterEach(() => {
	if (stateDir !== "") rmSync(stateDir, { recursive: true, force: true });
	stateDir = "";
});

async function buddy(args: readonly string[], lassoStdout: string, reads: BuddyReads = {}): Promise<unknown> {
	const written: string[] = [];
	const output = spyOn(process.stdout, "write").mockImplementation((chunk) => {
		written.push(String(chunk));
		return true;
	});
	try {
		const root = new Command().exitOverride();
		registerBuddyCommands(root, {
			isJsonOutput: () => true,
			stateDir: () => stateDir,
			feed: () => new ActivityFeed(join(stateDir, "hud"), { now: () => 1_000, isAlive: () => true }),
			runLasso: async () => lassoStdout,
			reads: async () => reads,
		});
		await root.parseAsync(["buddy", ...args], { from: "user" });
	} finally {
		output.mockRestore();
	}
	return JSON.parse(written.join(""));
}

describe("opencua buddy #given a state folder", () => {
	it("#when the person lassoes a region with a prompt #then the bundle with its text and elements is saved and printed", async () => {
		stateDir = mkdtempSync(join(tmpdir(), "buddy-commands-"));
		const printed = await buddy(
			["lasso", "--prompt", "translate this"],
			'{"x":40,"y":60,"width":200,"height":50,"displayId":2}\n',
			{
				captureRegion: async () => PNG,
				recognizeText: async (png) => (png === PNG ? "Bonjour" : ""),
				readAxAtRegion: async (selection) =>
					selection.x === 40 && selection.width === 200 ? 'AXStaticText = "Bonjour"' : "",
			},
		);
		const saved = JSON.parse(readFileSync(join(stateDir, "buddy", "last-lasso.json"), "utf8"));
		expect(saved).toMatchObject({
			selection: { x: 40, y: 60, width: 200, height: 50, displayId: 2 },
			ocrText: "Bonjour",
			axSummary: 'AXStaticText = "Bonjour"',
			prompt: "translate this",
			imageBase64: Buffer.from(PNG).toString("base64"),
		});
		expect(printed).toMatchObject({
			ocrText: "Bonjour",
			axSummary: 'AXStaticText = "Bonjour"',
			savedTo: join(stateDir, "buddy", "last-lasso.json"),
		});
		expect(printed).not.toHaveProperty("imageBase64");
	});

	it("#when the person presses Escape #then nothing is captured or saved", async () => {
		stateDir = mkdtempSync(join(tmpdir(), "buddy-commands-"));
		let captured = false;
		const printed = await buddy(["lasso"], '{"cancelled":true}\n', {
			captureRegion: async () => {
				captured = true;
				return PNG;
			},
		});
		expect(printed).toEqual({ cancelled: true });
		expect(captured).toBe(false);
		expect(existsSync(join(stateDir, "buddy", "last-lasso.json"))).toBe(false);
	});

	it("#when the overlay prints no selection #then the command fails", async () => {
		stateDir = mkdtempSync(join(tmpdir(), "buddy-commands-"));
		await expect(buddy(["lasso"], "crashed\n")).rejects.toThrow(/no selection/);
	});

	it("#when a lasso was saved and the menu bar recorded another #then status prints both without the image", async () => {
		stateDir = mkdtempSync(join(tmpdir(), "buddy-commands-"));
		await buddy(["lasso"], '{"x":1,"y":2,"width":3,"height":4}\n', { captureRegion: async () => PNG });
		mkdirSync(join(stateDir, "buddy"), { recursive: true });
		const trigger = { x: 5, y: 6, width: 7, height: 8, source: "menu" };
		writeFileSync(join(stateDir, "buddy", "lasso-trigger.json"), JSON.stringify(trigger));
		const printed = await buddy(["status"], "");
		expect(printed).toMatchObject({ lastLasso: { selection: { x: 1, y: 2, width: 3, height: 4 } }, trigger });
		expect(printed).not.toHaveProperty("lastLasso.imageBase64");
	});
});

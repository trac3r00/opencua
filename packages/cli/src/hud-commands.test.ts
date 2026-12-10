import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ActivityFeed } from "@opencua/core/light";
import { Command } from "commander";
import { registerHudCommands, sourceFor } from "./hud-commands.js";

function program(feed: ActivityFeed, stateDir?: string): Command {
	const root = new Command().exitOverride();
	registerHudCommands(root, {
		isJsonOutput: () => true,
		feed: () => feed,
		...(stateDir === undefined ? {} : { stateDir: () => stateDir }),
	});
	return root;
}

async function run(feed: ActivityFeed, stateDir: string, args: readonly string[]): Promise<void> {
	const output = spyOn(process.stdout, "write").mockImplementation(() => true);
	try {
		await program(feed, stateDir).parseAsync(["hud", ...args], { from: "user" });
	} finally {
		output.mockRestore();
	}
}

function readJson(path: string): unknown {
	return JSON.parse(readFileSync(path, "utf8"));
}

describe("opencua hud #given a feed folder", () => {
	let root = "";
	afterEach(() => {
		if (root !== "") rmSync(root, { recursive: true, force: true });
	});

	it("#when a hook sets and clears Claude Code's line #then the pill shows it and then goes idle", async () => {
		root = mkdtempSync(join(tmpdir(), "hud-commands-"));
		const feed = new ActivityFeed(join(root, "hud"), { now: () => 1_800_000_000_000 });
		const output = spyOn(process.stdout, "write").mockImplementation(() => true);
		try {
			await program(feed).parseAsync(
				["hud", "set", "thinking", "planning", "the", "fix", "--agent", "Claude Code"],
				{
					from: "user",
				},
			);
			expect(feed.read()).toMatchObject({ state: "thinking", text: "Claude Code · planning the fix", ttl: 600 });
			await program(feed).parseAsync(["hud", "clear", "--agent", "Claude Code"], { from: "user" });
			expect(feed.read()).toEqual({ state: "idle" });
		} finally {
			output.mockRestore();
		}
	});

	it("#when the state is not one the pill knows #then it is refused", async () => {
		root = mkdtempSync(join(tmpdir(), "hud-commands-"));
		const feed = new ActivityFeed(join(root, "hud"));
		await expect(program(feed).parseAsync(["hud", "set", "napping"], { from: "user" })).rejects.toThrow(
			/Unknown state/,
		);
	});

	it("#when the person pauses or takes over and then hands back #then the stop switch, control.json and current.json follow", async () => {
		const rows = [
			["pause", "resume", "paused"],
			["takeover", "give-back", "user-takeover"],
		] as const;
		for (const [enter, leave, mode] of rows) {
			root = mkdtempSync(join(tmpdir(), "hud-commands-"));
			const feed = new ActivityFeed(join(root, "hud"), { stateDir: root, now: () => 1_800_000_000_000 });
			await run(feed, root, ["set", "working", "--agent", "Codex"]);
			await run(feed, root, [enter]);
			expect([enter, existsSync(join(root, "stop.json"))]).toEqual([enter, true]);
			expect(readJson(join(root, "hud", "control.json"))).toMatchObject({ mode, activeHarness: "Codex" });
			expect(readJson(join(root, "hud", "current.json"))).toMatchObject({ controlMode: mode });
			await run(feed, root, [leave]);
			expect([leave, existsSync(join(root, "stop.json"))]).toEqual([leave, false]);
			expect(readJson(join(root, "hud", "control.json"))).toMatchObject({ mode: "agent" });
			expect(readJson(join(root, "hud", "current.json"))).toMatchObject({ controlMode: "agent" });
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("#when the person hides and shows the pill #then config.json keeps it and current.json tells the HUD at once", async () => {
		root = mkdtempSync(join(tmpdir(), "hud-commands-"));
		const feed = new ActivityFeed(join(root, "hud"), { stateDir: root, now: () => 1_800_000_000_000 });
		await run(feed, root, ["set", "working", "--agent", "Codex"]);
		await run(feed, root, ["hide"]);
		expect(readJson(join(root, "config.json"))).toMatchObject({ hudHidden: true });
		expect(readJson(join(root, "hud", "current.json"))).toMatchObject({ state: "working", hudHidden: true });
		await run(feed, root, ["show-hud"]);
		expect(readJson(join(root, "config.json"))).toMatchObject({ hudHidden: false });
		expect(readJson(join(root, "hud", "current.json"))).toMatchObject({ hudHidden: false });
	});

	it("#when agent names have spaces or Hangul #then the line id stays one stable word", () => {
		expect(sourceFor("Claude Code")).toBe("agent-claude-code");
		expect(sourceFor("내 에이전트")).toBe("agent-내-에이전트");
	});
});

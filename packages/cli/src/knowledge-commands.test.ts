import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KnowledgeStore } from "@opencua/core/light";
import { Command } from "commander";
import { registerKnowledgeCommands } from "./knowledge-commands.js";

let root = "";

afterEach(() => {
	if (root !== "") rmSync(root, { recursive: true, force: true });
	root = "";
});

function seeded(): KnowledgeStore {
	root = mkdtempSync(join(tmpdir(), "knowledge-commands-"));
	const store = new KnowledgeStore({ stateDir: root, now: () => 1_700_000_000_000 });
	store.update({ bundleId: "com.example.notes", app: "Notes", version: "4.11" }, (record) => {
		record.controls["document|AXButton|Share"] = {
			role: "AXButton",
			label: "Share",
			in: "document",
			path: "Toolbar",
			at: [0.9, 0.05],
			actions: ["AXPress"],
			seen: 3,
			lastSeen: 1,
			uses: 2,
			misses: 0,
			effects: { "opens:sheet:Share": 2 },
		};
		record.menus["File > Export…"] = {
			path: ["File", "Export…"],
			keys: "cmd+shift+e",
			uses: 1,
			lastUsed: 1,
			effects: {},
		};
		record.routes.push({
			id: "r1",
			steps: [
				{ type: "invoke_menu", path: ["File", "Export…"] },
				{ type: "set_value", control: "Save As", value: "<text>" },
				{ type: "click", control: "Export" },
			],
			ends: "closes:dialog",
			ok: 3,
			fail: 1,
			streak: 0,
			lastUsed: 1,
		});
	});
	store.update({ bundleId: "com.example.mail", app: "Mail", version: "16" }, (record) => {
		record.menus["Message > Send"] = { path: ["Message", "Send"], uses: 1, lastUsed: 1, effects: {} };
	});
	return store;
}

async function run(store: KnowledgeStore, args: readonly string[], json = true): Promise<string> {
	const program = new Command().exitOverride();
	registerKnowledgeCommands(program, { isJsonOutput: () => json, store: () => store });
	const written: string[] = [];
	const output = spyOn(process.stdout, "write").mockImplementation((chunk) => {
		written.push(String(chunk));
		return true;
	});
	try {
		await program.parseAsync(["knowledge", ...args], { from: "user" });
	} finally {
		output.mockRestore();
	}
	return written.join("");
}

describe("opencua knowledge #given two learned apps #when listed and shown #then what is stored is told as it is", () => {
	it("lists each app with its counts", async () => {
		const listed = JSON.parse(await run(seeded(), ["list"])) as {
			bundleId: string;
			controls: number;
			routes: number;
		}[];

		expect(listed.map((entry) => [entry.bundleId, entry.controls, entry.routes])).toEqual([
			["com.example.mail", 0, 0],
			["com.example.notes", 1, 1],
		]);
	});

	it("shows one app's whole record, found by its name in any case", async () => {
		const shown = JSON.parse(await run(seeded(), ["show", "notes"])) as { bundleId: string; version: string };

		expect(shown).toMatchObject({
			bundleId: "com.example.notes",
			version: "4.11",
			controls: { "document|AXButton|Share": { uses: 2 } },
		});
	});

	it("prints controls, menus and routes as lines a person can read", async () => {
		const text = await run(seeded(), ["show", "com.example.notes"], false);

		expect(text).toContain("Notes (com.example.notes) 4.11");
		expect(text).toContain("Share [button] in document: opens sheet Share x2");
		expect(text).toContain("File > Export… (cmd+shift+e)");
		expect(text).toContain("ok 3, failed 1: File > Export… -> set Save As = <text> -> click Export");
	});

	it("refuses to show an app nothing is known about", async () => {
		await expect(run(seeded(), ["show", "Pages"])).rejects.toThrow(/nothing is known about "Pages"/);
	});

	it("says so when nothing was learned yet", async () => {
		root = mkdtempSync(join(tmpdir(), "knowledge-commands-"));

		expect(await run(new KnowledgeStore({ stateDir: root }), ["list"], false)).toContain("nothing learned yet");
	});
});

describe("opencua knowledge forget #given learned apps #when one or all are forgotten #then their files are gone", () => {
	it("forgets the named app and leaves the other", async () => {
		const store = seeded();

		const answer = JSON.parse(await run(store, ["forget", "Notes"])) as { forgotten: string[] };

		expect(answer.forgotten).toEqual(["com.example.notes"]);
		expect(store.list().map((entry) => entry.bundleId)).toEqual(["com.example.mail"]);
	});

	it("forgets every app with --all", async () => {
		const store = seeded();

		const answer = JSON.parse(await run(store, ["forget", "--all"])) as { forgotten: string[] };

		expect(answer.forgotten).toEqual(["com.example.mail", "com.example.notes"]);
		expect(store.list()).toEqual([]);
	});

	it("refuses a forget that names neither an app nor --all, and one that names both", async () => {
		const store = seeded();

		await expect(run(store, ["forget"])).rejects.toThrow(/an app or --all/);
		await expect(run(store, ["forget", "Notes", "--all"])).rejects.toThrow(/an app or --all/);
		expect(store.list()).toHaveLength(2);
	});

	it("refuses to forget an app nothing is known about", async () => {
		await expect(run(seeded(), ["forget", "Pages"])).rejects.toThrow(/nothing is known about "Pages"/);
	});
});

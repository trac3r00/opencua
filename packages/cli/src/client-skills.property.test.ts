import { describe, expect, it, mock } from "bun:test";
import { join } from "node:path";
import { exhaustive, forAll, gen } from "@opencua/test-support";
import type { ClientContext, ClientName } from "./clients.js";

const unlinked: string[] = [];

mock.module("./clients.js", () => ({
	usesPlugin: (_name: string, context: { env: Record<string, string | undefined> }) => context.env["PLUGIN"] === "1",
}));
mock.module("./agent-clients.js", () => ({
	hermesHomeOf: (home: string, env: Record<string, string | undefined>) => env["HERMES_HOME"] ?? join(home, ".hermes"),
	openClawStateDirOf: (home: string, env: Record<string, string | undefined>) =>
		env["OPENCLAW_STATE_DIR"] ?? join(home, ".openclaw"),
}));
mock.module("./plugin-clients.js", () => ({
	claudeConfigDirOf: (home: string, env: Record<string, string | undefined>) =>
		env["CLAUDE_CONFIG_DIR"] ?? join(home, ".claude"),
}));
mock.module("./bundle.js", () => ({ SKILL_DIRECTORY: "skill" }));
mock.module("./skill-links.js", () => ({
	linkSkill: (folder: string) => ({ action: "linked", folder }),
	unlinkSkill: (folder: string) => {
		unlinked.push(folder);
		return { action: "unchanged", folder };
	},
	skillLinked: () => false,
}));

const { skillFoldersFor, syncSkillLinks } = await import("./client-skills.js");

const CLIENTS: readonly string[] = ["omo", "codex", "claude", "cursor", "hermes", "openclaw", "gemini", "json"];

function contextOf(home: string, env: Record<string, string>): ClientContext {
	return { home, env, now: new Date(0) } as unknown as ClientContext;
}

const dirGen = gen.pick(["", "/a", "/a/", "rel/dir", "/x/../y", "/한/😀", "/Users/me/.cursor"]);

describe("client-skills properties", () => {
	it("#given any client and context #when skillFoldersFor runs #then every folder is a known cleanup folder (invariant inv-119)", () => {
		const run = forAll(
			gen.tuple(
				gen.pick(CLIENTS),
				gen.pick(["/Users/me", "/", "", "/home/é 한", "rel", "/Users/me/"]),
				dirGen,
				dirGen,
				dirGen,
				gen.bool(),
			),
			([client, home, claude, hermes, openclaw, plugin]) => {
				const env: Record<string, string> = {};
				if (claude !== "") env["CLAUDE_CONFIG_DIR"] = claude;
				if (hermes !== "") env["HERMES_HOME"] = hermes;
				if (openclaw !== "") env["OPENCLAW_STATE_DIR"] = openclaw;
				if (plugin) env["PLUGIN"] = "1";
				const context = contextOf(home, env);
				unlinked.length = 0;
				syncSkillLinks([], "/opt/opencua", context);
				const known = [...unlinked];
				for (const folder of skillFoldersFor(client as ClientName, context)) {
					expect(known).toContain(folder);
				}
			},
		);
		expect(run.cases).toBe(200);
	});

	it.failing(
		"#given any runtime client string #when skillFoldersFor runs #then it returns an array (invariant inv-121)",
		() => {
			const domain: readonly string[] = [...CLIENTS, "vscode", "", "Claude", "constructor"];
			const run = exhaustive([domain], (client) => {
				const result: unknown = skillFoldersFor(client as ClientName, contextOf("/Users/me", {}));
				expect(Array.isArray(result)).toBe(true);
			});
			expect(run.cases).toBe(12);
		},
	);
});

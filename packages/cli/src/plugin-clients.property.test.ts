import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Gen, exhaustive, forAll, gen } from "@opencua/test-support";
import {
	CLAUDE_ALLOW_RULE,
	CODEX_APPROVAL_TABLE,
	PLUGIN_ID,
	allowClaudeTools,
	approveCodexTools,
	planClaudeInstall,
	planCodexInstall,
	readClaudeState,
	readCodexState,
	removeClaudeAllow,
	removeCodexApproval,
} from "./plugin-clients.js";

const SETTING = 'default_tools_approval_mode = "approve"';

const lineGen: Gen<string> = gen.oneOf<string>(
	gen.pick([
		"[tui]",
		'[plugins."opencua@opencua-local"]',
		"[model_providers.x]",
		'[plugins."other@x".mcp_servers.opencua]',
	]),
	gen.map(
		gen.tuple(
			gen.pick(["model", "enabled", "source", "x", "default_tools_approval_mode"]),
			gen.string({ chars: "abc019 \"'é😀#=[]", max: 8 }),
		),
		([key, value]) => `${key} = ${value}`,
	),
	gen.constant(""),
	gen.map(gen.string({ chars: "abc 😀é#", max: 6 }), (text) => `# ${text}`),
);

const tomlGen: Gen<string> = gen.map(
	gen.tuple(gen.array(lineGen, { max: 10 }), gen.int(0, 3)),
	([lines, newlines]) => `${lines.join("\n")}${"\n".repeat(newlines)}`,
);

const normalize = (text: string): string => `${text.replace(/\n*$/, "")}\n`;

function approvalCounts(text: string): { headers: number; settings: number } {
	const lines = text.split("\n");
	let headers = 0;
	let settings = 0;
	let inside = false;
	for (const line of lines) {
		if (/^\s*\[/.test(line)) {
			inside = line === CODEX_APPROVAL_TABLE;
			if (inside) headers += 1;
			continue;
		}
		if (inside && line === SETTING) settings += 1;
	}
	return { headers, settings };
}

const settingsGen =
	(withRule: boolean): Gen<Record<string, unknown>> =>
	(random, size) => {
		const rules = withRule
			? ["Bash", "mcp__x", CLAUDE_ALLOW_RULE, `${CLAUDE_ALLOW_RULE}__tool`, "é😀"]
			: ["Bash", "mcp__x", `${CLAUDE_ALLOW_RULE}__tool`, "é😀"];
		const list = (): string[] => Array.from({ length: random.int(0, Math.min(4, size)) }, () => random.pick(rules));
		const settings: Record<string, unknown> = {};
		if (random.bool()) settings["model"] = random.pick(["x", "é😀", ""]);
		const kind = random.int(0, 7);
		if (kind === 1) settings["permissions"] = "x";
		if (kind === 2) settings["permissions"] = [1];
		if (kind === 3) settings["permissions"] = null;
		if (kind === 4) settings["permissions"] = {};
		if (kind === 5) settings["permissions"] = { allow: "Bash" };
		if (kind === 6) settings["permissions"] = { allow: list() };
		if (kind === 7) settings["permissions"] = { allow: list(), deny: list() };
		return settings;
	};

describe("plugin-clients properties", () => {
	it("#given TOML text without the approval table #when approved then approval removed #then the text comes back normalized and holds exactly one approve line (fix 35c14fa)", () => {
		const run = forAll(
			tomlGen,
			(text) => {
				const approved = approveCodexTools(text);
				expect(approvalCounts(approved)).toEqual({ headers: 1, settings: 1 });
				expect(removeCodexApproval(approved)).toBe(normalize(text));
			},
			{ cases: 200 },
		);
		expect(run.cases).toBe(200);
	});

	it.failing(
		"#given any settings object #when removeClaudeAllow runs #then the parsed output equals the input minus the rule (invariant inv-279)",
		() => {
			const run = forAll(
				settingsGen(true),
				(settings) => {
					const expected = structuredClone(settings);
					const permissions = expected["permissions"];
					if (typeof permissions === "object" && permissions !== null && !Array.isArray(permissions)) {
						const record = permissions as Record<string, unknown>;
						const allow = record["allow"];
						if (Array.isArray(allow)) record["allow"] = allow.filter((rule) => rule !== CLAUDE_ALLOW_RULE);
					}
					const parsed: unknown = JSON.parse(removeClaudeAllow(JSON.stringify(settings)));
					expect(parsed).toEqual(expected);
				},
				{ cases: 200 },
			);
			expect(run.cases).toBe(200);
		},
	);

	it.failing(
		"#given settings without the rule #when allowed then the allow removed #then the JSON equals the original (invariant inv-280)",
		() => {
			const run = forAll(
				settingsGen(false),
				(settings) => {
					const text = JSON.stringify(settings);
					const parsed: unknown = JSON.parse(removeClaudeAllow(allowClaudeTools(text)));
					expect(parsed).toEqual(settings);
				},
				{ cases: 200 },
			);
			expect(run.cases).toBe(200);
		},
	);

	it.failing(
		"#given a marketplace table with a TOML string source #when readCodexState reads it #then it does not throw and the source is defined (invariant inv-281)",
		() => {
			const root = mkdtempSync(join(tmpdir(), "opencua-prop-281-"));
			try {
				const run = exhaustive<[string]>(
					[['"/plain/path"', '"caf\\u00e9"', '"\\U0001F600"', '"a\\eb"', '"a\tb"', "'C:\\Users\\x'"]],
					(form) => {
						const dir = mkdtempSync(join(root, "c-"));
						writeFileSync(join(dir, "config.toml"), `[marketplaces.opencua-local]\nsource = ${form}\n`);
						const state = readCodexState(dir, { CODEX_HOME: dir }, undefined);
						expect(state.marketplaceSource).toBeDefined();
					},
				);
				expect(run.cases).toBe(6);
			} finally {
				rmSync(root, { recursive: true, force: true });
			}
		},
	);

	it("#given client files already at the target with approval written by the edits #when install is planned #then no steps run and the outcome is unchanged (invariant inv-282)", () => {
		const root = mkdtempSync(join(tmpdir(), "opencua-prop-282-"));
		const version = "0.1.0+codex.aaaaaaaaaaaa";
		try {
			const run = exhaustive<[string, string, boolean]>(
				[
					["", 'model = "x"\n', "[tui]\nx = 1\n"],
					["true", "false", "absent"],
					[true, false],
				],
				(prefix, enabled, explicit) => {
					if (enabled === "false" && explicit) return;
					const dir = mkdtempSync(join(root, "c-"));
					const bundleDir = join(dir, ".opencua/bundle");
					const target = { bundleDir, version, checkout: join(dir, "checkout") };
					const codexHome = join(dir, "codex");
					mkdirSync(join(codexHome, "plugins/cache/opencua-local/opencua", version), { recursive: true });
					const toml = `${prefix}[marketplaces.opencua-local]\nsource = "${bundleDir}"\n\n[plugins."${PLUGIN_ID}"]\nenabled = true\n`;
					writeFileSync(join(codexHome, "config.toml"), approveCodexTools(toml));
					const codexState = readCodexState(dir, { CODEX_HOME: codexHome }, undefined);
					expect(codexState.toolsApproval).toBeDefined();
					expect(planCodexInstall(codexState, target)).toEqual({ steps: [], outcome: "unchanged" });
					const claudeDir = join(dir, "claude");
					mkdirSync(join(claudeDir, "plugins"), { recursive: true });
					const settings: Record<string, unknown> = {
						extraKnownMarketplaces: { "opencua-local": { source: { path: bundleDir } } },
					};
					if (enabled !== "absent") settings["enabledPlugins"] = { [PLUGIN_ID]: enabled === "true" };
					writeFileSync(join(claudeDir, "settings.json"), allowClaudeTools(JSON.stringify(settings)));
					writeFileSync(
						join(claudeDir, "plugins/installed_plugins.json"),
						JSON.stringify({ plugins: { [PLUGIN_ID]: [{ scope: "user", version }] } }),
					);
					const claudeState = readClaudeState(dir, { CLAUDE_CONFIG_DIR: claudeDir }, undefined);
					expect(claudeState.toolsRule).toBeDefined();
					expect(planClaudeInstall(claudeState, target, explicit)).toEqual({ steps: [], outcome: "unchanged" });
				},
			);
			expect(run.cases).toBe(18);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { nodeExecutable } from "@opencua/test-support";
import { execa } from "execa";
import { cliSourceNodeArgs } from "../../../scripts/test-support/cli-source-bridges.js";

type PackageJson = {
	version: string;
};

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const workspaceRoot = resolve(__dirname, "../../..");
const cliPath = join(__dirname, "cli.ts");
const packageJson: PackageJson = JSON.parse(readFileSync(join(__dirname, "../package.json"), "utf8")) as PackageJson;

function runCli(args: string[]) {
	return execa(nodeExecutable(), [...cliSourceNodeArgs(cliPath), ...args], {
		cwd: workspaceRoot,
		env: { ...process.env, FORCE_COLOR: "0" },
	});
}

function runCliAllowingFailure(args: string[]) {
	return execa(nodeExecutable(), [...cliSourceNodeArgs(cliPath), ...args], {
		cwd: workspaceRoot,
		env: { ...process.env, FORCE_COLOR: "0" },
		reject: false,
	});
}

// Each test spawns its own CLI process and shares no state, so a describe's tests run concurrently.
// A cold CLI start strips types at load and measures 3.5-5.3 s on CI's Intel macOS 26 runner under concurrent load,
// so the 5 s default would fail a correct run; every subprocess suite here gets one realistic budget.
setDefaultTimeout(30_000);

describe.concurrent("opencua CLI", () => {
	it("loads both app command modules from source and rejects empty queries before opening the desktop", async () => {
		const env = { ...process.env, OPENCUA_CLI_IN_HELPER: "1", FORCE_COLOR: "0" };
		const run = (...args: string[]) =>
			execa(nodeExecutable(), ["--experimental-strip-types", cliPath, "apps", ...args], {
				cwd: workspaceRoot,
				env,
				reject: false,
			});
		const help = await run("--help");
		expect(help.exitCode).toBe(0);
		for (const name of ["find", "wait-for", "menu", "pinch"]) expect(help.stdout).toContain(`${name} `);
		const invalid = await run("find", "NotAnApp", "--text", "  ");
		expect(invalid.exitCode).not.toBe(0);
		expect(invalid.stderr).toContain("Supply non-empty filters");
	});

	it("#given default app access #when config registers a client #then its environment omits the app restriction", async () => {
		const home = mkdtempSync(join(tmpdir(), "opencua-default-registration-"));
		try {
			const result = await execa(nodeExecutable(), [...cliSourceNodeArgs(cliPath), "config", "--register", "omo"], {
				cwd: workspaceRoot,
				env: {
					...process.env,
					HOME: home,
					OPENCUA_HOME: join(home, ".opencua"),
					FORCE_COLOR: "0",
				},
			});
			const registered: {
				mcpServers: Record<string, { env: Record<string, string> }>;
			} = JSON.parse(readFileSync(join(home, ".omo/agent/mcp.json"), "utf8"));
			const settings: {
				allowedApps: string[];
			} = JSON.parse(readFileSync(join(home, ".opencua/config.json"), "utf8"));

			expect(result.exitCode).toBe(0);
			expect(settings.allowedApps).toEqual([]);
			expect(registered.mcpServers["opencua"]?.env).not.toHaveProperty("OPENCUA_ALLOWED_BUNDLE_IDS");
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});

	it.each(
		[
			["click", "10", "20"],
			["right-click", "10", "20"],
			["middle-click", "10", "20"],
			["double-click", "10", "20"],
			["move", "10", "20"],
			["drag", "10", "20", "30", "40"],
			["scroll", "--direction", "down"],
			["type", "must not reach the frontmost app"],
			["key", "Return"],
			["keypress", "Return"],
		].map((row) => [row]),
	)("#given no explicit target #when %j runs #then input is refused", async (args) => {
		const stateDir = mkdtempSync(join(tmpdir(), "opencua-target-required-"));
		try {
			const result = await execa(nodeExecutable(), [...cliSourceNodeArgs(cliPath), ...args], {
				cwd: workspaceRoot,
				env: { ...process.env, OPENCUA_STATE_DIR: stateDir, FORCE_COLOR: "0" },
				reject: false,
			});

			expect(result.exitCode).toBe(1);
			expect(result.stderr).toContain("app-target-required");
		} finally {
			rmSync(stateDir, { recursive: true, force: true });
		}
	});

	it("#given package metadata #when --version runs #then it prints the package version", async () => {
		// given
		const expectedVersion = packageJson.version;

		// when
		const result = await runCli(["--version"]);

		// then
		expect(result.stdout.trim()).toBe(expectedVersion);
	});

	it("#given the command surface #when help runs #then it lists all subcommands", async () => {
		// given
		const expectedTopLevelCommands = [
			"screenshot",
			"click",
			"right-click",
			"middle-click",
			"double-click",
			"move",
			"drag",
			"scroll",
			"type",
			"key",
			"keypress",
			"wait",
			"cursor",
			"screen",
			"permissions",
			"windows",
			"doctor",
			"config",
			"update",
			"uninstall",
		];

		// when
		const [topLevelHelp, permissionsHelp, windowsHelp] = await Promise.all([
			runCli(["--help"]),
			runCli(["permissions", "--help"]),
			runCli(["windows", "--help"]),
		]);

		// then
		for (const command of expectedTopLevelCommands) {
			expect(topLevelHelp.stdout).toContain(command);
		}
		expect(permissionsHelp.stdout).toContain("check");
		expect(permissionsHelp.stdout).toContain("request");
		expect(windowsHelp.stdout).toContain("active");
		expect(windowsHelp.stdout).toContain("list");
	});

	it("#given screen permissions #when checking status #then it returns an expected status string", async () => {
		// given
		const expectedStatuses = ["authorized", "denied", "not-determined", "restricted", "unknown"];

		// when
		const result = await runCli(["permissions", "check", "screen"]);

		// then
		expect(expectedStatuses).toContain(result.stdout.trim());
	});

	it("#given this checkout in any state #when doctor runs with --json #then it prints one report and exits 0 only when ready", async () => {
		// when
		const result = await runCliAllowingFailure(["doctor", "--json"]);

		// then
		const report = JSON.parse(result.stdout) as { ready: boolean; checks: { id: string; status: string }[] };
		expect(report.checks.map((item) => item.id)).toEqual(
			expect.arrayContaining(["macos", "node", "native:libsckit.dylib", "native:cursor-overlay", "helper"]),
		);
		expect(report.ready).toBe(report.checks.every((item) => item.status !== "fail"));
		expect(result.exitCode).toBe(report.ready ? 0 : 1);
	}, 60_000);

	it("#given an empty home #when config registers omo and approves an app #then config.json and the omo entry are written and --show reports them", async () => {
		const home = mkdtempSync(join(tmpdir(), "opencua-cli-config-"));
		try {
			const env = { ...process.env, HOME: home, OPENCUA_HOME: join(home, ".opencua"), FORCE_COLOR: "0" };
			const run = (args: string[]) =>
				execa(nodeExecutable(), [...cliSourceNodeArgs(cliPath), ...args], { cwd: workspaceRoot, env });

			const registered = await run([
				"config",
				"--register",
				"omo",
				"--allow",
				"com.apple.TextEdit",
				"--toolset",
				"lean",
			]);
			const shown = await run(["--json", "config", "--show"]);

			const report = JSON.parse(shown.stdout) as {
				saved: boolean;
				settings: { allowedApps: string[]; toolset: string; clients: string[] };
				registrations: { client: string; state: string }[];
			};
			const omo = JSON.parse(readFileSync(join(home, ".omo/agent/mcp.json"), "utf8")) as {
				mcpServers: Record<string, { env: Record<string, string> }>;
			};
			expect(registered.stdout).toContain("added opencua");
			expect(report).toMatchObject({
				saved: true,
				settings: { allowedApps: ["com.apple.TextEdit"], toolset: "lean", clients: ["omo"] },
				registrations: [{ client: "omo", state: "current" }],
			});
			expect(omo.mcpServers["opencua"]?.env).toMatchObject({
				OPENCUA_ALLOWED_BUNDLE_IDS: "com.apple.TextEdit",
				OPENCUA_TOOLSET: "lean",
			});
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	}, 60_000);
});

describe.concurrent("opencua CLI screenshot capture options", () => {
	it("#given the screenshot command #when help runs #then region and display selection are documented", async () => {
		// when
		const result = await runCli(["screenshot", "--help"]);

		// then
		expect(result.stdout).toContain("--region");
		expect(result.stdout).toContain("--display");
	});

	it("#given a malformed region #when screenshot runs #then it fails before capturing", async () => {
		// when
		const result = await runCliAllowingFailure(["screenshot", "-o", "/tmp/opencua-unused.png", "-r", "1,2,3"]);

		// then
		expect(result.exitCode).not.toBe(0);
		expect(result.stderr).toContain("region must be x,y,width,height");
	});
});

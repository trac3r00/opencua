import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

let home = "";

beforeEach(() => {
	home = mkdtempSync(join(tmpdir(), "opencua-scripts-"));
});

afterEach(() => {
	rmSync(home, { recursive: true, force: true });
});

function run(script: string, args: readonly string[], env: Readonly<Record<string, string>> = {}) {
	return spawnSync("/bin/bash", [join(repo, script), ...args], {
		encoding: "utf8",
		input: "",
		env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: home, ...env },
	});
}

describe("#given a Mac older than macOS 15 #when setup or the installer runs #then it refuses before changing anything", () => {
	it.each(["scripts/setup.sh", "install.sh"])(
		"%s refuses macOS 14.7 and says how to update",
		(script) => {
			const result = run(script, [], { OPENCUA_MACOS_VERSION: "14.7" });

			expect(result.status).toBe(1);
			expect(result.stderr).toMatch(
				/supports macOS 15(?:\.0)? \(Sequoia\) and later, and this Mac runs macOS 14\.7/,
			);
			expect(result.stderr).toContain("Software Update");
			expect(readdirSync(home)).toEqual([]);
		},
		30_000,
	);

	it.each(["scripts/setup.sh", "install.sh"])(
		"%s --help prints its usage and exits 0",
		(script) => {
			const result = run(script, ["--help"]);

			expect(result.status).toBe(0);
			expect(result.stdout).toMatch(/^usage: /);
			expect(result.stdout).toContain("--add-to-path");
		},
		30_000,
	);
});

describe("#given the helper build script #when it is asked for its inputs digest #then it reports the identity inputs only", () => {
	it("is stable, changes with the bundle id, and builds nothing", () => {
		const digest = (bundleId: string) =>
			run("scripts/build-tcc-helper.sh", ["--inputs-digest"], { OPENCUA_BUNDLE_ID: bundleId }).stdout.trim();

		expect(digest("dev.applecua.mcp.a")).toMatch(/^[0-9a-f]{64}$/);
		expect(digest("dev.applecua.mcp.a")).toBe(digest("dev.applecua.mcp.a"));
		expect(digest("dev.applecua.mcp.b")).not.toBe(digest("dev.applecua.mcp.a"));
		expect(readdirSync(home)).toEqual([]);
	}, 30_000);
});

describe("#given an OS other than macOS #when setup or the installer runs #then it refuses before changing anything", () => {
	it.each(["scripts/setup.sh", "install.sh"])(
		"%s refuses Linux",
		(script) => {
			const bin = join(home, "tools");
			mkdirSync(bin);
			writeFileSync(join(bin, "uname"), '#!/bin/sh\nif [ "$1" = "-s" ]; then echo Linux; else echo aarch64; fi\n', {
				mode: 0o755,
			});

			const result = run(script, [], { PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin` });

			expect(result.status).toBe(1);
			expect(result.stderr).toContain("unsupported OS Linux; opencua runs on macOS only");
			expect(readdirSync(home)).toEqual(["tools"]);
		},
		30_000,
	);
});

describe("#given a cua-history login service from an earlier version #when setup retires it #then only this checkout's service is stopped and removed", () => {
	const agentText = (program: string, stateDirectory: string) =>
		[
			'<?xml version="1.0" encoding="UTF-8"?>',
			'<plist version="1.0"><dict>',
			"<key>Label</key><string>com.opencua.cua_history</string>",
			`<key>ProgramArguments</key><array><string>${program}</string></array>`,
			`<key>EnvironmentVariables</key><dict><key>OPENCUA_STATE_DIR</key><string>${stateDirectory}</string></dict>`,
			"</dict></plist>",
			"",
		].join("\n");

	function retire(checkout: string, program: string | undefined) {
		const agents = join(home, "Library/LaunchAgents");
		const agent = join(agents, "com.opencua.cua_history.plist");
		const recorded = join(home, "state/cua-history/segment.jsonl");
		const calls = join(home, "launchctl-calls");
		const launchctl = join(home, "launchctl");
		mkdirSync(agents, { recursive: true });
		mkdirSync(dirname(recorded), { recursive: true });
		writeFileSync(recorded, "recorded\n");
		writeFileSync(launchctl, `#!/bin/sh\necho "$@" >> "${calls}"\n`, { mode: 0o755 });
		if (program !== undefined) writeFileSync(agent, agentText(program, join(home, "state")));
		const script = [
			`repo=${JSON.stringify(checkout)}`,
			'info() { printf "%s\\n" "$*"; }',
			`eval "$(sed -n '/^retire_history_service() {$/,/^}$/p' ${JSON.stringify(join(repo, "scripts/setup.sh"))})"`,
			"retire_history_service",
		].join("\n");
		const result = spawnSync("/bin/bash", ["-c", script], {
			encoding: "utf8",
			env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: home, OPENCUA_LAUNCHCTL: launchctl },
		});
		return {
			result,
			agentLeft: existsSync(agent),
			launchctlCalls: existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [],
			recordedLeft: existsSync(recorded),
		};
	}

	it("stops and removes the service of this checkout and says where the recordings are", () => {
		const checkout = join(home, "checkout");
		const outcome = retire(
			checkout,
			join(checkout, "packages/mcp/dist/opencua-mcp.app/Contents/MacOS/history-recorder"),
		);

		expect(outcome.result.status).toBe(0);
		expect(outcome.launchctlCalls).toEqual([`bootout gui/${process.getuid?.()}/com.opencua.cua_history`]);
		expect(outcome.agentLeft).toBe(false);
		expect(outcome.recordedLeft).toBe(true);
		expect(outcome.result.stdout).toContain(`${join(home, "state")}/cua-history`);
	});

	it("leaves another installation's service alone", () => {
		const outcome = retire(join(home, "checkout"), join(home, "other/packages/core/native/history-recorder"));

		expect(outcome.result.status).toBe(0);
		expect(outcome.launchctlCalls).toEqual([]);
		expect(outcome.agentLeft).toBe(true);
		expect(outcome.result.stdout).toBe("");
	});

	it("does nothing when no such service is installed", () => {
		const outcome = retire(join(home, "checkout"), undefined);

		expect(outcome.result.status).toBe(0);
		expect(outcome.launchctlCalls).toEqual([]);
		expect(outcome.result.stdout).toBe("");
	});
});

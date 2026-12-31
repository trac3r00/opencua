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
	it("accepts the CLI's standard profile but rejects unknown profiles before setup", () => {
		expect(run("scripts/setup.sh", ["--toolset", "standard", "--help"]).status).toBe(0);
		expect(run("scripts/setup.sh", ["--toolset=unknown", "--help"]).status).toBe(2);
		expect(run("scripts/setup.sh", ["--register=", "--help"]).status).toBe(2);
		expect(run("scripts/setup.sh", ["--register=omo,", "--help"]).status).toBe(2);
		expect(readdirSync(home)).toEqual([]);
	});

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

	it.each(["scripts/setup.sh", "install.sh"])(
		"%s refuses malformed macOS 26/27 version strings before changing anything",
		(script) => {
			for (const bad of ["27.beta", "26abc", "27."]) {
				const result = run(script, [], { OPENCUA_MACOS_VERSION: bad });

				expect(result.status).toBe(1);
				expect(result.stderr).toContain(`runs macOS ${bad}`);
				expect(readdirSync(home)).toEqual([]);
			}
		},
		30_000,
	);

	it("setup.sh version_at_least accepts macOS 15, 26, and 27 together and rejects older or malformed strings", () => {
		const probe = spawnSync(
			"/bin/bash",
			[
				"-c",
				`
				eval "$(awk '/^version_at_least\\(\\)/,/^}/' "$1")"
				for v in 15.0 15.7.2 26 26.0 26.7 27 27.0 27.2.1; do
					version_at_least "$v" 15.0 || { echo "rejected:$v"; exit 1; }
				done
				for v in 14.7 14.99 27.beta 26abc 27. "" 26..1; do
					if version_at_least "$v" 15.0; then echo "accepted:$v"; exit 1; fi
				done
				echo "ok"
				`,
				"_",
				join(repo, "scripts/setup.sh"),
			],
			{ encoding: "utf8" },
		);

		expect(probe.status).toBe(0);
		expect(probe.stdout.trim()).toBe("ok");
	});
});

describe("#given the helper build script #when it is asked for its inputs digest #then it reports the identity inputs only", () => {
	it("is stable, changes with the bundle id, and builds nothing", () => {
		const digest = (bundleId: string) =>
			run("scripts/build-tcc-helper.sh", ["--inputs-digest"], { OPENCUA_BUNDLE_ID: bundleId }).stdout.trim();

		const first = digest("dev.applecua.mcp.a");
		expect(first).toMatch(/^[0-9a-f]{64}$/);
		expect(digest("dev.applecua.mcp.a")).toBe(first);
		expect(digest("dev.applecua.mcp.b")).not.toBe(first);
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

describe("#given setup's permission steps #when they run #then no entry is cleared under an open System Settings and --yes still has the helper listed", () => {
	const setupScript = join(repo, "scripts/setup.sh");

	/** Runs functions cut out of setup.sh with stand-ins for pgrep, tccutil and node that record their calls. */
	function runSetupFunctions(names: readonly string[], body: string, settingsRunning: boolean) {
		const calls = join(home, "calls");
		const tool = (name: string, status: number) => {
			const path = join(home, name);
			writeFileSync(path, `#!/bin/sh\necho "${name} $*" >> "${calls}"\nexit ${status}\n`, { mode: 0o755 });
			return path;
		};
		const script = [
			'ok() { printf "ok %s\\n" "$*"; }',
			'info() { printf "info %s\\n" "$*"; }',
			'warn() { printf "warn %s\\n" "$*"; }',
			"can_ask() { return 1; }",
			`node() { echo "node $*" >> ${JSON.stringify(calls)}; return 1; }`,
			"cli_js=cli.js cua=opencua",
			...names.map((name) => `eval "$(sed -n '/^${name}() {$/,/^}$/p' ${JSON.stringify(setupScript)})"`),
			body,
		].join("\n");
		const result = spawnSync("/bin/bash", ["-c", script], {
			encoding: "utf8",
			env: {
				PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
				HOME: home,
				OPENCUA_PGREP: tool("pgrep", settingsRunning ? 0 : 1),
				OPENCUA_TCCUTIL: tool("tccutil", 0),
			},
		});
		return { result, calls: existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [] };
	}

	it.each([
		["cdhash H'1234'", 0, false],
		["", 0, false],
		['identifier "dev.opencua.mcp" and anchor apple', 0, true],
		["cdhash H'1234'", 1, true],
	] as const)("decides whether to replace a working helper (%s, force=%i)", (requirement, force, rebuild) => {
		mkdirSync(join(home, "scripts"));
		writeFileSync(join(home, "scripts/build-tcc-helper.sh"), "echo changed\n");
		writeFileSync(join(home, "stamp"), "original\n");
		const { result } = runSetupFunctions(
			["plan_helper_build"],
			`
			repo="$HOME" helper_app="$HOME" helper_stamp="$HOME/stamp" signing_ready=1 rebuild_helper=${force}
			helper_smoke() { return 0; }
			helper_requirement() { echo ${JSON.stringify(requirement)}; }
			plan_helper_build || exit 1
			[[ -n "$helper_reason" ]] && echo rebuild || echo keep
			`,
			false,
		);
		expect(result.status).toBe(0);
		expect(result.stderr).toBe("");
		expect(result.stdout.trim().split("\n").at(-1)).toBe(rebuild ? "rebuild" : "keep");
	});

	it("clears the old bundle id's entries only while System Settings is closed", () => {
		const functions = ["system_settings_running", "clear_legacy_entries"];

		const closed = runSetupFunctions(functions, "clear_legacy_entries", false);
		expect(closed.result.status).toBe(0);
		expect(closed.calls).toEqual(["pgrep -x System Settings", "tccutil reset All dev.applecua.mcp"]);

		rmSync(join(home, "calls"));
		const open = runSetupFunctions(functions, "clear_legacy_entries", true);
		expect(open.result.status).toBe(0);
		expect(open.calls).toEqual(["pgrep -x System Settings"]);
	});

	it("runs tccutil nowhere else, so a rebuilt helper's entries are left to the permission guide", () => {
		const commands = readFileSync(setupScript, "utf8")
			.split("\n")
			.filter((line) => !line.trim().startsWith("#") && /tccutil/.test(line))
			.map((line) => line.trim());

		expect(commands).toHaveLength(1);
		expect(commands[0]).toMatch(/^elif \S+ reset All dev\.applecua\.mcp /);
	});

	it("does not invoke the permission helper during agent setup", () => {
		const deferred = runSetupFunctions(
			["grant_permissions"],
			"assume_yes=1; defer_permissions=1; grant_permissions",
			false,
		);
		expect(deferred.result.status).toBe(0);
		expect(deferred.calls).toEqual([]);
	});

	it.each([
		[0, "ready"],
		[20, "manual"],
		[1, "blocked"],
		[127, "blocked"],
	] as const)("uses a single doctor result for setup status %i", (status, expected) => {
		const { result } = runSetupFunctions(
			["check_setup"],
			`calls=0; node() { ((calls+=1)); return ${status}; }; check_setup; echo "$calls:$doctor_verdict"`,
			false,
		);
		expect(result.stdout.trim()).toBe(`1:${expected}`);
	});

	it("has the helper ask macOS without waiting under --yes, and runs the walk-through without it", () => {
		const unattended = runSetupFunctions(["grant_permissions"], "assume_yes=1; grant_permissions", false);
		expect(unattended.result.status).toBe(0);
		expect(unattended.calls).toEqual(["node cli.js permissions grant --no-wait"]);

		rmSync(join(home, "calls"));
		const attended = runSetupFunctions(["grant_permissions"], "assume_yes=0; grant_permissions", false);
		expect(attended.result.status).toBe(0);
		expect(attended.calls).toEqual(["node cli.js permissions grant"]);
		expect(attended.result.stdout).not.toContain("switch each permission on in System Settings as it opens");
	});

	it("omits permissions grant from Next commands when doctor_verdict is ready and includes it when permissions remain (G7)", () => {
		const ready = runSetupFunctions(["print_next_commands"], "doctor_verdict=ready; print_next_commands", false);
		expect(ready.result.status).toBe(0);
		expect(ready.result.stdout).not.toContain("permissions grant");
		expect(ready.result.stdout).toContain("opencua config");

		const manual = runSetupFunctions(["print_next_commands"], "doctor_verdict=manual; print_next_commands", false);
		expect(manual.result.status).toBe(0);
		expect(manual.result.stdout).toContain("opencua permissions grant");
	});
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

describe("#given a Mac without opencua's signing identity #when setup asks for one #then it is made without asking the person and kept on every later run", () => {
	function identity(args: readonly string[], interruptBefore?: "create-keychain") {
		const bin = join(home, "bin");
		mkdirSync(bin, { recursive: true });
		// Records every security call and refuses trust changes, which show the person a password dialog.
		writeFileSync(
			join(bin, "security"),
			`#!/bin/bash
echo "$1" >>"${join(home, "security-calls")}"
case "$1" in add-trusted-cert | trust-settings-import) exit 99 ;; esac
if [[ "$1" == "${interruptBefore ?? ""}" ]]; then exit 98; fi
exec /usr/bin/security "$@"
`,
			{ mode: 0o755 },
		);
		return run("scripts/create-signing-identity.sh", args, {
			OPENCUA_SIGNING_DIR: join(home, "signing"),
			PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`,
		});
	}
	const keychain = () => join(home, "signing/opencua-signing.keychain-db");
	it("accepts changed code signed by the same identity but rejects an ad-hoc replacement with the same id", () => {
		expect(identity(["--if-missing"]).status).toBe(0);
		// codesign derives the identifier from the executable name on each signing.
		const installed = join(home, "installed", "opencua-mcp");
		const staged = join(home, "staged", "opencua-mcp");
		mkdirSync(dirname(installed));
		mkdirSync(dirname(staged));
		writeFileSync(installed, readFileSync("/bin/echo"), { mode: 0o755 });
		writeFileSync(staged, readFileSync("/bin/pwd"), { mode: 0o755 });
		const sign = (path: string, signer: string) => {
			const signed = run("scripts/sign-native.sh", [path], {
				OPENCUA_CODESIGN_KEYCHAIN: keychain(),
				OPENCUA_CODESIGN_ID: signer,
				TMPDIR: home,
			});
			expect(signed.status, signed.stderr).toBe(0);
		};
		const matches = () =>
			spawnSync("/bin/bash", [
				"-c",
				`set -o pipefail
				eval "$(sed -n '/^matches_installed_signature() {$/,/^}$/p' "$1")"
				matches_installed_signature "$2" "$3"`,
				"_",
				join(repo, "scripts/build-tcc-helper.sh"),
				installed,
				staged,
			]).status;
		sign(installed, "opencua dev");
		sign(staged, "opencua dev");
		expect(matches()).toBe(0);
		sign(staged, "-");
		expect(matches()).not.toBe(0);
		sign(installed, "-");
		expect(matches()).not.toBe(0);
	}, 30_000);

	const fingerprint = (algorithm = "-sha256") =>
		spawnSync(
			"/usr/bin/openssl",
			["x509", "-in", join(home, "signing/opencua-signing.crt"), "-noout", "-fingerprint", algorithm],
			{
				encoding: "utf8",
			},
		).stdout;

	it.each(["name", "fingerprint"])(
		"makes the dedicated identity searchable only while signing by %s, even if signing fails",
		(mode) => {
			mkdirSync(join(home, "Library/Preferences"), { recursive: true });
			expect(identity(["--if-missing"]).status).toBe(0);
			const bin = join(home, "bin");
			// Model macOS versions that consult the search list even with --keychain.
			writeFileSync(
				join(bin, "codesign"),
				`#!/bin/bash
if ! security find-identity -p codesigning | grep -Fq '"opencua dev"'; then
	echo 'opencua dev: no identity found' >&2
	exit 1
fi
exec /usr/bin/codesign "$@"
`,
				{ mode: 0o755 },
			);
			const hash = fingerprint("-sha1").split("=")[1]?.replace(/:/g, "").trim().toLowerCase() ?? "";
			expect(hash).toMatch(/^[0-9a-f]{40}$/);
			const signingEnv = {
				PATH: `${bin}:/usr/bin:/bin:/usr/sbin:/sbin`,
				OPENCUA_CODESIGN_KEYCHAIN: keychain(),
				TMPDIR: home,
				...(mode === "fingerprint" ? { OPENCUA_CODESIGN_ID: hash } : {}),
			};
			const list = () =>
				spawnSync("/usr/bin/security", ["list-keychains", "-d", "user"], {
					encoding: "utf8",
					env: { HOME: home },
				}).stdout;
			const before = list();
			expect(before).not.toContain(keychain());
			const binary = join(home, "probe");
			writeFileSync(binary, readFileSync("/bin/echo"), { mode: 0o755 });
			const signed = run("scripts/sign-native.sh", [binary], signingEnv);
			expect(signed.status, signed.stderr).toBe(0);
			const requirement = spawnSync("/usr/bin/codesign", ["-d", "-r-", binary], { encoding: "utf8" });
			expect(requirement.stdout).toContain(`certificate root = H"${hash}"`);
			expect(list()).toBe(before);
			const missing = join(home, "missing");
			const failed = run("scripts/sign-native.sh", [missing], signingEnv);
			expect(failed.status).not.toBe(0);
			expect(failed.stderr).toContain(missing);
			expect(list()).toBe(before);
		},
		30_000,
	);

	it("signs with a requirement every rebuild keeps, never touching the trust settings, and keeps the identity on a second run", () => {
		const first = identity(["--if-missing"]);
		expect(first.stderr).toBe("");
		expect(first.status).toBe(0);
		const binary = join(home, "probe");
		writeFileSync(binary, readFileSync("/bin/echo"), { mode: 0o755 });
		const signed = run("scripts/sign-native.sh", [binary], {
			OPENCUA_CODESIGN_KEYCHAIN: keychain(),
			TMPDIR: home,
		});
		expect(signed.status, signed.stderr).toBe(0);
		const requirement = spawnSync("/usr/bin/codesign", ["-d", "-r-", binary], { encoding: "utf8" });
		expect(requirement.status, requirement.stderr).toBe(0);
		const hash = fingerprint("-sha1").split("=")[1]?.replace(/:/g, "").trim().toLowerCase();
		expect(requirement.stdout).toContain(`certificate root = H"${hash}"`);
		expect(readFileSync(join(home, "security-calls"), "utf8")).not.toContain("trust");

		const before = fingerprint();
		const second = identity(["--if-missing"]);
		expect(second.status).toBe(0);
		expect(second.stdout).toBe("");
		expect(fingerprint()).toBe(before);
	}, 30_000);

	it("finishes an identity whose keychain is missing with the same certificate, and refuses to replace it on a plain run", () => {
		expect(identity(["--if-missing"], "create-keychain").status).toBe(98);
		expect(existsSync(keychain())).toBe(false);
		const before = fingerprint();
		expect(before).not.toBe("");

		const repaired = identity(["--if-missing"]);
		expect(repaired.status).toBe(0);
		expect(existsSync(keychain())).toBe(true);
		expect(fingerprint()).toBe(before);

		const replaced = identity([]);
		expect(replaced.status).toBe(1);
		expect(replaced.stderr).toContain("already exists");
		expect(fingerprint()).toBe(before);
	}, 30_000);
});

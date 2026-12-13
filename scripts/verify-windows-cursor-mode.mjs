// The CLI starts the real overlay helper but never sends a move or requests a window.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

if (process.platform !== "win32") throw new Error("Run this check on Windows");
const cli = fileURLToPath(new URL("../packages/cli/dist/cli.js", import.meta.url));
const host = new URL("../packages/cli/dist/windows-host-computer.js", import.meta.url);
const root = mkdtempSync(join(tmpdir(), "opencua-mode-"));

function run(identity, args, enabled = true) {
	const result = spawnSync(process.execPath, args, {
		windowsHide: true,
		encoding: "utf8",
		timeout: 15_000,
		env: {
			...process.env,
			OPENCUA_STATE_DIR: root,
			OPENCUA_CURSOR_ID: identity,
			OPENCUA_CURSOR: enabled ? "on" : "off",
			OPENCUA_DELIVERY: "background",
		},
	});
	if (result.error) throw result.error;
	assert.equal(result.status, 0, result.stderr);
	return result.stdout.trim();
}

function set(id, mode, disabled) {
	const argv = [cli, "--json", ...(disabled === "flag" ? ["--no-cursor"] : []), "cursor-mode", mode];
	const reply = JSON.parse(run(id, argv, disabled !== "env"));
	assert.deepEqual(reply.args, { mode, acknowledged: !disabled });
}

function read(id) {
	return run(id, ["-e", `import(${JSON.stringify(host.href)}).then(m => console.log(m.readWindowsCursorMode()))`]);
}

try {
	set("A", "thinking");
	assert.equal(read("A"), "thinking");
	assert.equal(read("B"), "pointer");
	set("B", "scroll");
	set("A", "pointer", "flag");
	set("A", "scroll", "env");
	assert.equal(read("A"), "thinking");
	assert.equal(read("B"), "scroll");
	set("A", "pointer");
	assert.equal(read("A"), "pointer");
	assert.equal(read("B"), "scroll");
	assert.equal(readdirSync(root).filter((name) => name.endsWith(".tmp")).length, 0);
	process.stdout.write("CLI_CURSOR_MODE_OK thinking scroll pointer disabled identity-isolation\n");
} finally {
	rmSync(root, { recursive: true, force: true });
}

import { expect, it } from "bun:test";
import { fileURLToPath } from "node:url";
import { nodeExecutable } from "@opencua/test-support";
import { execa } from "execa";
import { cliSourceNodeArgs } from "../../../scripts/test-support/cli-source-bridges.js";

const cli = fileURLToPath(new URL("./cli.ts", import.meta.url));

function run(...args: string[]) {
	return execa(nodeExecutable(), [...cliSourceNodeArgs(cli), ...args], {
		env: { FORCE_COLOR: "0", OPENCUA_CLI_DAEMON: "off", OPENCUA_CURSOR: "off", OPENCUA_HUD: "off" },
		stripFinalNewline: false,
	});
}

it.each(["--help", "--version"])(
	"standalone %s matches the full command tree byte for byte",
	async (flag) => {
		const [standalone, full] = await Promise.all([run(flag), run("--json", flag)]);
		expect(standalone.stdout).toBe(full.stdout);
	},
	30_000,
);

import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	CLI_SOURCE_BRIDGE_FIX,
	findCliSourceBridgeProblems,
	findCliSourceLaunchProblems,
} from "./cli-source-bridges.js";

const flag = `--experimental-${"strip-types"}`;
const hook = `scripts/${"register-cli-ts-specifiers.mjs"}`;
const missingHook = `${flag} does not load ${hook}`;

describe("#given CLI source #when Node runs it with type stripping #then no .js bridge stands in for a .ts module", () => {
	it("rejects a bridge and a strip-types command that skips the resolver", () => {
		expect(findCliSourceBridgeProblems(), CLI_SOURCE_BRIDGE_FIX).toEqual([]);
	});

	it("requires the resolver on the same command line in scripts, package.json, and workflows", () => {
		const directory = realpathSync(mkdtempSync(join(tmpdir(), "opencua-cli-source-")));
		try {
			mkdirSync(join(directory, ".github/workflows"), { recursive: true });
			mkdirSync(join(directory, "scripts"), { recursive: true });
			writeFileSync(
				join(directory, "package.json"),
				`${JSON.stringify({ scripts: { dev: `node ${flag} src/cli.ts` } })}\n`,
			);
			writeFileSync(join(directory, ".github/workflows/ci.yml"), `run: node ${flag} packages/cli/src/cli.ts\n`);
			writeFileSync(join(directory, "scripts/launch.js"), `node ${flag} packages/cli/src/cli.ts\n`);
			writeFileSync(join(directory, "scripts/launch.cjs"), `node ${flag} packages/cli/src/cli.ts\n`);
			writeFileSync(
				join(directory, "scripts/split.ts"),
				`// resolver: ${hook}\nconst args = ["${flag}", "cli.ts"];\n`,
			);
			writeFileSync(join(directory, "scripts/ok.sh"), `node ${flag} --import ./${hook} packages/cli/src/cli.ts\n`);
			expect(findCliSourceLaunchProblems(directory)).toEqual([
				`.github/workflows/ci.yml: ${missingHook}`,
				`package.json: ${missingHook}`,
				`scripts/launch.cjs: ${missingHook}`,
				`scripts/launch.js: ${missingHook}`,
				`scripts/split.ts: ${missingHook}`,
			]);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});
});

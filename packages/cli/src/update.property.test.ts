import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { forAll, gen } from "@opencua/test-support";
import { HELPER_INPUTS_STAMP, nativeOutputNames } from "./doctor.js";
import type { Git, GitResult } from "./update.js";
import { classifyLocalChanges, runUpdate } from "./update.js";

let root = "";
let checkout = "";
let helperApp = "";

beforeAll(() => {
	root = realpathSync(mkdtempSync(join(tmpdir(), "opencua-update-prop-")));
	checkout = join(root, "checkout");
	helperApp = join(root, "opencua-mcp.app");
	mkdirSync(checkout, { recursive: true });
	mkdirSync(dirname(join(helperApp, HELPER_INPUTS_STAMP)), { recursive: true });
});

afterAll(() => {
	rmSync(root, { recursive: true, force: true });
});

function ok(stdout = ""): GitResult {
	return { status: 0, stdout, stderr: "" };
}

function fakeGit(): Git {
	return (args) => {
		const joined = args.join(" ");
		if (joined === "rev-parse --show-toplevel") return ok(`${checkout}\n`);
		if (args[0] === "status") return ok("");
		if (args[0] === "symbolic-ref") return ok("master\n");
		if (joined === "config branch.master.remote") return ok("origin\n");
		if (joined === "config branch.master.merge") return ok("refs/heads/master\n");
		if (joined === "rev-parse --short HEAD") return ok("abc1234\n");
		if (args[0] === "rev-parse" && args.includes("--verify")) return ok("bbbbbbbbbbbb\n");
		if (joined === "rev-parse HEAD") return ok("aaaaaaaaaaaa\n");
		return ok("");
	};
}

const WARNING = /^warning: /m;
const NOTE = "its permission grants stay";

describe("native output restoration", () => {
	it("keeps the restore boundary fixed when setup gains more outputs", () => {
		const paths = [...nativeOutputNames(), "build-inputs.sha256"].map((name) => `packages/core/native/${name}`);
		const changes = classifyLocalChanges(paths.map((path) => ` M ${path}`).join("\n"));
		expect(changes.derived.sort()).toEqual([
			"packages/core/native/build-inputs.sha256",
			"packages/core/native/cursor-overlay",
			"packages/core/native/libsckit.dylib",
		]);
		expect(changes.blocking).toEqual(
			paths.filter((path) => !changes.derived.includes(path)).map((path) => ` M ${path}`),
		);
	});

	it("blocks untracked, unknown, staged, deleted, renamed and lookalike paths", () => {
		const path = "packages/core/native/cursor-overlay";
		const lines = [
			`?? ${path}`,
			` M ${path}.m`,
			`M  ${path}`,
			`MM ${path}`,
			` D ${path}`,
			`R  notes -> ${path}`,
			` M notes -> ${path}`,
			`UU ${path}`,
			"?? packages/core/native/build-inputs.sha256",
			" M packages/core/native/outputs.txt",
			" M packages/core/native/unknown",
		];
		expect(classifyLocalChanges(lines.join("\n"))).toEqual({ blocking: lines, derived: [] });
	});
});

describe("runUpdate grants message", () => {
	it("#given a helper stamp that differs from the digest #when runUpdate rebuilds #then the message matches rebuildKeepsGrants (fix 7251df5)", () => {
		const chars = "abcdef0123456789XYZé한😀";
		const run = forAll(
			gen.tuple(gen.string({ chars, min: 1, max: 40 }), gen.string({ chars, min: 1, max: 40 }), gen.bool()),
			([stamp, suffix, keeps]) => {
				writeFileSync(join(helperApp, HELPER_INPUTS_STAMP), `${stamp}\n`);
				const digest = `${stamp}${suffix}`;
				const lines: string[] = [];
				const status = runUpdate(
					{ checkout, helperApp },
					{
						git: fakeGit(),
						marker: undefined,
						runSetup: () => 0,
						helperDigest: () => digest,
						rebuildKeepsGrants: keeps,
						print: (text) => {
							lines.push(text);
						},
					},
				);
				const output = lines.join("\n");
				expect(status).toBe(0);
				if (keeps) {
					expect(output).toContain(NOTE);
					expect(output).not.toMatch(WARNING);
				} else {
					expect(output).toMatch(WARNING);
				}
			},
			{ cases: 100 },
		);
		expect(run.cases).toBe(100);
	});
});

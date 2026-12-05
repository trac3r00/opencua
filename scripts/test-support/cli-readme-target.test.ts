import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { repositoryRoot } from "./ts-sources.js";

const FIX =
	"click, type, and key throw app-target-required unless --target-pid or --target-bundle-id is set (packages/cli/src/cli.ts). Do not say input defaults to the globally focused application.";

describe("#given packages/cli/README.md #when it describes input #then a missing target is a refusal", () => {
	it("rejects a frontmost default", () => {
		const text = readFileSync(join(repositoryRoot(), "packages/cli/README.md"), "utf8");
		expect(text, FIX).not.toContain("globally focused");
		expect(text, FIX).toContain("app-target-required");
	});
});

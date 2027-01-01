import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { repositoryRoot } from "./ts-sources.js";

const HOST = "packages/core/src/platform/macos.ts";

const FIX =
	"MacOSHostComputer.getScreenshotViewport must map through storedScreenshotViewport and the input-scope window. lastViewportByPid is the last window any session read for that process; 1b18a32 and 6423f65 patched SDK drag around that cache, and click still used it. Store each window's viewport and read the scoped one.";

function methodBody(source: string, signature: string, nextSignature: string): string {
	const start = source.indexOf(signature);
	const end = source.indexOf(nextSignature, start + signature.length);
	if (start < 0 || end < 0) return "";
	return source.slice(start, end);
}

describe("#given the macOS host #when a screenshot point is mapped #then the viewport is the scoped window's", () => {
	it("rejects a process-wide last observation as the only stored viewport", () => {
		const source = readFileSync(join(repositoryRoot(), HOST), "utf8");
		const method = methodBody(source, "async getScreenshotViewport(", "async listAppIdentities(");
		const problems: string[] = [];
		if (!method.includes("currentInputScope")) problems.push("getScreenshotViewport ignores currentInputScope");
		if (!method.includes("storedScreenshotViewport")) {
			problems.push("getScreenshotViewport does not call storedScreenshotViewport");
		}
		if (!source.includes("this.viewportByWindow.set")) {
			problems.push("observations do not store a viewport per window");
		}
		expect(problems, FIX).toEqual([]);
	});
});

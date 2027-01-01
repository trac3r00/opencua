import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { repositoryRoot } from "./ts-sources.js";

const FIX =
	"macOS input preflight must refuse a reused PID when the observation has no process start time, and must drop the observation when the start time is missing or changes during the read. processChanged at packages/core/src/platform/macos.ts skipped the check when processStart was undefined, and captureAppState stored the start time sampled before the tree read. Pin processStartTime in macos-preflight.test.ts with setProcessStartTimeForTesting so the observation does not pick up a live pid.";

function methodBody(source: string, signature: string, nextSignature: string): string {
	const start = source.indexOf(signature);
	const end = source.indexOf(nextSignature, start + signature.length);
	if (start < 0 || end < 0) return "";
	return source.slice(start, end);
}

describe("#given a macOS input observation #when preflight authorizes input #then a missing or reused process start is refused", () => {
	it("requires a stored start time and a second read before the observation is kept", () => {
		const root = repositoryRoot();
		const macos = readFileSync(join(root, "packages/core/src/platform/macos.ts"), "utf8");
		const preflightTest = readFileSync(join(root, "packages/core/src/platform/macos-preflight.test.ts"), "utf8");
		const capture = methodBody(macos, "private async captureAppState(", "private async lateWindowTree(");
		const changed = methodBody(macos, "function processChanged(", "function sameObservation(");
		const problems: string[] = [];
		if (!changed.includes("observation.processStart === undefined")) {
			problems.push("macOS processChanged skips the reused-PID check when the start time is missing");
		}
		if (changed.includes("processStart !== undefined &&")) {
			problems.push("macOS processChanged still treats a missing start time as the same process");
		}
		const firstStart = capture.indexOf("processStartTime(app.pid)");
		const secondStart = capture.indexOf("processStartTime(app.pid)", firstStart + 1);
		const store = capture.indexOf("this.inputObservations.set(app.pid");
		if (firstStart < 0 || secondStart < 0 || store < 0 || secondStart > store) {
			problems.push("macOS observation does not re-read processStartTime before it is stored");
		}
		if (!capture.includes("processStart === undefined || processStartAfter !== processStart")) {
			problems.push("macOS observation is kept when the start time is missing or changes during the read");
		}
		if (!capture.includes("processStart,")) {
			problems.push("macOS observation can be stored without processStart");
		}
		if (!preflightTest.includes('setProcessStartTimeForTesting(() => "100.1")')) {
			problems.push("macOS preflight tests read the live process start time");
		}
		expect(problems, FIX).toEqual([]);
	});
});

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readTypeScriptSources, repositoryRoot } from "./ts-sources.js";

const FIX =
	"Input preflight must refuse a replacement process that reused the PID. macOS checked only the bundle at 0cb393f^ packages/core/src/platform/macos.ts:2824, then the PID and bundle without the start time at 134c787^ packages/core/src/platform/macos.ts:2824. Windows still compared only the PID and bundle at packages/core/src/platform/windows/windows-host.ts:539. An owned-surface observation stub rejected the new identity read at 564b5db packages/core/src/platform/windows/windows-surfaces.test.ts:102. Windows sampled the start time after the tree read at 4c3156a packages/core/src/platform/windows/windows-host.ts:462, and preflight compared it only before the window check at 4c3156a packages/core/src/platform/windows/windows-host.ts:531. The worker declared OpenProcess again at a1e7bcc packages/core/src/platform/windows/windows-driver.ts:456, so Add-Type failed and the worker exited during desktopSession. macOS preflight tests read the live start time of pid 1234 at 49d4daf packages/core/src/platform/macos-preflight.test.ts:287, and the observation gained processStart when that pid was in use. Store the process start time before the tree read, compare it again after the live window check, and read the creation time through the existing OpenProcess declaration.";

function methodBody(source: string, signature: string, nextSignature: string): string {
	const start = source.indexOf(signature);
	const end = source.indexOf(nextSignature, start + signature.length);
	if (start < 0 || end < 0) return "";
	return source.slice(start, end);
}

describe("#given a host input observation #when preflight authorizes input #then a reused PID is refused", () => {
	it("requires each host to bind the observation to the process start time", () => {
		const root = repositoryRoot();
		const macos = readFileSync(join(root, "packages/core/src/platform/macos.ts"), "utf8");
		const macPreflightTest = readFileSync(join(root, "packages/core/src/platform/macos-preflight.test.ts"), "utf8");
		const windows = readFileSync(join(root, "packages/core/src/platform/windows/windows-host.ts"), "utf8");
		const driver = readFileSync(join(root, "packages/core/src/platform/windows/windows-driver.ts"), "utf8");
		const launch = readFileSync(join(root, "packages/core/src/platform/windows/windows-launch.ts"), "utf8");
		const workerScript = methodBody(
			driver,
			"export const WINDOWS_WORKER_SCRIPT",
			"export class PowerShellWindowsDriver",
		);
		const worker = `${workerScript}\n${launch}`;
		const macPreflight = methodBody(macos, "async preflightInput(", "async close(");
		const winObservation = methodBody(windows, "async getAppState(", "getInputObservation(");
		const winPreflight = methodBody(windows, "async preflightInput(", "assertObservationCurrent(");
		const problems: string[] = [];
		if (!macPreflight.includes("processChanged")) {
			problems.push("macOS preflightInput does not call processChanged");
		}
		if (!macos.includes("processStartTime(app.pid)")) {
			problems.push("macOS observation does not record processStartTime");
		}
		const firstStart = winObservation.indexOf("this.readProcessStart(pid)");
		const treeRead = winObservation.indexOf("this.driver.getAppState(");
		const secondStart = winObservation.indexOf("this.readProcessStart(pid)", firstStart + 1);
		if (firstStart < 0 || treeRead < 0 || firstStart > treeRead || secondStart < treeRead) {
			problems.push("Windows observation does not bind the process before the tree read");
		}
		const firstSame = winPreflight.indexOf("sameProcess(expected)");
		const liveWindows = winPreflight.indexOf("this.driver.listWindows()");
		const secondSame = winPreflight.indexOf("sameProcess(expected)", firstSame + 1);
		if (firstSame < 0 || liveWindows < 0 || firstSame > liveWindows || secondSame < liveWindows) {
			problems.push("Windows preflightInput does not compare processStart after the live window check");
		}
		if (!macos.includes("processStartTime(observation.pid) !== observation.processStart")) {
			problems.push("macOS processChanged does not compare the stored start time");
		}
		const mockedStart =
			macPreflightTest.includes('vi.mock("./macos-ffi/process-info.js"') &&
			macPreflightTest.includes("listProcessIds:") &&
			macPreflightTest.includes("processExecutablePath:") &&
			macPreflightTest.includes("responsibleProcess:") &&
			macPreflightTest.includes('"100.1"');
		const pinnedStart = macPreflightTest.includes('setProcessStartTimeForTesting(() => "100.1")');
		if (!mockedStart && !pinnedStart) {
			problems.push("macOS preflight tests read the live process start time");
		}
		if (
			!driver.includes("async processStart(") ||
			!driver.includes("Creation(process)") ||
			!launch.includes("GetProcessTimes")
		) {
			problems.push("Windows driver does not read the process creation time");
		}
		if (!workerScript.includes("WINDOWS_LAUNCH")) {
			problems.push("Windows worker script does not include the launch fragment");
		}
		if (worker.split("static extern IntPtr OpenProcess").length !== 2) {
			problems.push("Windows worker declares OpenProcess more than once");
		}
		for (const source of readTypeScriptSources(["packages"])) {
			if (!source.path.endsWith(".test.ts")) continue;
			if (
				source.text.includes("extends PowerShellWindowsDriver") &&
				!source.text.includes("override async processStart(")
			) {
				problems.push(`${source.path} subclasses PowerShellWindowsDriver without processStart`);
			}
			if (source.text.includes("unexpected Win32 call") && !source.text.includes('method === "processStart"')) {
				problems.push(`${source.path} rejects the processStart identity read`);
			}
		}
		expect(problems, FIX).toEqual([]);
	});
});

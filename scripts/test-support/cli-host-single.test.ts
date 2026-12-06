import { describe, expect, it } from "bun:test";
import { readTypeScriptSources } from "./ts-sources.js";

const OWNED_BY_HOST_COMPUTER = ["resolveTargetPid", "resolvePidForBundleId", "toAppleScriptString"] as const;
const HOST_COMPUTER = "packages/cli/src/host-computer.ts";

const FIX =
	"Define resolveTargetPid, resolvePidForBundleId, and toAppleScriptString only in packages/cli/src/host-computer.ts. cli.ts grew a second copy after that module was extracted (PR 60 review). Build the computer with createHostComputer.";

describe("#given the CLI sources #when host setup is defined #then host-computer.ts owns it", () => {
	it("rejects a second copy of target resolution or AppleScript quoting", () => {
		const sources = readTypeScriptSources(["packages/cli/src"]).filter((source) => !source.path.endsWith(".test.ts"));
		const problems: string[] = [];
		for (const name of OWNED_BY_HOST_COMPUTER) {
			const pattern = new RegExp(`\\bfunction ${name}\\b`, "g");
			const hits = sources.flatMap((source) =>
				Array.from({ length: source.text.match(pattern)?.length ?? 0 }, () => source.path),
			);
			if (hits.length !== 1 || hits[0] !== HOST_COMPUTER) {
				problems.push(`${name}: ${hits.join(", ") || "missing"}`);
			}
		}
		const approvals = sources.flatMap((source) =>
			Array.from({ length: source.text.split("new AppApprovalStore(").length - 1 }, () => source.path),
		);
		if (approvals.length !== 1 || approvals[0] !== HOST_COMPUTER) {
			problems.push(`new AppApprovalStore: ${approvals.join(", ") || "missing"}`);
		}
		expect(problems, FIX).toEqual([]);
	});
});

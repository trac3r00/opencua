import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readTypeScriptSources, repositoryRoot } from "./ts-sources.js";

const STUB_CLASS = /\b(?:abstract\s+)?class\s+(HostComputer|CloudComputer|VMComputer|QemuComputer)\b/;

const FIX =
	"ComputerInterface is the only computer contract. MacOSHostComputer and VMWindowComputer implement it directly. Do not add an abstract HostComputer, CloudComputer, VMComputer, or QemuComputer.";

describe("#given packages/core/src #when computer classes are declared #then no abstract platform stub exists", () => {
	it("rejects a second computer base class", () => {
		const violations = readTypeScriptSources(["packages/core/src"])
			.filter((source) => !source.path.endsWith(".test.ts"))
			.flatMap((source) => {
				const problems: string[] = [];
				for (const line of source.text.split("\n")) {
					const match = STUB_CLASS.exec(line);
					if (match?.[1] !== undefined) problems.push(`${source.path}: ${match[1]}`);
				}
				if (/abstract class [\w$]+[^{]*\bimplements\s+ComputerInterface\b/.test(source.text)) {
					problems.push(`${source.path}: abstract class implements ComputerInterface`);
				}
				return problems;
			});
		expect(violations, FIX).toEqual([]);
	});
});

const README_FIX =
	"MacOSHostComputer captures and posts per-process input in the background. HostInteractionDenied covers the physical pointer, the global HID tap, and taking focus or raising a window. openApplication launches with open -g -j. Do not call the host observation-only, and do not say the launcher takes no desktop actions.";

describe("#given packages/core/README.md #when it describes the host #then it matches the delivery policy", () => {
	it("rejects the observation-only description", () => {
		const text = readFileSync(join(repositoryRoot(), "packages/core/README.md"), "utf8");
		const hits = ["observation only", "takes no desktop actions", "QemuComputer"].filter((phrase) =>
			text.includes(phrase),
		);
		expect(hits, README_FIX).toEqual([]);
	});
});

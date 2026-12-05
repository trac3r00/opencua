import { describe, expect, it } from "bun:test";
import { readTypeScriptSources } from "./ts-sources.js";

const STUB_CLASS = /\b(?:abstract\s+)?class\s+(HostComputer|CloudComputer|VMComputer|QemuComputer)\b/;

const FIX =
	"ComputerInterface is the only computer contract. Implement it on MacOSHostComputer. Do not add HostComputer, CloudComputer, VMComputer, or QemuComputer.";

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

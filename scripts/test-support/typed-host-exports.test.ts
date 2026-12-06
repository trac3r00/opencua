import { describe, expect, it } from "bun:test";
import { readTypeScriptSources } from "./ts-sources.js";

const BANNED = [
	"callFirstMethod",
	"loadOptionalConstructor",
	"not available in @opencua/core yet",
	"getActiveWindow",
	'"listWindows"',
] as const;

const FIX =
	"Call MacOSWindows.list(), MacOSWindows.active(), and MacOSPermissions.check/request. Those classes are exported from @opencua/core. Do not look them up by string or probe listWindows/getActiveWindow.";

describe("#given the CLI sources #when a host class is used #then the call is typed", () => {
	it("rejects a string lookup or a method-name probe", () => {
		const problems = readTypeScriptSources(["packages/cli/src"])
			.filter((source) => !source.path.endsWith(".test.ts"))
			.flatMap((source) =>
				BANNED.filter((phrase) => source.text.includes(phrase)).map((phrase) => `${source.path}: ${phrase}`),
			);
		expect(problems, FIX).toEqual([]);
	});
});

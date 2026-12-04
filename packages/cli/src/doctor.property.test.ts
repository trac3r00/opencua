import { describe, expect, it } from "bun:test";
import { forAll, gen } from "@opencua/test-support";
import { detectArchitecture } from "./doctor.js";

const hwValues: readonly (string | undefined)[] = [undefined, "1", "1\n", " 1 ", "0", "", "10", "01", "１", "x"];
const translatedValues: readonly (string | undefined)[] = [undefined, "1", "1\n", "0", "", " 1", "2"];
const archValues: readonly string[] = ["arm64", "x64", "ia32", "", "X64", "arm"];

const optionalString = (values: readonly (string | undefined)[]) =>
	gen.oneOf<string | undefined>(
		gen.pick(values),
		gen.string(),
		gen.map(gen.string(), (text) => ` ${text}1${text}\n`),
	);

describe("#given architecture probes #when detectArchitecture runs #then hardware comes from hw.optional.arm64", () => {
	it("#given any probe of hw.optional.arm64, proc_translated and process.arch #when the architecture is detected #then hardware is arm64 iff hw.optional.arm64 trims to 1 and an x64 Node on arm64 or a translated proc is translated (fix 06ee2de)", () => {
		const run = forAll(
			gen.record<{ hw: string | undefined; translated: string | undefined; arch: string }>({
				hw: optionalString(hwValues),
				translated: optionalString(translatedValues),
				arch: gen.oneOf<string>(gen.pick(archValues), gen.string()),
			}),
			({ hw, translated, arch }) => {
				const result = detectArchitecture({ hwOptionalArm64: hw, procTranslated: translated, processArch: arch });
				const arm = hw !== undefined && hw.trim() === "1";
				expect(result.hardwareArch).toBe(arm ? "arm64" : "x86_64");
				if (arm && arch === "x64") {
					expect(result.nodeTranslated).toBe(true);
				}
				if (translated !== undefined && translated.trim() === "1") {
					expect(result.nodeTranslated).toBe(true);
				}
			},
			{ cases: 400 },
		);
		expect(run.cases).toBe(400);
	});
});

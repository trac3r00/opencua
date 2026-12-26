import { describe, expect, it } from "bun:test";
import { forAll, gen } from "@opencua/test-support";
import { accessibilityPane, detectArchitecture, macosSupported } from "./doctor.js";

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

describe("#given macOS version strings #when macosSupported runs #then macOS 15, 26, and 27 pass and older or malformed strings fail", () => {
	it("matches an independent dot-version oracle across generated valid 15/26/27 and malformed versions", () => {
		const validVersionGen = gen.map(
			gen.record({
				major: gen.oneOf(gen.pick([13, 14, 15, 16, 25, 26, 27, 28]), gen.int(0, 40)),
				minor: gen.oneOf(gen.pick([undefined, 0, 1, 2, 7]), gen.int(0, 20)),
				patch: gen.oneOf(gen.pick([undefined, 0, 1, 2, 9]), gen.int(0, 20)),
			}),
			({ major, minor, patch }) => {
				if (minor === undefined) return `${major}`;
				if (patch === undefined) return `${major}.${minor}`;
				return `${major}.${minor}.${patch}`;
			},
		);

		const malformedGen = gen.oneOf(
			gen.pick(["", "unknown", "26abc", "27.beta", "27.", ".27", "26..1", "27.-1", "v27.2.1", "26.7-rc1"]),
			gen.map(gen.pick(["26", "27", "15"]), (major) => `${major}.beta`),
			gen.map(gen.pick(["26", "27", "15"]), (major) => `${major}x`),
		);

		const run = forAll(
			gen.oneOf(validVersionGen, malformedGen),
			(version) => {
				const trimmed = version.trim();
				const parts = /^\d+(?:\.\d+)*$/.test(trimmed) ? trimmed.split(".").map(Number) : undefined;
				const expected = parts !== undefined && (parts[0] ?? 0) >= 15;
				expect(macosSupported(version)).toBe(expected);
			},
			{ cases: 500 },
		);
		expect(run.cases).toBe(500);

		for (const supported of ["15.0", "15.7.2", "26", "26.0", "26.7", "27", "27.0", "27.2.1"]) {
			expect(macosSupported(supported)).toBe(true);
		}
		for (const rejected of ["14.7.1", "14.99", "0", "", "unknown", "26abc", "27.beta", "27.", "27.-1", "26..1"]) {
			expect(macosSupported(rejected)).toBe(false);
		}
	});
});

describe("#given System Settings renamed its Accessibility list #when a person is sent there #then it is named as their macOS shows it", () => {
	it.each([
		["15.7", "Accessibility"],
		["26.4", "Accessibility"],
		["27.0", "Device Control and Data Access"],
		["27.2.1", "Device Control and Data Access"],
		["27.3", "System & App Protection Override"],
		["28.0", "System & App Protection Override"],
		["unknown", "Accessibility"],
	])("on macOS %s it is %s", (version, pane) => {
		expect(accessibilityPane(version)).toBe(pane);
	});
});

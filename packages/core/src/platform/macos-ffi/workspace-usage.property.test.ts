import { describe, expect, it, mock } from "bun:test";
import { forAll, gen } from "@opencua/test-support";

let currentAbsoluteTime = 0;

interface FakeRef {
	readonly s?: string;
}

const fakeFunctions: Record<string, (...args: unknown[]) => unknown> = {
	MDItemCreate: () => ({}),
	MDItemsCopyAttributes: () => ({}),
	CFDateGetAbsoluteTime: () => currentAbsoluteTime,
	CFDateGetTypeID: () => 7,
};

mock.module("./koffi.js", () => ({
	koffi: {
		load: () => ({
			func: (name: string) => fakeFunctions[name] ?? (() => null),
		}),
	},
}));

mock.module("./corefoundation.js", () => ({
	toCFString: (value: string): FakeRef => ({ s: value }),
	cfRelease: () => {},
	withCFArray: (_values: unknown, use: (array: FakeRef) => unknown) => use({}),
	cfArrayLength: () => 1,
	cfArrayValueAt: (): FakeRef => ({}),
	isCFDictionary: () => true,
	cfDictionaryValue: (_dictionary: FakeRef, key: FakeRef): FakeRef | null =>
		key.s === "kMDItemLastUsedDate" ? {} : null,
	cfGetTypeId: () => 7,
	isCFNumber: () => false,
	fromCFNumber: () => 0,
}));

const { readAppUsage } = await import("./workspace-usage.js");

const MDLS_DATE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} \+0000$/;

const absoluteTimes = gen.oneOf<number>(
	gen.pick([
		Number.NaN,
		Number.POSITIVE_INFINITY,
		Number.NEGATIVE_INFINITY,
		0,
		-0,
		-63_113_904_000,
		63_113_904_000,
		9e12,
		-9e12,
		-31_000_000_000,
		-70_000_000_000,
		Number.MAX_VALUE,
		-Number.MAX_VALUE,
	]),
	gen.float(-1e13, 1e13),
	gen.float(-3e9, 3e9),
);

describe("formatMdlsDate via readAppUsage", () => {
	it.failing(
		"#given any CFDate absolute time #when readAppUsage formats the last used date #then it matches the mdls date shape with a 4 digit year and no NaN (invariant inv-798)",
		() => {
			const run = forAll(absoluteTimes, (absoluteTime) => {
				currentAbsoluteTime = absoluteTime;
				const usage = readAppUsage(["/Applications/A.app"]);
				const lastUsed = usage.get("/Applications/A.app")?.lastUsedDate;
				expect(typeof lastUsed).toBe("string");
				expect(String(lastUsed)).toMatch(MDLS_DATE);
			});
			expect(run.cases).toBe(200);
		},
	);
});

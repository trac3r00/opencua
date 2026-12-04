import { describe, expect, it } from "bun:test";
import { exhaustive, forAll, gen } from "@opencua/test-support";
import { FULL_ONLY_TOOL_NAMES, LEAN_TOOL_NAMES, TOOL_NAMES, toolNamesFor } from "./tool-names.js";

const TOOLSETS: readonly ("full" | "lean")[] = ["full", "lean"];

describe("tool-names properties", () => {
	it("#given the exported tool name constants #when checking TOOL_NAMES and its groups #then there are no duplicates and the groups are disjoint (invariant inv-1605)", () => {
		const run = exhaustive([[TOOL_NAMES]], (names) => {
			expect(new Set(names).size).toBe(names.length);
			expect(new Set(LEAN_TOOL_NAMES).size).toBe(LEAN_TOOL_NAMES.length);
			expect(new Set(FULL_ONLY_TOOL_NAMES).size).toBe(FULL_ONLY_TOOL_NAMES.length);
			const lean = new Set<string>(LEAN_TOOL_NAMES);
			for (const name of FULL_ONLY_TOOL_NAMES) expect(lean.has(name)).toBe(false);
		});
		expect(run.cases).toBe(1);
	});

	it("#given any toolset #when calling toolNamesFor #then the result has no duplicate names (invariant inv-1606)", () => {
		const run = exhaustive([TOOLSETS], (toolset) => {
			const names = toolNamesFor(toolset);
			expect(new Set(names).size).toBe(names.length);
		});
		expect(run.cases).toBe(2);
	});

	it("#given an untyped toolset value other than full #when calling toolNamesFor #then it returns the lean list without throwing (invariant inv-1611)", () => {
		const call = toolNamesFor as (toolset: unknown) => readonly string[];
		const run = forAll(
			gen.oneOf<string | undefined>(
				gen.string(),
				gen.pick(["FULL", "Full", " full", "full ", "lean", "", "fülł", "😀"]),
				gen.constant(undefined),
			),
			(value) => {
				if (value === "full") return;
				expect(call(value)).toEqual([...LEAN_TOOL_NAMES]);
			},
		);
		expect(run.cases).toBe(200);
	});

	it("#given any toolset #when calling toolNamesFor #then every name is in TOOL_NAMES and full is set-equal to TOOL_NAMES (invariant inv-1607)", () => {
		const all = new Set<string>(TOOL_NAMES);
		const run = exhaustive([TOOLSETS], (toolset) => {
			const names = toolNamesFor(toolset);
			for (const name of names) expect(all.has(name)).toBe(true);
			if (toolset === "full") {
				const got = new Set(names);
				expect(got.size).toBe(all.size);
				for (const name of all) expect(got.has(name)).toBe(true);
			}
		});
		expect(run.cases).toBe(2);
	});

	it("#given the full toolset #when comparing toolNamesFor with TOOL_NAMES index by index #then they are identical in order (invariant inv-1608)", () => {
		const run = exhaustive([["full" as const]], (toolset) => {
			expect([...toolNamesFor(toolset)]).toEqual([...TOOL_NAMES]);
		});
		expect(run.cases).toBe(1);
	});

	it("#given any toolset #when upgrading lean to full #then the result is a superset and LEAN_TOOL_NAMES is a prefix (invariant inv-1609)", () => {
		const run = exhaustive([TOOLSETS], (toolset) => {
			const names = toolNamesFor(toolset);
			expect(names.slice(0, LEAN_TOOL_NAMES.length)).toEqual([...LEAN_TOOL_NAMES]);
			const upgraded = new Set(toolNamesFor("full"));
			for (const name of names) expect(upgraded.has(name)).toBe(true);
		});
		expect(run.cases).toBe(2);
	});

	it("#given any toolset #when calling toolNamesFor twice and mutating the first result #then results are fresh arrays and constants stay unchanged (invariant inv-1610)", () => {
		const leanBefore = [...LEAN_TOOL_NAMES];
		const allBefore = [...TOOL_NAMES];
		const run = exhaustive([TOOLSETS], (toolset) => {
			const first = toolNamesFor(toolset);
			const second = toolNamesFor(toolset);
			const snapshot = [...second];
			expect(first).not.toBe(second);
			expect(first).not.toBe(LEAN_TOOL_NAMES);
			expect(first).not.toBe(TOOL_NAMES);
			expect(first).not.toBe(FULL_ONLY_TOOL_NAMES);
			(first as string[]).push("injected");
			expect([...LEAN_TOOL_NAMES]).toEqual(leanBefore);
			expect([...TOOL_NAMES]).toEqual(allBefore);
			expect([...toolNamesFor(toolset)]).toEqual(snapshot);
		});
		expect(run.cases).toBe(2);
	});
});

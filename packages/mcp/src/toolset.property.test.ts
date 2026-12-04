import { describe, expect, it, spyOn } from "bun:test";
import { exhaustive, forAll, gen } from "@opencua/test-support";
import type { ToolsetProfile } from "./toolset.js";
import { resolveServerOptions, serverInstructionsFor } from "./toolset.js";

const ENV = "OPENCUA_TOOLSET";

function withEnv<T>(value: string | undefined, body: () => T): T {
	const saved = process.env[ENV];
	if (value === undefined) {
		delete process.env[ENV];
	} else {
		process.env[ENV] = value;
	}
	try {
		return body();
	} finally {
		if (saved === undefined) {
			delete process.env[ENV];
		} else {
			process.env[ENV] = saved;
		}
	}
}

const oddToolsets = gen.oneOf<string>(
	gen.pick(["LEAN", " lean ", "", "minimal", "Lean", "FULL", "full ", "lean\n", "léan", "😀", "null", "undefined"]),
	gen.string(),
);

describe("toolset properties", () => {
	it.failing(
		"#given an arbitrary runtime string as options.toolset #when resolveServerOptions runs #then toolset is full or lean (invariant inv-1641)",
		() => {
			const run = withEnv(undefined, () =>
				forAll(oddToolsets, (raw) => {
					const resolved = resolveServerOptions({ toolset: raw as ToolsetProfile });
					expect(["full", "lean"]).toContain(resolved.toolset);
				}),
			);
			expect(run.cases).toBe(200);
		},
	);

	it("#given sequences of OPENCUA_TOOLSET values #when resolveServerOptions is called repeatedly #then each unknown normalised value warns at most once and known values never warn (invariant inv-1644)", () => {
		const pool = ["bogus", "BOGUS", " bogus ", "other", "lean", "full", "", " Lean ", "FULL", "x-1644", "X-1644 "];
		const warnedSoFar = new Map<string, number>();
		const spy = spyOn(process.stderr, "write").mockImplementation(() => true);
		try {
			const run = forAll(gen.array(gen.pick(pool), { min: 1, max: 12 }), (values) => {
				for (const value of values) {
					const before = spy.mock.calls.length;
					withEnv(value, () => resolveServerOptions());
					const wrote = spy.mock.calls.length - before;
					const name = value.trim().toLowerCase();
					if (name === "" || name === "full" || name === "lean") {
						expect(wrote).toBe(0);
						continue;
					}
					const total = (warnedSoFar.get(name) ?? 0) + wrote;
					warnedSoFar.set(name, total);
					expect(total).toBeLessThanOrEqual(1);
				}
			});
			expect(run.cases).toBe(200);
		} finally {
			spy.mockRestore();
		}
	});

	it("#given each full-only tool name #when serverInstructionsFor lean is built #then the lean text never mentions that tool (invariant inv-1646)", () => {
		const lean = serverInstructionsFor("lean");
		const run = exhaustive<[string]>(
			[["run_steps", "run_parallel", "manage_workers", "run_worker", "release_session"]],
			(tool) => {
				expect(lean.includes(tool)).toBe(false);
			},
		);
		expect(run.cases).toBe(5);
	});

	it("#given any string other than exactly lean #when serverInstructionsFor runs #then it returns the full instructions and lean differs (invariant inv-1647)", () => {
		const full = serverInstructionsFor("full");
		const lean = serverInstructionsFor("lean");
		expect(lean).not.toBe(full);
		const run = forAll(oddToolsets, (raw) => {
			if (raw === "lean") return true;
			expect(serverInstructionsFor(raw as ToolsetProfile)).toBe(full);
			return true;
		});
		expect(run.cases).toBe(200);
	});
});

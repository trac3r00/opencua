import { describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forAll, gen } from "@opencua/test-support";
import { type StopMenuProcess, startStopMenu } from "./stop-menu.js";

function fakeChild(): StopMenuProcess {
	const child: StopMenuProcess = {
		on: () => child,
		kill: () => true,
	};
	return child;
}

describe("stop-menu properties", () => {
	it.failing(
		"#given a parentsDir holding files and directories named after the parent pid #when stop is called #then it never throws (invariant inv-1006)",
		() => {
			const entryGen = gen.record<{ kind: string; suffix: string; mine: boolean }>({
				kind: gen.pick(["file", "dir"]),
				suffix: gen.string({ chars: "0123456789x", min: 1, max: 6 }),
				mine: gen.bool(0.7),
			});
			const run = forAll(
				gen.tuple<[number, { kind: string; suffix: string; mine: boolean }[]]>(
					gen.oneOf(gen.int(1, 99999), gen.pick([1, 2147483647])),
					gen.array(entryGen, { min: 1, max: 5 }),
				),
				([pid, entries]) => {
					const parents = mkdtempSync(join(tmpdir(), "opencua-stop-prop-"));
					try {
						const seen = new Set<string>();
						for (const entry of entries) {
							const name = entry.mine ? `${pid}-${entry.suffix}` : `other${pid}-${entry.suffix}`;
							if (seen.has(name)) continue;
							seen.add(name);
							if (entry.kind === "dir") mkdirSync(join(parents, name));
							else writeFileSync(join(parents, name), "");
						}
						const menu = startStopMenu(() => fakeChild(), "/fixture/cursor-overlay", pid, parents);
						expect(() => menu?.stop()).not.toThrow();
					} finally {
						rmSync(parents, { recursive: true, force: true });
					}
				},
				{ cases: 40 },
			);
			expect(run.cases).toBe(40);
		},
	);
});

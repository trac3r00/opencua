import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { forAll, gen } from "@opencua/test-support";
import {
	type BundleFile,
	type BundleInputs,
	SKILL_DIRECTORY,
	bundleMatches,
	planBundle,
	writeBundle,
} from "./bundle.js";

function inputs(skill: readonly BundleFile[], baseVersion = "0.1.0"): BundleInputs {
	return {
		checkout: "/repo",
		baseVersion,
		launch: { command: "/repo/opencua-mcp", args: ["/repo/server.js"] },
		env: { OPENCUA_TOOLSET: "full" },
		skill,
	};
}

const content = gen.string({ max: 12 });

describe("bundle properties", () => {
	it.failing(
		"#given skill arrays with duplicate or aliasing paths #when planned #then all plan paths are pairwise distinct (invariant inv-104)",
		() => {
			const paths = gen.pick([
				"SKILL.md",
				"SKILL.md",
				"./agents/openai.yaml",
				"agents//openai.yaml",
				"../.mcp.json",
				"r/a.md",
			]);
			const skill = gen.array(
				gen.map(gen.tuple(paths, content), ([path, text]) => ({ path, content: text })),
				{ min: 2, max: 6 },
			);
			const run = forAll(
				skill,
				(files) => {
					const planned = planBundle(inputs(files)).files.map((file) => file.path);
					expect(new Set(planned).size).toBe(planned.length);
				},
				{ cases: 100 },
			);
			expect(run.cases).toBe(100);
		},
	);

	it("#given plans with nested unicode skill paths #when written to a temp dir #then bundleMatches is true (invariant inv-103)", () => {
		const root = mkdtempSync(join(tmpdir(), "opencua-bundle-prop-"));
		let counter = 0;
		try {
			const dirs = gen.pick(["", "x/", "Y/z/", "é/", "refs/deep/"]);
			const names = gen.string({ chars: "abcé한_-", min: 1, max: 6 });
			const skill = gen.map(gen.array(gen.tuple(dirs, names, content), { max: 6 }), (list) => {
				const seen = new Map<string, string>();
				for (const [dir, name, text] of list) seen.set(`${dir}${name}.md`, text);
				return [...seen].map(([path, text]) => ({ path, content: text }));
			});
			const run = forAll(
				skill,
				(files) => {
					counter += 1;
					const dir = join(root, `b${counter}`);
					const plan = planBundle(inputs(files));
					writeBundle(dir, plan);
					expect(bundleMatches(dir, plan)).toBe(true);
					expect(writeBundle(dir, plan).changed).toBe(false);
				},
				{ cases: 30 },
			);
			expect(run.cases).toBe(30);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it.failing(
		"#given skill paths with dot-dot, absolute or empty parts #when planned #then every path stays normalised inside the root (invariant inv-105)",
		() => {
			const paths = gen.pick(["../../../../x", "/etc/passwd", "", "a//b", "./a", "ok.md", "a/../../b"]);
			const skill = gen.array(
				gen.map(gen.tuple(paths, content), ([path, text]) => ({ path, content: text })),
				{ min: 1, max: 4 },
			);
			const run = forAll(
				skill,
				(files) => {
					for (const file of planBundle(inputs(files)).files) {
						expect(file.path.startsWith("/")).toBe(false);
						for (const segment of file.path.split("/")) {
							expect(segment === "" || segment === "." || segment === "..").toBe(false);
						}
					}
				},
				{ cases: 100 },
			);
			expect(run.cases).toBe(100);
		},
	);

	it.failing(
		"#given two different skill file sets aliasing through NUL #when planned #then their hashes differ (invariant inv-106)",
		() => {
			const run = forAll(
				gen.tuple(content, content),
				([b, d]) => {
					const one = planBundle(inputs([{ path: "zz1", content: `${b}\0${SKILL_DIRECTORY}/zz2\0${d}` }]));
					const two = planBundle(
						inputs([
							{ path: "zz1", content: b },
							{ path: "zz2", content: d },
						]),
					);
					expect(one.hash).not.toBe(two.hash);
				},
				{ cases: 50 },
			);
			expect(run.cases).toBe(50);
		},
	);

	it.failing(
		"#given arbitrary baseVersion strings #when planned #then version is a non-empty semver base plus codex hash (invariant inv-108)",
		() => {
			const base = gen.oneOf(
				gen.pick(["", "+x", "1.2.3+a+b", "1.2.3", "1.2.3-rc.1+build"]),
				gen.string({ max: 10 }),
			);
			const run = forAll(
				base,
				(baseVersion) => {
					expect(planBundle(inputs([], baseVersion)).version).toMatch(
						/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?\+codex\.[0-9a-f]{12}$/,
					);
				},
				{ cases: 100 },
			);
			expect(run.cases).toBe(100);
		},
	);
});

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, resolve } from "node:path";
import { exhaustive, forAll, gen } from "@opencua/test-support";
import { canonicalPath, displayPath, homeDirectory, readInstallMarker, resolveLayout } from "./layout.js";

let base = "";
beforeEach(() => {
	base = realpathSync(mkdtempSync(join(tmpdir(), "opencua-layout-prop-")));
});
afterEach(() => {
	rmSync(base, { recursive: true, force: true });
});

function within(path: string, root: string): boolean {
	const rel = relative(resolve(root), resolve(path));
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

describe("layout properties", () => {
	it.failing(
		"#given a home with or without trailing slash #when displayPath shortens a path #then the result is unchanged, ~ or starts with ~/ (invariant inv-152)",
		() => {
			const run = exhaustive<[string, string]>(
				[
					[base, `${base}/`],
					["", "/x", "/x/y", "x", "-other"],
				],
				(home, suffix) => {
					const path = base + suffix;
					const out = displayPath(path, home);
					expect(out === path || out === "~" || out.startsWith("~/")).toBe(true);
				},
			);
			expect(run.cases).toBe(10);
		},
	);

	it.failing(
		"#given a checkout spelled through a symlink or with a trailing slash #when resolveLayout and readInstallMarker see it #then checkout strings compare equal (invariant inv-156)",
		() => {
			const real = join(base, "real");
			mkdirSync(real);
			const link = join(base, "link");
			symlinkSync(real, link);
			const ocHome = join(base, "oc");
			mkdirSync(ocHome);
			const run = exhaustive<[string]>([[link, `${link}/`, `${real}/`]], (checkout) => {
				const markerPath = join(ocHome, "install.json");
				writeFileSync(markerPath, JSON.stringify({ checkout, repo: "r", ref: "main" }));
				const layout = resolveLayout(
					{ HOME: base, OPENCUA_HOME: ocHome, OPENCUA_BIN_DIR: join(base, "bin") },
					checkout,
				);
				expect(layout.checkout).toBe(readInstallMarker(markerPath)?.checkout ?? "");
			});
			expect(run.cases).toBe(3);
		},
	);

	it.failing(
		"#given HOME values that are relative, padded, empty or unset #when homeDirectory reads them #then the result is absolute and trimmed (invariant inv-153)",
		() => {
			const run = exhaustive<[string | undefined]>(
				[["rel", ".", ` ${base} `, "", "   ", undefined, base]],
				(value) => {
					const env: Record<string, string> = {};
					if (value !== undefined) env["HOME"] = value;
					const home = homeDirectory(env);
					expect(isAbsolute(home) && home === home.trim()).toBe(true);
				},
			);
			expect(run.cases).toBe(7);
		},
	);

	it("#given an empty or whitespace-only consulted variable #when resolveLayout runs #then the layout equals the one with the variable unset (invariant inv-154)", () => {
		const run = exhaustive<[string, string]>(
			[
				["HOME", "OPENCUA_HOME", "APPLE_CUA_HOME", "OPENCUA_BIN_DIR", "APPLE_CUA_BIN_DIR"],
				["", "  ", "\t"],
			],
			(name, value) => {
				const env: Record<string, string> = {
					HOME: base,
					OPENCUA_HOME: join(base, "oc"),
					OPENCUA_BIN_DIR: join(base, "bin"),
				};
				const without = Object.fromEntries(Object.entries(env).filter(([key]) => key !== name));
				expect(resolveLayout({ ...env, [name]: value }, base)).toEqual(resolveLayout(without, base));
			},
		);
		expect(run.cases).toBe(15);
	});

	it("#given paths through real dirs, symlinks, dangling links and odd segments #when canonicalPath is applied twice #then it is idempotent and never throws (invariant inv-155)", () => {
		const real = join(base, "real");
		mkdirSync(real);
		symlinkSync(real, join(base, "link"));
		symlinkSync(join(base, "missing"), join(base, "dang"));
		const generator = gen.tuple<[string, string[]]>(
			gen.pick([base, `${base}/`, "", "rel", "/"]),
			gen.array(gen.pick(["x", "..", ".", "", "link", "dang", "real", "\u0000", "é", "a\\b"]), { max: 6 }),
		);
		const run = forAll(
			generator,
			([root, segments]) => {
				const p = [root, ...segments].join("/");
				const once = canonicalPath(p);
				expect(resolve(once)).toBe(once);
				expect(canonicalPath(once)).toBe(once);
				expect(canonicalPath(`${once}/`)).toBe(once);
			},
			{ cases: 200 },
		);
		expect(run.cases).toBe(200);
	});

	it.failing(
		"#given relative or trailing-slash checkouts #when resolveLayout runs #then every string field is absolute and derived fields lie inside their base (invariant inv-157)",
		() => {
			const run = exhaustive<[string]>([[base, `${base}/`, "rel", "rel/x", "."]], (checkout) => {
				const layout = resolveLayout(
					{ HOME: base, OPENCUA_HOME: join(base, "oc"), OPENCUA_BIN_DIR: join(base, "bin") },
					checkout,
				);
				for (const value of Object.values(layout)) {
					if (typeof value === "string") expect(isAbsolute(value)).toBe(true);
				}
				for (const field of [layout.configPath, layout.installMarkerPath, layout.devLinkPath, layout.bundleDir]) {
					expect(within(field, layout.openCuaHome)).toBe(true);
				}
				expect(within(layout.launcherPath, layout.binDir)).toBe(true);
				for (const field of [
					layout.nativeDir,
					layout.helperApp,
					layout.cli,
					layout.setupScript,
					layout.skillSource,
					layout.serverPackage,
				]) {
					expect(within(field, layout.checkout)).toBe(true);
				}
			});
			expect(run.cases).toBe(5);
		},
	);
});

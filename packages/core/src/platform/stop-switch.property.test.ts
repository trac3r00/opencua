import { afterEach, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exhaustive, forAll, gen } from "@opencua/test-support";
import type { StopSource } from "./stop-switch.js";
import { STATE_DIR_ENV, StopSwitch, resolveStateDir } from "./stop-switch.js";

const directories: string[] = [];

function temporaryDirectory(): string {
	const directory = mkdtempSync(join(tmpdir(), "opencua-stop-prop-"));
	directories.push(directory);
	return directory;
}

afterEach(() => {
	for (const directory of directories.splice(0)) {
		rmSync(directory, { recursive: true, force: true });
	}
});

const SOURCES: readonly StopSource[] = ["chord", "cli", "menu", "api"];

it.failing(
	"#given a stop file with an arbitrary stoppedAt string #when status is read #then stoppedAt is a valid ISO timestamp (invariant inv-1019)",
	() => {
		const directory = temporaryDirectory();
		const stopSwitch = new StopSwitch(directory);
		const stoppedAtGen = gen.oneOf(
			gen.pick(["", "not a date", "line1\nline2", "`opencua resume`", "2020-13-45T99:99:99Z"]),
			gen.string(),
		);
		const run = forAll(
			stoppedAtGen,
			(stoppedAt) => {
				writeFileSync(stopSwitch.path, JSON.stringify({ stoppedAt, reason: "r", source: "cli" }));
				const status = stopSwitch.status();
				if (!status.stopped) throw new Error("expected stopped");
				expect(new Date(status.stoppedAt).toISOString()).toBe(status.stoppedAt);
			},
			{ cases: 100 },
		);
		expect(run.cases).toBe(100);
	},
);

it("#given any reason and source #when stop is called #then status deep-equals the returned stop (invariant inv-1014)", () => {
	const directory = temporaryDirectory();
	const stopSwitch = new StopSwitch(join(directory, "state"));
	const reasonGen = gen.oneOf(
		gen.pick(["", " padded ", "\uD800", "a\uDFFFb", 'quote"s\n', "x".repeat(5000)]),
		gen.string({ chars: 'ab \n\t"\\é한😀\uD800\uDC00\uDBFF' }),
	);
	const run = forAll(
		gen.tuple(reasonGen, gen.pick(SOURCES)),
		([reason, source]) => {
			const written = stopSwitch.stop(reason, source);
			expect(stopSwitch.status()).toEqual(written);
		},
		{ cases: 100 },
	);
	expect(run.cases).toBe(100);
});

type Setup = (directory: string) => string;

const SETUPS: readonly Setup[] = [
	(directory) => directory,
	(directory) => join(directory, "missing"),
	(directory) => {
		writeFileSync(join(directory, "f"), "x");
		return join(directory, "f");
	},
	(directory) => {
		mkdirSync(join(directory, "stop.json"));
		return directory;
	},
	(directory) => {
		symlinkSync(join(directory, "nowhere"), join(directory, "stop.json"));
		return directory;
	},
	(directory) => {
		writeFileSync(join(directory, "stop.json"), "");
		return directory;
	},
	(directory) => {
		writeFileSync(join(directory, "stop.json"), "{garbage");
		return directory;
	},
	(directory) => {
		writeFileSync(join(directory, "stop.json"), JSON.stringify([1, 2]));
		return directory;
	},
	(directory) => {
		writeFileSync(join(directory, "stop.json"), JSON.stringify({ stoppedAt: "t", reason: "r", source: "menu" }));
		return directory;
	},
];

it("#given any file state #when status is read #then it is not stopped exactly when reading fails with ENOENT (invariant inv-1016)", () => {
	const run = exhaustive([SETUPS], (setup) => {
		const stopSwitch = new StopSwitch(setup(temporaryDirectory()));
		let enoent = false;
		try {
			readFileSync(stopSwitch.path, "utf8");
		} catch (error: unknown) {
			enoent = error instanceof Error && "code" in error && error.code === "ENOENT";
		}
		expect(stopSwitch.status().stopped).toBe(!enoent);
	});
	expect(run.cases).toBe(SETUPS.length);
});

it.failing(
	"#given a corrupted stop path #when resume is called #then status is not stopped and a second resume returns false (invariant inv-1017)",
	() => {
		const corruptions: readonly Setup[] = [
			(directory) => {
				new StopSwitch(directory).stop("x", "cli");
				return directory;
			},
			(directory) => {
				writeFileSync(join(directory, "stop.json"), "{garbage");
				return directory;
			},
			(directory) => {
				mkdirSync(join(directory, "stop.json"));
				return directory;
			},
		];
		const run = exhaustive([corruptions], (setup) => {
			const stopSwitch = new StopSwitch(setup(temporaryDirectory()));
			stopSwitch.resume();
			expect(stopSwitch.status().stopped).toBe(false);
			expect(stopSwitch.resume()).toBe(false);
		});
		expect(run.cases).toBe(3);
	},
);

it.failing(
	"#given a state directory #when stop is called even if it throws #then no tmp entry is left behind (invariant inv-1018)",
	() => {
		const setups: readonly Setup[] = [
			(directory) => directory,
			(directory) => {
				mkdirSync(join(directory, "stop.json", "child"), { recursive: true });
				return directory;
			},
		];
		const run = exhaustive([setups], (setup) => {
			const directory = setup(temporaryDirectory());
			try {
				new StopSwitch(directory).stop("r", "api");
			} catch {
				// stop may throw; only the leftovers matter
			}
			expect(readdirSync(directory).filter((name) => name.endsWith(".tmp"))).toEqual([]);
		});
		expect(run.cases).toBe(2);
	},
);

it("#given env combinations and home layouts #when resolveStateDir runs #then the configured value or the home default is returned (invariant inv-1021)", () => {
	const homes = [0, 1, 2, 3].map((mask) => {
		const home = temporaryDirectory();
		if ((mask & 1) !== 0) mkdirSync(join(home, ".opencua"));
		if ((mask & 2) !== 0) mkdirSync(join(home, ".apple-cua"));
		return { home, current: (mask & 1) !== 0, legacy: (mask & 2) !== 0 };
	});
	const values: readonly (string | undefined)[] = [undefined, "", "a", "b"];
	const run = exhaustive([values, values, homes], (primary, legacyEnv, layout) => {
		const env: Record<string, string> = {};
		if (primary !== undefined) env[STATE_DIR_ENV] = primary;
		if (legacyEnv !== undefined) env["APPLE_CUA_STATE_DIR"] = legacyEnv;
		const homeDefault =
			!layout.current && layout.legacy ? join(layout.home, ".apple-cua") : join(layout.home, ".opencua");
		const expected =
			primary !== undefined && primary !== ""
				? primary
				: primary === undefined && legacyEnv !== undefined && legacyEnv !== ""
					? legacyEnv
					: homeDefault;
		expect(resolveStateDir(env, layout.home)).toBe(expected);
	});
	expect(run.cases).toBe(64);
});

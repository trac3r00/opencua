import { describe, expect, it } from "bun:test";
import type { CursorMotionConfig } from "@opencua/core/light";
import { forAll, gen } from "@opencua/test-support";
import type { Gen } from "@opencua/test-support";
import type { EnvUpdate } from "./clients.js";
import { DEFAULT_SETTINGS, changeSettings, envForSettings, envMatchesSettings, sameSettings } from "./settings.js";
import type { Delivery, Settings, Toolset } from "./settings.js";

const DELIVERIES: readonly Delivery[] = ["background", "attended"];
const TOOLSETS: readonly Toolset[] = ["standard", "full", "lean"];
const VALID_MOTIONS: readonly (CursorMotionConfig | undefined)[] = [
	undefined,
	{ style: "magnetic" },
	{ style: "spring_settle", timing: "fitts", spring: 0.5 },
	{ spring: 0.5, timing: "fitts", style: "spring_settle" },
];
const INVALID_MOTIONS: readonly CursorMotionConfig[] = [
	{ style: "magnetic", arcSize: 2 },
	{ style: "magnetic", spring: 9 },
];

const idGen: Gen<string> = gen.map(
	gen.tuple(
		gen.pick(["com", "org", "io"]),
		gen.string({ chars: "abcXYZ019-", min: 1, max: 6 }),
		gen.string({ chars: "abcXY", min: 1, max: 5 }),
	),
	([a, b, c]) => `${a}.${b}.${c}`,
);

function distinctIds(min: number): Gen<string[]> {
	return gen.map(gen.array(idGen, { min, max: 5 }), (list) =>
		list.filter((id, index, all) => all.findIndex((other) => other.toLowerCase() === id.toLowerCase()) === index),
	);
}

function apply(base: Record<string, string>, update: EnvUpdate): Record<string, string> {
	const out: Record<string, string> = { ...base };
	for (const [key, value] of Object.entries(update)) {
		if (value === undefined) {
			delete out[key];
		} else {
			out[key] = value;
		}
	}
	return out;
}

function makeSettings(
	allowedApps: readonly string[],
	delivery: Delivery,
	toolset: Toolset,
	cursorMotion: CursorMotionConfig | undefined,
): Settings {
	return { allowedApps, delivery, toolset, cursorMotion, clients: [] };
}

const LEGACY_VALUES: Readonly<Record<string, readonly string[]>> = {
	APPLE_CUA_ALLOWED_BUNDLE_IDS: ["com.apple.TextEdit", "com.apple.finder,com.apple.Safari"],
	APPLE_CUA_DELIVERY: ["attended", "background"],
	APPLE_CUA_TOOLSET: ["lean", "full"],
	APPLE_CUA_CURSOR_MOTION: ["magnetic", JSON.stringify({ style: "spring_settle", timing: "fitts", spring: 0.5 })],
};
const LEGACY_KEYS = Object.keys(LEGACY_VALUES);

const legacyGen: Gen<Record<string, string>> = (random) => {
	const out: Record<string, string> = {};
	for (const key of LEGACY_KEYS) {
		const values = LEGACY_VALUES[key];
		if (values !== undefined && random.bool()) {
			out[key] = random.pick(values);
		}
	}
	return out;
};

const settingsGen = (apps: Gen<string[]>, motions: readonly (CursorMotionConfig | undefined)[]): Gen<Settings> =>
	gen.map(gen.tuple(apps, gen.pick(DELIVERIES), gen.pick(TOOLSETS), gen.pick(motions)), ([a, d, t, m]) =>
		makeSettings(a, d, t, m),
	);

function normalizedList(list: readonly string[]): boolean {
	const lower = list.map((id) => id.toLowerCase());
	return (
		list.every((id) => id !== "" && id === id.trim() && !id.includes(",")) &&
		lower.every((id, index) => lower.indexOf(id) === index)
	);
}

describe("#given settings and env #when mapped and compared #then properties hold", () => {
	it("#given a legacy APPLE_CUA env #when envForSettings is applied #then no legacy key keeps a value and the env matches (fix f4426c5)", () => {
		const run = forAll(
			gen.tuple(settingsGen(distinctIds(0), VALID_MOTIONS), legacyGen),
			([settings, legacy]) => {
				const env = apply(legacy, envForSettings(settings));
				const leftover = Object.keys(env).filter((key) => LEGACY_KEYS.includes(key));
				expect(leftover).toEqual([]);
				return envMatchesSettings(env, settings);
			},
			{ cases: 200 },
		);
		expect(run.cases).toBe(200);
	});

	it.failing(
		"#given any Settings #when envForSettings is applied to an empty env #then envMatchesSettings is true (invariant inv-207)",
		() => {
			const apps = gen.array(gen.oneOf(gen.string({ max: 6 }), gen.pick(["a", "a,b", " a", "", "com.x.y"])), {
				max: 5,
			});
			const run = forAll(
				settingsGen(apps, VALID_MOTIONS),
				(settings) => envMatchesSettings(apply({}, envForSettings(settings)), settings),
				{ cases: 200 },
			);
			expect(run.cases).toBe(200);
		},
	);

	it.failing(
		"#given normalized allowedApps #when changeSettings runs #then the list has no case-insensitive duplicates nor empty, untrimmed or comma entries (invariant inv-208)",
		() => {
			const run = forAll(
				gen.tuple(
					distinctIds(0),
					gen.array(gen.oneOf(idGen, gen.pick(["foo", "bar"])), { max: 3 }),
					gen.pick(["x,y", "", " z ", "com.a.b"]),
					gen.bool(),
				),
				([existing, extra, output, flip]) => {
					const settings: Settings = { ...DEFAULT_SETTINGS, allowedApps: existing };
					const allow = [...existing.map((id) => (flip ? id.toLowerCase() : id.toUpperCase())), ...extra];
					const result = changeSettings(settings, { allow }, () => output);
					return normalizedList(result.settings.allowedApps);
				},
				{ cases: 200 },
			);
			expect(run.cases).toBe(200);
		},
	);

	it.failing(
		"#given Settings pairs differing in allow list order or comma joins #when compared #then sameSettings and envMatchesSettings agree (invariant inv-211)",
		() => {
			const run = forAll(
				gen.tuple(distinctIds(2), gen.pick(["perm", "comma"]), gen.pick(DELIVERIES), gen.pick(TOOLSETS)),
				([base, mode, delivery, toolset]) => {
					const a = makeSettings(mode === "comma" ? [base.join(",")] : base, delivery, toolset, undefined);
					const b = makeSettings(mode === "comma" ? base : [...base].reverse(), delivery, toolset, undefined);
					const env = apply({}, envForSettings(a));
					if (mode === "perm" && !envMatchesSettings(env, b)) {
						return false;
					}
					return !sameSettings(a, b) || envMatchesSettings(env, b) === envMatchesSettings(env, a);
				},
				{ cases: 200 },
			);
			expect(run.cases).toBe(200);
		},
	);

	it.failing(
		"#given any env and any Settings including invalid cursorMotion #when envMatchesSettings runs #then it returns a boolean without throwing (invariant inv-212)",
		() => {
			const envGen = gen.record<{ OPENCUA_CURSOR_MOTION: string; OPENCUA_DELIVERY: string }>({
				OPENCUA_CURSOR_MOTION: gen.oneOf(
					gen.pick(["{ nope", "magnetic", "off", "", '{"style":"nope"}']),
					gen.string({ max: 8 }),
				),
				OPENCUA_DELIVERY: gen.string({ max: 8 }),
			});
			const run = forAll(
				gen.tuple(envGen, settingsGen(distinctIds(0), [...VALID_MOTIONS, ...INVALID_MOTIONS])),
				([env, settings]) => typeof envMatchesSettings(env, settings) === "boolean",
				{ cases: 200 },
			);
			expect(run.cases).toBe(200);
		},
	);
});

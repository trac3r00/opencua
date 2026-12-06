import { describe, expect, it } from "bun:test";
import { exhaustive } from "@opencua/test-support";
import type { Settings } from "./settings.js";
import { envMatchesSettings } from "./settings.js";

type Mode = "legacyOnly" | "bothCurrentWins" | "emptyCurrentOverrides";

const DELIVERIES = ["attended", "background"] as const;
const TOOLSETS = ["lean", "full"] as const;
const ALLOWS = ["com.apple.TextEdit", "com.apple.finder,com.apple.Safari"] as const;
const MOTIONS = ["magnetic", "off"] as const;
const MODES: readonly Mode[] = ["legacyOnly", "bothCurrentWins", "emptyCurrentOverrides"];

function otherOf<T>(values: readonly [T, T], value: T): T {
	return values[0] === value ? values[1] : values[0];
}

function expected(
	delivery: Settings["delivery"],
	toolset: Settings["toolset"],
	allow: string,
	motion: string,
): Settings {
	const base = {
		allowedApps: allow.split(","),
		delivery,
		toolset,
		clients: [],
	};
	return motion === "magnetic" ? { ...base, cursorMotion: { style: "magnetic" } } : base;
}

const DEFAULTS: Settings = { allowedApps: [], delivery: "background", toolset: "standard", clients: [] };

describe("#given registration env with legacy APPLE_CUA names #when read back #then legacy fallback is consistent", () => {
	it("#given env maps with legacy only, both, or empty OPENCUA values #when envMatchesSettings reads them #then OPENCUA wins, legacy is the fallback, and empty OPENCUA overrides legacy for all variables (invariant inv-214)", () => {
		const run = exhaustive(
			[DELIVERIES, TOOLSETS, ALLOWS, MOTIONS, MODES],
			(delivery, toolset, allow, motion, mode) => {
				const values: Record<string, string> = {
					DELIVERY: delivery,
					TOOLSET: toolset,
					ALLOWED_BUNDLE_IDS: allow,
					CURSOR_MOTION: motion,
				};
				const others: Record<string, string> = {
					DELIVERY: otherOf(DELIVERIES, delivery),
					TOOLSET: otherOf(TOOLSETS, toolset),
					ALLOWED_BUNDLE_IDS: otherOf(ALLOWS, allow),
					CURSOR_MOTION: otherOf(MOTIONS, motion),
				};
				const env: Record<string, string> = {};
				for (const key of Object.keys(values)) {
					const value = values[key] ?? "";
					const other = others[key] ?? "";
					if (mode === "legacyOnly") {
						env[`APPLE_CUA_${key}`] = value;
					} else if (mode === "bothCurrentWins") {
						env[`OPENCUA_${key}`] = value;
						env[`APPLE_CUA_${key}`] = other;
					} else {
						env[`OPENCUA_${key}`] = "";
						env[`APPLE_CUA_${key}`] = value;
					}
				}
				const want = mode === "emptyCurrentOverrides" ? DEFAULTS : expected(delivery, toolset, allow, motion);
				expect(envMatchesSettings(env, want)).toBe(true);
			},
		);
		expect(run.cases).toBe(48);
	});
});

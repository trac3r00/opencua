import { describe, expect, it } from "bun:test";
import { exhaustive, forAll, gen } from "@opencua/test-support";
import {
	CURSOR_MOTION_ENV,
	CURSOR_MOTION_STYLES,
	LEGACY_CURSOR_MOTION_ENV,
	cursorMotionFromEnvironment,
	parseCursorMotion,
} from "./cursor-motion-config.js";

type Outcome =
	| { readonly kind: "value"; readonly value: unknown }
	| { readonly kind: "error"; readonly message: string };

function outcome(run: () => unknown): Outcome {
	try {
		return { kind: "value", value: run() };
	} catch (error) {
		return { kind: "error", message: error instanceof Error ? error.message : String(error) };
	}
}

describe("cursor-motion-config properties", () => {
	it.failing(
		"#given arbitrary hostile values #when parseCursorMotion runs #then any thrown error is an Error prefixed with the source label (invariant inv-669)",
		() => {
			const circular: Record<string, unknown> = {};
			circular["self"] = circular;
			const values: unknown[] = [
				1n,
				Symbol("s"),
				() => 1,
				0,
				true,
				"zoom",
				new Map(),
				new Date(0),
				new Proxy({}, {}),
				{ style: Symbol("s") },
				{ style: () => 1 },
				{ style: circular },
				{ style: 1n },
				{ style: "classic", timing: 1n },
				{ style: "classic", arcSize: 1n },
			];
			const run = exhaustive<[unknown]>([values], (value) => {
				try {
					parseCursorMotion(value, "src");
				} catch (error) {
					expect(error instanceof Error && error.message.startsWith("src")).toBe(true);
				}
			});
			expect(run.cases).toBe(values.length);
		},
	);

	it("#given a defined new variable and any legacy value #when read from the environment #then the legacy variable is ignored (invariant inv-668)", () => {
		const news = ["", "  ", "off", "classic", "zoom"];
		const legacies: (string | undefined)[] = [undefined, "", "off", "magnetic", "zoom"];
		const run = exhaustive<[string, string | undefined]>([news, legacies], (fresh, legacy) => {
			const env: Record<string, string | undefined> = { [CURSOR_MOTION_ENV]: fresh };
			if (legacy !== undefined) env[LEGACY_CURSOR_MOTION_ENV] = legacy;
			const both = outcome(() => cursorMotionFromEnvironment(env));
			const alone = outcome(() => cursorMotionFromEnvironment({ [CURSOR_MOTION_ENV]: fresh }));
			expect(both).toEqual(alone);
		});
		expect(run.cases).toBe(25);
	});

	it("#given arbitrary environment strings #when read #then undefined exactly for blank or off and otherwise a valid config or a variable-prefixed Error (invariant inv-671)", () => {
		const special = gen.pick([
			"off",
			" off ",
			"OFF",
			'"off"',
			"null",
			"[]",
			"{}",
			'{"style":"off"}',
			'  {"style":"classic"}',
			'{"__proto__":{}}',
			"",
			"   ",
			"\t",
			"classic",
			"Classic",
			'"classic"',
			'{"style":',
			...CURSOR_MOTION_STYLES,
		]);
		const run = forAll(gen.oneOf(special, gen.string()), (raw) => {
			const trimmed = raw.trim();
			const result = outcome(() => cursorMotionFromEnvironment({ [CURSOR_MOTION_ENV]: raw }));
			if (trimmed === "" || trimmed === "off") {
				expect(result).toEqual({ kind: "value", value: undefined });
				return;
			}
			if (result.kind === "error") {
				expect(result.message.startsWith(CURSOR_MOTION_ENV)).toBe(true);
				return;
			}
			const value = result.value;
			expect(value !== undefined && value !== null && typeof value === "object").toBe(true);
			const style = typeof value === "object" && value !== null ? Reflect.get(value, "style") : undefined;
			expect(CURSOR_MOTION_STYLES.some((s) => s === style)).toBe(true);
		});
		expect(run.cases).toBe(200);
	});

	it("#given each numeric field #when parsed at its bounds and just outside #then bounds pass and outside fails (invariant inv-672)", () => {
		const bounds: readonly (readonly [string, number, number])[] = [
			["glideDurationMs", 0, 5000],
			["startHandle", 0, 1],
			["endHandle", 0, 1],
			["arcSize", 0, 1],
			["arcFlow", -1, 1],
			["spring", 0.3, 1],
			["turnRadius", 1, 1000],
		];
		const run = exhaustive<[readonly [string, number, number]]>([bounds], ([key, min, max]) => {
			expect(Number.isFinite(min) && Number.isFinite(max) && min < max).toBe(true);
			expect(parseCursorMotion({ style: "classic", [key]: min })).toEqual({ style: "classic", [key]: min });
			expect(parseCursorMotion({ style: "classic", [key]: max })).toEqual({ style: "classic", [key]: max });
			expect(() => parseCursorMotion({ style: "classic", [key]: min - 0.5 })).toThrow("out of range");
			expect(() => parseCursorMotion({ style: "classic", [key]: max + 0.5 })).toThrow("out of range");
		});
		expect(run.cases).toBe(7);
	});
});

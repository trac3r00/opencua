import { describe, expect, it } from "bun:test";
import { exhaustive, forAll, gen } from "@opencua/test-support";
import type { Gen } from "@opencua/test-support";
import {
	clickSchema,
	compactStepSchema,
	dragSchema,
	elementQueryFromInput,
	elementQuerySchema,
	keySequenceEntries,
	runStepSchema,
	runStepsSchema,
	verifyExpectSchema,
} from "./tool-schemas.js";
import type { ElementQueryInput } from "./tool-schemas.js";

type KeyObject = { readonly key: string; readonly hold_seconds?: number };
type KeyEntry = string | KeyObject;
type Tagged = { readonly mod: boolean; readonly entry: KeyEntry };

const MODS = [
	"cmd",
	"CMD",
	"Command",
	"meta",
	"super",
	"alt",
	"opt",
	"Option",
	"ctrl",
	"control",
	" Shift ",
	"opt+ctrl",
	"cmd+SHIFT",
];
const KEYS = ["a", "Z", "7", "return", "tab", "left", "cmd+x", "é"];

const taggedGen: Gen<Tagged> = (random) => {
	const mod = random.bool();
	const key = random.pick(mod ? MODS : KEYS);
	const form = random.int(0, 2);
	const entry: KeyEntry = form === 0 ? key : form === 1 ? { key } : { key, hold_seconds: random.pick([0, 0.25, 3]) };
	return { mod, entry };
};

function comboOf(entry: KeyEntry): string {
	return typeof entry === "string" ? entry : entry.key;
}

describe("keySequenceEntries", () => {
	it("#given a key list mixing lone modifiers and keys #when keySequenceEntries runs #then modifiers are held for the next key and only trailing ones stay alone (fix bb85910)", () => {
		const run = forAll(
			gen.array(taggedGen, { min: 1, max: 8 }),
			(list) => {
				const out = keySequenceEntries(list.map((item) => item.entry));
				const expected: KeyEntry[] = [];
				let held: string[] = [];
				let nonMods = 0;
				for (const item of list) {
					if (item.mod) {
						held.push(comboOf(item.entry));
						continue;
					}
					nonMods += 1;
					if (held.length === 0) {
						expected.push(item.entry);
					} else {
						const key = `${held.join("+")}+${comboOf(item.entry)}`;
						expected.push(typeof item.entry === "string" ? key : { ...item.entry, key });
					}
					held = [];
				}
				expect(out.length).toBe(nonMods + held.length);
				expect(out).toEqual([...expected, ...held]);
			},
			{ cases: 200 },
		);
		expect(run.cases).toBe(200);
	});
});

describe("run step schemas", () => {
	it("#given a step the strict runStepSchema accepts #when the published compact schemas parse it #then they accept it too (invariant inv-1629)", () => {
		const steps: unknown[] = [
			{ type: "click", element_index: "1" },
			{ type: "click", target: { role: "button" } },
			{ type: "perform_secondary_action", element_index: "2", action: "AXShowMenu" },
			{ type: "set_value", element_index: "3", value: "x" },
			{ type: "select_text", element_index: "4", text: "hi" },
			{ type: "drag", from_x: 0, from_y: 0, to_x: 5, to_y: 5 },
			{ type: "scroll", direction: "down", element_index: "5" },
			{ type: "reveal", target: { label: "Row" } },
			{ type: "wait_for", window_title: "W" },
			{ type: "type_text", text: "hello" },
			{ type: "press_keys", keys: ["cmd", "a"] },
			{ type: "press_keys", keys: "cmd+a" },
			{ type: "invoke_menu", path: ["File", "New"] },
			{ type: "set_window_frame", x: 0, y: 0, width: 100, height: 100 },
			{ type: "clipboard_write", text: "c" },
		];
		const run = exhaustive<[unknown]>([steps], (step) => {
			expect(runStepSchema.safeParse(step).success).toBe(true);
			expect(compactStepSchema.safeParse(step).success).toBe(true);
			expect(runStepsSchema.safeParse({ app: "Finder", observation_token: "t", steps: [step] }).success).toBe(true);
		});
		expect(run.cases).toBe(15);
	});

	it.failing(
		"#given an element step with element_index and target present or absent #when runStepSchema parses it #then it accepts exactly when one of them is given (invariant inv-1630)",
		() => {
			const bases: Record<string, unknown>[] = [
				{ type: "click" },
				{ type: "perform_secondary_action", action: "AXPress" },
				{ type: "set_value", value: "x" },
				{ type: "select_text" },
				{ type: "scroll", direction: "down" },
			];
			const run = exhaustive<[Record<string, unknown>, boolean, boolean]>(
				[bases, [false, true], [false, true]],
				(base, withIndex, withTarget) => {
					const step = {
						...base,
						...(withIndex ? { element_index: "1" } : {}),
						...(withTarget ? { target: { role: "button" } } : {}),
					};
					expect(runStepSchema.safeParse(step).success).toBe(withIndex !== withTarget);
				},
			);
			expect(run.cases).toBe(20);
		},
	);

	it("#given a coordinate value for any click or drag coordinate field #when the schema accepts it #then it is a finite number (invariant inv-1631)", () => {
		const tool = { app: "Finder", observation_token: "t" };
		const dragBase = { from_x: 0, from_y: 0, to_x: 0, to_y: 0 };
		const parsers: ((value: number) => boolean)[] = [
			(v) => clickSchema.safeParse({ ...tool, x: v }).success,
			(v) => clickSchema.safeParse({ ...tool, y: v }).success,
			...["from_x", "from_y", "to_x", "to_y"].flatMap((field) => [
				(v: number) => dragSchema.safeParse({ ...tool, ...dragBase, [field]: v }).success,
				(v: number) => runStepSchema.safeParse({ type: "drag", ...dragBase, [field]: v }).success,
			]),
			(v) => runStepSchema.safeParse({ type: "click", x: v }).success,
			(v) => runStepSchema.safeParse({ type: "click", y: v }).success,
		];
		const values = [0, -1, 1.5, 1e308, -1e308, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.NaN];
		const run = exhaustive<[(value: number) => boolean, number]>([parsers, values], (accepts, value) => {
			if (accepts(value)) {
				expect(Number.isFinite(value)).toBe(true);
			}
		});
		expect(run.cases).toBe(96);
	});
});

describe("element queries", () => {
	it.failing(
		"#given a query accepted by elementQuerySchema or an expect target #when elementQueryFromInput converts it #then some field is non-blank (invariant inv-1634)",
		() => {
			const options: (string | undefined)[] = [undefined, "", " ", "\t", "OK"];
			const run = exhaustive<
				[string | undefined, string | undefined, string | undefined, string | undefined, string | undefined]
			>([options, options, options, options, options], (role, label, labelContains, valueContains, text) => {
				const raw: Record<string, string> = {};
				const pairs: [string, string | undefined][] = [
					["role", role],
					["label", label],
					["label_contains", labelContains],
					["value_contains", valueContains],
					["text", text],
				];
				for (const [key, value] of pairs) {
					if (value !== undefined) raw[key] = value;
				}
				const accepted: ElementQueryInput[] = [];
				const strict = elementQuerySchema.safeParse(raw);
				if (strict.success) accepted.push(strict.data);
				const check = verifyExpectSchema.safeParse({ checks: [{ target: raw }] });
				const target = check.success ? check.data.checks?.[0]?.target : undefined;
				if (target !== undefined) accepted.push(target);
				for (const input of accepted) {
					const query = elementQueryFromInput(input);
					const values: unknown[] = Object.values(query);
					expect(values.length).toBeGreaterThan(0);
					expect(values.every((field) => typeof field === "string" && field.trim().length > 0)).toBe(true);
				}
			});
			expect(run.cases).toBe(3125);
		},
	);
});

import { afterAll, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exhaustive, forAll, gen } from "@opencua/test-support";
import { cursorColor } from "./cursor-colors.js";

const root = mkdtempSync(join(tmpdir(), "cursor-colors-prop-"));
const IDENTITY_CHARS = "abcXYZ019 _-./:,;'\"\\{}[]()<>é한😀";

afterAll(() => {
	rmSync(root, { recursive: true, force: true });
});

function freshDir(): string {
	return mkdtempSync(join(root, "case-"));
}

function readSlots(dir: string): Record<string, number> {
	const path = join(dir, "cursor-colors.json");
	if (!existsSync(path)) return {};
	const book = JSON.parse(readFileSync(path, "utf8")) as { cursors: Record<string, { slot: number }> };
	const slots: Record<string, number> = {};
	for (const [id, entry] of Object.entries(book.cursors)) slots[id] = entry.slot;
	return slots;
}

function lowestFree(slots: readonly number[]): number {
	let slot = 0;
	while (slots.includes(slot)) slot += 1;
	return slot;
}

describe("cursor-colors properties", () => {
	it.failing(
		"#given a stateDir whose cursor-colors.json has any numeric startHue and a live cursor #when cursorColor runs #then it returns six lowercase hex digits (invariant inv-1808)",
		() => {
			const run = forAll(
				gen.record<{ hue: string; slot: number; identity: string }>({
					hue: gen.oneOf<string>(
						gen.pick(["1e999", "-1e999", "-100000", "1e308", "-0.5", "359.999", "0"]),
						gen.map(gen.float(-1e6, 1e6), (value) => String(value)),
					),
					slot: gen.pick([0, 1, -1, 7, 123456, 9007199254740991, -9007199254740991]),
					identity: gen.string({ chars: IDENTITY_CHARS, min: 1, max: 20 }),
				}),
				({ hue, slot, identity }) => {
					const dir = freshDir();
					writeFileSync(
						join(dir, "cursor-colors.json"),
						`{"startHue":${hue},"cursors":{"seeded":{"slot":${slot},"pids":[${process.pid}]}}}`,
					);
					expect(cursorColor(identity, dir)).toMatch(/^[0-9a-f]{6}$/);
				},
				{ cases: 100 },
			);
			expect(run.cases).toBe(100);
		},
	);

	it("#given live cursors holding some slots in one stateDir #when new distinct identities call cursorColor in turn #then each gets the lowest free slot and all slots are distinct (invariant inv-1810)", () => {
		const run = forAll(
			gen.record<{ taken: number[]; count: number }>({
				taken: gen.array(gen.int(0, 8), { max: 6 }),
				count: gen.int(1, 8),
			}),
			({ taken, count }) => {
				const dir = freshDir();
				if (taken.length > 0) {
					const cursors: Record<string, { slot: number; pids: number[] }> = {};
					taken.forEach((slot, index) => {
						cursors[`seed-${index}`] = { slot, pids: [process.pid] };
					});
					writeFileSync(join(dir, "cursor-colors.json"), JSON.stringify({ startHue: 10, cursors }));
				}
				const created: number[] = [];
				for (let index = 0; index < count; index += 1) {
					const before = readSlots(dir);
					cursorColor(`agent ${index}`, dir);
					const after = readSlots(dir);
					const added = Object.keys(after).filter((id) => !(id in before));
					expect(added.length).toBe(1);
					const id = added[0] ?? "";
					expect(after[id]).toBe(lowestFree(Object.values(before)));
					created.push(after[id] ?? -1);
				}
				expect(new Set(created).size).toBe(count);
			},
			{ cases: 60 },
		);
		expect(run.cases).toBe(60);
	});

	it("#given a stateDir that is unusable or holds a corrupt color book #when cursorColor runs with a valid identity #then it never throws (invariant inv-1812)", () => {
		const contents = [
			"",
			"null",
			"[]",
			"{",
			"\u0000\u00ff garbage",
			'{"startHue":"x","cursors":[]}',
			'{"startHue":5,"cursors":{"a":null,"b":{"slot":-3,"pids":"x"},"c":{"slot":1.5,"pids":[]}}}',
			`{"startHue":1e999,"cursors":{"a":{"slot":2,"pids":[${process.pid}]}}}`,
			'{"startHue":5,"cursors":{"__proto__":{"slot":0,"pids":[1.5]}}}',
		];
		const kinds = ["underFile", "jsonDir", "content"] as const;
		const run = exhaustive<[(typeof kinds)[number], string]>([kinds, contents], (kind, content) => {
			const dir = freshDir();
			let stateDir = dir;
			if (kind === "underFile") {
				const file = join(dir, "plain");
				writeFileSync(file, "x");
				stateDir = join(file, "state");
			} else if (kind === "jsonDir") {
				mkdirSync(join(dir, "cursor-colors.json"));
			} else {
				writeFileSync(join(dir, "cursor-colors.json"), content);
			}
			expect(() => cursorColor("agent", stateDir)).not.toThrow();
		});
		expect(run.cases).toBe(27);
	});
});

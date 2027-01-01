import { describe, expect, it } from "bun:test";
import { KNOWN_MAX_BYTES, buildKnown } from "./known.js";
import {
	type AppKnowledgeRecord,
	type KnownControl,
	type RouteStep,
	TEXT_SLOT,
	controlKey,
	emptyRecord,
} from "./types.js";

const NOTHING_SHOWN = { present: new Set<string>(), kinds: new Set<string>(), complete: false };

function control(label: string, extra: Partial<KnownControl> = {}): KnownControl {
	return {
		role: "AXButton",
		label,
		in: "sheet:Export",
		path: "Group",
		at: [0.5, 0.5],
		actions: ["AXPress"],
		seen: 1,
		lastSeen: 1,
		uses: 0,
		misses: 0,
		effects: {},
		...extra,
	};
}

function record(controls: readonly KnownControl[]): AppKnowledgeRecord {
	const made = emptyRecord({ bundleId: "com.example.notes", app: "Notes", version: "1.0" }, 1);
	for (const entry of controls) {
		made.controls[controlKey(entry)] = entry;
	}
	return made;
}

function bytes(value: unknown): number {
	return Buffer.byteLength(JSON.stringify(value));
}

describe("buildKnown #given more knowledge than the cap holds #when built #then the most useful part fits within the cap", () => {
	const letters = "abcdefghijklmnopqrstuvwxyz";
	const many = [...letters].map((letter, index) =>
		control(`Include ${letter} layer in the export`, {
			uses: letters.length - index,
			effects: { "opens:sheet:Layer Options": 1 },
		}),
	);

	it("stays within the default cap and puts the most used control first", () => {
		const known = buildKnown(record(many), NOTHING_SHOWN);

		expect(bytes(known)).toBeLessThanOrEqual(KNOWN_MAX_BYTES);
		expect(known?.controls?.[0]?.control).toBe("Include a layer in the export");
		expect(known?.controls?.length).toBeLessThan(many.length);
	});

	it("honours a smaller cap, and drops the section when not one entry fits", () => {
		const small = buildKnown(record(many), NOTHING_SHOWN, 420);

		expect(bytes(small)).toBeLessThanOrEqual(420);
		expect(small?.controls?.length).toBeGreaterThanOrEqual(1);
		expect(buildKnown(record(many), NOTHING_SHOWN, 80)).toBeUndefined();
	});

	it("leaves out an entry that does not fit and still takes a smaller one after it", () => {
		const made = record([control("Go", { uses: 1 })]);
		made.routes.push({
			id: "long",
			steps: Array.from({ length: 12 }, (): RouteStep => ({ type: "click", control: "Go" })),
			ends: "verified",
			ok: 9,
			fail: 0,
			streak: 0,
			lastUsed: 1,
		});

		const known = buildKnown(made, NOTHING_SHOWN, 420);

		expect(known?.routes).toBeUndefined();
		expect(known?.controls?.map((entry) => entry.control)).toEqual(["Go"]);
	});
});

describe("buildKnown #given routes of mixed standing #when built #then the proven ones are offered, best first", () => {
	it("scans active controls once per reply, preserving role-qualified routes as visibility changes", () => {
		const button = control("Save", { uses: 10 });
		const field = control("SAVE", { role: "AXTextField", in: "document" });
		const made = record([button, field, control("Other", { seen: 0 })]);
		let scans = 0;
		made.controls = new Proxy(made.controls, {
			ownKeys(target) {
				scans++;
				return Reflect.ownKeys(target);
			},
		});
		const steps: RouteStep[] = [
			{ type: "click", control: " save |button" },
			{ type: "click", control: "SAVE|textfield" },
		];
		made.routes.push({ id: "both", steps, ends: "verified", ok: 3, fail: 0, streak: 0, lastUsed: 1 });
		const first = buildKnown(made, NOTHING_SHOWN);
		expect(first?.routes).toEqual([{ steps, ok: 3 }]);
		expect(first?.controls?.map((entry) => entry.control)).toEqual(["Save|button", "SAVE|textfield"]);
		expect(scans).toBe(1);
		field.seen = 0;
		const next = buildKnown(made, NOTHING_SHOWN);
		expect(next?.routes).toBeUndefined();
		expect(next?.controls?.map((entry) => entry.control)).toEqual(["Save"]);
	});

	it("orders by successes less failures, and offers no route whose control is not known any more", () => {
		const made = record([control("Export", { uses: 3 })]);
		const steps = (name: string): RouteStep[] => [
			{ type: "set_value", control: name, value: TEXT_SLOT },
			{ type: "press_keys", keys: ["return"] },
		];
		made.controls[controlKey(control("Name"))] = control("Name");
		made.routes.push(
			{ id: "shaky", steps: steps("Name"), ends: "verified", ok: 3, fail: 2, streak: 0, lastUsed: 5 },
			{
				id: "solid",
				steps: [...steps("Name"), { type: "click", control: "Export" }],
				ends: "closes:dialog",
				ok: 2,
				fail: 0,
				streak: 0,
				lastUsed: 1,
			},
			{ id: "orphan", steps: steps("Gone"), ends: "verified", ok: 9, fail: 0, streak: 0, lastUsed: 9 },
		);

		const known = buildKnown(made, NOTHING_SHOWN);

		expect(known?.routes?.map((route) => [route.ok, route.ends])).toEqual([
			[2, "closes dialog"],
			[3, undefined],
		]);
	});
});

describe("buildKnown #given what the read shows #when built #then only what the tree does not already say is told", () => {
	it("tells a shown control's effect, omits a shown control that only changed something, and one its window lost", () => {
		const shown = control("Share", { in: "document", uses: 2, effects: { "opens:sheet": 2 } });
		const plain = control("Print", { in: "document", uses: 3, effects: { changes: 3 } });
		const lost = control("Legacy", { in: "document", uses: 4, effects: { changes: 4 } });
		const live = {
			present: new Set([controlKey(shown), controlKey(plain)]),
			kinds: new Set(["document"]),
			complete: true,
		};

		const known = buildKnown(record([shown, plain, lost]), live);

		expect(known?.controls).toEqual([{ control: "Share", does: "opens sheet" }]);
	});

	it("keeps a control its shown window lacks when that window was not read whole", () => {
		const lost = control("Legacy", { in: "document", uses: 4, effects: { changes: 4 } });

		const known = buildKnown(record([lost]), { present: new Set(), kinds: new Set(["document"]), complete: false });

		expect(known?.controls?.map((entry) => entry.control)).toEqual(["Legacy"]);
	});
});

import { describe, expect, it } from "bun:test";
import { forAllAsync, gen, vi } from "@opencua/test-support";
import type { AXTreeElement } from "../accessibility/types.js";
import { createNativeMenuExtrasSource } from "./macos-menu-extras.js";

const PID = 637;
const KEY = "1:controlcenter";

function element(
	id: number,
	role: string,
	label: string | null,
	value: string | null,
	actions: string[],
): AXTreeElement {
	return {
		id,
		role,
		label,
		value,
		frame: { x: id, y: 0, width: 24, height: 24 },
		actions,
		children: [],
	};
}

const baseElements = (): AXTreeElement[] => [
	element(2, "AXMenuBarItem", "Wi-Fi", null, ["AXPress"]),
	element(3, "AXStatusBarItem", "Battery", "80%", ["AXPress"]),
	element(4, "AXMenuBarItem", "Clock", null, ["AXPress"]),
];

async function settles(promise: Promise<void>): Promise<boolean> {
	try {
		await promise;
		return true;
	} catch {
		return false;
	}
}

type ElementSpec = {
	readonly id: number;
	readonly role: string;
	readonly label: string | null;
	readonly value: string | null;
	readonly press: boolean;
};

const roles = ["AXMenuBarItem", "AXStatusBarItem", "AXStaticText"] as const;
const texts = [null, "", "Wi-Fi", "é한😀", " "] as const;

const specGen = gen.record<ElementSpec>({
	id: gen.int(0, 4),
	role: gen.pick<string>(roles),
	label: gen.pick<string | null>(texts),
	value: gen.pick<string | null>(texts),
	press: gen.bool(0.8),
});

const toElement = (spec: ElementSpec): AXTreeElement =>
	element(spec.id, spec.role, spec.label, spec.value, spec.press ? ["AXPress"] : ["AXShowMenu"]);

const modes = ["fresh", "extra", "same", "role", "label", "value", "press"] as const;

describe("#given menu extras source #when acting #then checks hold", () => {
	it("#given an observed snapshot with constant key #when act is repeated #then every act presses again (invariant inv-887)", async () => {
		const run = await forAllAsync(
			gen.tuple(gen.pick([2, 3, 4]), gen.int(1, 5)),
			async ([id, times]) => {
				const perform = vi.fn();
				const source = createNativeMenuExtrasSource({
					findControlCenter: () => PID,
					extract: () => ({ elements: baseElements(), truncated: false }),
					observationKey: () => KEY,
					enabled: () => true,
					perform,
				});
				const snapshot = await source.read();
				for (let i = 0; i < times; i += 1) await source.act(snapshot, id);
				expect(perform).toHaveBeenCalledTimes(times);
			},
			{ cases: 60 },
		);
		expect(run.cases).toBe(60);
	});

	it("#given a successful read #when a later read fails #then the first snapshot stays actionable (invariant inv-888)", async () => {
		const run = await forAllAsync(
			gen.tuple(gen.pick(["pid", "key"] as const), gen.pick([2, 3, 4])),
			async ([failure, id]) => {
				let pid: number | undefined = PID;
				let key: string | undefined = KEY;
				const perform = vi.fn();
				const source = createNativeMenuExtrasSource({
					findControlCenter: () => pid,
					extract: () => ({ elements: baseElements(), truncated: false }),
					observationKey: () => key,
					enabled: () => true,
					perform,
				});
				const first = await source.read();
				if (failure === "pid") pid = undefined;
				else key = undefined;
				expect(await settles(source.read().then(() => undefined))).toBe(false);
				pid = PID;
				key = KEY;
				await source.act(first, id);
				expect(perform).toHaveBeenCalledTimes(1);
			},
			{ cases: 40 },
		);
		expect(run.cases).toBe(40);
	});

	it("#given generated observed and live trees #when act runs #then it presses only on a unique unchanged pressable match (invariant inv-890)", async () => {
		const run = await forAllAsync(
			gen.tuple(gen.array(specGen, { max: 6 }), gen.array(specGen, { max: 6 }), gen.int(0, 4), gen.pick(modes)),
			async ([observedSpecs, liveSpecs, id, mode]) => {
				const target = element(id, "AXMenuBarItem", "Wi-Fi", "80%", ["AXPress"]);
				const observedTree =
					mode === "fresh"
						? observedSpecs.map(toElement)
						: [target, ...observedSpecs.filter((s) => s.id !== id).map(toElement)];
				const edit = (e: AXTreeElement): AXTreeElement => {
					if (e.id !== id) return e;
					if (mode === "role") return { ...e, role: "AXStatusBarItem" };
					if (mode === "label") return { ...e, label: "Clock" };
					if (mode === "value") return { ...e, value: "" };
					if (mode === "press") return { ...e, actions: ["AXShowMenu"] };
					return e;
				};
				const liveTree =
					mode === "fresh"
						? liveSpecs.map(toElement)
						: mode === "extra"
							? observedTree.concat(liveSpecs.slice(0, 1).map(toElement))
							: observedTree.map(edit);
				const perform = vi.fn();
				let call = 0;
				const source = createNativeMenuExtrasSource({
					findControlCenter: () => PID,
					extract: () => {
						call += 1;
						return { elements: call === 1 ? observedTree : liveTree, truncated: false };
					},
					observationKey: () => KEY,
					enabled: () => true,
					perform,
				});
				const snapshot = await source.read();
				const obs = snapshot.items.filter((e) => e.id === id);
				const cur = liveTree.filter((e) => e.id === id);
				const o = obs[0];
				const c = cur[0];
				const expected =
					obs.length === 1 &&
					cur.length === 1 &&
					o !== undefined &&
					c !== undefined &&
					(o.role === "AXMenuBarItem" || o.role === "AXStatusBarItem") &&
					o.actions.includes("AXPress") &&
					c.role === o.role &&
					c.label === o.label &&
					c.value === o.value &&
					c.actions.includes("AXPress");
				const ok = await settles(source.act(snapshot, id));
				expect(ok).toBe(expected);
				expect(perform).toHaveBeenCalledTimes(expected ? 1 : 0);
			},
			{ cases: 300 },
		);
		expect(run.cases).toBe(300);
	});

	it("#given an enabled state of true false null or throwing #when act runs #then only explicit false or a throw blocks the press (invariant inv-892)", async () => {
		const run = await forAllAsync(
			gen.tuple(gen.pick(["true", "false", "null", "throw"] as const), gen.pick([2, 3, 4])),
			async ([state, id]) => {
				const perform = vi.fn();
				const source = createNativeMenuExtrasSource({
					findControlCenter: () => PID,
					extract: () => ({ elements: baseElements(), truncated: false }),
					observationKey: () => KEY,
					enabled: () => {
						if (state === "throw") throw new Error("refetch failed");
						return state === "true" ? true : state === "false" ? false : null;
					},
					perform,
				});
				const snapshot = await source.read();
				const expected = state === "true" || state === "null";
				expect(await settles(source.act(snapshot, id))).toBe(expected);
				expect(perform).toHaveBeenCalledTimes(expected ? 1 : 0);
			},
			{ cases: 60 },
		);
		expect(run.cases).toBe(60);
	});

	it("#given a per call observation key sequence #when act runs #then it presses only if both key reads in act equal the snapshot key (invariant inv-893)", async () => {
		const keyGen = gen.pick<string | undefined>([KEY, KEY, "2:controlcenter", undefined, ""]);
		const run = await forAllAsync(
			gen.tuple(keyGen, keyGen, keyGen),
			async (keys) => {
				const perform = vi.fn();
				let call = -1;
				const source = createNativeMenuExtrasSource({
					findControlCenter: () => PID,
					extract: () => ({ elements: baseElements(), truncated: false }),
					observationKey: () => {
						call += 1;
						return call === 0 ? KEY : keys[call - 1];
					},
					enabled: () => true,
					perform,
				});
				const snapshot = await source.read();
				const expected = keys[0] === KEY && keys[1] === KEY;
				expect(await settles(source.act(snapshot, 2))).toBe(expected);
				expect(perform).toHaveBeenCalledTimes(expected ? 1 : 0);
			},
			{ cases: 150 },
		);
		expect(run.cases).toBe(150);
	});
});

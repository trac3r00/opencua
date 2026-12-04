import { describe, expect, it } from "bun:test";
import { forAll, forAllAsync, gen } from "@opencua/test-support";
import type { Gen } from "@opencua/test-support";

import type { ListedWindow } from "./macos-ffi/window-list.js";
import {
	observedWindowForPid,
	openWindowsForTargeting,
	setOpenWindowsSourceForTesting,
	targetableWindows,
	withoutMenuBarStrips,
} from "./macos-open-windows.js";
import type { MacOSWindowInfo } from "./macos-window-target.js";

function makeListed(
	id: number,
	ownerPid: number,
	layer: number,
	ownerName: string,
	title: string,
	bounds: { x: number; y: number; width: number; height: number },
	onScreen: boolean | undefined,
): ListedWindow {
	const base = { id, ownerPid, layer, ownerName, title, bounds };
	return onScreen === undefined ? base : { ...base, onScreen };
}

const layerGen: Gen<number> = gen.oneOf(
	gen.pick([0, 25, 500]),
	gen.map(gen.int(-1000, 1000), (value) => (value === 21 || value === -1 ? 0 : value)),
);

const listedGen: Gen<ListedWindow> = (random, size) =>
	makeListed(
		random.int(-5, 1_000_000),
		random.int(0, 99999),
		layerGen(random, size),
		gen.string({ max: 8 })(random, size),
		gen.string({ max: 8 })(random, size),
		{
			x: gen.float(-5000, 5000)(random, size),
			y: gen.float(-5000, 5000)(random, size),
			width: gen.float(0, 5000)(random, size),
			height: gen.float(0, 5000)(random, size),
		},
		random.pick([true, false, undefined]),
	);

function infoGen(random: Parameters<Gen<number>>[0]): MacOSWindowInfo {
	return {
		id: random.int(1, 4),
		bounds: { x: 0, y: 0, width: 10, height: 10 },
		owner: { processId: random.int(1, 3), name: "a" },
	};
}

const infoListGen: Gen<MacOSWindowInfo[]> = gen.array((random) => infoGen(random), { max: 6 });

describe("macos-open-windows properties", () => {
	it("#given any native listing and any binary behaviour #when windows are opened for targeting #then native wins and the binary is untouched, and only layer-0 entries are targetable (fix 780431b)", async () => {
		const caseGen = gen.tuple<[ListedWindow[], MacOSWindowInfo[] | undefined, MacOSWindowInfo[], string]>(
			gen.array(listedGen),
			gen.oneOf<MacOSWindowInfo[] | undefined>(gen.constant(undefined), infoListGen, gen.constant([])),
			infoListGen,
			gen.pick(["resolve", "reject", "hang"]),
		);
		const run = await forAllAsync(
			caseGen,
			async ([listed, native, binary, kind]) => {
				let calls = 0;
				const effectiveKind = native === undefined ? "resolve" : kind;
				const listBinary = (): Promise<readonly MacOSWindowInfo[]> => {
					calls += 1;
					if (effectiveKind === "reject") return Promise.reject(new Error("Command failed"));
					if (effectiveKind === "hang") return new Promise<readonly MacOSWindowInfo[]>(() => {});
					return Promise.resolve(binary);
				};
				const result = await openWindowsForTargeting({ listNative: () => native, listBinary });
				if (native !== undefined) {
					expect(result === native).toBe(true);
					expect(calls).toBe(0);
				} else {
					expect(result === binary).toBe(true);
				}
				const mapped = targetableWindows(listed, () => undefined);
				const expected = listed.filter((entry) => entry.layer === 0);
				expect(mapped.length).toBe(expected.length);
				expected.forEach((entry, index) => {
					const out = mapped[index];
					expect(out?.id).toBe(entry.id);
					expect(out?.bounds).toEqual(entry.bounds);
					expect(out?.owner).toEqual({ processId: entry.ownerPid, name: entry.ownerName });
					expect(out?.title).toBe(entry.title);
				});
			},
			{ cases: 200 },
		);
		expect(run.cases).toBe(200);
	});

	it("#given a sequence of override settings #when observedWindowForPid is asked #then it answers from the all-Spaces slot else the on-screen slot matching id and pid (invariant inv-913)", () => {
		const stepGen = gen.tuple<[MacOSWindowInfo[] | undefined, MacOSWindowInfo[] | undefined]>(
			gen.oneOf<MacOSWindowInfo[] | undefined>(gen.constant(undefined), infoListGen),
			gen.oneOf<MacOSWindowInfo[] | undefined>(gen.constant(undefined), infoListGen),
		);
		const caseGen = gen.tuple<
			[[MacOSWindowInfo[] | undefined, MacOSWindowInfo[] | undefined][], MacOSWindowInfo[], number, number]
		>(gen.array(stepGen, { max: 5 }), infoListGen, gen.int(1, 3), gen.int(1, 4));
		try {
			const run = forAll(
				caseGen,
				([steps, finalOnScreen, pid, id]) => {
					for (const [onScreen, allSpaces] of steps) {
						setOpenWindowsSourceForTesting(
							onScreen === undefined ? undefined : () => onScreen,
							allSpaces === undefined ? undefined : () => allSpaces,
						);
					}
					const last = steps[steps.length - 1];
					const lastAll = last?.[1];
					if (lastAll === undefined) {
						setOpenWindowsSourceForTesting(() => finalOnScreen);
					} else {
						setOpenWindowsSourceForTesting(
							() => finalOnScreen,
							() => lastAll,
						);
					}
					const effective = lastAll ?? finalOnScreen;
					let expected: MacOSWindowInfo | undefined;
					for (const entry of effective) {
						if (entry.id === id && entry.owner?.processId === pid) {
							expected = entry;
							break;
						}
					}
					expect(observedWindowForPid(pid, id) === expected).toBe(true);
				},
				{ cases: 200 },
			);
			expect(run.cases).toBe(200);
		} finally {
			setOpenWindowsSourceForTesting(undefined);
		}
	});

	it("#given listings and displays #when withoutMenuBarStrips filters #then it keeps an idempotent ordered subsequence and never removes protected windows (invariant inv-915)", () => {
		const coord = gen.pick([0, 1, -1, 1440, 0.5]);
		const windowGen: Gen<ListedWindow> = (random, size) =>
			makeListed(
				random.int(1, 50),
				1,
				0,
				"App",
				random.pick(["", "x"]),
				{
					x: coord(random, size),
					y: coord(random, size),
					width: coord(random, size),
					height: random.pick([0, 10, 44, 45, 100, Number.NaN]),
				},
				random.pick([true, false, undefined]),
			);
		const displayGen = gen.record<{ x: number; y: number; width: number }>({ x: coord, y: coord, width: coord });
		const caseGen = gen.tuple<[ListedWindow[], { x: number; y: number; width: number }[]]>(
			gen.array(windowGen),
			gen.array(displayGen, { max: 3 }),
		);
		const run = forAll(
			caseGen,
			([listed, displays]) => {
				const out = withoutMenuBarStrips(listed, displays);
				let cursor = 0;
				const kept = new Set<ListedWindow>();
				for (const entry of out) {
					while (cursor < listed.length && listed[cursor] !== entry) cursor += 1;
					expect(cursor < listed.length).toBe(true);
					kept.add(entry);
					cursor += 1;
				}
				const again = withoutMenuBarStrips(out, displays);
				expect(again.length).toBe(out.length);
				again.forEach((entry, index) => expect(entry === out[index]).toBe(true));
				expect(withoutMenuBarStrips(listed, []).length).toBe(listed.length);
				for (const entry of listed) {
					if (kept.has(entry)) continue;
					expect(entry.onScreen).toBe(false);
					expect(entry.title).toBe("");
					expect(entry.bounds.height > 44).toBe(false);
				}
			},
			{ cases: 200 },
		);
		expect(run.cases).toBe(200);
	});
});

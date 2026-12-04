import { describe, expect, it } from "bun:test";
import { forAll, gen } from "@opencua/test-support";

import { maskedCaptureWindows } from "./capture-mask.js";
import type { ManagedDisplaySpaces } from "./macos-ffi/sls-spaces.js";
import {
	type TopLevelWindow,
	isPrivateBrowserTitle,
	markMaskedWindows,
	markPrivateWindows,
	placeOnSpaces,
} from "./macos-top-level-windows.js";

const BOUNDS = { x: 0, y: 0, width: 400, height: 300 };
const PIDS = [1, 2, 3, 4];
const TITLES = ["", "Page", "Page - Brave (Private)", "Docs (Incognito)", "Edge InPrivate", "Notes", "Private notes"];
const BUNDLES: readonly (string | undefined)[] = [
	"com.1password.1password",
	"com.agilebits.onepassword7",
	"com.bitwarden.desktop",
	"com.apple.SecurityAgent",
	"com.apple.Safari",
	undefined,
];

function makeWindow(id: number, ownerPid: number, title: string): TopLevelWindow {
	return { id, ownerPid, ownerName: `app ${ownerPid}`, title, bounds: BOUNDS };
}

const windowGen = gen.map(gen.tuple(gen.int(1, 12), gen.pick(PIDS), gen.pick(TITLES)), ([id, pid, title]) =>
	makeWindow(id, pid, title),
);

describe("macos-top-level-windows properties", () => {
	it("#given windows copied by markPrivateWindows #when markMaskedWindows runs #then exactly the windows maskedCaptureWindows returns by identity are masked (invariant inv-944)", () => {
		const run = forAll(
			gen.tuple(gen.array(windowGen, { min: 1, max: 10 }), gen.array(gen.pick(BUNDLES), { min: 5, max: 5 })),
			([windows, bundles]) => {
				const bundleIdOf = (pid: number): string | undefined => bundles[pid];
				const copies = markPrivateWindows(windows, [1, 2], () => new Map());
				const out = markMaskedWindows(copies, bundleIdOf);
				const masked = new Set(maskedCaptureWindows(copies, bundleIdOf));
				expect(out.length).toBe(copies.length);
				copies.forEach((input, index) => {
					expect(out[index]?.masked === true).toBe(masked.has(input));
				});
			},
		);
		expect(run.cases).toBe(200);
	});

	it("#given arbitrary strings and embedded markers #when isPrivateBrowserTitle runs #then it never throws and is true iff the trimmed lowercased title ends with a marker (invariant inv-946)", () => {
		const markers = ["(private)", "(incognito)", "inprivate", "private browsing"];
		const recase = (text: string, flips: readonly boolean[]): string =>
			Array.from(text)
				.map((char, index) => (flips[index % Math.max(1, flips.length)] === true ? char.toUpperCase() : char))
				.join("");
		const space = gen.pick(["", " ", "  \t", "\n", " \u00a0"]);
		const run = forAll(
			gen.oneOf(
				gen.string({ max: 200 }),
				gen.map(
					gen.tuple(
						space,
						gen.string({ chars: "ab é한😀-", max: 8 }),
						gen.pick(markers),
						gen.array(gen.bool(), { min: 1, max: 6 }),
						gen.pick(["start", "middle", "end"]),
						gen.string({ chars: "ab é한😀-", max: 8 }),
						space,
					),
					([lead, before, marker, flips, where, after, trail]) => {
						const m = recase(marker, flips);
						const core =
							where === "start"
								? `${m} x${after}`
								: where === "middle"
									? `${before}${m} x${after}`
									: `${before}${m}`;
						return `${lead}${core}${trail}`;
					},
				),
			),
			(title) => {
				const trimmed = title.trim().toLowerCase();
				const expected = markers.some((marker) => trimmed.endsWith(marker));
				expect(isPrivateBrowserTitle(title)).toBe(expected);
			},
		);
		expect(run.cases).toBe(200);
	});

	it("#given windows, displays and space lists #when placeOnSpaces runs #then space is present iff the list is non-empty with matching spaceIds, current and display (invariant inv-948)", () => {
		const displayGen = gen.map(
			gen.tuple(gen.pick(["A", "B", "C"]), gen.int(1, 8), gen.array(gen.int(1, 8), { min: 1, max: 4 })),
			([name, current, ids]): ManagedDisplaySpaces => ({
				displayIdentifier: name,
				currentSpaceId: current,
				spaces: ids.map((id) => ({ id, type: 0 })),
			}),
		);
		const run = forAll(
			gen.tuple(
				gen.array(windowGen, { max: 10 }),
				gen.array(displayGen, { max: 3 }),
				gen.array(gen.tuple(gen.int(1, 12), gen.array(gen.int(1, 10), { max: 3 })), { max: 12 }),
			),
			([windows, displays, entries]) => {
				const spacesByWindow = new Map<number, readonly number[]>(entries);
				const out = placeOnSpaces(windows, spacesByWindow, displays);
				windows.forEach((input, index) => {
					const result = out[index];
					const ids = spacesByWindow.get(input.id);
					if (ids === undefined || ids.length === 0) {
						expect(result?.space).toBeUndefined();
						return;
					}
					const space = result?.space;
					expect(space?.spaceIds).toBe(ids);
					expect(space?.current).toBe(ids.some((id) => displays.some((d) => d.currentSpaceId === id)));
					const firstKnown = ids.find((id) => displays.some((d) => d.spaces.some((s) => s.id === id)));
					if (firstKnown === undefined) {
						expect(space?.display).toBeUndefined();
					} else {
						const owners = displays
							.filter((d) => d.spaces.some((s) => s.id === firstKnown))
							.map((d) => d.displayIdentifier);
						expect(owners).toContain(space?.display ?? "<none>");
					}
				});
			},
		);
		expect(run.cases).toBe(200);
	});
});

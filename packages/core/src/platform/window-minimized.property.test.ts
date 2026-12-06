import { afterEach, describe, expect, it, mock } from "bun:test";
import { exhaustive, forAll, gen } from "@opencua/test-support";
import type { WindowPlacement } from "./window-minimized.js";

const log: string[] = [];

mock.module("./macos-ffi/accessibility.js", () => ({
	windowMinimizedForPid: (): boolean | undefined => {
		log.push("real-min");
		return undefined;
	},
}));
mock.module("./macos-ffi/sls-spaces.js", () => ({
	spacesForWindows: (): Map<number, number[]> => {
		log.push("real-placement");
		return new Map<number, number[]>();
	},
	managedDisplaySpaces: (): { currentSpaceId: number }[] => [],
}));

const mod = await import("./window-minimized.js");

afterEach(() => mod.setWindowPlacementSourcesForTesting());

type Min = boolean | undefined;
type Place = WindowPlacement | undefined;

const MINS: readonly Min[] = [true, false, undefined];
const PLACES: readonly Place[] = [
	undefined,
	{ spaceIds: [1], onShownSpace: true },
	{ spaceIds: [2], onShownSpace: false },
];

function install(min: Min, place: Place): { min: number; place: number } {
	const counts = { min: 0, place: 0 };
	mod.setWindowPlacementSourcesForTesting({
		minimized: () => {
			counts.min += 1;
			return min;
		},
		placement: () => {
			counts.place += 1;
			return place;
		},
	});
	return counts;
}

describe("window-minimized properties", () => {
	it("#given a sequence of source installs #when the sources are consulted #then only the last call's sources are active and omitted ones revert to defaults (invariant inv-1107)", () => {
		const run = forAll(gen.array(gen.int(0, 4), { min: 1, max: 4 }), (steps) => {
			log.length = 0;
			let minLabel = "real-min";
			let placeLabel = "real-placement";
			steps.forEach((kind, index) => {
				const placement = (): WindowPlacement | undefined => {
					log.push(`p${index}`);
					return undefined;
				};
				const minimized = (): boolean | undefined => {
					log.push(`m${index}`);
					return undefined;
				};
				if (kind === 0) mod.setWindowPlacementSourcesForTesting();
				else if (kind === 1) mod.setWindowPlacementSourcesForTesting({});
				else if (kind === 2) mod.setWindowPlacementSourcesForTesting({ placement });
				else if (kind === 3) mod.setWindowPlacementSourcesForTesting({ minimized });
				else mod.setWindowPlacementSourcesForTesting({ placement, minimized });
				minLabel = kind === 3 || kind === 4 ? `m${index}` : "real-min";
				placeLabel = kind === 2 || kind === 4 ? `p${index}` : "real-placement";
			});
			mod.windowMinimizedState(1, 2);
			expect(log).toEqual([minLabel, placeLabel]);
		});
		expect(run.cases).toBe(200);
	});

	it("#given injected minimized and placement answers #when windowMinimizedState runs #then accessibility wins and the fallback only yields false or undefined (invariant inv-1102)", () => {
		const run = exhaustive<[Min, Place]>([MINS, PLACES], (min, place) => {
			const counts = install(min, place);
			const result = mod.windowMinimizedState(1, 2);
			if (min !== undefined) {
				expect(result).toBe(min);
				expect(counts.place).toBe(0);
			} else {
				expect(result).toBe(place !== undefined && place.onShownSpace === false ? false : undefined);
				expect(result).not.toBe(true);
			}
		});
		expect(run.cases).toBe(9);
	});

	it("#given injected answers #when offscreenWindowState runs #then minimized and onHiddenSpace exclude each other and minimized implies accessible (invariant inv-1103)", () => {
		const run = exhaustive<[Min, Place]>([MINS, PLACES], (min, place) => {
			install(min, place);
			const state = mod.offscreenWindowState(1, 2);
			expect(state.minimized && state.onHiddenSpace).toBe(false);
			if (state.minimized) expect(state.accessible).toBe(true);
			expect(state.accessible).toBe(min !== undefined);
		});
		expect(run.cases).toBe(9);
	});

	it("#given counting sources #when offscreenWindowState runs #then minimized is asked once and placement at most once and never when minimized (invariant inv-1104)", () => {
		const run = exhaustive<[Min, Place]>([MINS, PLACES], (min, place) => {
			const counts = install(min, place);
			mod.offscreenWindowState(1, 2);
			expect(counts.min).toBe(1);
			expect(counts.place).toBeLessThanOrEqual(1);
			if (min === true) expect(counts.place).toBe(0);
		});
		expect(run.cases).toBe(9);
	});

	it("#given deterministic sources #when both state functions run #then they agree (invariant inv-1105)", () => {
		const run = exhaustive<[Min, Place]>([MINS, PLACES], (min, place) => {
			install(min, place);
			const state = mod.offscreenWindowState(1, 2);
			const answer = mod.windowMinimizedState(1, 2);
			if (!state.accessible && state.onHiddenSpace) expect(answer).toBe(false);
			expect(state.minimized).toBe(answer === true);
		});
		expect(run.cases).toBe(9);
	});

	it("#given an injected placement #when windowOnHiddenSpace runs #then it is undefined iff placement is and otherwise negates onShownSpace (invariant inv-1106)", () => {
		const run = exhaustive<[Place]>([PLACES], (place) => {
			install(undefined, place);
			const hidden = mod.windowOnHiddenSpace(2);
			if (place === undefined) expect(hidden).toBeUndefined();
			else expect(hidden).toBe(!place.onShownSpace);
		});
		expect(run.cases).toBe(3);
	});
});

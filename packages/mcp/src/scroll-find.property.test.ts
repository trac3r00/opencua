import { describe, expect, it } from "bun:test";
import type { AXTreeElement, ElementQuery, GuardedComputerInterface, InputObservation } from "@opencua/core";
import { forAllAsync, gen } from "@opencua/test-support";
import { findByScrolling } from "./scroll-find.js";
import type { ScrollFindChain, ScrollFindContext, StepFind } from "./scroll-find.js";

function el(
	id: number,
	role: string,
	label: string,
	frame: { x: number; y: number; width: number; height: number },
	children: number[],
): AXTreeElement {
	return { id, role, label, value: null, frame, children } as unknown as AXTreeElement;
}

function observation(width: number, height: number): InputObservation {
	return {
		windowId: 1,
		windowBounds: { x: 0, y: 0, width: 800, height: 600 },
		screenshotViewport: { bounds: { x: 0, y: 0, width: 800, height: 600 }, width, height },
	} as unknown as InputObservation;
}

interface Harness {
	readonly ctx: ScrollFindContext;
	readonly chain: ScrollFindChain;
	readonly ids: number[];
}

function harness(options: {
	readonly stateThrows: string | undefined;
	readonly width: number;
	readonly height: number;
}): Harness {
	const ids: number[] = [];
	let reads = 0;
	const computer = {
		getAppState: async () => {
			if (options.stateThrows !== undefined) {
				throw new Error(options.stateThrows);
			}
			reads += 1;
			return {
				elements: [
					el(0, "AXScrollArea", "", { x: 0, y: 0, width: 400, height: 300 }, [1]),
					el(1, "AXStaticText", `row ${reads}`, { x: 10, y: 10, width: 100, height: 20 }, []),
				],
			};
		},
		performAction: async (_pid: number, id: number) => {
			ids.push(id);
			if (ids.length > 40) {
				throw new Error("stop");
			}
		},
	} as unknown as GuardedComputerInterface;
	const initial = new Map<number, AXTreeElement>([
		[7, el(7, "AXScrollArea", "", { x: 0, y: 0, width: 400, height: 300 }, [8])],
		[8, el(8, "AXButton", "Go", { x: 10, y: 10, width: 100, height: 20 }, [])],
	]);
	const chain: ScrollFindChain = {
		elements: initial,
		changed: false,
		framesStale: false,
		idsRebased: false,
		keep: true,
		read: async () => ({ elements: initial, changed: false }),
	};
	const ctx: ScrollFindContext = {
		computer,
		pid: 42,
		observation: observation(options.width, options.height),
		interrupted: async () => undefined,
	};
	return { ctx, chain, ids };
}

const never: ElementQuery = { label: "zzz never shown" } as ElementQuery;

describe("findByScrolling properties", () => {
	it.failing(
		"#given endless changing pages #when maxPages is NaN negative zero or fractional #then scroll actions never exceed maxPages (invariant inv-1533)",
		async () => {
			const run = await forAllAsync(
				gen.pick([Number.NaN, -1, 0, 0.5, 1, 2.5, 10]),
				async (maxPages) => {
					const h = harness({ stateThrows: undefined, width: 800, height: 600 });
					const find: StepFind = { direction: "down", maxPages, vision: "off" };
					const result = await findByScrolling(h.ctx, h.chain, never, 0, find);
					const bound = Math.max(0, Math.floor(maxPages));
					expect(h.ids.length <= bound).toBe(true);
					expect(result.evidence.pages_scrolled <= bound).toBe(true);
				},
				{ cases: 30 },
			);
			expect(run.cases).toBe(30);
		},
	);

	it("#given an initial area with id 7 #when several pages are scrolled #then every scroll after the first targets rebased id 0 (invariant inv-1534)", async () => {
		const run = await forAllAsync(
			gen.pick([2, 3, 5]),
			async (maxPages) => {
				const h = harness({ stateThrows: undefined, width: 800, height: 600 });
				const find: StepFind = { direction: "down", maxPages, vision: "off" };
				await findByScrolling(h.ctx, h.chain, never, 0, find);
				expect(h.ids.length).toBe(maxPages);
				expect(h.ids[0]).toBe(7);
				expect(h.ids.slice(1).every((id) => id === 0)).toBe(true);
			},
			{ cases: 15 },
		);
		expect(run.cases).toBe(15);
	});

	it.failing(
		"#given a visible match and a screenshot viewport of any size #when findByScrolling places it #then the centre is finite (invariant inv-1537)",
		async () => {
			const run = await forAllAsync(
				gen.tuple(gen.pick([0, 1, 800]), gen.pick([0, 1, 600])),
				async ([width, height]) => {
					const h = harness({ stateThrows: undefined, width, height });
					const find: StepFind = { direction: "down", maxPages: 2, vision: "off" };
					const query = { label: "Go" } as ElementQuery;
					const result = await findByScrolling(h.ctx, h.chain, query, 0, find);
					expect("found" in result).toBe(true);
					if ("found" in result && result.found.kind === "element") {
						expect(Number.isFinite(result.found.centre.x)).toBe(true);
						expect(Number.isFinite(result.found.centre.y)).toBe(true);
					}
				},
				{ cases: 30 },
			);
			expect(run.cases).toBe(30);
		},
	);
});

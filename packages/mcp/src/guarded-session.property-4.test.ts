import { describe, expect, it } from "bun:test";
import type { GuardedComputerInterface, InputObservation, Point } from "@opencua/core";
import { exhaustive, forAllAsync, gen } from "@opencua/test-support";
import { GuardedSession, observedPointToScreen, validatePoint } from "./guarded-session.js";

interface Viewport {
	readonly width: number;
	readonly height: number;
	readonly bounds: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
}

function observationOf(viewport: Viewport): InputObservation {
	return { screenshotViewport: viewport } as unknown as InputObservation;
}

function accepts(observation: InputObservation, point: Point): boolean {
	try {
		validatePoint(observation, point);
		return true;
	} catch {
		return false;
	}
}

type Outcome = "ok" | "emptyErr" | "spaceErr" | "msgErr" | "undef" | "emptyStr" | "obj";

describe("guarded-session properties", () => {
	it.failing(
		"#given viewports and bounds with zero NaN or infinite parts #when observedPointToScreen maps an accepted point #then both coordinates are finite (invariant inv-1326)",
		() => {
			const run = exhaustive<[number, number, number, number]>(
				[
					[Number.NaN, 1, 1920, Number.POSITIVE_INFINITY],
					[0, Number.NaN, Number.POSITIVE_INFINITY, 1e308],
					[0, Number.NaN, Number.POSITIVE_INFINITY, 100],
					[0, 0.5],
				],
				(vw, bx, bw, px) => {
					const observation = observationOf({
						width: vw,
						height: 100,
						bounds: { x: bx, y: 0, width: bw, height: 100 },
					});
					const point = { x: px, y: 0 };
					if (!accepts(observation, point)) return true;
					const result = observedPointToScreen(observation, point);
					expect(Number.isFinite(result.x) && Number.isFinite(result.y)).toBe(true);
					return true;
				},
			);
			expect(run.cases).toBe(128);
		},
	);

	it.failing(
		"#given any viewport size and point coordinate #when validatePoint checks the point #then it accepts exactly finite points inside a positive viewport (invariant inv-1329)",
		() => {
			const sizes = [Number.NaN, 0, -1, 1, 1920, Number.POSITIVE_INFINITY];
			const coords = [
				Number.NaN,
				Number.POSITIVE_INFINITY,
				Number.NEGATIVE_INFINITY,
				-0,
				0,
				-1e-300,
				0.5,
				1919.9999,
				1920,
				1e308,
			];
			const run = exhaustive<[number, number, number, number]>([sizes, sizes, coords, coords], (w, h, x, y) => {
				const observation = observationOf({ width: w, height: h, bounds: { x: 0, y: 0, width: 100, height: 100 } });
				const expected =
					w > 0 && h > 0 && Number.isFinite(x) && Number.isFinite(y) && x >= 0 && y >= 0 && x < w && y < h;
				expect(accepts(observation, { x, y })).toBe(expected);
				return true;
			});
			expect(run.cases).toBe(3600);
		},
	);

	it("#given a sequence of global-lane operations that resolve or reject #when they are enqueued through listApps #then they never overlap, settle in order, failures do not block, and no rejection has an empty message (invariant inv-1331)", async () => {
		const outcomes: readonly Outcome[] = ["ok", "emptyErr", "spaceErr", "msgErr", "undef", "emptyStr", "obj"];
		const run = await forAllAsync(
			gen.array(gen.pick(outcomes), { min: 2, max: 20 }),
			async (ops) => {
				let active = 0;
				let overlapped = false;
				let calls = 0;
				const computer = {
					listApps: async () => {
						const op = ops[calls];
						calls += 1;
						if (active > 0) overlapped = true;
						active += 1;
						for (let i = 0; i < 5; i += 1) await Promise.resolve();
						active -= 1;
						if (op === "emptyErr") throw new Error("");
						if (op === "spaceErr") throw new Error("   ");
						if (op === "msgErr") throw new Error("boom");
						if (op === "undef") throw undefined;
						if (op === "emptyStr") throw "";
						if (op === "obj") throw { kind: "x" };
						return [];
					},
				} as unknown as GuardedComputerInterface;
				const session = new GuardedSession(computer);
				const settledOrder: number[] = [];
				const settled = ops.map((_, index) =>
					session.listApps().then(
						() => {
							settledOrder.push(index);
							return { ok: true, error: undefined as unknown };
						},
						(error: unknown) => {
							settledOrder.push(index);
							return { ok: false, error };
						},
					),
				);
				const results = await Promise.all(settled);
				expect(overlapped).toBe(false);
				expect(calls).toBe(ops.length);
				expect(settledOrder).toEqual(ops.map((_, index) => index));
				results.forEach((result, index) => {
					expect(result.ok).toBe(ops[index] === "ok");
					if (result.error instanceof Error) {
						expect(result.error.message.trim().length > 0).toBe(true);
					}
				});
				return true;
			},
			{ cases: 100 },
		);
		expect(run.cases).toBe(100);
	});
});

import { describe, expect, it } from "bun:test";
import { GLIDE_WAIT_CAP_MILLISECONDS, createCursorOverlay, glideWaitMilliseconds } from "./cursor-overlay.js";

const MOTION = { style: "adaptive" } as const;

describe("glideWaitMilliseconds #given the planned cursor motion #when an action waits for the cursor", () => {
	it("#when the cursor is already there #then nothing waits", () => {
		expect(glideWaitMilliseconds(MOTION, { x: 10, y: 10 }, { x: 11, y: 10 })).toBe(0);
	});

	it("#when the cursor travels #then it waits longer for a longer move, never past the cap", () => {
		const near = glideWaitMilliseconds(MOTION, { x: 0, y: 0 }, { x: 80, y: 0 });
		const far = glideWaitMilliseconds(MOTION, { x: 0, y: 0 }, { x: 2_000, y: 900 });
		expect(near).toBeGreaterThan(0);
		expect(far).toBeGreaterThan(near);
		expect(far).toBeLessThanOrEqual(GLIDE_WAIT_CAP_MILLISECONDS);
	});
});

describe("glide #given an overlay whose process is still starting #when a click waits for the cursor", () => {
	it("#then the click waits until the overlay has the move", async () => {
		const order: string[] = [];
		const taken = Promise.withResolvers<void>();
		const overlay = createCursorOverlay(
			() => ({
				send: (command) => {
					order.push(command.trim());
				},
				flush: async () => await taken.promise,
				close: () => undefined,
			}),
			{ style: "classic", glideDurationMs: 1 },
		);

		const glide = overlay.glide?.({ x: 9, y: 9 }, { x: 0, y: 0 }, 1)?.then(() => order.push("click"));
		await new Promise((resolve) => setImmediate(resolve));
		order.push("overlay ready");
		taken.resolve();
		await glide;

		expect(order).toEqual(["set 9 9 0 0", "overlay ready", "click"]);
	});

	it("#when a second glide begins meanwhile #then its click waits for the same start", async () => {
		const order: string[] = [];
		const taken = Promise.withResolvers<void>();
		let flushes = 0;
		const overlay = createCursorOverlay(
			() => ({
				send: () => undefined,
				flush: async () => {
					flushes += 1;
					await taken.promise;
				},
				close: () => undefined,
			}),
			null,
		);

		const first = overlay.glide?.({ x: 9, y: 9 }, { x: 0, y: 0 }, 1)?.then(() => order.push("first click"));
		const second = overlay.glide?.({ x: 5, y: 5 }, { x: 0, y: 0 }, 2)?.then(() => order.push("second click"));
		await new Promise((resolve) => setImmediate(resolve));
		order.push("overlay ready");
		taken.resolve();
		await Promise.all([first, second]);

		expect(order).toEqual(["overlay ready", "first click", "second click"]);
		expect(flushes).toBe(1);
	});

	it("#when it never answers #then only the first click waits for it", async () => {
		const deadlines: number[] = [];
		const overlay = createCursorOverlay(
			() => ({
				send: () => undefined,
				flush: async (deadlineMs) => {
					deadlines.push(deadlineMs);
					await new Promise((resolve) => setTimeout(resolve, deadlineMs + 5));
				},
				close: () => undefined,
			}),
			{ style: "classic", glideDurationMs: 1 },
		);

		await overlay.glide?.({ x: 9, y: 9 }, { x: 0, y: 0 }, 1);
		await overlay.glide?.({ x: 0, y: 0 }, { x: 9, y: 9 }, 1);

		expect(deadlines).toHaveLength(1);
	});
});

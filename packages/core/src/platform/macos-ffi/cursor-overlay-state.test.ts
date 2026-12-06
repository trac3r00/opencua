import { describe, expect, it } from "bun:test";
import { vi } from "@opencua/test-support";

import { parseCursorState } from "./cursor-motion.js";
import { type OverlayTransport, createCursorOverlay } from "./cursor-overlay.js";

describe("#given a native cursor state response #when parsed #then it retains the reported mode", () => {
	it("returns mode alongside the cursor state", () => {
		expect(parseCursorState('{"x":12,"y":34,"shown":true,"mode":"thinking","reducedMotion":false}')).toEqual({
			x: 12,
			y: 34,
			shown: true,
			mode: "thinking",
			reducedMotion: false,
		});
	});

	it("returns the purpose label the cursor shows and omits a null one", () => {
		const state = '{"x":1,"y":2,"shown":true,"reducedMotion":false,"color":"ff8800","label":';
		expect(parseCursorState(`${state}"Fill the form"}`).label).toBe("Fill the form");
		expect(parseCursorState(`${state}null}`)).not.toHaveProperty("label");
		expect(() => parseCursorState(`${state}7}`)).toThrow(/Invalid cursor overlay state/);
	});

	it("returns the window frame the overlay draws now and omits a hidden one", () => {
		const state = '{"x":1,"y":2,"shown":true,"reducedMotion":false,"frame":';
		expect(parseCursorState(`${state}[140,60,640.5,480]}`).frame).toEqual({
			x: 140,
			y: 60,
			width: 640.5,
			height: 480,
		});
		expect(parseCursorState(`${state}null}`)).not.toHaveProperty("frame");
		for (const malformed of ["[1,2,3]", '[1,2,3,"4"]', "7", "[1,2,3,null]"]) {
			expect(() => parseCursorState(`${state}${malformed}}`)).toThrow(/Invalid cursor overlay state/);
		}
	});
});

describe("#given a responsive overlay transport #when state is queried #then it returns daemon state", () => {
	it("returns the state payload", async () => {
		const transport: OverlayTransport = {
			send: vi.fn(),
			async queryState() {
				return { x: 12, y: 34, shown: true, mode: "pointer", reducedMotion: false };
			},
			close: vi.fn(),
		};
		const overlay = createCursorOverlay(() => transport);

		await expect(overlay.state?.()).resolves.toEqual({
			x: 12,
			y: 34,
			shown: true,
			mode: "pointer",
			reducedMotion: false,
		});
	});
});

describe("#given an unavailable overlay transport #when state is queried #then it returns null", () => {
	it("returns null without failing", async () => {
		const overlay = createCursorOverlay(() => undefined);

		await expect(overlay.state?.()).resolves.toBeNull();
	});
});

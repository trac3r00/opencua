import { describe, expect, it } from "bun:test";
import { exhaustive, forAll, gen } from "@opencua/test-support";
import {
	K_CG_EVENT_FLAGS_CHANGED,
	K_CG_EVENT_FLAG_MASK_ALTERNATE,
	K_CG_EVENT_FLAG_MASK_COMMAND,
	K_CG_EVENT_FLAG_MASK_CONTROL,
	K_CG_EVENT_FLAG_MASK_SHIFT,
	mouseButtonNumber,
	mouseEventType,
} from "./coregraphics-types.js";
import type { MouseButton, MouseEventKind } from "./coregraphics-types.js";

const KINDS: readonly MouseEventKind[] = ["move", "down", "up", "drag"];
const BUTTONS: readonly MouseButton[] = ["left", "right", "middle"];
const NON_MOVE: readonly MouseEventKind[] = ["down", "up", "drag"];

describe("coregraphics-types properties", () => {
	it("#given arbitrary runtime strings for kind and button #when mouseEventType is called #then unknown kinds give undefined and unknown buttons give other-mouse codes (invariant inv-650)", () => {
		const run = forAll(
			gen.tuple<[string, string]>(
				gen.oneOf(gen.string(), gen.pick(["move", "down", "up", "drag", "click", "", "DOWN", "drag "])),
				gen.oneOf(gen.string(), gen.pick(["left", "right", "middle", "back", "", "Left", "😀"])),
			),
			([kind, button]) => {
				const result: number | undefined = mouseEventType(kind as MouseEventKind, button as MouseButton);
				const kindKnown = (KINDS as readonly string[]).includes(kind);
				const buttonKnown = (BUTTONS as readonly string[]).includes(button);
				if (!kindKnown) {
					expect(result).toBeUndefined();
				} else if (kind !== "move" && !buttonKnown) {
					const code = kind === "down" ? 25 : kind === "up" ? 26 : 27;
					expect(result).toBe(code);
				}
			},
		);
		expect(run.cases).toBe(200);
	});

	it("#given every kind and button pair #when mouseEventType is called #then it equals the CGEventType table (invariant inv-649)", () => {
		const table: Record<`${MouseEventKind}/${MouseButton}`, number> = {
			"move/left": 5,
			"move/right": 5,
			"move/middle": 5,
			"down/left": 1,
			"up/left": 2,
			"drag/left": 6,
			"down/right": 3,
			"up/right": 4,
			"drag/right": 7,
			"down/middle": 25,
			"up/middle": 26,
			"drag/middle": 27,
		};
		const run = exhaustive<[MouseEventKind, MouseButton]>([KINDS, BUTTONS], (kind, button) => {
			const result = mouseEventType(kind, button);
			expect(Number.isInteger(result)).toBe(true);
			const key: `${MouseEventKind}/${MouseButton}` = `${kind}/${button}`;
			expect(result).toBe(table[key]);
		});
		expect(run.cases).toBe(12);
	});

	it("#given each mouse button #when mouseButtonNumber is called #then it returns 0 1 2 injectively (invariant inv-651)", () => {
		const expected: Record<MouseButton, number> = { left: 0, right: 1, middle: 2 };
		const seen = new Set<number>();
		const run = exhaustive<[MouseButton]>([BUTTONS], (button) => {
			const value = mouseButtonNumber(button);
			expect(value).toBe(expected[button]);
			seen.add(value);
		});
		expect(run.cases).toBe(3);
		expect(seen.size).toBe(3);
	});

	it("#given non-move kinds and all buttons #when comparing mouseEventType with mouseButtonNumber #then the event family matches the button number (invariant inv-652)", () => {
		const run = exhaustive<[MouseEventKind, MouseButton]>([NON_MOVE, BUTTONS], (kind, button) => {
			const type = mouseEventType(kind, button);
			const number = mouseButtonNumber(button);
			expect([1, 2, 6].includes(type)).toBe(number === 0);
			expect([3, 4, 7].includes(type)).toBe(number === 1);
			expect([25, 26, 27].includes(type)).toBe(number >= 2);
		});
		expect(run.cases).toBe(9);
	});

	it("#given kind move with any button #when mouseEventType is called #then it always returns 5 (invariant inv-653)", () => {
		const run = exhaustive<[MouseButton]>([BUTTONS], (button) => {
			expect(mouseEventType("move", button)).toBe(5);
		});
		expect(run.cases).toBe(3);
	});

	it("#given all buttons #when mapping down up drag #then the nine codes are distinct and differ from 5 and flagsChanged (invariant inv-654)", () => {
		const all = new Set<number>();
		const run = exhaustive<[MouseButton]>([BUTTONS], (button) => {
			const codes = NON_MOVE.map((kind) => mouseEventType(kind, button));
			expect(new Set(codes).size).toBe(3);
			for (const code of codes) {
				expect(code).not.toBe(5);
				expect(code).not.toBe(K_CG_EVENT_FLAGS_CHANGED);
				all.add(code);
			}
		});
		expect(run.cases).toBe(3);
		expect(all.size).toBe(9);
	});

	it("#given every subset of modifier masks #when OR-ing them #then each mask is a single bit and the subset is recoverable (invariant inv-655)", () => {
		const masks = [
			K_CG_EVENT_FLAG_MASK_SHIFT,
			K_CG_EVENT_FLAG_MASK_CONTROL,
			K_CG_EVENT_FLAG_MASK_ALTERNATE,
			K_CG_EVENT_FLAG_MASK_COMMAND,
		];
		const subsets = Array.from({ length: 16 }, (_, index) => index);
		const run = exhaustive<[number]>([subsets], (subset) => {
			let flags = 0;
			masks.forEach((mask, bit) => {
				expect(mask > 0 && (mask & (mask - 1)) === 0).toBe(true);
				if ((subset >> bit) & 1) flags |= mask;
			});
			masks.forEach((mask, bit) => {
				expect((flags & mask) !== 0).toBe(((subset >> bit) & 1) === 1);
			});
		});
		expect(run.cases).toBe(16);
	});
});

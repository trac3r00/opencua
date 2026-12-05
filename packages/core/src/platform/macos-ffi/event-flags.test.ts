import { describe, expect, it } from "bun:test";
import { vi } from "@opencua/test-support";

vi.mock("./koffi.js", () => ({ koffi: { load: () => ({ func: () => vi.fn(() => 0) }) } }));

const { PERSON_INPUT_EVENT_TYPES, secondsSincePersonInput } = await import("./event-flags.js");

const ANY_INPUT = 0xffffffff;
const KEY_DOWN = 10;
const MOUSE_MOVED = 5;

/** The HID system's idle readings by event type; a type never seen reads as forever ago. */
const readingsOf =
	(readings: ReadonlyMap<number, number>) =>
	(eventType: number): number =>
		readings.get(eventType) ?? Number.POSITIVE_INFINITY;

describe("secondsSincePersonInput #given the HID system's idle readings by kind of input", () => {
	it("#when only the any-input reading moved (a key posted to a Save panel's service, with no device touched) #then the person's last input is the latest reading of a kind of input", () => {
		const read = readingsOf(
			new Map([
				[ANY_INPUT, 0.5],
				[0, 0.5],
				[32, 0.5],
				[KEY_DOWN, 120],
				[MOUSE_MOVED, 300],
			]),
		);

		expect(secondsSincePersonInput(read)).toBe(120);
	});

	it("#when the person moved the mouse a second ago #then that is their last input", () => {
		const read = readingsOf(
			new Map([
				[ANY_INPUT, 1],
				[KEY_DOWN, 120],
				[MOUSE_MOVED, 1],
			]),
		);

		expect(secondsSincePersonInput(read)).toBe(1);
	});

	it("#then the any-input reading, type 0 and the types from 32 on, which read the same as any input, are never asked", () => {
		const asked: number[] = [];

		secondsSincePersonInput((eventType) => {
			asked.push(eventType);
			return Number.POSITIVE_INFINITY;
		});

		expect(asked).toEqual([...PERSON_INPUT_EVENT_TYPES]);
		expect(asked.every((eventType) => eventType > 0 && eventType < 32)).toBe(true);
	});
});

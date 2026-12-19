import { describe, expect, it } from "bun:test";
import {
	DEFAULT_MARK_HOLD_MILLISECONDS,
	DEFAULT_TASK_HOLD_MILLISECONDS,
	markHoldMilliseconds,
	taskHoldMilliseconds,
} from "./task-hold.js";

describe("#given OPENCUA_TASK_HOLD_MS #when the task hold is read #then only a whole number from 1 s to 1 h is taken", () => {
	it.each([
		{ value: undefined, expected: DEFAULT_TASK_HOLD_MILLISECONDS },
		{ value: "", expected: DEFAULT_TASK_HOLD_MILLISECONDS },
		{ value: "30000", expected: 30_000 },
		{ value: " 1000 ", expected: 1_000 },
		{ value: "3600000", expected: 3_600_000 },
		{ value: "999", expected: DEFAULT_TASK_HOLD_MILLISECONDS },
		{ value: "3600001", expected: DEFAULT_TASK_HOLD_MILLISECONDS },
		{ value: "1.5e4", expected: DEFAULT_TASK_HOLD_MILLISECONDS },
		{ value: "-5000", expected: DEFAULT_TASK_HOLD_MILLISECONDS },
		{ value: "off", expected: DEFAULT_TASK_HOLD_MILLISECONDS },
	])("reads $value as $expected", ({ value, expected }) => {
		expect(taskHoldMilliseconds(value)).toBe(expected);
	});

	it("outlasts an agent's thinking between calls by default", () => {
		expect(DEFAULT_TASK_HOLD_MILLISECONDS).toBeGreaterThanOrEqual(60_000);
	});
});

describe("#given OPENCUA_MARK_HOLD_MS #when the mark hold is read #then only a whole number from 1 s to 1 h is taken", () => {
	it.each([
		{ value: undefined, expected: DEFAULT_MARK_HOLD_MILLISECONDS },
		{ value: "", expected: DEFAULT_MARK_HOLD_MILLISECONDS },
		{ value: "4000", expected: 4_000 },
		{ value: " 1000 ", expected: 1_000 },
		{ value: "999", expected: DEFAULT_MARK_HOLD_MILLISECONDS },
		{ value: "3600001", expected: DEFAULT_MARK_HOLD_MILLISECONDS },
		{ value: "off", expected: DEFAULT_MARK_HOLD_MILLISECONDS },
	])("reads $value as $expected", ({ value, expected }) => {
		expect(markHoldMilliseconds(value)).toBe(expected);
	});

	it("lets the border go well before the task's other holds by default", () => {
		expect(DEFAULT_MARK_HOLD_MILLISECONDS).toBeLessThan(DEFAULT_TASK_HOLD_MILLISECONDS / 4);
	});
});

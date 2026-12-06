import { afterEach, describe, expect, it } from "bun:test";

const key = "OPENCUA_GESTURE_PRIMER_SETTLE_MS";
// scripts/bun-test.sh shortens the settle for every other unit test; the value it set is put back after each test.
const runnerValue = process.env[key];

afterEach(() => {
	if (runnerValue === undefined) delete process.env[key];
	else process.env[key] = runnerValue;
});

describe("#given unset primer timing #when reading its getter #then the lowered default is returned", () => {
	it("returns 40 milliseconds", async () => {
		delete process.env[key];
		const { gesturePrimerSettleMilliseconds } = await import("./macos-input-pointer.js");
		expect(gesturePrimerSettleMilliseconds()).toBe(40);
	});
});

describe("#given primer timing environment values #when parsing them #then valid integer values are retained", () => {
	it.each([
		["0", 0],
		["abc", 40],
		["-3", 40],
		["  ", 40],
		["40", 40],
	])("parses %j as %i", async (value, expected) => {
		process.env[key] = value;
		const { gesturePrimerSettleMilliseconds } = await import("./macos-input-pointer.js");
		expect(gesturePrimerSettleMilliseconds()).toBe(expected);
	});
});

describe("#given an activation primer #when sleep is injected #then the fixed gap and nonzero settle are awaited", () => {
	it("skips the settle wait when it is zero", async () => {
		process.env[key] = "0";
		const { postActivationPrimer } = await import("./macos-input-pointer.js");
		const events: string[] = [];
		const waits: number[] = [];
		await postActivationPrimer(
			async (kind) => {
				events.push(kind);
			},
			{ id: 1, bounds: { x: 0, y: 0, width: 10, height: 10 } },
			{ x: -1, y: -1 },
			{
				sleep: async (milliseconds) => {
					waits.push(milliseconds);
				},
			},
		);
		expect(events).toEqual(["down", "up"]);
		expect(waits).toEqual([1]);
	});

	it("records the configured settle after the fixed gap", async () => {
		process.env[key] = "40";
		const { postActivationPrimer } = await import("./macos-input-pointer.js");
		const waits: number[] = [];
		await postActivationPrimer(
			async () => undefined,
			{ id: 1, bounds: { x: 0, y: 0, width: 10, height: 10 } },
			{ x: -1, y: -1 },
			{
				sleep: async (milliseconds) => {
					waits.push(milliseconds);
				},
			},
		);
		expect(waits).toEqual([1, 40]);
	});
});

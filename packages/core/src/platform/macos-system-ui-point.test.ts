import { expect, it, mock } from "bun:test";
import type { Point } from "../types/index.js";

const before = { x: 123, y: 234 };
const target = { x: 45, y: 67 };
let position: Point = before;
let present = false;
const warps: Point[] = [];
const events: string[] = [];

mock.module("./macos-ffi/coregraphics.js", () => ({
	getCurrentCursorPosition: () => position,
	postMouseEvent: ({ kind, position: point }: { kind: string; position: Point }) => {
		events.push(kind);
		position = point;
	},
	warpCursorPosition: (point: Point) => warps.push(point),
}));
mock.module("./user-presence.js", () => ({
	readUserPresence: () => ({ present, thresholdSeconds: 300 }),
	userPresentWouldRaise: () => new Error("person present"),
}));

const { clickSystemUiPoint } = await import("./macos-system-ui.js");

it("refuses before posting anything when the person is already present", async () => {
	present = true;
	events.length = 0;
	warps.length = 0;
	await expect(clickSystemUiPoint(target, "left", "background")).rejects.toThrow("person present");
	expect(events).toEqual([]);
	expect(warps).toEqual([]);
});

it.each(["typing", "moved", "away"] as const)("returns the pointer only while uncontested: %s", async (activity) => {
	position = before;
	present = false;
	events.length = 0;
	warps.length = 0;
	const click = clickSystemUiPoint(target, "left", "background");
	expect(events).toEqual(["move", "down", "up"]);
	present = activity === "typing";
	if (activity === "moved") position = { x: 800, y: 600 };
	await click;
	expect(warps).toEqual(activity === "away" ? [before] : []);
});

it.each([
	{ x: -45, y: 68, active: false, restore: true },
	{ x: -45, y: 68, active: true, restore: false },
	{ x: -46, y: 68, active: false, restore: false },
	{ x: -45.1, y: 68, active: false, restore: false },
])("distinguishes pixel rounding from takeover at $x,$y (active: $active)", async ({ x, y, active, restore }) => {
	position = before;
	present = false;
	warps.length = 0;
	const click = clickSystemUiPoint({ x: -45.25, y: 67.875 }, "left", "background");
	position = { x, y };
	present = active;
	await click;
	expect(warps).toEqual(restore ? [before] : []);
});

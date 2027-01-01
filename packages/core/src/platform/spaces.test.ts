import { describe, expect, it } from "bun:test";
import type { ManagedDisplaySpaces } from "./macos-ffi/sls-spaces.js";
import { type SpaceWindow, layoutSpaces, spaceOfWindow } from "./spaces.js";

/** Two displays as read live: three desktops on the main one, a desktop and a full-screen app on the other. */
const DISPLAYS: readonly ManagedDisplaySpaces[] = [
	{
		displayIdentifier: "29E51A0D",
		currentSpaceId: 4,
		spaces: [
			{ id: 4, type: 0 },
			{ id: 5, type: 0 },
			{ id: 6, type: 0 },
		],
	},
	{
		displayIdentifier: "D56E0972",
		currentSpaceId: 684,
		spaces: [
			{ id: 684, type: 0 },
			{ id: 690, type: 4 },
		],
	},
];

const WINDOWS: readonly SpaceWindow[] = [
	{ id: 41936, ownerName: "Code", spaceIds: [4] },
	{ id: 7285, ownerName: "Slack", spaceIds: [4] },
	{ id: 29696, ownerName: "Herdr", spaceIds: [684] },
	{ id: 42870, ownerName: "Screen Sharing", spaceIds: [690] },
	{ id: 42847, ownerName: "Screen Sharing", spaceIds: [690] },
	{ id: 99, ownerName: "Sticky", spaceIds: [4, 5, 6] },
	{ id: 100, ownerName: "Floating", spaceIds: [] },
];

const DISPLAY_IDS = new Map([
	["29E51A0D", 3],
	["D56E0972", 2],
]);

describe("layoutSpaces #given every display's Spaces and the windows on them #when laid out #then each Space has its place, its name as Mission Control shows it, and its windows", () => {
	it("numbers each display's Spaces from 1 and marks the one shown", () => {
		const layout = layoutSpaces(DISPLAYS, WINDOWS, DISPLAY_IDS);

		expect(layout.map((display) => display.spaces.map((space) => [space.index, space.id, space.current]))).toEqual([
			[
				[1, 4, true],
				[2, 5, false],
				[3, 6, false],
			],
			[
				[1, 684, true],
				[2, 690, false],
			],
		]);
	});

	it("names desktops by their number across displays and a full-screen Space by its app", () => {
		const layout = layoutSpaces(DISPLAYS, WINDOWS, DISPLAY_IDS);

		expect(layout.flatMap((display) => display.spaces.map((space) => [space.kind, space.name]))).toEqual([
			["desktop", "Desktop 1"],
			["desktop", "Desktop 2"],
			["desktop", "Desktop 3"],
			["desktop", "Desktop 4"],
			["fullscreen", "Screen Sharing"],
		]);
	});

	it("puts each window on its Space, a window on several on each of them, and one on none nowhere", () => {
		const layout = layoutSpaces(DISPLAYS, WINDOWS, DISPLAY_IDS);

		expect(layout.flatMap((display) => display.spaces.map((space) => space.windows))).toEqual([
			[41936, 7285, 99],
			[99],
			[99],
			[29696],
			[42870, 42847],
		]);
	});

	it("names each display by its id when one is known, and always by the WindowServer's identifier", () => {
		const layout = layoutSpaces(DISPLAYS, WINDOWS, new Map([["29E51A0D", 3]]));

		expect(layout.map(({ display, displayId }) => [display, displayId])).toEqual([
			["29E51A0D", 3],
			["D56E0972", undefined],
		]);
	});

	it("names a full-screen Space two apps share by both, and one with no listed window as full screen", () => {
		const layout = layoutSpaces(
			[
				{
					displayIdentifier: "Main",
					currentSpaceId: 1,
					spaces: [
						{ id: 1, type: 0 },
						{ id: 2, type: 4 },
						{ id: 3, type: 4 },
						{ id: 4, type: 2 },
					],
				},
			],
			[
				{ id: 10, ownerName: "Safari", spaceIds: [2] },
				{ id: 11, ownerName: "Notes", spaceIds: [2] },
			],
			new Map(),
		);

		expect(layout[0]?.spaces.map((space) => [space.kind, space.name])).toEqual([
			["desktop", "Desktop 1"],
			["fullscreen", "Safari & Notes"],
			["fullscreen", "Full screen"],
			["system", "System"],
		]);
	});
});

describe("layoutSpaces #given a full-screen Space between two desktops #when laid out #then the desktops keep consecutive numbers", () => {
	it("does not count the full-screen Space as a desktop", () => {
		const layout = layoutSpaces(
			[
				{
					displayIdentifier: "Main",
					currentSpaceId: 3,
					spaces: [
						{ id: 1, type: 0 },
						{ id: 2, type: 4 },
						{ id: 3, type: 0 },
					],
				},
			],
			[{ id: 10, ownerName: "Keynote", spaceIds: [2] }],
			new Map([["Main", 1]]),
		);

		expect(layout[0]?.spaces.map((space) => [space.index, space.name, space.current])).toEqual([
			[1, "Desktop 1", false],
			[2, "Keynote", false],
			[3, "Desktop 2", true],
		]);
	});
});

describe("spaceOfWindow #given a layout #when asked where a window is #then the display and Space are answered, or nothing for a window on no Space", () => {
	const layout = layoutSpaces(DISPLAYS, WINDOWS, DISPLAY_IDS);

	it("answers a window on another Space of the second display", () => {
		expect(spaceOfWindow(layout, 42870)).toMatchObject({
			displayId: 2,
			space: { index: 2, name: "Screen Sharing", current: false },
		});
	});

	it("answers the Space shown for a window that is on several", () => {
		expect(spaceOfWindow(layout, 99)?.space).toMatchObject({ index: 1, current: true });
	});

	it("answers nothing for a window on no Space", () => {
		expect(spaceOfWindow(layout, 100)).toBeUndefined();
	});

	it("does not guess between two hidden or two current destinations", () => {
		for (const spaceIds of [
			[5, 690],
			[4, 684],
		]) {
			const places = layoutSpaces(DISPLAYS, [{ id: 1, ownerName: "Multi", spaceIds }], DISPLAY_IDS);
			expect(spaceOfWindow(places, 1)).toBeUndefined();
		}
	});

	it("matches UUIDs case-insensitively without guessing between conflicting identifiers", () => {
		const ids = new Map([
			["29e51a0d", 3],
			["D56E0972", 2],
			["d56e0972", 9],
		]);
		expect(layoutSpaces(DISPLAYS, WINDOWS, ids).map((row) => row.displayId)).toEqual([3, undefined]);
	});

	it("does not assign a window or mark current twice when two displays claim the same Space", () => {
		const collision = { displayIdentifier: "C", currentSpaceId: 4, spaces: [{ id: 4, type: 0 }] };
		const places = layoutSpaces([...DISPLAYS, collision], WINDOWS, DISPLAY_IDS);
		expect(spaceOfWindow(places, 41936)).toBeUndefined();
		expect(places.flatMap((row) => row.spaces.filter((space) => space.current).map((space) => space.id))).toEqual([
			684,
		]);
	});
});

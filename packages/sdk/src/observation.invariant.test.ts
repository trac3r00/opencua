import { describe, expect, it } from "bun:test";
import type { AXTreeElement, AppState, ElementQuery } from "@opencua/core";
import { matchElements } from "@opencua/core/light";
import { Observation } from "./observation.js";

function mulberry32(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function buildSyntheticTree(count: number, seed: number): AXTreeElement[] {
	const rand = mulberry32(seed);
	const roles = [
		"AXButton",
		"AXStaticText",
		"AXTextField",
		"AXCheckBox",
		"AXLink",
		"AXMenuItem",
		"AXGroup",
		"AXRow",
		"AXPopUpButton",
	];
	const words = [
		"Save",
		"Cancel",
		"Submit",
		"Search",
		"Settings",
		"Profile",
		"Open",
		"Close",
		"Delete",
		"저장",
		"검색",
		"Email",
		"Address",
	];
	const elements: AXTreeElement[] = [
		{
			id: 0,
			role: "AXWindow",
			label: "Main Window",
			value: null,
			frame: { x: 0, y: 0, width: 1200, height: 800 },
			actions: [],
			children: [1, 2],
		},
		{
			id: 1,
			role: "AXWebArea",
			label: "Web Content",
			value: null,
			frame: { x: 0, y: 80, width: 1200, height: 720 },
			actions: [],
			children: [],
		},
		{
			id: 2,
			role: "AXGroup",
			label: "Toolbar",
			value: null,
			frame: { x: 0, y: 0, width: 1200, height: 80 },
			actions: [],
			children: [],
		},
	];

	for (let id = 3; id < count; id += 1) {
		const role = roles[Math.floor(rand() * roles.length)] ?? "AXButton";
		const w1 = words[Math.floor(rand() * words.length)] ?? "Save";
		const w2 = words[Math.floor(rand() * words.length)] ?? "Open";
		const roll = rand();
		const label = roll < 0.15 ? null : roll < 0.35 ? w1 : roll < 0.7 ? `${w1} ${w2} ${id % 23}` : `  ${w1}   ${w2}  `;
		const valRoll = rand();
		const value = valRoll < 0.5 ? null : valRoll < 0.8 ? `val-${w1}-${id % 17}` : `${w2} value`;
		const pressable = role === "AXButton" || role === "AXLink" || role === "AXCheckBox" || rand() < 0.2;
		const zeroFrame = rand() < 0.05;
		const el: AXTreeElement = {
			id,
			role,
			label,
			value,
			frame: {
				x: Math.floor(rand() * 1000),
				y: Math.floor(rand() * 800),
				width: zeroFrame ? 0 : 40 + Math.floor(rand() * 140),
				height: zeroFrame ? 0 : 20 + Math.floor(rand() * 24),
			},
			actions: pressable ? ["AXPress"] : rand() < 0.2 ? ["AXShowMenu"] : [],
			children: [],
		};
		elements.push(el);
		const parent = id % 3 === 0 ? elements[1] : elements[2];
		parent?.children.push(id);
	}
	return elements;
}

function makeState(elements: AXTreeElement[], extra?: Partial<AppState>): AppState {
	return {
		app: "TestApp",
		bundleId: "com.example.testapp",
		pid: 1234,
		frontmost: false,
		axAvailable: true,
		elements,
		screenshotBase64: "",
		screenshotWidth: 1200,
		screenshotHeight: 800,
		display: { width: 1200, height: 800, scaleFactor: 2 },
		observationKey: "obs-key-1",
		windowId: 99,
		windowTitle: "Main Window",
		...extra,
	};
}

describe("Observation invariant lock", () => {
	const tree = buildSyntheticTree(600, 42);
	const obs = new Observation(makeState(tree));

	it("byId handles valid, 0, negative, float, and missing IDs", () => {
		expect(obs.byId(0)?.role).toBe("AXWindow");
		expect(obs.byId(3)?.id).toBe(3);
		expect(obs.byId(599)?.id).toBe(599);
		expect(obs.byId(600)).toBeUndefined();
		expect(obs.byId(-1)).toBeUndefined();
		expect(obs.byId(1.5)).toBeUndefined();
		expect(obs.byId(Number.NaN)).toBeUndefined();
	});

	it("byRole matches with or without AX prefix, case-insensitive, and rejects empty", () => {
		const buttons1 = obs.byRole("AXButton");
		const buttons2 = obs.byRole("button");
		const buttons3 = obs.byRole("  AxBuTtOn  ");
		expect(buttons1.length).toBeGreaterThan(0);
		expect(buttons2).toEqual(buttons1);
		expect(buttons3).toEqual(buttons1);
		expect(obs.byRole("")).toEqual([]);
		expect(obs.byRole("   ")).toEqual([]);
		expect(obs.byRole("NonExistentRole")).toEqual([]);
	});

	it("findAll and find match @opencua/core matchElements bit-for-bit across diverse queries", () => {
		const queries: readonly ElementQuery[] = [
			{},
			{ label: "" },
			{ label: "   " },
			{ role: "button" },
			{ role: "AXButton" },
			{ role: "textfield" },
			{ label: "Save" },
			{ label: "  SAVE  " },
			{ label: "저장" },
			{ labelContains: "Save" },
			{ labelContains: "save open" },
			{ labelContains: "a" },
			{ labelContains: "sa" },
			{ labelContains: "검색" },
			{ valueContains: "val-Save" },
			{ valueContains: "value" },
			{ valueContains: "v" },
			{ text: "Save" },
			{ text: "Email" },
			{ text: "val-Open" },
			{ text: "저장" },
			{ text: "e" },
			{ role: "button", label: "Save" },
			{ role: "button", labelContains: "Save" },
			{ role: "button", text: "Close" },
			{ role: "textfield", valueContains: "val-" },
			{ role: "link", labelContains: "Profile", valueContains: "value" },
			{ label: "Save", text: "Save" },
			{ labelContains: "Main", text: "Window" },
			{ label: "DoesNotExist" },
			{ labelContains: "NoSuchNeedleAnywhere" },
			{ role: "button", labelContains: "NoSuchNeedleAnywhere" },
		];

		for (const query of queries) {
			const expected = matchElements(tree, query);
			const actual = obs.findAll(query);
			expect(actual).toEqual(expected);
			expect(obs.find(query)).toEqual(expected[0]);
		}
	});

	it("preserves AXWebArea native-vs-web ranking preference", () => {
		const elements: AXTreeElement[] = [
			{
				id: 0,
				role: "AXWindow",
				label: "Browser",
				value: null,
				frame: { x: 0, y: 0, width: 1000, height: 700 },
				actions: [],
				children: [1, 3],
			},
			{
				id: 1,
				role: "AXWebArea",
				label: "Page",
				value: null,
				frame: { x: 0, y: 50, width: 1000, height: 650 },
				actions: [],
				children: [2],
			},
			{
				id: 2,
				role: "AXTextField",
				label: "Email address",
				value: null,
				frame: { x: 10, y: 100, width: 200, height: 24 },
				actions: [],
				children: [],
			},
			{
				id: 3,
				role: "AXTextField",
				label: "Address",
				value: null,
				frame: { x: 10, y: 20, width: 400, height: 24 },
				actions: [],
				children: [],
			},
		];
		const webObs = new Observation(makeState(elements));
		const query: ElementQuery = { role: "textfield", text: "address" };
		expect(webObs.findAll(query)).toEqual(matchElements(elements, query));
		expect(webObs.find(query)?.element.id).toBe(3);
	});

	it("nearMisses, diff, centerOf, screenshot, and toTable match expected outputs", () => {
		const misses = obs.nearMisses({ role: "button", label: "Save Totally Missing" }, 3);
		expect(misses.length).toBeGreaterThan(0);
		expect(misses.length).toBeLessThanOrEqual(3);

		const modified = tree.slice(0, 10).map((el, i) => (i === 3 ? { ...el, value: "changed-now" } : el));
		const obsA = new Observation(makeState(tree.slice(0, 10)));
		const obsB = new Observation(makeState(modified));
		const diff = obsB.diff(obsA);
		expect(diff.summary.changed).toBe(1);
		expect(diff.summary.added).toBe(0);
		expect(diff.summary.removed).toBe(0);

		expect(obs.centerOf(0)).toEqual({ x: 600, y: 400 });
		expect(obs.centerOf(99999)).toBeUndefined();
		expect(obs.screenshot()).toBeUndefined();

		const pngObs = new Observation(
			makeState(tree.slice(0, 2), { screenshotBase64: Buffer.from("abc").toString("base64") }),
		);
		expect(pngObs.screenshot()?.data.toString("utf8")).toBe("abc");

		const table = obsA.toTable({ maxRows: 2, includeFrames: true, includeActions: true });
		const lines = table.split("\n");
		expect(lines.length).toBe(3);
		expect(lines[0]).toBe("id\trole\tlabel\tvalue\tactions\tframe");
	});

	it("matches core on typographic quotes/dashes, role 'AX', duplicate IDs in AXWebArea, and stays immutable", () => {
		const tricky: AXTreeElement[] = [
			{
				id: 0,
				role: "AXWindow",
				label: "Main",
				value: null,
				frame: { x: 0, y: 0, width: 1000, height: 700 },
				actions: [],
				children: [1, 2],
			},
			{
				id: 1,
				role: "AXWebArea",
				label: "Page",
				value: null,
				frame: { x: 0, y: 50, width: 1000, height: 650 },
				actions: [],
				children: [5],
			},
			{
				id: 2,
				role: "AX",
				label: "Open\u2013File \u201CNow\u201D",
				value: null,
				frame: { x: 10, y: 10, width: 100, height: 24 },
				actions: ["AXPress"],
				children: [],
			},
			{
				id: 5,
				role: "AXButton",
				label: "Duplicate",
				value: null,
				frame: { x: 10, y: 100, width: 80, height: 24 },
				actions: ["AXPress"],
				children: [],
			},
			{
				id: 5,
				role: "AXButton",
				label: "Duplicate",
				value: null,
				frame: { x: 10, y: 140, width: 80, height: 24 },
				actions: ["AXPress"],
				children: [],
			},
		];
		const state = makeState(tricky);
		const trickyObs = new Observation(state);

		expect(trickyObs.findAll({ labelContains: 'Open-File "Now"' })).toEqual(
			matchElements(tricky, { labelContains: 'Open-File "Now"' }),
		);
		expect(trickyObs.findAll({ role: "AX" })).toEqual(matchElements(tricky, { role: "AX" }));
		expect(trickyObs.findAll({ text: "Duplicate" })).toEqual(matchElements(tricky, { text: "Duplicate" }));

		// Mutating the caller's original array after construction must not affect the snapshot or index.
		state.elements.length = 0;
		expect(trickyObs.elements).toHaveLength(5);
		expect(trickyObs.byId(2)?.label).toBe("Open\u2013File \u201CNow\u201D");
	});
});

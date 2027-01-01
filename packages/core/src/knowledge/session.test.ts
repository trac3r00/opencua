import { afterAll, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AXTreeElement, AppState } from "../accessibility/types.js";
import { KNOWN_MAX_BYTES } from "./known.js";
import { type ActedStep, AppKnowledge, learningEnabled } from "./session.js";
import { KnowledgeStore } from "./store.js";
import { locateControl } from "./tree.js";
import { CONTROL_DROP_MISSES, ROUTE_DROP_STREAK, TEXT_SLOT } from "./types.js";

const root = mkdtempSync(join(tmpdir(), "knowledge-session-"));

afterAll(() => {
	rmSync(root, { recursive: true, force: true });
});

const APP = { bundleId: "com.example.notes", pid: 42, name: "Notes" } as const;
const FILE = "com.example.notes.json";

function el(id: number, role: string, label: string | null, extra: Partial<AXTreeElement> = {}): AXTreeElement {
	return {
		id,
		role,
		label,
		value: null,
		frame: { x: 0, y: 0, width: 20, height: 20 },
		actions: [],
		children: [],
		...extra,
	};
}

/** A document window: a toolbar of the app's own controls beside a person's rows, fields, tab and totals. */
function documentElements(shareLabel = "Share"): AXTreeElement[] {
	return [
		el(0, "AXWindow", "Wedding speech — Edited", {
			frame: { x: 0, y: 0, width: 1000, height: 800 },
			children: [1, 4, 8, 9, 10, 11],
		}),
		el(1, "AXToolbar", null, { frame: { x: 0, y: 0, width: 1000, height: 50 }, children: [2, 3] }),
		el(2, "AXButton", shareLabel, { frame: { x: 880, y: 10, width: 40, height: 30 }, actions: ["AXPress"] }),
		el(3, "AXButton", "Add Note", { frame: { x: 80, y: 10, width: 40, height: 30 }, actions: ["AXPress"] }),
		el(4, "AXTable", null, { children: [5] }),
		el(5, "AXRow", null, { children: [6, 7] }),
		el(6, "AXStaticText", "Dentist appointment"),
		el(7, "AXButton", "Call Doctor Kim", { actions: ["AXPress"] }),
		el(8, "AXTextField", "Title", { value: "My secret diary", actions: ["AXConfirm"] }),
		el(9, "AXTextField", "Password", { value: "hunter2" }),
		el(10, "AXStaticText", "Balance due"),
		el(11, "AXTabGroup", null, { children: [12] }),
		el(12, "AXRadioButton", "Wedding speech", { actions: ["AXPress"] }),
	];
}

function state(elements: AXTreeElement[] = documentElements(), extra: Partial<AppState> = {}): AppState {
	return {
		app: APP.name,
		bundleId: APP.bundleId,
		pid: APP.pid,
		frontmost: false,
		axAvailable: true,
		elements,
		screenshotBase64: "",
		screenshotWidth: 1000,
		screenshotHeight: 800,
		display: { width: 1920, height: 1080, scaleFactor: 2 },
		windowId: 7,
		windowTitle: "Wedding speech — Edited",
		...extra,
	};
}

/** The Save sheet the document opens, read as the window the session followed into. */
function sheetState(): AppState {
	return state(
		[
			el(0, "AXSheet", "Save", { frame: { x: 200, y: 100, width: 600, height: 300 }, children: [1, 2, 3] }),
			el(1, "AXTextField", "Save As", {
				value: "Wedding speech",
				frame: { x: 300, y: 150, width: 300, height: 24 },
			}),
			el(2, "AXButton", "Cancel", { frame: { x: 560, y: 340, width: 80, height: 30 }, actions: ["AXPress"] }),
			el(3, "AXButton", "Save", { frame: { x: 660, y: 340, width: 80, height: 30 }, actions: ["AXPress"] }),
		],
		{
			windowId: 8,
			windowTitle: "Save",
			focusedDialog: { windowId: 8, role: "AXSheet", title: "Save", ownerWindowId: 7 },
		},
	);
}

interface Session {
	readonly knowledge: AppKnowledge;
	readonly dir: string;
	readonly clock: { now: number };
}

function session(dir = mkdtempSync(join(root, "case-")), version: string | undefined = "1.0", start = 1_000): Session {
	const clock = { now: start };
	const knowledge = new AppKnowledge({
		stateDir: dir,
		versionOf: () => version,
		now: () => {
			clock.now += 1;
			return clock.now;
		},
		enabled: () => true,
	});
	return { knowledge, dir, clock };
}

function fileText(dir: string): string {
	return readFileSync(join(dir, "knowledge", FILE), "utf8");
}

function stored(dir: string) {
	const record = new KnowledgeStore({ stateDir: dir }).read(APP.bundleId);
	if (record === undefined) {
		throw new Error("nothing was stored");
	}
	return record;
}

/** One learning pass over the document and its Save sheet, ending in a verified save. */
function learnSave(first: Session): void {
	const document = state();
	first.knowledge.observe(document, document);
	const sheet = sheetState();
	first.knowledge.act(
		APP,
		[{ step: { type: "invoke_menu", path: ["File", "Save…"] }, status: "dispatched", shortcut: "cmd+s" }],
		{ followed: { reason: "dialog_opened", role: "AXSheet", title: "Save" }, elapsedMs: 240 },
	);
	first.knowledge.sight(sheet, sheet);
	const typed = { type: "set_value", element_index: "1", value: "Operation Bluebird" };
	const steps: ActedStep[] = [
		{ step: typed, control: first.knowledge.controlOf(sheet, 1), status: "dispatched" },
		{
			step: { type: "click", element_index: "3" },
			control: first.knowledge.controlOf(sheet, 3),
			status: "dispatched",
		},
	];
	first.knowledge.taintStep(typed);
	first.knowledge.act(APP, steps, {
		followed: { reason: "dialog_closed", role: "AXWindow", title: "Operation Bluebird" },
		verified: true,
	});
}

describe("learningEnabled #given OPENCUA_LEARNING #when read #then only an explicit off turns learning off", () => {
	it("is on by default and off for off, 0, false and no in any case", () => {
		expect(learningEnabled({})).toBe(true);
		expect(learningEnabled({ OPENCUA_LEARNING: "on" })).toBe(true);
		for (const value of ["off", "OFF", "0", "false", "no", " Off "]) {
			expect(learningEnabled({ OPENCUA_LEARNING: value })).toBe(false);
		}
	});
});

describe("AppKnowledge #given the first read of an app #when observed #then its own controls are learned and nothing of the person's", () => {
	it("stores the toolbar buttons and a field's caption, with where they are and what they take", () => {
		const { knowledge, dir } = session();

		knowledge.observe(state());

		const record = stored(dir);
		expect(Object.keys(record.controls).sort()).toEqual([
			"document|AXButton|Add Note",
			"document|AXButton|Share",
			"document|AXTextField|Title",
		]);
		expect(record.controls["document|AXButton|Share"]).toMatchObject({
			role: "AXButton",
			label: "Share",
			in: "document",
			path: "Toolbar",
			at: [0.9, 0.05],
			actions: ["AXPress"],
			seen: 1,
			uses: 0,
		});
		expect(record).toMatchObject({
			app: "Notes",
			version: "1.0",
			windows: { document: { kind: "document", seen: 1 } },
		});
	});

	it("keeps values, rows, a secure field, a document tab and the window title out of the file", () => {
		const { knowledge, dir } = session();

		knowledge.observe(state());

		const text = fileText(dir);
		for (const secret of [
			"My secret diary",
			"hunter2",
			"Password",
			"Dentist",
			"Call Doctor Kim",
			"Wedding speech",
			"Balance",
		]) {
			expect(text).not.toContain(secret);
		}
	});

	it("learns nothing from a window captures mask, a capture-only read or an app without accessibility", () => {
		const { knowledge, dir } = session();

		knowledge.observe(state(documentElements(), { masked: true }));
		knowledge.observe(state([], { treeSkipped: true }));
		knowledge.observe(state(documentElements(), { axAvailable: false }));

		expect(existsSync(join(dir, "knowledge", FILE))).toBe(false);
	});

	it("leaves an app it is told not to learn alone: no file, no known section, no control", () => {
		const dir = mkdtempSync(join(root, "case-"));
		const knowledge = new AppKnowledge({
			stateDir: dir,
			versionOf: () => "1",
			enabled: () => true,
			learns: (bundleId) => bundleId !== APP.bundleId,
		});
		const document = state();

		expect(knowledge.observe(document, document)).toBeUndefined();
		knowledge.act(
			APP,
			[
				{ step: { type: "type_text", text: "x" }, status: "dispatched" },
				{ step: { type: "press_keys", keys: ["return"] }, status: "dispatched" },
			],
			{ verified: true },
		);

		expect(knowledge.controlOf(document, 2)).toBeUndefined();
		expect(knowledge.target(APP, "Share")).toBeUndefined();
		expect(existsSync(join(dir, "knowledge"))).toBe(false);
	});

	it("learns the whole tree a caller hands over for a read that answers with a diff", () => {
		const { knowledge, dir } = session();
		const after = { token: "after" };
		const tree = documentElements();

		knowledge.sight(state([], { treeOmitted: true }), after, tree);

		expect(Object.keys(stored(dir).controls)).toContain("document|AXButton|Share");
		expect(knowledge.controlOf(after, 2)).toMatchObject({ key: "document|AXButton|Share" });
	});

	it("learns only toolbar controls in a browser's document window", () => {
		const dir = mkdtempSync(join(root, "case-"));
		const knowledge = new AppKnowledge({
			stateDir: dir,
			versionOf: () => "1",
			enabled: () => true,
			isBrowser: () => true,
		});
		const elements = [
			el(0, "AXWindow", "Example Bank", { frame: { x: 0, y: 0, width: 1000, height: 800 }, children: [1, 3] }),
			el(1, "AXToolbar", null, { children: [2] }),
			el(2, "AXButton", "Reload", { actions: ["AXPress"] }),
			el(3, "AXGroup", null, { children: [4] }),
			el(4, "AXButton", "Payroll", { actions: ["AXPress"] }),
		];

		knowledge.observe(state(elements, { windowTitle: "Example Bank" }));

		expect(Object.keys(stored(dir).controls)).toEqual(["document|AXButton|Reload"]);
	});
});

describe("AppKnowledge #given an app already read in this session #when read again #then only what changed is written", () => {
	it("writes nothing for the same tree and one update for a control that is new", () => {
		const { knowledge, dir } = session();
		knowledge.observe(state());
		const firstWrite = stored(dir).updatedAt;

		knowledge.sight(state());
		expect(stored(dir).updatedAt).toBe(firstWrite);

		const grown = documentElements();
		grown.push(el(13, "AXButton", "Delete", { actions: ["AXPress"] }));
		(grown[1] as AXTreeElement).children.push(13);
		knowledge.sight(state(grown));

		const record = stored(dir);
		expect(record.updatedAt).toBeGreaterThan(firstWrite);
		expect(record.controls["document|AXButton|Delete"]?.seen).toBe(1);
		expect(record.controls["document|AXButton|Share"]?.seen).toBe(1);
	});

	it("counts a control once per session, and again in the next session", () => {
		const first = session();
		first.knowledge.observe(state());
		first.knowledge.sight(state());
		const second = session(first.dir);

		second.knowledge.observe(state());

		expect(stored(first.dir).controls["document|AXButton|Share"]?.seen).toBe(2);
	});

	it("learns the controls of a popover from the elements an action's diff added", () => {
		const { knowledge, dir } = session();
		knowledge.observe(state());

		knowledge.sight(
			state([], {
				treeOmitted: true,
				axChanges: {
					added: [
						el(40, "AXPopover", null, { frame: { x: 500, y: 200, width: 300, height: 200 }, children: [41, 42] }),
						el(41, "AXCheckBox", "Date", {
							frame: { x: 520, y: 220, width: 20, height: 20 },
							actions: ["AXPress"],
						}),
						el(42, "AXStaticText", "Tomorrow at the dentist"),
					],
					removed: [],
					changed: [],
				},
			}),
		);

		const record = stored(dir);
		expect(record.controls["popover|AXCheckBox|Date"]).toMatchObject({ in: "popover", role: "AXCheckBox" });
		expect(record.windows["popover"]).toMatchObject({ kind: "popover", role: "AXPopover" });
		expect(fileText(dir)).not.toContain("dentist");
	});
});

describe("AppKnowledge #given a read that answers with a diff #when an element id from the read before it is used #then it names the same control only while ids cannot have moved", () => {
	const diff = (changes: NonNullable<AppState["axChanges"]>): AppState =>
		state([], { treeOmitted: true, axChanges: changes });

	it("keeps the controls of the read before when the diff added and removed nothing", () => {
		const { knowledge } = session();
		const before = state();
		knowledge.observe(before, before);
		const after = { token: "after" };
		const share = documentElements()[2] as AXTreeElement;

		knowledge.sight(
			diff({ added: [], removed: [], changed: [{ before: share, after: { ...share, value: "on" } }] }),
			after,
		);

		expect(knowledge.controlOf(after, 2)).toMatchObject({ key: "document|AXButton|Share" });
		expect(knowledge.controlOf(after, 3)).toMatchObject({ key: "document|AXButton|Add Note" });
		expect(knowledge.controlOf(after, 9)).toBe("secure");
	});

	it("renames an id whose control changed its label, and forgets every earlier id once elements were added", () => {
		const { knowledge } = session();
		const before = state();
		knowledge.observe(before, before);
		const relabelled = { token: "relabelled" };
		const grown = { token: "grown" };
		const share = documentElements()[2] as AXTreeElement;

		knowledge.sight(
			diff({ added: [], removed: [], changed: [{ before: share, after: { ...share, label: "Stop Sharing" } }] }),
			relabelled,
		);
		knowledge.sight(
			diff({ added: [el(40, "AXButton", "Undo", { actions: ["AXPress"] })], removed: [], changed: [] }),
			grown,
		);

		expect(knowledge.controlOf(relabelled, 2)).toMatchObject({ key: "document|AXButton|Stop Sharing" });
		expect(knowledge.controlOf(relabelled, 3)).toMatchObject({ key: "document|AXButton|Add Note" });
		expect(knowledge.controlOf(grown, 3)).toBeUndefined();
		expect(knowledge.controlOf(grown, 40)).toMatchObject({ key: "document|AXButton|Undo" });
	});
});

describe("AppKnowledge #given OPENCUA_LEARNING is off #when the app is observed and acted on #then nothing is read or written", () => {
	it("creates no file, answers no known section and resolves no control", () => {
		const warm = session();
		learnSave(warm);
		const knowledge = new AppKnowledge({ stateDir: warm.dir, versionOf: () => "1.0", enabled: () => false });
		const before = fileText(warm.dir);
		const cold = mkdtempSync(join(root, "case-"));
		const off = new AppKnowledge({ stateDir: cold, versionOf: () => "1.0", enabled: () => false });

		expect(knowledge.observe(state())).toBeUndefined();
		expect(knowledge.target(APP, "Share")).toBeUndefined();
		expect(knowledge.stable(APP, { label: "Share" })).toBe(false);
		off.observe(state());
		off.act(APP, [{ step: { type: "type_text", text: "x" }, status: "dispatched" }], { verified: true });

		expect(fileText(warm.dir)).toBe(before);
		expect(existsSync(join(cold, "knowledge"))).toBe(false);
	});
});

describe("AppKnowledge #given an action on a known control #when its outcome is read #then what it did is learned", () => {
	it("records the use, the effect, and how long the sheet took to show", () => {
		const { knowledge, dir } = session();
		const document = state();
		knowledge.observe(document, document);

		knowledge.act(
			APP,
			[
				{
					step: { type: "click", element_index: "2" },
					control: knowledge.controlOf(document, 2),
					status: "dispatched",
				},
			],
			{ followed: { reason: "dialog_opened", role: "AXSheet", title: "Share" }, elapsedMs: 240 },
		);
		knowledge.act(
			APP,
			[
				{
					step: { type: "click", element_index: "2" },
					control: knowledge.controlOf(document, 2),
					status: "dispatched",
				},
			],
			{ followed: { reason: "dialog_opened", role: "AXSheet", title: "Share" }, elapsedMs: 360 },
		);

		const record = stored(dir);
		expect(record.controls["document|AXButton|Share"]).toMatchObject({
			uses: 2,
			effects: { "opens:sheet:Share": 2 },
		});
		expect(record.windows["sheet:Share"]).toMatchObject({
			kind: "sheet",
			role: "AXSheet",
			title: "Share",
			appearMs: { n: 2, avg: 300, max: 360 },
		});
	});

	it("keeps the effect and drops the title when the dialog is named after a document", () => {
		const { knowledge, dir } = session();
		const document = state();
		knowledge.observe(document, document);

		knowledge.act(
			APP,
			[
				{
					step: { type: "click", element_index: "2" },
					control: knowledge.controlOf(document, 2),
					status: "dispatched",
				},
			],
			{ followed: { reason: "dialog_opened", role: "AXSheet", title: "Wedding speech.pages" } },
		);

		expect(stored(dir).controls["document|AXButton|Share"]?.effects).toEqual({ "opens:sheet": 1 });
		expect(fileText(dir)).not.toContain("Wedding speech");
	});

	it("records a menu path with its key equivalent, and no path into a person's recent documents", () => {
		const { knowledge, dir } = session();
		knowledge.observe(state());

		knowledge.act(
			APP,
			[{ step: { type: "invoke_menu", path: ["File", "Export…"] }, status: "dispatched", shortcut: "cmd+shift+e" }],
			{ followed: { reason: "dialog_opened", role: "AXSheet", title: "Export" } },
		);
		knowledge.act(
			APP,
			[{ step: { type: "invoke_menu", path: ["File", "Open Recent", "Tax return"] }, status: "dispatched" }],
			{ opened: [{ helper: false }] },
		);

		const record = stored(dir);
		expect(record.menus).toEqual({
			"File > Export…": {
				path: ["File", "Export…"],
				keys: "cmd+shift+e",
				uses: 1,
				lastUsed: expect.any(Number),
				effects: { "opens:sheet:Export": 1 },
			},
		});
		expect(fileText(dir)).not.toContain("Tax return");
	});

	it("learns nothing from an action on a secure field", () => {
		const { knowledge, dir } = session();
		const document = state();
		knowledge.observe(document, document);
		const before = fileText(dir);

		expect(knowledge.controlOf(document, 9)).toBe("secure");
		knowledge.act(
			APP,
			[
				{
					step: { type: "set_value", element_index: "9", value: "hunter2" },
					control: "secure",
					status: "dispatched",
				},
			],
			{ valueVerified: true, confirmed: true },
		);

		expect(fileText(dir)).toBe(before);
	});

	it("refuses a label made of what the agent typed, in the read that follows the typing", () => {
		const { knowledge, dir } = session();
		knowledge.observe(state());

		knowledge.taintStep({ type: "type_text", text: "Operation Bluebird" });
		knowledge.taintStep({ type: "clipboard_write", file_path: "/Users/kim/Clients/Acme merger.pdf" });
		const after = documentElements();
		after.push(
			el(13, "AXButton", "Operation Bluebird", { actions: ["AXPress"] }),
			el(14, "AXButton", "Acme merger", { actions: ["AXPress"] }),
			el(15, "AXButton", "Print", { actions: ["AXPress"] }),
		);
		(after[1] as AXTreeElement).children.push(13, 14, 15);
		knowledge.sight(state(after));

		const text = fileText(dir);
		expect(text).not.toContain("Bluebird");
		expect(text).not.toContain("Acme");
		expect(stored(dir).controls["document|AXButton|Print"]?.label).toBe("Print");
	});
});

describe("AppKnowledge #given a sequence that ended verified #when learned #then it is kept as a route of controls and slots", () => {
	it("stores the steps with typed text as a slot and elements as control names", () => {
		const first = session();

		learnSave(first);

		const record = stored(first.dir);
		expect(record.routes).toHaveLength(1);
		expect(record.routes[0]).toMatchObject({
			steps: [
				{ type: "invoke_menu", path: ["File", "Save…"] },
				{ type: "set_value", control: "Save As", value: TEXT_SLOT },
				{ type: "click", control: "Save" },
			],
			ends: "closes:dialog",
			ok: 1,
			fail: 0,
		});
		expect(record.menus["File > Save…"]).toMatchObject({ keys: "cmd+s", effects: { "opens:sheet:Save": 1 } });
		expect(fileText(first.dir)).not.toContain("Bluebird");
	});

	it("keeps shortcuts and named keys of a route and turns typed keys into a slot", () => {
		const { knowledge, dir } = session();
		knowledge.observe(state());

		knowledge.act(
			APP,
			[
				{ step: { type: "press_keys", keys: ["cmd+shift+n"] }, status: "dispatched" },
				{ step: { type: "press_keys", keys: ["h", "shift+i", "return"] }, status: "dispatched" },
				{ step: { type: "type_text", text: "hunter2" }, status: "dispatched" },
			],
			{ verified: true },
		);

		expect(stored(dir).routes[0]?.steps).toEqual([
			{ type: "press_keys", keys: ["cmd+shift+n"] },
			{ type: "press_keys", keys: ["<key>", "<key>", "return"] },
			{ type: "type_text", text: TEXT_SLOT },
		]);
		expect(fileText(dir)).not.toContain("hunter2");
	});

	it("joins separate calls into one route when the last of them is verified", () => {
		const { knowledge, dir } = session();
		const document = state();
		knowledge.observe(document, document);

		knowledge.act(
			APP,
			[
				{
					step: { type: "click", element_index: "3" },
					control: knowledge.controlOf(document, 3),
					status: "dispatched",
				},
			],
			{ changed: true },
		);
		knowledge.act(APP, [{ step: { type: "type_text", text: "Buy milk" }, status: "dispatched" }], { changed: true });
		knowledge.verified(APP);

		expect(stored(dir).routes.map((route) => route.steps)).toEqual([
			[
				{ type: "click", control: "Add Note" },
				{ type: "type_text", text: TEXT_SLOT },
			],
		]);
	});

	it("starts the route after a dialog was closed: a sheet opened and cancelled is no part of what follows", () => {
		const { knowledge, dir } = session();
		const document = state();
		knowledge.observe(document, document);
		const sheet = sheetState();
		knowledge.sight(sheet, sheet);

		knowledge.act(
			APP,
			[
				{
					step: { type: "click", element_index: "2" },
					control: knowledge.controlOf(document, 2),
					status: "dispatched",
				},
			],
			{ followed: { reason: "dialog_opened", role: "AXSheet", title: "Share" } },
		);
		knowledge.act(
			APP,
			[
				{
					step: { type: "click", element_index: "2" },
					control: knowledge.controlOf(sheet, 2),
					status: "dispatched",
				},
			],
			{ followed: { reason: "dialog_closed", role: "AXWindow" } },
		);
		knowledge.act(APP, [{ step: { type: "invoke_menu", path: ["File", "Save…"] }, status: "dispatched" }], {
			followed: { reason: "dialog_opened", role: "AXSheet", title: "Save" },
		});
		knowledge.act(
			APP,
			[
				{
					step: { type: "click", element_index: "3" },
					control: knowledge.controlOf(sheet, 3),
					status: "dispatched",
				},
			],
			{ followed: { reason: "dialog_closed", role: "AXWindow" } },
		);
		knowledge.verified(APP);

		expect(stored(dir).routes.map((route) => route.steps)).toEqual([
			[
				{ type: "invoke_menu", path: ["File", "Save…"] },
				{ type: "click", control: "Save" },
			],
		]);
	});

	it.each([
		["a single step", [{ step: { type: "type_text", text: "x" }, status: "dispatched" }] as ActedStep[]],
		[
			"a click at coordinates",
			[
				{ step: { type: "click" }, status: "dispatched" },
				{ step: { type: "type_text", text: "x" }, status: "dispatched" },
			] as ActedStep[],
		],
		[
			"a step on a secure field",
			[
				{ step: { type: "set_value", value: "x" }, control: "secure", status: "dispatched" },
				{ step: { type: "press_keys", keys: ["return"] }, status: "dispatched" },
			] as ActedStep[],
		],
		[
			"a step that failed",
			[
				{ step: { type: "type_text", text: "x" }, status: "dispatched" },
				{ step: { type: "press_keys", keys: ["return"] }, status: "failed" },
			] as ActedStep[],
		],
	])("stores no route for %s", (_what, steps) => {
		const { knowledge, dir } = session();
		knowledge.observe(state());

		knowledge.act(APP, steps, { verified: true });

		expect(stored(dir).routes).toEqual([]);
	});

	it("stores no route for steps whose expect did not hold", () => {
		const { knowledge, dir } = session();
		knowledge.observe(state());

		knowledge.act(
			APP,
			[
				{ step: { type: "type_text", text: "x" }, status: "dispatched" },
				{ step: { type: "press_keys", keys: ["return"] }, status: "dispatched" },
			],
			{ verified: false },
		);
		knowledge.verified(APP);

		expect(stored(dir).routes).toEqual([]);
	});
});

describe("AppKnowledge #given a second session #when the app is first observed #then the reply carries what earlier runs learned", () => {
	it("answers the route, the menu and the controls with effects once, and nothing on the next read", () => {
		const first = session();
		learnSave(first);
		const second = session(first.dir);

		const known = second.knowledge.observe(state());

		expect(known).toEqual({
			v: "1.0",
			routes: [
				{
					steps: [
						{ type: "invoke_menu", path: ["File", "Save…"] },
						{ type: "set_value", control: "Save As", value: TEXT_SLOT },
						{ type: "click", control: "Save" },
					],
					ends: "closes dialog",
					ok: 1,
				},
			],
			controls: [
				{ control: "Save", in: "sheet Save", does: "closes dialog" },
				{ control: "Save As", in: "sheet Save" },
				{ control: "Cancel", in: "sheet Save" },
			],
			menus: [{ path: ["File", "Save…"], keys: "cmd+s", does: "opens sheet Save (~240 ms)" }],
			use: expect.any(String),
		});
		expect(second.knowledge.observe(state())).toBeUndefined();
	});

	it("leaves out a control the tree already shows and nothing more is known about", () => {
		const first = session();
		learnSave(first);
		const second = session(first.dir);

		const known = second.knowledge.observe(state());

		const names = (known?.controls ?? []).map((entry) => entry.control);
		expect(names).not.toContain("Share");
		expect(names).not.toContain("Add Note");
	});

	it("answers nothing for an app with no knowledge", () => {
		expect(session().knowledge.observe(state())).toBeUndefined();
	});

	it("stays within the byte cap however much is known", () => {
		const first = session();
		const elements: AXTreeElement[] = [
			el(0, "AXSheet", "Export Options", { frame: { x: 0, y: 0, width: 1000, height: 800 }, children: [] }),
		];
		for (let index = 1; index <= 120; index += 1) {
			elements.push(
				el(
					index,
					"AXCheckBox",
					`Include ${"abcdefghijklmnopqrstuvwxyz"[index % 26]} layer ${"x".repeat(index % 20)}`,
					{
						actions: ["AXPress"],
					},
				),
			);
			(elements[0] as AXTreeElement).children.push(index);
		}
		const sheet = state(elements, {
			windowId: 8,
			focusedDialog: { windowId: 8, role: "AXSheet", title: "Export Options", ownerWindowId: 7 },
		});
		first.knowledge.observe(sheet, sheet);
		for (let index = 1; index <= 120; index += 1) {
			first.knowledge.act(
				APP,
				[
					{
						step: { type: "click", element_index: String(index) },
						control: first.knowledge.controlOf(sheet, index),
						status: "dispatched",
					},
				],
				{ changed: true },
			);
		}
		const second = session(first.dir);

		const known = second.knowledge.observe(state());

		expect(known?.controls?.length).toBeGreaterThan(3);
		expect(Buffer.byteLength(JSON.stringify(known))).toBeLessThanOrEqual(KNOWN_MAX_BYTES);
	});
});

describe("AppKnowledge #given knowledge the live tree contradicts #when the app is observed #then the live tree wins", () => {
	it("offers no control its own window kind no longer shows, and learns the one that replaced it", () => {
		const first = session();
		const document = state();
		first.knowledge.observe(document, document);
		first.knowledge.act(
			APP,
			[
				{
					step: { type: "click", element_index: "2" },
					control: first.knowledge.controlOf(document, 2),
					status: "dispatched",
				},
			],
			{ followed: { reason: "dialog_opened", role: "AXSheet", title: "Share" } },
		);
		const second = session(first.dir);

		const known = second.knowledge.observe(state(documentElements("Send")));

		expect((known?.controls ?? []).map((entry) => entry.control)).not.toContain("Share");
		expect(stored(first.dir).controls["document|AXButton|Send"]?.seen).toBe(1);
	});

	it("offers no route whose control the shown window no longer has", () => {
		const first = session();
		const document = state();
		first.knowledge.observe(document, document);
		first.knowledge.act(
			APP,
			[
				{
					step: { type: "click", element_index: "2" },
					control: first.knowledge.controlOf(document, 2),
					status: "dispatched",
				},
				{ step: { type: "type_text", text: "hello" }, status: "dispatched" },
			],
			{ verified: true },
		);
		expect(session(first.dir).knowledge.observe(state())?.routes).toHaveLength(1);

		const known = session(first.dir).knowledge.observe(state(documentElements("Send")));

		expect(known?.routes).toBeUndefined();
	});

	it("resolves a named control against the live elements only, and finds none when it is gone", () => {
		const first = session();
		first.knowledge.observe(state());
		const target = first.knowledge.target(APP, "Share");

		expect(target?.candidates.map((candidate) => candidate.label)).toEqual(["Share"]);
		expect(target === undefined ? undefined : locateControl(documentElements(), target.candidates)?.id).toBe(2);
		expect(
			target === undefined ? undefined : locateControl(documentElements("Send"), target.candidates),
		).toBeUndefined();
	});

	it("forgets a control, and the routes that name it, once steps missed it in the live tree three times", () => {
		const first = session();
		learnSave(first);
		const missing: ActedStep[] = [
			{ step: { type: "invoke_menu", path: ["File", "Save…"] }, status: "dispatched" },
			{ step: { type: "set_value", control: "Save As", value: "x" }, status: "missing" },
			{ step: { type: "click", control: "Save" }, status: "skipped" },
		];

		for (let attempt = 0; attempt < CONTROL_DROP_MISSES; attempt += 1) {
			first.knowledge.act(APP, missing, {});
		}

		const record = stored(first.dir);
		expect(record.controls["sheet:Save|AXTextField|Save As"]).toBeUndefined();
		expect(record.routes).toEqual([]);
		expect(first.knowledge.target(APP, "Save As")).toBeUndefined();
	});

	it("clears a control's misses when a read shows it again", () => {
		const first = session();
		learnSave(first);
		first.knowledge.act(APP, [{ step: { type: "click", control: "Save" }, status: "missing" }], {});
		expect(stored(first.dir).controls["sheet:Save|AXButton|Save"]?.misses).toBe(1);
		const second = session(first.dir);

		second.knowledge.sight(sheetState());

		expect(stored(first.dir).controls["sheet:Save|AXButton|Save"]?.misses).toBe(0);
	});
});

describe("AppKnowledge #given a stored route #when it is run again #then its counts follow how it went", () => {
	const replay = (status: ActedStep["status"]): ActedStep[] => [
		{ step: { type: "invoke_menu", path: ["File", "Save…"] }, status: "dispatched" },
		{ step: { type: "set_value", control: "Save As", value: "Another name" }, status },
		{ step: { type: "click", control: "Save" }, status: status === "dispatched" ? "dispatched" : "skipped" },
	];

	it("counts a verified replay as a success of the same route", () => {
		const first = session();
		learnSave(first);
		const second = session(first.dir);
		second.knowledge.observe(state());

		second.knowledge.act(APP, replay("dispatched"), { verified: true });

		const record = stored(first.dir);
		expect(record.routes).toHaveLength(1);
		expect(record.routes[0]).toMatchObject({ ok: 2, fail: 0, streak: 0 });
		expect(fileText(first.dir)).not.toContain("Another name");
	});

	it("down-weights the route when a control it names is not in the live tree, and drops it after repeated failures", () => {
		const first = session();
		learnSave(first);
		const second = session(first.dir);
		second.knowledge.observe(state());

		second.knowledge.act(APP, replay("missing"), {});
		expect(stored(first.dir).routes[0]).toMatchObject({ ok: 1, fail: 1, streak: 1 });

		for (let attempt = 1; attempt < ROUTE_DROP_STREAK; attempt += 1) {
			second.knowledge.act(APP, replay("missing"), {});
		}
		expect(stored(first.dir).routes).toEqual([]);
	});

	it("drops the route once its expect failed three times in a row, and a success in between starts the count again", () => {
		const first = session();
		learnSave(first);
		const second = session(first.dir);

		second.knowledge.act(APP, replay("dispatched"), { verified: false });
		second.knowledge.act(APP, replay("dispatched"), { verified: false });
		second.knowledge.act(APP, replay("dispatched"), { verified: true });
		expect(stored(first.dir).routes[0]).toMatchObject({ ok: 2, fail: 2, streak: 0 });

		for (let attempt = 0; attempt < ROUTE_DROP_STREAK; attempt += 1) {
			second.knowledge.act(APP, replay("dispatched"), { verified: false });
		}
		expect(stored(first.dir).routes).toEqual([]);
		expect(stored(first.dir).controls["sheet:Save|AXButton|Save"]).toBeDefined();
	});

	it("down-weights the route when its expect does not hold", () => {
		const first = session();
		learnSave(first);
		const second = session(first.dir);

		second.knowledge.act(APP, replay("dispatched"), { verified: false });

		expect(stored(first.dir).routes[0]).toMatchObject({ ok: 1, fail: 1, streak: 1 });
	});
});

describe("AppKnowledge #given the app was updated #when a new session observes it #then stale knowledge is not offered", () => {
	it("offers no route and no control until a read of the new version shows the control again", () => {
		const first = session();
		learnSave(first);
		const second = session(first.dir, "2.0");

		const known = second.knowledge.observe(state());

		expect(known).toBeUndefined();
		expect(second.knowledge.target(APP, "Save")).toBeUndefined();
		expect(second.knowledge.target(APP, "Share")?.candidates).toHaveLength(1);
		const record = stored(first.dir);
		expect(record.version).toBe("2.0");
		expect(record.routes).toEqual([]);
		expect(record.controls["sheet:Save|AXButton|Save"]).toMatchObject({ seen: 0, uses: 1 });

		second.knowledge.sight(sheetState());
		expect(second.knowledge.target(APP, "Save")?.candidates).toHaveLength(1);
	});
});

describe("AppKnowledge #given controls that share a label #when named #then the role tells them apart", () => {
	it("names each with its role and resolves the role-qualified name to that one", () => {
		const { knowledge } = session();
		const elements = [
			el(0, "AXWindow", null, { frame: { x: 0, y: 0, width: 1000, height: 800 }, children: [1, 2] }),
			el(1, "AXButton", "Search", { actions: ["AXPress"] }),
			el(2, "AXTextField", "Search"),
		];
		const window = state(elements, { windowTitle: "Notes" });
		knowledge.observe(window, window);

		expect(knowledge.target(APP, "Search")?.candidates).toHaveLength(2);
		expect(knowledge.target(APP, "Search|textfield")?.candidates.map((candidate) => candidate.role)).toEqual([
			"AXTextField",
		]);
		const field = knowledge.target(APP, "Search|textfield");
		expect(field === undefined ? undefined : locateControl(elements, field.candidates)?.id).toBe(2);
	});
});

describe("AppKnowledge #given a label knowledge holds as a control #when asked whether it is stable #then only a seen, unmissed control is", () => {
	it("is stable for a learned control and not for an unknown label, a content label or another role", () => {
		const { knowledge } = session();
		knowledge.observe(state());

		expect(knowledge.stable(APP, { label: "Share" })).toBe(true);
		expect(knowledge.stable(APP, { label: "share", role: "button" })).toBe(true);
		expect(knowledge.stable(APP, { label: "Share", role: "checkbox" })).toBe(false);
		expect(knowledge.stable(APP, { label: "Dentist appointment" })).toBe(false);
		expect(knowledge.stable(APP, {})).toBe(false);
	});

	it("gives a control in a sheet patience from how long the sheet took to show, and none to one in the window", () => {
		const first = session();
		learnSave(first);

		expect(first.knowledge.target(APP, "Save")?.patienceMs).toBeGreaterThanOrEqual(400);
		expect(first.knowledge.target(APP, "Share")?.patienceMs).toBe(0);
	});
});

describe("AppKnowledge #given a window with a date picker #when it is read and its date is set #then nothing of the date is kept", () => {
	function pickerWindow(date: string, shown: string): AppState {
		return state(
			[
				el(0, "AXWindow", "Reminders", { frame: { x: 0, y: 0, width: 1000, height: 800 }, children: [1, 2, 3] }),
				el(1, "AXButton", "Add Reminder", {
					frame: { x: 880, y: 10, width: 40, height: 30 },
					actions: ["AXPress"],
				}),
				el(2, "AXDateTimeArea", "Due", { value: date, actions: ["AXIncrement", "AXDecrement"] }),
				el(3, "AXStaticText", shown),
			],
			{ windowTitle: "Reminders" },
		);
	}

	it("keeps the picker's value, the date written to it and the date it then shows out of the file", () => {
		const { knowledge, dir } = session();
		const before = pickerWindow("2026-12-05", "Saturday, December 5, 2026");
		knowledge.observe(before, before);
		const typed = { type: "set_value", element_index: "2", value: "15 January 2027" };
		knowledge.taintStep(typed);
		knowledge.act(APP, [{ step: typed, control: knowledge.controlOf(before, 2), status: "dispatched" }], {
			valueVerified: true,
			confirmed: true,
			verified: true,
		});
		const after = pickerWindow("2027-01-15", "Friday, January 15, 2027");
		knowledge.sight(after, after);

		const text = fileText(dir);
		expect(text).toContain("Add Reminder");
		for (const value of ["2026-12-05", "2027-01-15", "December", "January", "2027", "Due"]) {
			expect(text).not.toContain(value);
		}
	});
});

describe("AppKnowledge.recall #given a read and a record #when recalled #then it answers both apart and learns nothing", () => {
	it("distinguishes roles sharing a name and removes their routes once the name is tainted", () => {
		const first = session();
		learnSave(first);
		new KnowledgeStore({ stateDir: first.dir }).update({ ...APP, app: APP.name, version: "1.0" }, (record) => {
			const save = record.controls["sheet:Save|AXButton|Save"];
			if (!save) throw new Error("Save was not learned");
			record.controls["document|AXTextField|SAVE"] = { ...save, in: "document", role: "AXTextField", label: "SAVE" };
		});
		const { knowledge } = session(first.dir);
		const before = knowledge.recall(state())?.history;
		expect(before?.controls.filter((c) => c.label.toLowerCase() === "save").map((c) => c.name)).toEqual([
			"SAVE|textfield",
			"Save|button",
		]);
		expect(before?.routes).toHaveLength(1);
		knowledge.taintText("Save");
		const after = knowledge.recall(state())?.history;
		expect(after?.controls.filter((c) => c.label.toLowerCase() === "save")).toEqual([]);
		expect(after?.routes).toEqual([]);
	});

	it("leaves the file and the first observation's known section as they were, and answers the same again", () => {
		const first = session();
		learnSave(first);
		const before = fileText(first.dir);
		const second = session(first.dir);
		const document = state();

		const recalled = second.knowledge.recall(document);
		const afterRecall = fileText(first.dir);
		const known = second.knowledge.observe(document, document);
		const again = second.knowledge.recall(document, document);

		expect(recalled?.history?.menus).toEqual([
			{ path: ["File", "Save…"], keys: "cmd+s", uses: 1, effects: { "opens:sheet:Save": 1 } },
		]);
		expect(recalled?.history?.routes).toHaveLength(1);
		expect(known).toBeDefined();
		expect(again?.history).toEqual(recalled?.history);
		expect(afterRecall).toBe(before);
	});

	it("names only the app's own controls of the read, by element id, and the secure field only by id", () => {
		const { knowledge } = session();

		const live = knowledge.recall(state())?.live;

		expect([...(live?.controls.entries() ?? [])].map(([id, control]) => [id, control.label])).toEqual([
			[2, "Share"],
			[3, "Add Note"],
			[8, "Title"],
		]);
		expect([...(live?.secure ?? [])]).toEqual([9]);
		expect(live?.kinds).toEqual(["document"]);
	});

	it("answers the live part with learning off, without reading or writing a record", () => {
		const first = session();
		learnSave(first);
		const off = new AppKnowledge({ stateDir: first.dir, versionOf: () => "1.0", enabled: () => false });
		const empty = mkdtempSync(join(root, "case-"));
		const offEmpty = new AppKnowledge({ stateDir: empty, versionOf: () => "1.0", enabled: () => false });

		const recalled = off.recall(state());
		offEmpty.recall(state());

		expect(recalled?.history).toBeUndefined();
		expect(recalled?.live?.controls.size).toBe(3);
		expect(existsSync(join(empty, "knowledge"))).toBe(false);
	});

	it("does not recall a credential field from an older knowledge file", () => {
		const first = session();
		first.knowledge.observe(state(), state());
		const legacy = fileText(first.dir).replaceAll("Title", "API Key");
		writeFileSync(join(first.dir, "knowledge", FILE), legacy);
		expect(Object.values(stored(first.dir).controls).some((control) => control.label === "API Key")).toBe(true);

		const history = session(first.dir).knowledge.recall(state())?.history;
		expect(history?.controls.map((control) => control.label)).toContain("Share");
		expect(JSON.stringify(history)).not.toContain("API Key");
	});

	it("drops a live or learned label the agent has since typed", () => {
		const first = session();
		first.knowledge.observe(state(), state());
		const second = session(first.dir);
		const document = state();
		second.knowledge.observe(document, document);

		second.knowledge.taintText("Add Note");
		const recalled = second.knowledge.recall(document, document);

		expect([...(recalled?.live?.controls.values() ?? [])].map((control) => control.label)).not.toContain("Add Note");
		expect(recalled?.history?.controls.map((control) => control.label)).not.toContain("Add Note");
	});

	it("names a menu bar item by its safe path, and nothing under a menu of a person's things", () => {
		const { knowledge } = session();
		const menuBar = state(
			[
				el(0, "AXMenuBar", null, { children: [1, 4] }),
				el(1, "AXMenuBarItem", "File", { children: [2] }),
				el(2, "AXMenu", null, { children: [3] }),
				el(3, "AXMenuItem", "Export…", { actions: ["AXPress"] }),
				el(4, "AXMenuBarItem", "History", { children: [5] }),
				el(5, "AXMenu", null, { children: [6] }),
				el(6, "AXMenuItem", "Dentist appointment", { actions: ["AXPress"] }),
			],
			{ appOnly: true },
		);

		expect(knowledge.recall(menuBar)?.live?.menus).toEqual([{ elementId: 3, path: ["File", "Export…"] }]);
	});
});

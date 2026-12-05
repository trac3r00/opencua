import { beforeEach, describe, expect, it, mock } from "bun:test";

interface FakeElement {
	readonly role: string;
	readonly subrole?: string;
	readonly title?: string;
	readonly parent?: FakeElement;
	readonly frame?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number };
	readonly windowId?: number;
}

const window: FakeElement = { role: "AXWindow" };
const content: FakeElement = { role: "AXGroup", parent: window };
const button: FakeElement = { role: "AXButton", title: "Save", parent: content };
const buttonLabel: FakeElement = { role: "AXStaticText", parent: button };
const sheet: FakeElement = { role: "AXSheet", parent: window };
const sheetButton: FakeElement = { role: "AXButton", title: "Cancel", parent: sheet };
const app = { role: "AXApplication" };
const menuBar: FakeElement = { role: "AXMenuBar" };
const menuBarItem: FakeElement = { role: "AXMenuBarItem", title: "File", parent: menuBar };

// TextEdit's Save sheet with Go to Folder open, as read live: the app's own sheet windows (34141, 34154) and, drawn
// exactly over each, the panel service's windows (34142, 34153) that hold what the panel shows.
const SAVE_FRAME = { x: 2731, y: 172, width: 880, height: 448 };
const GO_TO_FRAME = { x: 2941, y: 265, width: 460, height: 183 };
const documentWindow: FakeElement = { role: "AXWindow", subrole: "AXStandardWindow", windowId: 34135 };
const saveSheet: FakeElement = { role: "AXSheet", parent: documentWindow, frame: SAVE_FRAME, windowId: 34141 };
const saveContent: FakeElement = { role: "AXSplitGroup", parent: saveSheet, frame: SAVE_FRAME, windowId: 34142 };
const saveNameField: FakeElement = { role: "AXTextField", parent: saveContent, windowId: 34142 };
const goToSheet: FakeElement = { role: "AXSheet", parent: saveSheet, frame: GO_TO_FRAME, windowId: 34154 };
const GO_TO_FIELD_FRAME = { x: 2956, y: 272, width: 344, height: 22 };
const goToField: FakeElement = { role: "AXTextField", parent: goToSheet, frame: GO_TO_FIELD_FRAME };
const goToTable: FakeElement = { role: "AXTable", parent: goToSheet };
const goToRow: FakeElement = { role: "AXRow", parent: goToTable };
const serviceApp: FakeElement = { role: "AXApplication" };
const serviceSaveWindow: FakeElement = {
	role: "AXWindow",
	subrole: "AXSystemDialog",
	title: "Save",
	parent: serviceApp,
	frame: SAVE_FRAME,
	windowId: 34142,
};
const serviceGoToSheet: FakeElement = {
	role: "AXSheet",
	parent: serviceSaveWindow,
	frame: GO_TO_FRAME,
	windowId: 34153,
};
const serviceGoToField: FakeElement = { role: "AXTextField", parent: serviceGoToSheet, frame: GO_TO_FIELD_FRAME };
const serviceSaveContent: FakeElement = { role: "AXSplitGroup", parent: serviceSaveWindow, frame: SAVE_FRAME };

const native = { hit: null as FakeElement | null, status: 0, target: button, hidden: false, hitTests: 0 };

mock.module("./koffi.js", () => ({
	koffi: {
		load: () => ({
			func: (signature: string) =>
				signature.includes("AXUIElementCopyElementAtPosition")
					? (_app: unknown, _x: number, _y: number, out: Array<FakeElement | null>) => {
							native.hitTests += 1;
							out[0] = native.hit;
							return native.status;
						}
					: (left: unknown, right: unknown) => left === right,
		}),
	},
}));
mock.module("./corefoundation.js", () => ({
	cfRetain: (reference: unknown) => reference,
	cfRelease: () => undefined,
	isCFString: (reference: unknown) => typeof reference === "string",
	fromCFString: (reference: string) => reference,
}));
mock.module("./accessibility.js", () => ({
	createApplicationElement: () => app,
	refetchElement: () => native.target,
	releaseAXElement: () => undefined,
	copyOptionalAttributeValue: (element: FakeElement, attribute: string) =>
		attribute === "AXParent"
			? (element.parent ?? null)
			: attribute === "AXRole"
				? element.role
				: attribute === "AXSubrole"
					? (element.subrole ?? null)
					: attribute === "AXTitle"
						? (element.title ?? null)
						: null,
	elementFrame: (element: FakeElement) => element.frame,
	windowIdOf: (element: FakeElement) => element.windowId,
}));

mock.module("./workspace.js", () => ({ applicationIsHidden: () => native.hidden }));

const { elementHitAtPoint } = await import("./ax-hit-test.js");
const point = { x: 100, y: 200 };

describe("#given an observed button #when the app hit-tests the click point", () => {
	beforeEach(() => {
		native.status = 0;
		native.target = button;
		native.hidden = false;
		native.hitTests = 0;
	});

	it("#when the hit is the button itself #then it is the target", () => {
		native.hit = button;
		expect(elementHitAtPoint(1, 9, point)).toEqual({ hit: "target" });
	});

	it("#when the hit is the button's own static text #then it still is the target", () => {
		native.hit = buttonLabel;
		expect(elementHitAtPoint(1, 9, point)).toEqual({ hit: "target" });
	});

	it("#when the hit is the button's own container #then it is not refused", () => {
		native.hit = content;
		expect(elementHitAtPoint(1, 9, point)).toEqual({ hit: "target" });
	});

	it("#when a sheet's button is at the point #then the button is covered, named with the sheet", () => {
		native.hit = sheetButton;
		expect(elementHitAtPoint(1, 9, point)).toEqual({
			hit: "covered",
			role: "AXButton",
			label: "Cancel",
			within: "AXSheet",
		});
	});

	it("#when the app's own menu bar answers at the point #then nothing is said to cover the button", () => {
		for (const hit of [menuBar, menuBarItem]) {
			native.hit = hit;
			expect(elementHitAtPoint(1, 9, point)).toEqual({ hit: "unknown" });
		}
	});

	it("#when the app is hidden #then no window of it is drawn to cover anything and nothing is hit-tested", () => {
		native.hidden = true;
		native.hit = sheetButton;
		expect(elementHitAtPoint(1, 9, point)).toEqual({ hit: "unknown" });
		expect(native.hitTests).toBe(0);
	});

	it("#when accessibility cannot answer at the point #then the answer is unknown", () => {
		native.hit = null;
		native.status = -25204;
		expect(elementHitAtPoint(1, 9, point)).toEqual({ hit: "unknown" });
	});
});

describe("#given a Save sheet with Go to Folder open, each drawn by the panel service over the app's own sheet window", () => {
	beforeEach(() => {
		native.status = 0;
		native.hidden = false;
	});

	it("#when the hit test answers the Save panel's content under the Go to sheet #then the Go to field is not called covered", () => {
		native.target = goToField;
		native.hit = saveContent;
		expect(elementHitAtPoint(1, 143, point)).toEqual({ hit: "unknown" });
	});

	it("#when the hit test answers the service's own Go to sheet #then a row of that sheet is the target", () => {
		native.target = goToRow;
		native.hit = serviceGoToSheet;
		expect(elementHitAtPoint(1, 159, point)).toEqual({ hit: "target" });
	});

	it("#when the hit test answers the service's own copy of the Go to field #then the field is the target, not covered by its own sheet", () => {
		native.target = goToField;
		native.hit = serviceGoToField;
		expect(elementHitAtPoint(1, 153, point)).toEqual({ hit: "target" });
	});

	it("#when the hit test answers the service's copy of the split group holding the Save name field #then the field is the target", () => {
		native.target = saveNameField;
		native.hit = serviceSaveContent;
		expect(elementHitAtPoint(1, 142, point)).toEqual({ hit: "target" });
	});

	it("#when the service's Go to field answers over the Save name field #then the name field is covered", () => {
		native.target = saveNameField;
		native.hit = serviceGoToField;
		expect(elementHitAtPoint(1, 142, point)).toEqual({ hit: "covered", role: "AXTextField", within: "AXSheet" });
	});

	it("#when the service's Go to sheet answers over the Save name field #then the field is covered by that sheet", () => {
		native.target = saveNameField;
		native.hit = serviceGoToSheet;
		expect(elementHitAtPoint(1, 132, point)).toEqual({ hit: "covered", role: "AXSheet", within: "AXSheet" });
	});

	it("#when another document's window of the same size answers #then it still covers the target", () => {
		const other: FakeElement = { role: "AXWindow", subrole: "AXStandardWindow", frame: SAVE_FRAME, windowId: 9 };
		const mine: FakeElement = { role: "AXWindow", subrole: "AXStandardWindow", frame: SAVE_FRAME, windowId: 8 };
		native.target = { role: "AXButton", parent: { role: "AXSheet", parent: mine } };
		native.hit = { role: "AXTextArea", parent: other };
		expect(elementHitAtPoint(1, 5, point)).toEqual({ hit: "covered", role: "AXTextArea" });
	});
});

describe("#given a Finder row, whose cells accessibility hands out as a new reference on every query", () => {
	const WINDOW_ID = 39964;
	const ROW_FRAME = { x: 154, y: 120, width: 727, height: 22 };
	const CELL_FRAME = { x: 160, y: 120, width: 300, height: 22 };
	const NAME_FRAME = { x: 186, y: 122, width: 120, height: 18 };
	const WINDOW_FRAME = { x: 100, y: 50, width: 800, height: 500 };
	const OUTLINE_FRAME = { x: 154, y: 92, width: 727, height: 292 };
	/** The window, its outline and a row, each a reference of their own, as every query hands them out. */
	const rowOf = (windowId: number): FakeElement => {
		const finderWindow: FakeElement = { role: "AXWindow", frame: WINDOW_FRAME, windowId };
		const outline: FakeElement = { role: "AXOutline", parent: finderWindow, frame: OUTLINE_FRAME, windowId };
		return { role: "AXRow", parent: outline, frame: ROW_FRAME, windowId };
	};
	const cellOf = (row: FakeElement): FakeElement => ({
		role: "AXCell",
		parent: row,
		frame: CELL_FRAME,
		windowId: row.windowId ?? 0,
	});
	const nameOf = (cell: FakeElement): FakeElement => ({
		role: "AXTextField",
		parent: cell,
		frame: NAME_FRAME,
		windowId: cell.windowId ?? 0,
	});

	beforeEach(() => {
		native.status = 0;
		native.hidden = false;
	});

	it("#when the hit test answers the row's own cell (a cmd-click on the row's name) #then the name field is the target, not covered by its own cell", () => {
		native.target = nameOf(cellOf(rowOf(WINDOW_ID)));
		native.hit = cellOf(rowOf(WINDOW_ID));
		expect(elementHitAtPoint(1, 80, point)).toEqual({ hit: "target" });
	});

	it("#when the hit test answers the name field inside the targeted row #then the row is the target", () => {
		native.target = rowOf(WINDOW_ID);
		native.hit = nameOf(cellOf(rowOf(WINDOW_ID)));
		expect(elementHitAtPoint(1, 78, point)).toEqual({ hit: "target" });
	});

	it("#when another session's Finder window of the same place and size answers with its row at that frame #then the row is still covered", () => {
		native.target = nameOf(cellOf(rowOf(WINDOW_ID)));
		native.hit = cellOf(rowOf(39941));
		expect(elementHitAtPoint(1, 80, point)).toEqual({ hit: "covered", role: "AXCell" });
	});
});

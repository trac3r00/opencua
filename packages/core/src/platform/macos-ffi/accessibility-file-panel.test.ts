import { beforeEach, describe, expect, it } from "bun:test";
import { vi } from "@opencua/test-support";

const fake = vi.hoisted(() => {
	type Reference = {
		readonly type: string;
		readonly value?: string;
		readonly children?: readonly Reference[];
		readonly name?: string;
	};
	const attributes = new Map<Reference, Record<string, Reference>>();
	const pids = new Map<Reference, number>();
	const sets: [Reference, string, Reference][] = [];
	const actions = new Map<Reference, readonly string[]>();
	const performed: [Reference, string][] = [];
	const applicationElement: Reference = { type: "ax", name: "app" };
	const text = (value: string): Reference => ({ type: "string", value });
	const array = (children: readonly Reference[]): Reference => ({ type: "array", children });
	const coreFoundationFunctions = {
		CFGetTypeID: vi.fn((reference: Reference) =>
			reference.type === "string" ? 1 : reference.type === "array" ? 6 : 4,
		),
		CFRetain: vi.fn((reference: Reference) => reference),
		CFStringCreateWithCString: vi.fn((_allocator: null, value: string) => ({ type: "key", value })),
		CFStringGetLength: vi.fn((reference: Reference) => reference.value?.length ?? 0),
		CFStringGetMaximumSizeForEncoding: vi.fn((length: number) => length * 4 + 1),
		CFStringGetCString: vi.fn((reference: Reference, buffer: Buffer) => {
			buffer.write(`${reference.value ?? ""}\0`, "utf8");
			return true;
		}),
		CFArrayCreate: vi.fn((_allocator: null, values: readonly Reference[] | null) => array(values ?? [])),
		CFStringGetTypeID: vi.fn(() => 1),
		CFNumberGetTypeID: vi.fn(() => 2),
		CFNumberGetValue: vi.fn(),
		CFBooleanGetTypeID: vi.fn(() => 3),
		CFBooleanGetValue: vi.fn(),
		CFArrayGetTypeID: vi.fn(() => 6),
		CFNullGetTypeID: vi.fn(() => 7),
		CFArrayGetCount: vi.fn((reference: Reference) => reference.children?.length ?? 0),
		CFArrayGetValueAtIndex: vi.fn((reference: Reference, index: number) => reference.children?.[index] ?? null),
		CFRelease: vi.fn(),
	};
	const accessibilityFunctions = {
		AXIsProcessTrusted: vi.fn(() => true),
		AXUIElementCreateApplication: vi.fn(() => applicationElement),
		AXUIElementSetMessagingTimeout: vi.fn(() => 0),
		AXUIElementGetTypeID: vi.fn(() => 4),
		AXValueGetTypeID: vi.fn(() => 5),
		AXValueGetType: vi.fn(),
		AXValueGetValue: vi.fn(),
		AXUIElementCreateSystemWide: vi.fn(() => ({ type: "ax" })),
		AXUIElementCopyElementAtPosition: vi.fn(),
		AXUIElementGetPid: vi.fn((element: Reference, out: Int32Array) => {
			out[0] = pids.get(element) ?? 0;
			return 0;
		}),
		AXUIElementPerformAction: vi.fn((element: Reference, action: Reference) => {
			if (!(actions.get(element) ?? []).includes(action.value ?? "")) return -25206;
			performed.push([element, action.value ?? ""]);
			return 0;
		}),
		AXUIElementSetAttributeValue: vi.fn((element: Reference, attribute: Reference, value: Reference) => {
			sets.push([element, attribute.value ?? "", value]);
			return 0;
		}),
		AXValueCreate: vi.fn(() => ({ type: "axvalue" })),
		AXUIElementCopyActionNames: vi.fn((element: Reference, out: Array<Reference | null>) => {
			out[0] = array((actions.get(element) ?? []).map(text));
			return 0;
		}),
		AXUIElementCopyMultipleAttributeValues: vi.fn(),
		AXUIElementCopyAttributeValue: vi.fn(
			(element: Reference, attribute: Reference, outValue: Array<Reference | null>): number => {
				const value = attributes.get(element)?.[attribute.value ?? ""];
				if (value === undefined) return -25205;
				outValue[0] = value;
				return 0;
			},
		),
		_AXUIElementGetWindow: vi.fn(() => -25205),
	};
	return {
		attributes,
		pids,
		sets,
		actions,
		performed,
		applicationElement,
		text,
		array,
		arrayValueAt: coreFoundationFunctions.CFArrayGetValueAtIndex,
		module: {
			load: vi.fn((path: string) => ({
				func: vi.fn((name: string | number) => {
					const source = String(name);
					const match = source.match(/(?:\s|^)([A-Za-z_][A-Za-z0-9_]*)\(/);
					const functions = path.includes("ApplicationServices.framework")
						? accessibilityFunctions
						: coreFoundationFunctions;
					const nativeFunction = functions[(match?.[1] ?? source) as keyof typeof functions];
					if (nativeFunction === undefined) throw new Error(`Unexpected native function: ${source}`);
					return nativeFunction;
				}),
			})),
			opaque: vi.fn(() => ({ type: "opaque" })),
			pointer: vi.fn((name: unknown) => ({ type: "pointer", name })),
		},
	};
});

vi.mock("koffi", () => fake.module);

const {
	focusedWindowIdsForObservationPid,
	focusedWindowIsModal,
	focusedWindowShowsFilePanel,
	inFilePanelRow,
	performElementAction,
	selectRowElement,
} = await import("./accessibility.js");

const SERVICE_PID = 777;

interface Element {
	readonly type: string;
	readonly name?: string;
}

function window(
	name: string,
	facts: Record<string, string>,
	children: readonly { readonly name: string }[] = [],
): Element {
	const element = { type: "ax", name };
	fake.attributes.set(element, {
		...Object.fromEntries(Object.entries(facts).map(([key, value]) => [key, fake.text(value)])),
		AXChildren: fake.array(children.map((child) => ({ type: "ax", ...child }))),
	});
	return element;
}

function appShows(focused: Element | undefined, windows: readonly Element[]) {
	fake.attributes.set(fake.applicationElement, {
		...(focused === undefined ? {} : { AXFocusedWindow: focused }),
		AXWindows: fake.array(windows),
	});
}

beforeEach(() => {
	fake.attributes.clear();
	fake.pids.clear();
	fake.sets.length = 0;
	fake.actions.clear();
	fake.performed.length = 0;
});

describe("#given TextEdit's standalone Open panel as read live: the app's main window, no description, its content under the app's own pid", () => {
	function livePanel(): Element {
		const panel = window(
			"panel",
			{
				AXRole: "AXWindow",
				AXSubrole: "AXStandardWindow",
				AXTitle: "Open",
				AXIdentifier: "open-panel",
				AXMain: "true",
				AXModal: "false",
			},
			[{ name: "split-group" }],
		);
		const hosted = fake.attributes.get(panel)?.["AXChildren"]?.children?.[0];
		if (hosted !== undefined) fake.pids.set(hosted, process.pid);
		appShows(panel, [panel]);
		return panel;
	}

	it("#when keys are routed #then the panel is a file panel, so its shortcuts go to the panel and not the app menu", () => {
		livePanel();

		expect(focusedWindowShowsFilePanel(process.pid, SERVICE_PID)).toBe(true);
		expect(focusedWindowIsModal(process.pid)).toBe(true);
	});

	it("#when the focused window is read for an observation #then the panel is named as a dialog to follow", () => {
		livePanel();

		expect(focusedWindowIdsForObservationPid(process.pid).dialog).toEqual({
			role: "AXWindow",
			title: "Open",
			filePanel: "open",
		});
	});

	it("#when a document is the main window #then it is neither a file panel nor a dialog", () => {
		const document = window("document", {
			AXRole: "AXWindow",
			AXSubrole: "AXStandardWindow",
			AXTitle: "Open",
			AXIdentifier: "_NS:31",
			AXMain: "true",
		});
		appShows(document, [document]);

		expect(focusedWindowShowsFilePanel(process.pid, SERVICE_PID)).toBe(false);
		expect(focusedWindowIdsForObservationPid(process.pid).dialog).toBeUndefined();
	});
});

describe("#given a file list row, which lists only AXShowDefaultUI while its first cell lists AXOpen", () => {
	const cell = { type: "ax", name: "cell" };
	const sizeCell = { type: "ax", name: "size-cell" };
	const row = { type: "ax", name: "row" };

	beforeEach(() => {
		fake.attributes.set(row, { AXRole: fake.text("AXRow"), AXChildren: fake.array([sizeCell, cell]) });
		fake.actions.set(row, ["AXShowDefaultUI", "AXShowAlternateUI"]);
		fake.actions.set(cell, ["AXOpen"]);
	});

	it("#when AXOpen is asked of the row #then the cell that lists it opens the folder", () => {
		performElementAction(row, "AXOpen");

		expect(fake.performed).toEqual([[cell, "AXOpen"]]);
	});

	it("#when no cell lists the action either #then the row's own refusal is raised", () => {
		expect(() => performElementAction(row, "AXConfirm")).toThrow("AXError -25206");
		expect(fake.performed).toEqual([]);
	});

	it("#when the element lists the action itself #then it is performed on that element", () => {
		performElementAction(cell, "AXOpen");

		expect(fake.performed).toEqual([[cell, "AXOpen"]]);
	});
});

describe("#given Finder's folder row as read live: its name field lists AXOpen, AXShowMenu and AXConfirm, and the element table shows them without the AX prefix", () => {
	const field = { type: "ax", name: "name-field" };
	const cell = { type: "ax", name: "name-cell" };
	const row = { type: "ax", name: "row" };

	beforeEach(() => {
		fake.attributes.set(row, { AXRole: fake.text("AXRow"), AXChildren: fake.array([cell]) });
		fake.attributes.set(field, { AXRole: fake.text("AXTextField") });
		fake.actions.set(row, ["AXShowDefaultUI", "AXShowAlternateUI"]);
		fake.actions.set(cell, ["AXOpen"]);
		fake.actions.set(field, ["AXOpen", "AXShowMenu", "AXConfirm"]);
	});

	it("#when Open is asked of the name field by its table name #then AXOpen, the name the field lists, is performed", () => {
		performElementAction(field, "Open");

		expect(fake.performed).toEqual([[field, "AXOpen"]]);
	});

	it("#when Open is asked of the row by its table name #then the cell that lists AXOpen opens the folder", () => {
		performElementAction(row, "Open");

		expect(fake.performed).toEqual([[cell, "AXOpen"]]);
	});

	it("#when an element lists an action under a name without the prefix #then that name is performed as given", () => {
		fake.actions.set(field, ["Open", "AXOpen"]);

		performElementAction(field, "Open");

		expect(fake.performed).toEqual([[field, "Open"]]);
	});

	it("#when the name is listed in neither form #then the element's own refusal is raised and nothing is performed", () => {
		expect(() => performElementAction(field, "Press")).toThrow("AXError -25206");
		expect(fake.performed).toEqual([]);
	});
});

describe("#given a file row of TextEdit's Open panel as read live: name field in a cell in an outline row, three groups below the panel window", () => {
	const panel = { type: "ax", name: "open-panel" };
	const outline = { type: "ax", name: "list-view" };
	const row = { type: "ax", name: "row" };
	const other = { type: "ax", name: "other-row" };
	const cell = { type: "ax", name: "cell" };
	const field = { type: "ax", name: "name-field" };
	const button = { type: "ax", name: "open-button" };

	function panelWith(identifier: string) {
		const chain: [Element, string, Element][] = [
			[field, "AXTextField", cell],
			[cell, "AXCell", row],
			[row, "AXRow", outline],
			[other, "AXRow", outline],
			[outline, "AXOutline", panel],
			[button, "AXButton", panel],
		];
		for (const [element, role, parent] of chain) {
			fake.attributes.set(element, { AXRole: fake.text(role), AXParent: parent });
		}
		fake.attributes.set(outline, {
			AXRole: fake.text("AXOutline"),
			AXParent: panel,
			AXSelectedRows: fake.array([other]),
		});
		fake.attributes.set(panel, { AXRole: fake.text("AXWindow"), AXIdentifier: fake.text(identifier) });
	}

	it("#when the name field, its cell or its row is asked about #then each is a file panel row", () => {
		panelWith("open-panel");

		expect([field, cell, row].map(inFilePanelRow)).toEqual([true, true, true]);
	});

	it("#when the panel's Open button is asked about #then it is no row", () => {
		panelWith("open-panel");

		expect(inFilePanelRow(button)).toBe(false);
	});

	it("#when the same list sits in a document window #then its rows are not a file panel's", () => {
		panelWith("_NS:31");

		expect(inFilePanelRow(row)).toBe(false);
	});

	it("#when select_add is asked of the name field #then the row holding it joins the selection", () => {
		panelWith("open-panel");

		selectRowElement(field, true);

		expect(fake.sets).toEqual([[outline, "AXSelectedRows", fake.array([other, row])]]);
	});

	it("#when the list does not answer for its selection but its rows say which are selected #then the row joins those rows", () => {
		panelWith("open-panel");
		fake.attributes.set(outline, {
			AXRole: fake.text("AXOutline"),
			AXParent: panel,
			AXRows: fake.array([other, row]),
		});
		fake.attributes.set(other, { AXRole: fake.text("AXRow"), AXParent: outline, AXSelected: fake.text("true") });

		selectRowElement(field, true);

		expect(fake.sets).toEqual([[outline, "AXSelectedRows", fake.array([other, row])]]);
	});

	it("#when the current selection cannot be read at all #then select_add is refused and nothing is set, instead of replacing the selection", () => {
		panelWith("open-panel");
		fake.attributes.set(outline, { AXRole: fake.text("AXOutline"), AXParent: panel });

		expect(() => selectRowElement(field, true)).toThrow("select_add refused");
		expect(fake.sets).toEqual([]);
	});
});

describe("#given TextEdit's standalone Open panel as the app's focused window", () => {
	it("#when the panel window carries AppKit's open label with the standard-window subrole #then it is a file panel", () => {
		const panel = window("panel", { AXRole: "AXWindow", AXSubrole: "AXStandardWindow", AXDescription: "open" });
		appShows(panel, [panel]);

		expect(focusedWindowShowsFilePanel(process.pid)).toBe(true);
	});

	it("does not index an empty AXWindows array when there is no focused window", () => {
		appShows(undefined, []);
		fake.arrayValueAt.mockClear();

		expect(focusedWindowShowsFilePanel(process.pid)).toBe(false);
		expect(fake.arrayValueAt).not.toHaveBeenCalled();
	});

	it("#when the app reports no focused window #then its front window is checked instead", () => {
		const panel = window("panel", { AXRole: "AXWindow", AXSubrole: "AXDialog", AXDescription: "open" });
		const document = window("document", { AXRole: "AXWindow", AXTitle: "Untitled" });
		appShows(undefined, [panel, document]);

		expect(focusedWindowShowsFilePanel(process.pid)).toBe(true);
	});

	it("#when the window carries no label but hosts the panel service's view #then it is a file panel given that service", () => {
		const host = { type: "ax", name: "remote-view" };
		const panel = window("panel", { AXRole: "AXWindow", AXSubrole: "AXStandardWindow", AXTitle: "Open" }, [host]);
		appShows(panel, [panel]);
		const hosted = fake.attributes.get(panel)?.["AXChildren"]?.children?.[0];
		if (hosted !== undefined) fake.pids.set(hosted, SERVICE_PID);

		expect(focusedWindowShowsFilePanel(process.pid, SERVICE_PID)).toBe(true);
		expect(focusedWindowShowsFilePanel(process.pid)).toBe(false);
	});

	it("#when a document window is merely titled Open #then it is not taken for the panel", () => {
		const document = window("document", { AXRole: "AXWindow", AXSubrole: "AXStandardWindow", AXTitle: "open" });
		appShows(document, [document]);

		expect(focusedWindowShowsFilePanel(process.pid, SERVICE_PID)).toBe(false);
	});
});

describe("#given the Open panel's file list, where a press or click on a row selects nothing", () => {
	const outline = { type: "ax", name: "outline" };
	const first = { type: "ax", name: "first.txt" };
	const second = { type: "ax", name: "second.txt" };

	function rowsIn(selected: readonly Element[]) {
		fake.attributes.set(outline, { AXSelectedRows: fake.array(selected) });
		fake.attributes.set(first, { AXParent: outline });
		fake.attributes.set(second, { AXParent: outline });
	}

	it("#when a row is selected #then the outline's AXSelectedRows becomes that row alone", () => {
		rowsIn([first]);

		selectRowElement(second, false);

		expect(fake.sets).toEqual([[outline, "AXSelectedRows", fake.array([second])]]);
	});

	it("#when a row is added #then it joins the rows already selected, for a multi-file open", () => {
		rowsIn([first]);

		selectRowElement(second, true);

		expect(fake.sets).toEqual([[outline, "AXSelectedRows", fake.array([first, second])]]);
	});
});

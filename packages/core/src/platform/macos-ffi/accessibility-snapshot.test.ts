import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vi, withOffThreadForm } from "@opencua/test-support";

const koffiMock = vi.hoisted(() => {
	type Reference = {
		readonly type: string;
		readonly value?: string;
		readonly location?: number;
		readonly length?: number;
		children?: Reference[];
		readonly attributes?: Record<string, string>;
		readonly actions?: readonly string[];
		/** The rows a list shows (AXVisibleRows); absent for elements that do not name them. */
		readonly visibleRows?: Reference[];
		windows?: Reference[];
		parent?: Reference | undefined;
		/** The window an element belongs to (AXWindow), as a field editor or popover at the app's top level names it. */
		window?: Reference | undefined;
		focusedWindow?: Reference | undefined;
	};

	const observableState: {
		fieldValue: string;
		pressCount: number;
		pressedTitles: string[];
		selection: { location: number; length: number } | null;
		/** How a busy app answers an AXValue write: on time, too late after applying it, or too late without it. */
		writeAnswer: "on-time" | "late-applied" | "late-dropped";
		/** Whether the text field takes the keyboard focus when accessibility asks it to. */
		takesFocus: boolean;
	} = {
		takesFocus: false,
		fieldValue: "initial",
		pressCount: 0,
		pressedTitles: [],
		selection: null,
		writeAnswer: "on-time",
	};

	const targetButton: Reference = {
		type: "ax",
		attributes: { AXRole: "AXButton", AXTitle: "Target Button" },
		actions: ["AXPress"],
		children: [],
	};
	const textField: Reference = {
		type: "ax",
		attributes: { AXRole: "AXTextField", AXDescription: "Editable", AXValue: "initial" },
		actions: ["AXConfirm"],
		children: [],
	};
	const windowElement: Reference = {
		type: "ax",
		attributes: { AXRole: "AXWindow", AXTitle: "Fixture", AXWindowId: "42" },
		children: [textField, targetButton],
	};
	const hiddenTextField: Reference = {
		type: "ax",
		attributes: { AXRole: "AXTextField", AXTitle: "Hidden Editable" },
		children: [],
	};
	const hiddenButton: Reference = {
		type: "ax",
		attributes: { AXRole: "AXButton", AXTitle: "Hidden Target Button" },
		actions: ["AXPress"],
		children: [],
	};
	const hiddenWindowElement: Reference = {
		type: "ax",
		attributes: { AXRole: "AXWindow", AXTitle: "Hidden Fixture", AXWindowId: "17182" },
		children: [hiddenTextField, hiddenButton],
	};
	const sheetAncestor: Reference = {
		type: "ax",
		attributes: { AXRole: "AXGroup" },
		children: [],
		parent: windowElement,
	};
	const sheetElement: Reference = {
		type: "ax",
		attributes: { AXRole: "AXSheet", AXTitle: "Save", AXWindowId: "420" },
		children: [],
		parent: sheetAncestor,
	};
	const dialogElement: Reference = {
		type: "ax",
		attributes: { AXRole: "AXDialog", AXTitle: "Alert", AXWindowId: "421" },
		children: [],
		parent: windowElement,
	};
	const menuBarElement: Reference = {
		type: "ax",
		attributes: { AXRole: "AXMenuBar", AXTitle: "Menu Bar" },
		children: [],
	};
	const applicationElement: Reference = {
		type: "ax",
		attributes: { AXRole: "AXApplication", AXTitle: "Fixture" },
		children: [windowElement],
		windows: [windowElement],
	};
	const focus: { window: Reference | null } = { window: null };
	const capabilities = { windowIdentity: true };
	const timeout = { operation: "", count: 0, limit: Number.POSITIVE_INFINITY };
	/** Whether the configured timeout fires on this call; it stops firing after `limit` timeouts. */
	function timesOut(): boolean {
		if (timeout.count >= timeout.limit) return false;
		timeout.count += 1;
		return true;
	}
	/** Elements whose batched attribute read takes `ms` to answer, as a loaded app's would. */
	const slow = { ms: 0, elements: new Set<Reference>() };
	const sleepCell = new Int32Array(new SharedArrayBuffer(4));
	const listRows: Reference[] = ["row-0", "row-1", "row-2", "row-3"].map((title) => ({
		type: "ax",
		attributes: { AXRole: "AXRow", AXTitle: title },
		actions: ["AXPress"],
		children: [],
	}));
	/** An outline that holds four rows and shows the middle two. */
	const outlineElement: Reference = {
		type: "ax",
		attributes: { AXRole: "AXOutline", AXTitle: "list" },
		children: listRows,
		visibleRows: listRows.slice(1, 3),
	};
	const insertedPrefix: Reference = {
		type: "ax",
		attributes: { AXRole: "AXButton", AXTitle: "Inserted Prefix" },
		actions: ["AXPress"],
		children: [],
	};

	const coreFoundationFunctions = {
		CFGetTypeID: vi.fn((reference: Reference) =>
			reference.type === "ax"
				? 4
				: reference.type === "string"
					? 1
					: reference.type === "boolean"
						? 3
						: reference.type === "null"
							? 7
							: 6,
		),
		CFRetain: vi.fn((reference: Reference) => reference),
		CFStringCreateWithCString: vi.fn((_allocator: null, value: string) => ({ type: "string", value })),
		CFStringGetLength: vi.fn((reference: Reference) => reference.value?.length ?? 0),
		CFStringGetMaximumSizeForEncoding: vi.fn((length: number) => length * 4),
		CFStringGetCString: vi.fn((reference: Reference, buffer: Buffer) => {
			buffer.write(reference.value ?? "", "utf8");
			return true;
		}),
		CFArrayCreate: vi.fn((_allocator: null, values: readonly Reference[] | null) => ({
			type: "array",
			children: values ?? [],
		})),
		CFArrayGetCount: vi.fn((reference: Reference) => reference.children?.length ?? 0),
		CFArrayGetValueAtIndex: vi.fn((reference: Reference, index: number) => reference.children?.[index] ?? null),
		CFStringGetTypeID: vi.fn(() => 1),
		CFNumberGetTypeID: vi.fn(() => 2),
		CFNumberGetValue: vi.fn(),
		CFBooleanGetTypeID: vi.fn(() => 3),
		CFBooleanGetValue: vi.fn((reference: Reference) => reference.value === "true"),
		CFArrayGetTypeID: vi.fn(() => 6),
		CFNullGetTypeID: vi.fn(() => 7),
		CFRelease: vi.fn(),
	};

	const accessibilityFunctions = {
		AXIsProcessTrusted: vi.fn(() => true),
		AXUIElementCreateApplication: vi.fn(() => applicationElement),
		AXUIElementCreateSystemWide: vi.fn(),
		AXUIElementSetMessagingTimeout: vi.fn(() => 0),
		AXUIElementCopyElementAtPosition: vi.fn(),
		AXUIElementGetPid: vi.fn(),
		AXUIElementGetTypeID: vi.fn(() => 4),
		AXValueGetTypeID: vi.fn(() => 5),
		AXValueGetType: vi.fn(),
		AXValueGetValue: vi.fn(),
		AXValueCreate: vi.fn((_type: number, buffer: Buffer) => ({
			type: "range",
			location: Number(buffer.readBigInt64LE(0)),
			length: Number(buffer.readBigInt64LE(8)),
		})),
		AXUIElementPerformAction: withOffThreadForm(
			vi.fn((element: Reference, action: Reference): number => {
				if (action.value === undefined || !element.actions?.includes(action.value)) return -25206;
				if (element === targetButton && action.value === "AXPress") observableState.pressCount += 1;
				if (action.value === "AXPress") observableState.pressedTitles.push(element.attributes?.["AXTitle"] ?? "");
				return 0;
			}),
		),
		AXUIElementSetAttributeValue: vi.fn((element: Reference, attribute: Reference, value: Reference) => {
			if (element === applicationElement && attribute.value === "AXManualAccessibility") return 0;
			if (element !== textField) return -25205;
			if (attribute.value === "AXFocused") return observableState.takesFocus ? 0 : -25205;
			if (attribute.value === "AXValue" && value.value !== undefined) {
				if (observableState.writeAnswer === "late-dropped") return -25204;
				observableState.fieldValue = value.value;
				if (textField.attributes !== undefined) textField.attributes["AXValue"] = value.value;
				return observableState.writeAnswer === "late-applied" ? -25204 : 0;
			}
			if (attribute.value === "AXSelectedTextRange" && value.location !== undefined && value.length !== undefined) {
				observableState.selection = { location: value.location, length: value.length };
				return 0;
			}
			return -25205;
		}),
		AXUIElementCopyAttributeValue: vi.fn(
			(element: Reference, attribute: Reference, outValue: Array<Reference | null>) => {
				if (
					((timeout.operation === "scope" && attribute.value === "AXWindows") ||
						(timeout.operation === "single" && element === textField) ||
						(timeout.operation === "visible" && attribute.value === "AXVisibleRows")) &&
					timesOut()
				) {
					return -25204;
				}
				if (attribute.value === "AXFocusedWindow" && element.focusedWindow !== undefined) {
					outValue[0] = element.focusedWindow;
					return 0;
				}
				if (element === applicationElement && attribute.value === "AXFocusedWindow") {
					outValue[0] = focus.window;
					return focus.window === null ? -25205 : 0;
				}
				if (attribute.value === "AXWindow" && element.window !== undefined) {
					outValue[0] = element.window;
					return 0;
				}
				if (attribute.value === "AXParent") {
					outValue[0] = element.parent ?? null;
					return element.parent === undefined ? -25205 : 0;
				}
				if (attribute.value === "AXChildren") {
					outValue[0] = { type: "array", children: element.children ?? [] };
					return 0;
				}
				if (attribute.value === "AXWindows" && element.windows !== undefined) {
					outValue[0] = { type: "array", children: element.windows };
					return 0;
				}
				if (attribute.value === "AXVisibleRows" && element.visibleRows !== undefined) {
					outValue[0] = { type: "array", children: element.visibleRows };
					return 0;
				}
				const value = attribute.value === undefined ? undefined : element.attributes?.[attribute.value];
				if (value === undefined) return -25205;
				const isBoolean = attribute.value === "AXFocused" || attribute.value === "AXMinimized";
				outValue[0] = { type: isBoolean ? "boolean" : "string", value };
				return 0;
			},
		),
		AXUIElementCopyActionNames: vi.fn((element: Reference, outActions: Array<Reference | null>) => {
			if (timeout.operation === "actions" && element === textField && timesOut()) {
				return -25204;
			}
			outActions[0] = {
				type: "array",
				children: element.actions?.map((value) => ({ type: "string", value })) ?? [],
			};
			return 0;
		}),
		AXUIElementCopyMultipleAttributeValues: vi.fn(
			(element: Reference, attributes: Reference, _options: number, outValues: Array<Reference | null>) => {
				if (slow.elements.has(element)) Atomics.wait(sleepCell, 0, 0, slow.ms);
				if (element === textField) {
					if (timeout.operation === "batch" && timesOut()) return -25204;
					if (timeout.operation === "single") return -25205;
				}
				const requested = attributes.children ?? [];
				outValues[0] = {
					type: "array",
					children: requested.map((attribute) => valueForAttribute(element, attribute.value)),
				};
				return 0;
			},
		),
		_AXUIElementGetWindow: vi.fn((element: Reference, outWindowId: Uint32Array) => {
			const windowId = element.attributes?.["AXWindowId"];
			if (windowId === undefined) return -25205;
			outWindowId[0] = Number(windowId);
			return 0;
		}),
	};

	function valueForAttribute(element: Reference, attribute: string | undefined): Reference {
		if (attribute === "AXChildren") {
			return { type: "array", children: element.children ?? [] };
		}
		const value = attribute === undefined ? undefined : element.attributes?.[attribute];
		return value === undefined ? { type: "null" } : { type: "string", value };
	}

	/** What proc_pidpath reports for every pid; empty reads as a process with no path. */
	const executable = { path: "" };
	const libSystemFunctions = {
		proc_pidpath: vi.fn((_pid: number, buffer: Buffer) =>
			executable.path.length === 0 ? 0 : buffer.write(executable.path, "utf8"),
		),
	};

	function libraryFor(path: string) {
		if (path.includes("ApplicationServices.framework")) return accessibilityFunctions;
		if (path.includes("CoreFoundation.framework")) return coreFoundationFunctions;
		if (path === "/usr/lib/libSystem.B.dylib") return libSystemFunctions;
		throw new Error(`Unexpected library: ${path}`);
	}

	return {
		accessibilityFunctions,
		applicationElement,
		coreFoundationFunctions,
		executable,
		focus,
		insertedPrefix,
		menuBarElement,
		outlineElement,
		observableState,
		targetButton,
		textField,
		windowElement,
		hiddenWindowElement,
		capabilities,
		timeout,
		slow,
		sheetAncestor,
		sheetElement,
		dialogElement,
		module: {
			load: vi.fn((path: string) => ({
				func: vi.fn((name: string | number) => {
					const source = String(name);
					const prototypeMatch = source.match(/\s([A-Za-z_][A-Za-z0-9_]*)\(/);
					const functionName = prototypeMatch?.[1] ?? source;
					if (functionName === "_AXUIElementGetWindow" && !capabilities.windowIdentity) {
						throw new Error("window identity SPI unavailable");
					}
					const library = libraryFor(path);
					const nativeFunction = library[functionName as keyof typeof library];
					if (nativeFunction === undefined) throw new Error(`Unexpected native function: ${functionName}`);
					return nativeFunction;
				}),
				symbol: vi.fn((name: string) => ({ type: "symbol", value: name })),
			})),
			decode: vi.fn((symbol: Reference) => ({ type: "boolean", value: symbol.value })),
			opaque: vi.fn(() => ({ type: "opaque" })),
			pointer: vi.fn((name: unknown) => ({ type: "pointer", name })),
			out: vi.fn((type: unknown) => ({ type: "out", inner: type })),
		},
	};
});

vi.mock("koffi", () => koffiMock.module);

beforeEach(() => {
	koffiMock.timeout.operation = "";
	koffiMock.timeout.count = 0;
	koffiMock.timeout.limit = Number.POSITIVE_INFINITY;
	koffiMock.slow.ms = 0;
	koffiMock.slow.elements.clear();
	koffiMock.observableState.writeAnswer = "on-time";
	koffiMock.focus.window = null;
	koffiMock.applicationElement.children = [koffiMock.windowElement];
	koffiMock.applicationElement.windows = [koffiMock.windowElement];
	koffiMock.applicationElement.focusedWindow = undefined;
	koffiMock.windowElement.children = [koffiMock.textField, koffiMock.targetButton];
	koffiMock.textField.children = [];
	koffiMock.windowElement.parent = undefined;
	koffiMock.sheetAncestor.parent = koffiMock.windowElement;
	koffiMock.sheetElement.parent = koffiMock.sheetAncestor;
	koffiMock.observableState.fieldValue = "initial";
	koffiMock.observableState.pressCount = 0;
	koffiMock.observableState.pressedTitles.length = 0;
	koffiMock.observableState.selection = null;
	if (koffiMock.textField.attributes !== undefined) koffiMock.textField.attributes["AXValue"] = "initial";
	if (koffiMock.targetButton.attributes !== undefined) {
		koffiMock.targetButton.attributes["AXRole"] = "AXButton";
		koffiMock.targetButton.attributes["AXTitle"] = "Target Button";
	}
	koffiMock.accessibilityFunctions.AXIsProcessTrusted.mockReturnValue(true);
	koffiMock.accessibilityFunctions.AXUIElementPerformAction.mockClear();
	koffiMock.coreFoundationFunctions.CFRelease.mockClear();
	koffiMock.coreFoundationFunctions.CFRetain.mockClear();
});

afterEach(async () => {
	const { releaseAccessibilitySnapshot } = await import("./accessibility.js");
	releaseAccessibilitySnapshot(process.pid);
});

/** Every reference the walk retained was released again. */
function expectBalancedReferences(): void {
	for (const element of [
		koffiMock.windowElement,
		koffiMock.textField,
		koffiMock.targetButton,
		koffiMock.outlineElement,
		...(koffiMock.outlineElement.children ?? []),
	]) {
		const retained = koffiMock.coreFoundationFunctions.CFRetain.mock.calls.filter(
			([reference]) => reference === element,
		).length;
		const released = koffiMock.coreFoundationFunctions.CFRelease.mock.calls.filter(
			([reference]) => reference === element,
		).length;
		expect(released).toBe(retained);
	}
}

describe("#given an app that stops answering after its root probe", () => {
	it("#when the window list read times out #then the walk fails on that timeout and releases its references", async () => {
		const { extractAccessibilityTree } = await import("./accessibility.js");
		koffiMock.timeout.operation = "scope";

		expect(() => extractAccessibilityTree(process.pid, { windowId: 42, visibleOnly: true })).toThrow(
			/messaging timeout/,
		);
		expect(koffiMock.timeout.count).toBe(1);
		expectBalancedReferences();
	});

	it.each([
		["batch", ["Fixture", null, "Target Button"]],
		["single", ["Fixture", null, "Target Button"]],
		["actions", ["Fixture", null, "Target Button"]],
		["visible", ["Fixture", "Editable", null, "Target Button"]],
	])(
		"#when one element's %s read times out twice #then only that element is left unread in its place and the read is marked cut short",
		async (operation, labels) => {
			const { extractAccessibilityTree, releaseAccessibilitySnapshot } = await import("./accessibility.js");
			koffiMock.timeout.operation = operation;
			// Action enumeration happens after these children have already been retained.
			koffiMock.textField.children = operation === "visible" ? [koffiMock.outlineElement] : [koffiMock.targetButton];

			const tree = extractAccessibilityTree(process.pid, { windowId: 42, visibleOnly: true });

			expect(koffiMock.timeout.count).toBe(2);
			expect(tree.elements.map((element) => element.label)).toEqual(labels);
			expect(tree).toMatchObject({ axAvailable: true, truncated: true, timedOut: true });
			releaseAccessibilitySnapshot(process.pid);
			expectBalancedReferences();
		},
	);

	it("#when the unchanged window is read again and the control answers #then every element keeps the id the first read gave it", async () => {
		const { extractAccessibilityTree } = await import("./accessibility.js");
		koffiMock.timeout.operation = "batch";
		koffiMock.timeout.limit = 2;

		const first = extractAccessibilityTree(process.pid, { windowId: 42 });
		const second = extractAccessibilityTree(process.pid, { windowId: 42 });

		const idOf = (tree: typeof first, label: string) => tree.elements.find((entry) => entry.label === label)?.id;
		expect(first.timedOut).toBe(true);
		expect(second.timedOut).toBeUndefined();
		expect(idOf(first, "Target Button")).toBe(idOf(second, "Target Button"));
		expect(first.elements[1]).toMatchObject({ id: 1, role: "AXUnknown", label: null, actions: [] });
	});

	it("#when an id after the unread control is looked up by re-walking #then the walk counts the placeholder alone, as the read did", async () => {
		const { extractAccessibilityTree, refetchElement, releaseAXElement } = await import("./accessibility.js");
		koffiMock.timeout.operation = "batch";
		koffiMock.timeout.limit = 2;
		koffiMock.textField.children = [koffiMock.outlineElement];

		const tree = extractAccessibilityTree(process.pid, { windowId: 42 });
		const target = tree.elements.find((entry) => entry.label === "Target Button");
		const element = refetchElement(process.pid, target?.id ?? -1, undefined, 1_999);

		expect(element).toBe(koffiMock.targetButton);
		releaseAXElement(element);
	});

	it("#when an element's read times out once #then the retry reads it and the tree is whole", async () => {
		const { extractAccessibilityTree } = await import("./accessibility.js");
		koffiMock.timeout.operation = "batch";
		koffiMock.timeout.limit = 1;

		const tree = extractAccessibilityTree(process.pid, { windowId: 42 });

		expect(koffiMock.timeout.count).toBe(1);
		expect(tree.elements.map((element) => element.label)).toEqual(["Fixture", "Editable", "Target Button"]);
		expect(tree.truncated).toBe(false);
		expect(tree.timedOut).toBeUndefined();
	});
});

it("presses a minimized window's own button, and refuses it once moved, in the title bar or restored", async () => {
	const { extractAccessibilityTree, performActionByIndex } = await import("./accessibility.js");
	const button = koffiMock.targetButton;
	const attributes = button.attributes;
	const windowAttributes = koffiMock.windowElement.attributes;
	if (!attributes || !windowAttributes) throw new Error("fixture attributes missing");
	const nativePress = koffiMock.accessibilityFunctions.AXUIElementPerformAction;
	const tree = extractAccessibilityTree(process.pid, { windowId: 42 });
	const target = tree.elements.find((entry) => entry.label === "Target Button");
	if (!target) throw new Error("missing target");
	const press = () => performActionByIndex(process.pid, target.id, "AXPress", { minimizedWindowId: 42 });
	try {
		windowAttributes["AXMinimized"] = "true";
		button.window = koffiMock.hiddenWindowElement;
		expect(press).toThrow(/observed document/);
		button.window = koffiMock.windowElement;
		attributes["AXSubrole"] = "AXCloseButton";
		expect(press).toThrow(/observed document/);
		Reflect.deleteProperty(attributes, "AXSubrole");
		expect(nativePress).not.toHaveBeenCalled();

		await press();
		expect(nativePress).toHaveBeenCalledTimes(1);
		expect(koffiMock.observableState.pressCount).toBe(1);

		windowAttributes["AXMinimized"] = "false";
		expect(press).toThrow(/window changed/);
		Reflect.deleteProperty(windowAttributes, "AXMinimized");
		expect(press).toThrow(/window changed/);
		expect(nativePress).toHaveBeenCalledTimes(1);
	} finally {
		Reflect.deleteProperty(windowAttributes, "AXMinimized");
		Reflect.deleteProperty(attributes, "AXSubrole");
		button.window = undefined;
	}
});

describe("#given an app whose replies are slow under load", () => {
	const buttons = ["b0", "b1", "b2", "b3"].map((title) => ({
		type: "ax",
		attributes: { AXRole: "AXButton", AXTitle: title },
		actions: ["AXPress"],
		children: [],
	}));

	it("#when slow replies run the read past its budget #then the budget is extended once and the window is read whole", async () => {
		const { extractAccessibilityTree } = await import("./accessibility.js");
		koffiMock.windowElement.children = buttons;
		koffiMock.slow.ms = 120;
		for (const button of buttons) koffiMock.slow.elements.add(button);

		const tree = extractAccessibilityTree(process.pid, { windowId: 42, readBudgetMs: 50 });

		expect(tree.elements.map((element) => element.label)).toEqual(["Fixture", "b0", "b1", "b2", "b3"]);
		expect(tree.timedOut).toBeUndefined();
	});

	it("#when every reply is fast #then a spent budget stops the read without an extension", async () => {
		const { extractAccessibilityTree } = await import("./accessibility.js");
		koffiMock.windowElement.children = buttons;

		const tree = extractAccessibilityTree(process.pid, { windowId: 42, readBudgetMs: 0 });

		expect(tree.elements.map((element) => element.label)).toEqual(["Fixture"]);
		expect(tree).toMatchObject({ truncated: true, timedOut: true });
	});
});

describe("#given a value write the busy app answers after the messaging timeout", () => {
	it("#when the read-back shows the value #then the write succeeds", async () => {
		const { extractAccessibilityTree, setValueByIndex } = await import("./accessibility.js");
		const field = extractAccessibilityTree(process.pid).elements.find((element) => element.label === "Editable");
		koffiMock.observableState.writeAnswer = "late-applied";

		setValueByIndex(process.pid, field?.id ?? -1, "updated");

		expect(koffiMock.observableState.fieldValue).toBe("updated");
	});

	it("#when the read-back does not show the value #then the timeout is reported", async () => {
		const { extractAccessibilityTree, setValueByIndex } = await import("./accessibility.js");
		const field = extractAccessibilityTree(process.pid).elements.find((element) => element.label === "Editable");
		koffiMock.observableState.writeAnswer = "late-dropped";

		expect(() => setValueByIndex(process.pid, field?.id ?? -1, "updated")).toThrow(/AXError -25204/);
		expect(koffiMock.observableState.fieldValue).toBe("initial");
	});
});

describe("#given a native text field that is not the one being edited (Reminders' date field in recorded runs: a date written there was shown and then dropped, and Return went to the field that was being edited)", () => {
	const fieldWrites = () =>
		koffiMock.accessibilityFunctions.AXUIElementSetAttributeValue.mock.calls
			.filter(([element]) => element === koffiMock.textField)
			.map(([, attribute]) => attribute.value);

	afterEach(() => {
		koffiMock.observableState.takesFocus = false;
	});

	/** Writes the fixture's field; answers whether the write began an edit of it. */
	async function writeField(value: string): Promise<boolean> {
		const { extractAccessibilityTree, setValueByIndex } = await import("./accessibility.js");
		const field = extractAccessibilityTree(process.pid).elements.find((element) => element.label === "Editable");
		koffiMock.accessibilityFunctions.AXUIElementSetAttributeValue.mockClear();
		return setValueByIndex(process.pid, field?.id ?? -1, value).beganEdit;
	}

	it("#when its value is written #then it is made the field being edited first, and the write says it began an edit", async () => {
		koffiMock.observableState.takesFocus = true;

		const beganEdit = await writeField("1/15/27");

		expect(fieldWrites()).toEqual(["AXFocused", "AXValue"]);
		expect(koffiMock.observableState.fieldValue).toBe("1/15/27");
		expect(beganEdit).toBe(true);
	});

	it("#when the field refuses the focus #then the value is written all the same, and no edit is said to have begun", async () => {
		const beganEdit = await writeField("1/15/27");

		expect(fieldWrites()).toEqual(["AXFocused", "AXValue"]);
		expect(koffiMock.observableState.fieldValue).toBe("1/15/27");
		expect(beganEdit).toBe(false);
	});

	it("#when it is the field being edited already #then it is only written: taking the focus again would end the edit it is in", async () => {
		const attributes = koffiMock.textField.attributes ?? {};
		attributes["AXFocused"] = "true";
		try {
			expect(await writeField("renamed")).toBe(false);

			expect(fieldWrites()).toEqual(["AXValue"]);
		} finally {
			Reflect.deleteProperty(attributes, "AXFocused");
		}
	});

	it("#when it is a field of a web page #then it is only written: the page takes focus changes as its own events", async () => {
		koffiMock.textField.parent = { type: "ax", attributes: { AXRole: "AXWebArea" }, children: [] };
		try {
			await writeField("query");

			expect(fieldWrites()).toEqual(["AXValue"]);
		} finally {
			koffiMock.textField.parent = undefined;
		}
	});
});

describe("#given an app with a focused window", () => {
	it("#when focus is a sheet with an AXWindow ancestor #then observation resolves to its owner", async () => {
		const { focusedWindowIdsForObservationPid } = await import("./accessibility.js");
		koffiMock.applicationElement.focusedWindow = koffiMock.sheetElement;

		const focused = focusedWindowIdsForObservationPid(process.pid);

		expect(focused).toEqual({
			focusedWindowId: 420,
			sheetOwnerWindowId: 42,
			dialog: { role: "AXSheet", title: "Save" },
		});
		expect(koffiMock.coreFoundationFunctions.CFRelease).toHaveBeenCalledWith(koffiMock.sheetElement);
		expect(koffiMock.coreFoundationFunctions.CFRelease).toHaveBeenCalledWith(koffiMock.sheetAncestor);
		expect(koffiMock.coreFoundationFunctions.CFRelease).toHaveBeenCalledWith(koffiMock.windowElement);
	});

	it("#when focus is a sheet on a sheet (Go to Folder on a Save sheet) #then its owner is the sheet under it", async () => {
		const { focusedWindowIdsForObservationPid } = await import("./accessibility.js");
		const goToFolder: typeof koffiMock.sheetElement = {
			type: "ax",
			attributes: { AXRole: "AXSheet", AXTitle: "Go to Folder", AXWindowId: "430" },
			children: [],
			parent: koffiMock.sheetElement,
		};
		koffiMock.applicationElement.focusedWindow = goToFolder;

		const focused = focusedWindowIdsForObservationPid(process.pid);

		expect(focused).toEqual({
			focusedWindowId: 430,
			sheetOwnerWindowId: 420,
			sheetRootWindowId: 42,
			dialog: { role: "AXSheet", title: "Go to Folder" },
		});
	});

	it("#when the sheet has no AXWindow ancestor #then its focused id remains available", async () => {
		const { focusedWindowIdsForObservationPid } = await import("./accessibility.js");
		koffiMock.applicationElement.focusedWindow = koffiMock.sheetElement;
		koffiMock.sheetElement.parent = undefined;

		const focused = focusedWindowIdsForObservationPid(process.pid);

		expect(focused).toEqual({
			focusedWindowId: 420,
			sheetOwnerWindowId: undefined,
			dialog: { role: "AXSheet", title: "Save" },
		});
		expect(koffiMock.coreFoundationFunctions.CFRelease).toHaveBeenCalledWith(koffiMock.sheetElement);
	});

	it("#when the legacy focused-window lookup sees a sheet #then it keeps returning the sheet id", async () => {
		const { focusedWindowIdForPid } = await import("./accessibility.js");
		koffiMock.applicationElement.focusedWindow = koffiMock.sheetElement;

		const focusedWindowId = focusedWindowIdForPid(process.pid);

		expect(focusedWindowId).toBe(420);
		expect(koffiMock.coreFoundationFunctions.CFRelease).toHaveBeenCalledWith(koffiMock.sheetElement);
		expect(koffiMock.coreFoundationFunctions.CFRelease).not.toHaveBeenCalledWith(koffiMock.windowElement);
	});

	it("#when focus is a dialog #then observation keeps the focused dialog", async () => {
		const { focusedWindowIdsForObservationPid } = await import("./accessibility.js");
		koffiMock.applicationElement.focusedWindow = koffiMock.dialogElement;

		const focused = focusedWindowIdsForObservationPid(process.pid);

		expect(focused).toEqual({ focusedWindowId: 421, sheetOwnerWindowId: undefined });
		expect(koffiMock.coreFoundationFunctions.CFRelease).toHaveBeenCalledWith(koffiMock.dialogElement);
		expect(koffiMock.coreFoundationFunctions.CFRelease).not.toHaveBeenCalledWith(koffiMock.windowElement);
	});

	it("#when focus is an alert window with the dialog subrole #then observation describes it as a dialog", async () => {
		const { focusedWindowIdsForObservationPid } = await import("./accessibility.js");
		koffiMock.applicationElement.focusedWindow = {
			type: "ax",
			attributes: { AXRole: "AXWindow", AXSubrole: "AXDialog", AXTitle: "Alert", AXWindowId: "430" },
			children: [],
		};

		expect(focusedWindowIdsForObservationPid(process.pid)).toEqual({
			focusedWindowId: 430,
			sheetOwnerWindowId: undefined,
			dialog: { role: "AXDialog", title: "Alert", appModal: true },
		});
	});

	it("#when focus is an Open panel standing alone, which is not modal #then it is described without being called modal for the app", async () => {
		const { focusedWindowIdsForObservationPid } = await import("./accessibility.js");
		koffiMock.applicationElement.focusedWindow = {
			type: "ax",
			attributes: {
				AXRole: "AXWindow",
				AXSubrole: "AXStandardWindow",
				AXTitle: "Open",
				AXIdentifier: "open-panel",
				AXWindowId: "431",
			},
			children: [],
		};

		expect(focusedWindowIdsForObservationPid(process.pid)).toEqual({
			focusedWindowId: 431,
			sheetOwnerWindowId: undefined,
			dialog: { role: "AXWindow", title: "Open", filePanel: "open" },
		});
	});

	it("#when focus is the app's main window although it carries the dialog subrole #then it is a window, not a dialog", async () => {
		const { focusedWindowIdsForObservationPid } = await import("./accessibility.js");
		// A new Safari browser window was reported as AXDialog; an alert or a panel never becomes the main window.
		koffiMock.applicationElement.focusedWindow = {
			type: "ax",
			attributes: {
				AXRole: "AXWindow",
				AXSubrole: "AXDialog",
				AXMain: "true",
				AXTitle: "MacBook Air - Tech Specs - Apple",
				AXWindowId: "431",
			},
			children: [],
		};

		expect(focusedWindowIdsForObservationPid(process.pid)).toEqual({
			focusedWindowId: 431,
			sheetOwnerWindowId: undefined,
		});
	});
});

describe("#given a window-scoped walk of an app whose other windows put field editors and popovers at its top level", () => {
	it("#when another window owns them by AXWindow or by AXParent #then only this window's own popover is walked", async () => {
		const { extractAccessibilityTree } = await import("./accessibility.js");
		const otherWindow: typeof koffiMock.windowElement = {
			type: "ax",
			attributes: { AXRole: "AXWindow", AXTitle: "BookClub_Dec", AXWindowId: "43" },
			children: [],
		};
		const foreignEditor: typeof koffiMock.windowElement = {
			type: "ax",
			attributes: { AXRole: "AXTextField", AXValue: "club_notes_archive.txt" },
			children: [],
			window: otherWindow,
		};
		const foreignPopover: typeof koffiMock.windowElement = {
			type: "ax",
			attributes: { AXRole: "AXPopover", AXTitle: "Suggestions window" },
			children: [],
			parent: otherWindow,
		};
		const ownPopover: typeof koffiMock.windowElement = {
			type: "ax",
			attributes: { AXRole: "AXPopover", AXTitle: "Own Suggestions" },
			children: [],
			window: koffiMock.windowElement,
		};
		koffiMock.applicationElement.children = [koffiMock.windowElement, foreignEditor, foreignPopover, ownPopover];

		const scoped = extractAccessibilityTree(process.pid, { windowId: 42 });

		const labels = scoped.elements.map((element) => element.label);
		expect(labels).toContain("Own Suggestions");
		expect(labels).not.toContain("Suggestions window");
		expect(scoped.elements.map((element) => element.value)).not.toContain("club_notes_archive.txt");
	});
});

describe("#given Finder as read live: its desktop is a scroll area among the app's windows with no WindowServer window, and a name being edited is a text field at the app's top level that names no window", () => {
	type Element = typeof koffiMock.windowElement;
	const finderWindow = (id: string, title: string, main: boolean): Element => ({
		type: "ax",
		attributes: { AXRole: "AXWindow", AXTitle: title, AXWindowId: id, ...(main ? { AXMain: "true" } : {}) },
		children: [],
	});

	function finderWith(windows: readonly Element[]) {
		const desktop: Element = {
			type: "ax",
			attributes: { AXRole: "AXScrollArea", AXDescription: "desktop" },
			children: [
				{ type: "ax", attributes: { AXRole: "AXImage", AXDescription: "Documents, 2 items" }, children: [] },
			],
			parent: koffiMock.applicationElement,
		};
		desktop.window = desktop;
		const editor: Element = {
			type: "ax",
			attributes: { AXRole: "AXTextField", AXValue: "notes.txt", AXWindowId: "507" },
			children: [],
			parent: koffiMock.applicationElement,
		};
		koffiMock.applicationElement.children = [editor, ...windows, koffiMock.menuBarElement, desktop];
		koffiMock.applicationElement.windows = [editor, ...windows, desktop];
	}

	it("#when one of its windows is walked #then the desktop and its icons are no part of that window", async () => {
		const { extractAccessibilityTree } = await import("./accessibility.js");
		finderWith([finderWindow("482", "r7", true)]);

		const scoped = extractAccessibilityTree(process.pid, { windowId: 482 });

		const labels = scoped.elements.map((element) => element.label);
		expect(labels).toContain("r7");
		expect(labels).not.toContain("desktop");
		expect(labels).not.toContain("Documents, 2 items");
	});

	/** The stacking as read from the WindowServer: the editor's window (507) is drawn over `host`. */
	const editorOver = (host: number | undefined) => (helperWindowId: number) =>
		helperWindowId === 507 ? host : undefined;

	it("#when the stacking shows the name editor drawn over the walked window #then it is part of that window", async () => {
		const { extractAccessibilityTree } = await import("./accessibility.js");
		finderWith([finderWindow("482", "r7", false), finderWindow("483", "work-w6c", true)]);

		const scoped = extractAccessibilityTree(process.pid, { windowId: 482, helperWindowHost: editorOver(482) });

		expect(scoped.elements.map((element) => element.value)).toContain("notes.txt");
	});

	it("#when the walked window is main but the editor is drawn over another session's window #then it is left out", async () => {
		const { extractAccessibilityTree } = await import("./accessibility.js");
		finderWith([finderWindow("482", "r7", true), finderWindow("483", "work-w6c", false)]);

		const scoped = extractAccessibilityTree(process.pid, { windowId: 482, helperWindowHost: editorOver(483) });

		expect(scoped.elements.map((element) => element.label)).toContain("r7");
		expect(scoped.elements.map((element) => element.value)).not.toContain("notes.txt");
	});

	it("#when nothing tells which window the editor is drawn over #then it is left out, as it may be another window's", async () => {
		const { extractAccessibilityTree } = await import("./accessibility.js");
		finderWith([finderWindow("482", "r7", false)]);

		const unknownHost = extractAccessibilityTree(process.pid, {
			windowId: 482,
			helperWindowHost: editorOver(undefined),
		});
		const noStacking = extractAccessibilityTree(process.pid, { windowId: 482 });

		expect(unknownHost.elements.map((element) => element.value)).not.toContain("notes.txt");
		expect(noStacking.elements.map((element) => element.value)).not.toContain("notes.txt");
	});
});

describe("#given an app-level read of an app with a window", () => {
	it("#when only its menu bar is asked for #then none of its windows is walked", async () => {
		const { extractAccessibilityTree } = await import("./accessibility.js");
		koffiMock.applicationElement.children = [koffiMock.windowElement, koffiMock.menuBarElement];

		const appLevel = extractAccessibilityTree(process.pid, { menuBarOnly: true, windowId: 42 });

		expect(appLevel.elements.map((element) => element.role)).toEqual(["AXMenuBar"]);
	});
});

describe("#given Finder with no window open, whose desktop is an app-level scroll area beside a long menu bar", () => {
	it("#when it is read with no window under a small element budget #then the desktop and its items come before the menu bar", async () => {
		const { extractAccessibilityTree } = await import("./accessibility.js");
		type Element = typeof koffiMock.windowElement;
		const menuItems: Element[] = Array.from({ length: 40 }, (_, index) => ({
			type: "ax",
			attributes: { AXRole: "AXMenuBarItem", AXTitle: `Menu ${index}` },
			children: [],
		}));
		const menuBar: Element = { type: "ax", attributes: { AXRole: "AXMenuBar" }, children: menuItems };
		const icons: Element[] = ["Documents", "Screenshots"].map((title) => ({
			type: "ax",
			attributes: { AXRole: "AXImage", AXTitle: title },
			actions: ["AXPress"],
			children: [],
		}));
		const desktop: Element = {
			type: "ax",
			attributes: { AXRole: "AXScrollArea", AXDescription: "desktop" },
			children: [{ type: "ax", attributes: { AXRole: "AXGroup" }, children: icons }],
		};
		const saved = { ...koffiMock.applicationElement };
		koffiMock.applicationElement.children = [menuBar, desktop];
		koffiMock.applicationElement.windows = [];
		try {
			const read = extractAccessibilityTree(process.pid, { includeMenuBar: true, maxElements: 12 });

			const titles = read.elements.map((element) => element.label ?? "");
			expect(read.elements.map((element) => element.role)).toContain("AXScrollArea");
			expect(titles).toContain("Documents");
			expect(titles).toContain("Screenshots");
			expect(read.elements.map((element) => element.role)).toContain("AXMenuBar");
		} finally {
			Object.assign(koffiMock.applicationElement, saved);
		}
	});
});

describe("#given Go to Folder open on a Save sheet, taking the sheet's input as it takes a person's", () => {
	function saveSheetUnderGoToFolder() {
		type Element = typeof koffiMock.windowElement;
		const saveButton: Element = {
			type: "ax",
			attributes: { AXRole: "AXButton", AXTitle: "Save" },
			actions: ["AXPress"],
			children: [],
		};
		const goButton: Element = {
			type: "ax",
			attributes: { AXRole: "AXButton", AXTitle: "Go" },
			actions: ["AXPress"],
			children: [],
		};
		const goToFolder: Element = {
			type: "ax",
			attributes: { AXRole: "AXSheet", AXTitle: "Go to Folder", AXWindowId: "86" },
			children: [goButton],
		};
		const saveSheet: Element = {
			type: "ax",
			attributes: { AXRole: "AXSheet", AXTitle: "Save", AXWindowId: "81" },
			children: [saveButton, goToFolder],
		};
		saveButton.parent = saveSheet;
		goToFolder.parent = saveSheet;
		goButton.parent = goToFolder;
		saveSheet.parent = koffiMock.windowElement;
		koffiMock.windowElement.children = [koffiMock.textField, saveSheet];
	}

	it("#when the Save button under it is pressed #then it is refused before anything is sent, naming Go to Folder", async () => {
		const { extractAccessibilityTree, performActionByIndex } = await import("./accessibility.js");
		saveSheetUnderGoToFolder();
		const tree = extractAccessibilityTree(process.pid, { windowId: 42 });
		const save = tree.elements.find((element) => element.role === "AXButton" && element.label === "Save");
		if (save === undefined) throw new Error("the Save button was not observed");

		let refusal: unknown;
		try {
			performActionByIndex(process.pid, save.id, "AXPress");
		} catch (error) {
			refusal = error;
		}

		expect(refusal).toMatchObject({
			code: "TARGET_COVERED",
			delivery: "not_sent",
			evidence: { covering: { role: "AXSheet", title: "Go to Folder" } },
		});
		expect(koffiMock.observableState.pressedTitles).toEqual([]);
	});

	it("#when Go to Folder's own button is pressed #then it is pressed", async () => {
		const { extractAccessibilityTree, performActionByIndex } = await import("./accessibility.js");
		saveSheetUnderGoToFolder();
		const tree = extractAccessibilityTree(process.pid, { windowId: 42 });
		const go = tree.elements.find((element) => element.label === "Go");
		if (go === undefined) throw new Error("Go to Folder's button was not observed");

		performActionByIndex(process.pid, go.id, "AXPress");

		expect(koffiMock.observableState.pressedTitles).toEqual(["Go"]);
	});
});

describe("#given a Save sheet on a document window", () => {
	it("#when the sheet is asked for by its own window id #then the walk reads it through its parent window", async () => {
		const { extractAccessibilityTree } = await import("./accessibility.js");
		const saveButton: typeof koffiMock.windowElement = {
			type: "ax",
			attributes: { AXRole: "AXButton", AXTitle: "Save Button" },
			actions: ["AXPress"],
			children: [],
		};
		const saveSheet: typeof koffiMock.windowElement = {
			type: "ax",
			attributes: { AXRole: "AXSheet", AXTitle: "Save", AXWindowId: "420" },
			children: [saveButton],
		};
		koffiMock.windowElement.children = [koffiMock.textField, saveSheet];

		const sheet = extractAccessibilityTree(process.pid, { windowId: 420 });

		expect(sheet.axAvailable).toBe(true);
		expect(sheet.elements.map((element) => element.label)).toEqual(["Save", "Save Button"]);
	});
});

describe("#given a window-scoped accessibility walk", () => {
	it("#when an off-Space window is exposed only as AXFocusedWindow #then its controls remain observed and actionable", async () => {
		const { extractAccessibilityTree, performActionByIndex } = await import("./accessibility.js");
		koffiMock.applicationElement.children = [];
		koffiMock.applicationElement.windows = [];
		koffiMock.focus.window = koffiMock.windowElement;

		const state = extractAccessibilityTree(process.pid, { windowId: 42 });
		const button = state.elements.find((element) => element.label === "Target Button");
		expect(state.axAvailable).toBe(true);
		expect(state.windowTitle).toBe("Fixture");
		expect(state.elements.map((element) => element.role)).toEqual(["AXWindow", "AXTextField", "AXButton"]);
		if (button === undefined) throw new Error("focused window button was not observed");
		performActionByIndex(process.pid, button.id, "AXPress");
		expect(koffiMock.observableState.pressCount).toBe(1);
	});

	it("#when the focused off-Space window has a different id #then it is not attributed to the requested window", async () => {
		const { extractAccessibilityTree } = await import("./accessibility.js");
		koffiMock.applicationElement.children = [];
		koffiMock.focus.window = koffiMock.windowElement;

		const state = extractAccessibilityTree(process.pid, { windowId: 999 });
		expect(state.elements).toEqual([]);
		expect(state.axAvailable).toBe(false);
		expect(state.axUnavailable).toBe("app-not-accessible");
		expect(state.windowTitle).toBeUndefined();
	});
	it("#when a popup menu is a top-level child and the requested window is not the app's #then nothing is walked and the window is unresolved", async () => {
		const { extractAccessibilityTree } = await import("./accessibility.js");
		const menu = {
			type: "ax",
			attributes: { AXRole: "AXMenu", AXTitle: "Context" },
			children: [{ type: "ax", attributes: { AXRole: "AXMenuItem", AXTitle: "Choose" }, children: [] }],
		};
		koffiMock.applicationElement.children = [koffiMock.windowElement, koffiMock.menuBarElement, menu];

		const scoped = extractAccessibilityTree(process.pid, { windowId: 999 });

		expect(scoped.elements).toEqual([]);
		expect(scoped.windowUnresolved).toBe(true);
		expect(scoped.windowTitle).toBeUndefined();
	});

	it("#when a popup menu is a top-level child of the app whose window is walked #then its items remain observed without the menu bar", async () => {
		const { extractAccessibilityTree, performActionByIndex } = await import("./accessibility.js");
		const menuItem = {
			type: "ax",
			attributes: { AXRole: "AXMenuItem", AXTitle: "Choose" },
			actions: ["AXPress"],
			children: [],
		};
		const menu = {
			type: "ax",
			attributes: { AXRole: "AXMenu", AXTitle: "Context" },
			children: [menuItem],
		};
		koffiMock.applicationElement.children = [koffiMock.windowElement, koffiMock.menuBarElement, menu];

		const scoped = extractAccessibilityTree(process.pid, { windowId: 42 });
		const item = scoped.elements.find((element) => element.label === "Choose");

		expect(scoped.elements.map((element) => element.role)).toContain("AXMenu");
		expect(scoped.elements.map((element) => element.role)).not.toContain("AXMenuBar");
		expect(item).toMatchObject({ role: "AXMenuItem", actions: ["AXPress"] });
		if (item === undefined) throw new Error("menu item was not observed");
		performActionByIndex(process.pid, item.id, "AXPress");
		expect(koffiMock.observableState.pressedTitles).toEqual(["Choose"]);
	});

	it("#when the requested window matches #then its observed title is returned with the tree", async () => {
		const { extractAccessibilityTree } = await import("./accessibility.js");

		const scoped = extractAccessibilityTree(process.pid, { windowId: 42 });

		expect(scoped).toHaveProperty("windowTitle", "Fixture");
	});

	it("#when the requested window is absent #then the app's other window is not walked", async () => {
		const { extractAccessibilityTree } = await import("./accessibility.js");
		koffiMock.applicationElement.children = [koffiMock.windowElement, koffiMock.menuBarElement];

		const unavailable = extractAccessibilityTree(process.pid, { windowId: 999 });

		expect(unavailable.elements).toEqual([]);
		expect(unavailable.axAvailable).toBe(false);
		expect(unavailable).not.toHaveProperty("windowTitle");
	});

	it("#when AXWindows supplies a hidden root #then its exact window and controls are walked", async () => {
		const { extractAccessibilityTree, performActionByIndex } = await import("./accessibility.js");
		koffiMock.applicationElement.children = [koffiMock.windowElement];
		koffiMock.applicationElement.windows = [koffiMock.windowElement, koffiMock.hiddenWindowElement];

		const scoped = extractAccessibilityTree(process.pid, { windowId: 17182 });

		expect(scoped.elements.map((element) => element.role)).toEqual(["AXWindow", "AXTextField", "AXButton"]);
		expect(scoped).toHaveProperty("windowTitle", "Hidden Fixture");
		expect(scoped.elements.map((element) => element.label)).toEqual([
			"Hidden Fixture",
			"Hidden Editable",
			"Hidden Target Button",
		]);
		const button = scoped.elements.find((element) => element.label === "Hidden Target Button");
		if (button === undefined) throw new Error("hidden window button was not observed");
		performActionByIndex(process.pid, button.id, "AXPress");
		expect(koffiMock.observableState.pressedTitles).toEqual(["Hidden Target Button"]);
		expect(koffiMock.observableState.pressCount).toBe(0);
	});

	it("#when the window identity SPI is absent #then exact scope stays empty while an explicit unscoped walk works", async () => {
		vi.resetModules();
		koffiMock.capabilities.windowIdentity = false;
		try {
			const { extractAccessibilityTree, releaseAccessibilitySnapshot } = await import("./accessibility.js");
			const scoped = extractAccessibilityTree(process.pid, { windowId: 42 });
			expect(scoped.elements).toEqual([]);
			expect(scoped.axAvailable).toBe(false);
			expect(scoped.windowTitle).toBeUndefined();

			const unscoped = extractAccessibilityTree(process.pid);
			expect(unscoped.elements.some((element) => element.label === "Target Button")).toBe(true);
			releaseAccessibilitySnapshot(process.pid);
		} finally {
			koffiMock.capabilities.windowIdentity = true;
			vi.resetModules();
		}
	});

	it("#when AXWindows misses the requested ID #then no different window is chosen", async () => {
		const { extractAccessibilityTree } = await import("./accessibility.js");
		koffiMock.applicationElement.children = [koffiMock.menuBarElement];
		koffiMock.applicationElement.windows = [koffiMock.hiddenWindowElement];

		const unavailable = extractAccessibilityTree(process.pid, { windowId: 999 });

		expect(unavailable.elements).toEqual([]);
		expect(unavailable.axAvailable).toBe(false);
		expect(unavailable).not.toHaveProperty("windowTitle");
	});

	it("#when AXWindows supplies a hidden root #then its retained reference is released with the snapshot", async () => {
		const { extractAccessibilityTree, releaseAccessibilitySnapshot } = await import("./accessibility.js");
		koffiMock.applicationElement.children = [koffiMock.menuBarElement];
		koffiMock.applicationElement.windows = [koffiMock.hiddenWindowElement];
		const { CFRetain, CFRelease } = koffiMock.coreFoundationFunctions;
		const balance = (element: unknown): number =>
			CFRetain.mock.calls.filter(([reference]) => reference === element).length -
			CFRelease.mock.calls.filter(([reference]) => reference === element).length;

		extractAccessibilityTree(process.pid, { windowId: 17182 });
		releaseAccessibilitySnapshot(process.pid);

		expect(balance(koffiMock.hiddenWindowElement)).toBe(0);
	});

	it("#when the window id matches #then the walk covers that window without the app element or the menu bar", async () => {
		const { extractAccessibilityTree } = await import("./accessibility.js");
		koffiMock.applicationElement.children = [koffiMock.windowElement, koffiMock.menuBarElement];
		koffiMock.windowElement.children = [koffiMock.textField, koffiMock.targetButton];

		const scoped = extractAccessibilityTree(process.pid, { windowId: 42 });

		expect(scoped.elements.map((element) => element.role)).toEqual(["AXWindow", "AXTextField", "AXButton"]);
		expect(scoped.elements.some((element) => element.role === "AXApplication")).toBe(false);
		expect(scoped.elements.some((element) => element.role === "AXMenuBar")).toBe(false);
	});

	it("#when the window id does not match #then the walk is unavailable", async () => {
		const { extractAccessibilityTree } = await import("./accessibility.js");
		koffiMock.applicationElement.children = [koffiMock.windowElement, koffiMock.menuBarElement];

		const unavailable = extractAccessibilityTree(process.pid, { windowId: 999 });

		expect(unavailable.elements).toEqual([]);
		expect(unavailable.axAvailable).toBe(false);
	});

	it("#when the window id does not match and the menu bar is requested #then the walk remains unavailable", async () => {
		const { extractAccessibilityTree } = await import("./accessibility.js");
		koffiMock.applicationElement.children = [koffiMock.windowElement, koffiMock.menuBarElement];

		const unavailable = extractAccessibilityTree(process.pid, { windowId: 999, includeMenuBar: true });

		expect(unavailable.elements).toEqual([]);
		expect(unavailable.axAvailable).toBe(false);
	});

	it.each([
		["matches", 42],
		["does not match", 999],
	])(
		"#when the window id %s #then every top-level child is released exactly as often as it was retained",
		async (_case, windowId) => {
			const { extractAccessibilityTree, releaseAccessibilitySnapshot } = await import("./accessibility.js");
			koffiMock.applicationElement.children = [koffiMock.windowElement, koffiMock.menuBarElement];
			const { CFRetain, CFRelease } = koffiMock.coreFoundationFunctions;
			const balance = (element: unknown): number =>
				CFRetain.mock.calls.filter(([reference]) => reference === element).length -
				CFRelease.mock.calls.filter(([reference]) => reference === element).length;

			extractAccessibilityTree(process.pid, { windowId });
			releaseAccessibilitySnapshot(process.pid);

			expect(balance(koffiMock.windowElement)).toBe(0);
			expect(balance(koffiMock.menuBarElement)).toBe(0);
		},
	);

	it("#when the menu bar is requested #then the scoped walk keeps it", async () => {
		const { extractAccessibilityTree } = await import("./accessibility.js");
		koffiMock.applicationElement.children = [koffiMock.windowElement, koffiMock.menuBarElement];

		const scoped = extractAccessibilityTree(process.pid, { windowId: 42, includeMenuBar: true });

		expect(scoped.elements.map((element) => element.role)).toContain("AXMenuBar");
	});
});

describe("#given a subtree observation #when an element index from the previous walk is drilled into #then only that branch is returned", () => {
	it("#given an observed web control #when its live ancestors are read #then it is distinguished from native chrome", async () => {
		const { extractAccessibilityTree, isWebElementByIndex } = await import("./accessibility.js");
		const webArea = {
			type: "ax",
			attributes: { AXRole: "AXWebArea", AXTitle: "Owned Page" },
			children: [],
		};
		const webButton = {
			type: "ax",
			attributes: { AXRole: "AXButton", AXTitle: "Web Button" },
			actions: ["AXPress"],
			children: [],
			parent: webArea,
		};
		koffiMock.windowElement.children = [webButton, koffiMock.targetButton];
		const state = extractAccessibilityTree(process.pid, { windowId: 42 });
		const web = state.elements.find((element) => element.label === "Web Button");
		const native = state.elements.find((element) => element.label === "Target Button");
		if (web === undefined || native === undefined) throw new Error("fixture controls were not observed");
		expect(isWebElementByIndex(process.pid, web.id)).toBe(true);
		expect(isWebElementByIndex(process.pid, native.id)).toBe(false);
		expect(() => isWebElementByIndex(process.pid, 999)).toThrow();
	});

	it("#given browser layout wrappers #when observed at the default depth #then the nested toolbar remains actionable", async () => {
		const { extractAccessibilityTree, performActionByIndex } = await import("./accessibility.js");
		const button = {
			type: "ax",
			attributes: { AXRole: "AXButton", AXTitle: "Nested Toolbar Action" },
			actions: ["AXPress"],
			children: [],
		};
		let branch: typeof koffiMock.windowElement = button;
		for (let level = 0; level < 14; level += 1) {
			branch = {
				type: "ax",
				attributes: { AXRole: "AXGroup", AXTitle: `Layout ${level}` },
				children: [branch],
			};
		}
		koffiMock.windowElement.children = [branch];
		const state = extractAccessibilityTree(process.pid, { windowId: 42 });
		const target = state.elements.find((element) => element.label === "Nested Toolbar Action");
		expect(state.truncated).toBe(false);
		if (target === undefined) throw new Error("nested toolbar control was omitted");
		performActionByIndex(process.pid, target.id, "AXPress");
		expect(koffiMock.observableState.pressedTitles).toEqual(["Nested Toolbar Action"]);
	});

	it("marks omitted descendants as truncated and reveals deeper controls in a subtree", async () => {
		const { extractAccessibilityTree, performActionByIndex } = await import("./accessibility.js");
		const deepButton = {
			type: "ax",
			attributes: { AXRole: "AXButton", AXTitle: "Deep Button" },
			actions: ["AXPress"],
			children: [],
		};
		const middle = {
			type: "ax",
			attributes: { AXRole: "AXGroup", AXTitle: "Middle" },
			children: [deepButton],
		};
		koffiMock.windowElement.children = [middle];

		const capped = extractAccessibilityTree(process.pid, { windowId: 42, maxDepth: 1 });
		expect(capped.truncated).toBe(true);
		expect(capped.elements.map((element) => element.label)).toEqual(["Fixture", "Middle"]);

		const subtree = extractAccessibilityTree(process.pid, { windowId: 42, subtreeOf: 1 });
		expect(subtree.truncated).toBe(false);
		expect(subtree.elements.map((element) => element.label)).toEqual(["Middle", "Deep Button"]);
		const button = subtree.elements.find((element) => element.label === "Deep Button");
		if (button === undefined) throw new Error("deep button was not observed");
		performActionByIndex(process.pid, button.id, "AXPress");
		expect(koffiMock.observableState.pressedTitles).toEqual(["Deep Button"]);
	});

	it("stops a read that runs out of time with the elements read so far, ids matching a full walk", async () => {
		const { extractAccessibilityTree } = await import("./accessibility.js");
		const full = extractAccessibilityTree(process.pid, { windowId: 42 });
		const cut = extractAccessibilityTree(process.pid, { windowId: 42, readBudgetMs: 0 });

		expect(full.timedOut).toBeUndefined();
		expect(full.elements.length).toBeGreaterThan(1);
		expect(cut).toMatchObject({ truncated: true, timedOut: true, axAvailable: true });
		expect(cut.elements.length).toBeGreaterThan(0);
		expect(cut.elements.length).toBeLessThan(full.elements.length);
		expect(cut.elements.map(({ id, role, label }) => ({ id, role, label }))).toEqual(
			full.elements.slice(0, cut.elements.length).map(({ id, role, label }) => ({ id, role, label })),
		);
		expect(cut.walkKey).not.toBe(full.walkKey);
	});

	it("does not mark a boundary leaf truncated when it has no children", async () => {
		const { extractAccessibilityTree } = await import("./accessibility.js");
		koffiMock.windowElement.children = [koffiMock.targetButton];

		const observed = extractAccessibilityTree(process.pid, { windowId: 42, maxDepth: 1 });

		expect(observed.truncated).toBe(false);
	});

	it("returns the subtree with ids restarting at zero", async () => {
		const { extractAccessibilityTree } = await import("./accessibility.js");
		const scoped = extractAccessibilityTree(process.pid, { windowId: 42 });
		expect(scoped.elements.map((element) => element.role)).toEqual(["AXWindow", "AXTextField", "AXButton"]);

		const subtree = extractAccessibilityTree(process.pid, { windowId: 42, subtreeOf: 2 });

		expect(subtree.elements.map((element) => element.role)).toEqual(["AXButton"]);
		expect(subtree.elements[0]?.id).toBe(0);
		expect(subtree.elements[0]?.label).toBe("Target Button");
		expect(subtree.walkKey).not.toBe(scoped.walkKey);
	});

	it("keeps the rooted element itself as id zero", async () => {
		const { extractAccessibilityTree } = await import("./accessibility.js");
		extractAccessibilityTree(process.pid, { windowId: 42 });

		const subtree = extractAccessibilityTree(process.pid, { windowId: 42, subtreeOf: 0 });

		expect(subtree.elements.map((element) => element.role)).toEqual(["AXWindow", "AXTextField", "AXButton"]);
	});

	it("walks a subtree again from its own root as the same scope, unless the second walk ran out of time", async () => {
		const { extractAccessibilityTree } = await import("./accessibility.js");
		koffiMock.windowElement.children = [
			{ type: "ax", attributes: { AXRole: "AXButton", AXTitle: "Before" }, children: [] },
			{
				type: "ax",
				attributes: { AXRole: "AXGroup", AXTitle: "Form" },
				children: [koffiMock.textField, koffiMock.targetButton],
			},
		];
		const form = extractAccessibilityTree(process.pid, { windowId: 42 }).elements.find(
			({ label }) => label === "Form",
		);
		if (form === undefined) throw new Error("the form was not observed");

		const first = extractAccessibilityTree(process.pid, { windowId: 42, subtreeOf: form.id });
		const askedAs = { windowId: 42, subtreeOf: 0, subtreeAskedAs: form.id };
		const again = extractAccessibilityTree(process.pid, askedAs);
		const cut = extractAccessibilityTree(process.pid, { ...askedAs, readBudgetMs: 0 });

		expect(first.elements).toHaveLength(3);
		expect(again).toEqual(first);
		expect(cut).toMatchObject({ truncated: true, timedOut: true });
		expect(cut.walkKey).not.toBe(first.walkKey);
		expect(cut.walkScopeKey).toBeUndefined();
	});

	it("re-anchors element ids so a later action resolves inside the subtree", async () => {
		const { extractAccessibilityTree, performActionByIndex } = await import("./accessibility.js");
		extractAccessibilityTree(process.pid, { windowId: 42 });
		extractAccessibilityTree(process.pid, { windowId: 42, subtreeOf: 2 });

		performActionByIndex(process.pid, 0, "AXPress");

		expect(koffiMock.observableState.pressCount).toBe(1);
	});
});

describe("#given a subtree request #when the index is not part of the observation #then it refuses and keeps the snapshot", () => {
	it("rejects an index outside the last walk", async () => {
		const { extractAccessibilityTree, performActionByIndex } = await import("./accessibility.js");
		extractAccessibilityTree(process.pid, { windowId: 42 });

		expect(() => extractAccessibilityTree(process.pid, { windowId: 42, subtreeOf: 99 })).toThrow(
			/not part of the current observation/,
		);

		performActionByIndex(process.pid, 2, "AXPress");
		expect(koffiMock.observableState.pressCount).toBe(1);
	});

	it("rejects a negative index", async () => {
		const { extractAccessibilityTree } = await import("./accessibility.js");
		extractAccessibilityTree(process.pid, { windowId: 42 });

		expect(() => extractAccessibilityTree(process.pid, { windowId: 42, subtreeOf: -1 })).toThrow(/non-negative/);
	});

	it("rejects a subtree request before anything was observed", async () => {
		const { extractAccessibilityTree } = await import("./accessibility.js");

		expect(() => extractAccessibilityTree(process.pid, { subtreeOf: 0 })).toThrow(
			/not part of the current observation/,
		);
	});
});

describe("#given a settle poll #when it runs with a smaller budget #then the observation index space survives", () => {
	it("releases every temporary tree reference without releasing the observation", async () => {
		const { extractAccessibilityTree, releaseAccessibilitySnapshot } = await import("./accessibility.js");
		const { CFRetain, CFRelease } = koffiMock.coreFoundationFunctions;
		extractAccessibilityTree(process.pid, { windowId: 42 });

		extractAccessibilityTree(process.pid, { windowId: 42, signatureOnly: true });
		releaseAccessibilitySnapshot(process.pid);

		for (const element of [koffiMock.windowElement, koffiMock.textField, koffiMock.targetButton]) {
			const retained = CFRetain.mock.calls.filter(([reference]) => reference === element).length;
			const released = CFRelease.mock.calls.filter(([reference]) => reference === element).length;
			expect(retained - released).toBe(0);
		}
	});

	it("keeps element ids and the subtree anchor resolvable", async () => {
		const { extractAccessibilityTree, performActionByIndex } = await import("./accessibility.js");
		const observed = extractAccessibilityTree(process.pid, { windowId: 42 });
		expect(observed.elements).toHaveLength(3);

		const poll = extractAccessibilityTree(process.pid, { windowId: 42, maxElements: 1, signatureOnly: true });
		expect(poll.elements).toHaveLength(1);

		const subtree = extractAccessibilityTree(process.pid, { windowId: 42, subtreeOf: 2 });
		expect(subtree.elements.map((element) => element.role)).toEqual(["AXButton"]);

		performActionByIndex(process.pid, 0, "AXPress");
		expect(koffiMock.observableState.pressCount).toBe(1);
	});
});

describe("#given a snapshot whose control was recycled #when the observed id is acted on #then it is refused instead of acting", () => {
	it("refuses a retained element that now reads as a different control", async () => {
		const { extractAccessibilityTree, performActionByIndex } = await import("./accessibility.js");
		const snapshot = extractAccessibilityTree(process.pid);
		const button = snapshot.elements.find((element) => element.label === "Target Button");
		expect(button).toBeDefined();

		if (koffiMock.targetButton.attributes !== undefined) {
			koffiMock.targetButton.attributes["AXRole"] = "AXStaticText";
			koffiMock.targetButton.attributes["AXTitle"] = "Recycled Row";
		}

		expect(() => performActionByIndex(process.pid, button?.id ?? -1, "AXPress")).toThrow(/not the observed control/);
		expect(koffiMock.observableState.pressCount).toBe(0);
	});

	it("still dispatches when the control is unchanged", async () => {
		const { extractAccessibilityTree, performActionByIndex } = await import("./accessibility.js");
		const snapshot = extractAccessibilityTree(process.pid);
		const button = snapshot.elements.find((element) => element.label === "Target Button");
		expect(button).toBeDefined();

		performActionByIndex(process.pid, button?.id ?? -1, "AXPress");

		expect(koffiMock.observableState.pressCount).toBe(1);
	});
});

describe("#given an observation key #when walks and polls run #then the key tracks the backing snapshot", () => {
	it("changes on a new walk, survives a signature poll, and disappears on release", async () => {
		const { currentObservationKey, extractAccessibilityTree, releaseAccessibilitySnapshot } = await import(
			"./accessibility.js"
		);

		releaseAccessibilitySnapshot(process.pid);
		expect(currentObservationKey(process.pid)).toBeUndefined();

		extractAccessibilityTree(process.pid, { windowId: 42 });
		const first = currentObservationKey(process.pid);
		expect(first).toBeDefined();

		extractAccessibilityTree(process.pid, { windowId: 42, maxElements: 1, signatureOnly: true });
		expect(currentObservationKey(process.pid)).toBe(first);

		extractAccessibilityTree(process.pid, { windowId: 42 });
		expect(currentObservationKey(process.pid)).not.toBe(first);

		releaseAccessibilitySnapshot(process.pid);
		expect(currentObservationKey(process.pid)).toBeUndefined();
	});
});

describe("#given an AX element index from an accessibility snapshot", () => {
	it("#when the live hierarchy shifts #then the action still targets the snapshotted element", async () => {
		const { extractAccessibilityTree, performActionByIndex } = await import("./accessibility.js");
		const snapshot = extractAccessibilityTree(process.pid);
		const button = snapshot.elements.find((element) => element.label === "Target Button");
		expect(button).toBeDefined();

		koffiMock.windowElement.children = [koffiMock.insertedPrefix, koffiMock.textField, koffiMock.targetButton];
		performActionByIndex(process.pid, button?.id ?? -1, "AXPress");

		expect(koffiMock.observableState.pressCount).toBe(1);
	});

	it("#when a live node appears past the snapshot #then an unobserved id is rejected without acting", async () => {
		const { extractAccessibilityTree, performActionByIndex } = await import("./accessibility.js");
		const snapshot = extractAccessibilityTree(process.pid);
		expect(snapshot.elements).toHaveLength(4);

		koffiMock.windowElement.children = [koffiMock.insertedPrefix, koffiMock.textField, koffiMock.targetButton];

		expect(() => performActionByIndex(process.pid, 4, "AXPress")).toThrow("element 4 not found in snapshot");
		expect(koffiMock.accessibilityFunctions.AXUIElementPerformAction).not.toHaveBeenCalled();
	});

	it("#when a cached value target shifts #then the observed field value changes", async () => {
		const { extractAccessibilityTree, setValueByIndex } = await import("./accessibility.js");
		const snapshot = extractAccessibilityTree(process.pid);
		const field = snapshot.elements.find((element) => element.label === "Editable");
		expect(field).toBeDefined();

		koffiMock.windowElement.children = [koffiMock.insertedPrefix, koffiMock.textField, koffiMock.targetButton];
		setValueByIndex(process.pid, field?.id ?? -1, "updated");

		expect(koffiMock.observableState.fieldValue).toBe("updated");
		expect(koffiMock.observableState.pressCount).toBe(0);
	});

	it("#when a cached selection target shifts #then selection applies to the observed field", async () => {
		const { extractAccessibilityTree } = await import("./accessibility.js");
		const { selectTextByIndex } = await import("./select-text.js");
		const snapshot = extractAccessibilityTree(process.pid);
		const field = snapshot.elements.find((element) => element.label === "Editable");
		expect(field).toBeDefined();

		koffiMock.windowElement.children = [koffiMock.insertedPrefix, koffiMock.textField, koffiMock.targetButton];
		selectTextByIndex(process.pid, field?.id ?? -1, { selection: "text", text: "nit" });

		expect(koffiMock.observableState.selection).toEqual({ location: 1, length: 3 });
		expect(koffiMock.observableState.pressCount).toBe(0);
	});

	it("#when AXPress is unsupported #then the native error is preserved and the snapshot remains usable", async () => {
		const { extractAccessibilityTree, performActionByIndex } = await import("./accessibility.js");
		const snapshot = extractAccessibilityTree(process.pid);
		const field = snapshot.elements.find((element) => element.label === "Editable");
		const button = snapshot.elements.find((element) => element.label === "Target Button");

		expect(() => performActionByIndex(process.pid, field?.id ?? -1, "AXPress")).toThrow(
			"AXUIElementPerformAction failed with AXError -25206",
		);
		performActionByIndex(process.pid, button?.id ?? -1, "AXPress");
		expect(koffiMock.observableState.pressCount).toBe(1);
	});

	it("#when a button is pressed off this thread #then the call returns before the app is done and settles after", async () => {
		const { extractAccessibilityTree, performActionByIndex } = await import("./accessibility.js");
		const button = extractAccessibilityTree(process.pid).elements.find(
			(element) => element.label === "Target Button",
		);

		const pressed = performActionByIndex(process.pid, button?.id ?? -1, "AXPress", { offThread: true });
		expect(koffiMock.observableState.pressCount).toBe(0);
		await pressed;
		expect(koffiMock.observableState.pressCount).toBe(1);
	});

	it("#when the app refuses a press sent off this thread #then the promise rejects with the native error", async () => {
		const { extractAccessibilityTree, performActionByIndex } = await import("./accessibility.js");
		const button = extractAccessibilityTree(process.pid).elements.find(
			(element) => element.label === "Target Button",
		);
		koffiMock.accessibilityFunctions.AXUIElementPerformAction.mockImplementationOnce(() => -25204);

		await expect(performActionByIndex(process.pid, button?.id ?? -1, "AXPress", { offThread: true })).rejects.toThrow(
			"AXUIElementPerformAction failed with AXError -25204",
		);
	});
});

describe("#given two cursors driving separate windows of one app #when one acts by element id #then the id resolves in that cursor's own walk", () => {
	it("#given the other cursor read its window last #when the first presses its observed button #then the first window's button is pressed", async () => {
		const { extractAccessibilityTree, performActionByIndex, releaseAccessibilitySnapshot } = await import(
			"./accessibility.js"
		);
		const { splitAppByWindow } = await import("../cursor-lanes.js");
		const { withCursorIdentity } = await import("../../computer/cursor-scope.js");
		koffiMock.applicationElement.windows = [koffiMock.windowElement, koffiMock.hiddenWindowElement];
		const unsplit = splitAppByWindow(process.pid);
		try {
			const left = withCursorIdentity("left", () => extractAccessibilityTree(process.pid, { windowId: 42 }));
			const right = withCursorIdentity("right", () => extractAccessibilityTree(process.pid, { windowId: 17182 }));
			const leftButton = left.elements.find((element) => element.label === "Target Button");
			const rightButton = right.elements.find((element) => element.label === "Hidden Target Button");
			if (leftButton === undefined || rightButton === undefined)
				throw new Error("both windows' buttons are observed");
			expect(leftButton.id).toBe(rightButton.id);

			withCursorIdentity("left", () => performActionByIndex(process.pid, leftButton.id, "AXPress"));
			withCursorIdentity("right", () => performActionByIndex(process.pid, rightButton.id, "AXPress"));

			expect(koffiMock.observableState.pressedTitles).toEqual(["Target Button", "Hidden Target Button"]);
		} finally {
			for (const cursor of ["left", "right"]) {
				withCursorIdentity(cursor, () => releaseAccessibilitySnapshot(process.pid));
			}
			unsplit();
		}
	});
});

describe("#given retained accessibility snapshots", () => {
	it.each(["refetch", "relocate"] as const)(
		"#when a container is validated by %s #then its temporary child references are released",
		async (operation) => {
			const {
				extractAccessibilityTree,
				refetchElement,
				releaseAXElement,
				releaseAccessibilitySnapshot,
				relocatedElementFrame,
			} = await import("./accessibility.js");
			const { CFRetain, CFRelease } = koffiMock.coreFoundationFunctions;
			extractAccessibilityTree(process.pid, { windowId: 42 });

			if (operation === "refetch") {
				releaseAXElement(refetchElement(process.pid, 0));
			} else {
				relocatedElementFrame(process.pid, 0);
			}
			releaseAccessibilitySnapshot(process.pid);

			for (const element of [koffiMock.textField, koffiMock.targetButton]) {
				const retained = CFRetain.mock.calls.filter(([reference]) => reference === element).length;
				const released = CFRelease.mock.calls.filter(([reference]) => reference === element).length;
				expect(retained - released).toBe(0);
			}
		},
	);

	it("#when explicitly released #then every snapshot reference is released once and fresh-walk fallback resumes", async () => {
		const { extractAccessibilityTree, performActionByIndex, releaseAccessibilitySnapshot } = await import(
			"./accessibility.js"
		);
		extractAccessibilityTree(process.pid);
		expect(koffiMock.coreFoundationFunctions.CFRetain).toHaveBeenCalledTimes(8);
		koffiMock.coreFoundationFunctions.CFRelease.mockClear();

		releaseAccessibilitySnapshot(process.pid);

		expect(koffiMock.coreFoundationFunctions.CFRelease).toHaveBeenCalledTimes(4);
		for (const element of [
			koffiMock.applicationElement,
			koffiMock.windowElement,
			koffiMock.textField,
			koffiMock.targetButton,
		]) {
			expect(koffiMock.coreFoundationFunctions.CFRelease).toHaveBeenCalledWith(element);
		}
		releaseAccessibilitySnapshot(process.pid);
		expect(koffiMock.coreFoundationFunctions.CFRelease).toHaveBeenCalledTimes(4);

		koffiMock.windowElement.children = [koffiMock.insertedPrefix, koffiMock.textField, koffiMock.targetButton];
		performActionByIndex(process.pid, 4, "AXPress");
		expect(koffiMock.observableState.pressCount).toBe(1);
	});

	it("#when the observed pid dies #then action lookup invalidates and releases its snapshot", async () => {
		const { extractAccessibilityTree, performActionByIndex } = await import("./accessibility.js");
		extractAccessibilityTree(process.pid);
		koffiMock.coreFoundationFunctions.CFRelease.mockClear();
		const kill = vi.spyOn(process, "kill").mockImplementation(() => {
			throw new Error("process is gone");
		});
		try {
			expect(() => performActionByIndex(process.pid, 3, "AXPress")).toThrow(
				`invalid process or element index: ${process.pid}:3`,
			);
		} finally {
			kill.mockRestore();
		}
		expect(koffiMock.coreFoundationFunctions.CFRelease).toHaveBeenCalledTimes(4);
		expect(koffiMock.accessibilityFunctions.AXUIElementPerformAction).not.toHaveBeenCalled();
	});

	it("#when accessibility becomes unavailable #then extraction invalidates and releases its snapshot", async () => {
		const { extractAccessibilityTree } = await import("./accessibility.js");
		extractAccessibilityTree(process.pid);
		koffiMock.coreFoundationFunctions.CFRelease.mockClear();
		koffiMock.accessibilityFunctions.AXIsProcessTrusted.mockReturnValue(false);

		expect(extractAccessibilityTree(process.pid)).toEqual({
			elements: [],
			axAvailable: false,
			axUnavailable: "accessibility-permission",
			truncated: false,
			walkKey: expect.any(String),
		});
		expect(koffiMock.coreFoundationFunctions.CFRelease).toHaveBeenCalledTimes(4);
	});
});

describe("#given an outline that holds more rows than it shows #when it is walked by its shown rows #then only those are read", () => {
	it("returns the outline and its shown rows where a whole walk returns every row it holds", async () => {
		const { extractAccessibilityTree } = await import("./accessibility.js");
		koffiMock.windowElement.children = [koffiMock.outlineElement];

		const whole = extractAccessibilityTree(process.pid, { windowId: 42 });
		const shown = extractAccessibilityTree(process.pid, { windowId: 42, visibleOnly: true });

		expect(whole.elements.map((element) => element.label)).toEqual([
			"Fixture",
			"list",
			"row-0",
			"row-1",
			"row-2",
			"row-3",
		]);
		expect(shown.elements.map((element) => element.label)).toEqual(["Fixture", "list", "row-1", "row-2"]);
		expect(shown.elements[1]?.children).toEqual([2, 3]);
		expect(shown.walkKey).not.toBe(whole.walkKey);
	});

	it("acts on the row an id names, with the ids numbered over the shown rows only", async () => {
		const { extractAccessibilityTree, performActionByIndex } = await import("./accessibility.js");
		koffiMock.windowElement.children = [koffiMock.outlineElement];
		const outline = extractAccessibilityTree(process.pid, { windowId: 42 }).elements.find(
			(element) => element.role === "AXOutline",
		);

		const page = extractAccessibilityTree(process.pid, {
			windowId: 42,
			subtreeOf: outline?.id ?? -1,
			visibleOnly: true,
		});
		const row = page.elements.find((element) => element.label === "row-2");
		performActionByIndex(process.pid, row?.id ?? -1, "AXPress");

		expect(page.elements.map((element) => element.label)).toEqual(["list", "row-1", "row-2"]);
		expect(koffiMock.observableState.pressedTitles).toEqual(["row-2"]);
	});

	it("finds the same row when the element has to be located by walking again", async () => {
		const { extractAccessibilityTree, performAction, refetchElement, releaseAXElement } = await import(
			"./accessibility.js"
		);
		koffiMock.windowElement.children = [koffiMock.outlineElement];
		const shown = extractAccessibilityTree(process.pid, { windowId: 42, visibleOnly: true, maxElements: 50 });
		const row = shown.elements.find((element) => element.label === "row-2");

		// A different element cap than the observation's own, so the retained references are not used.
		const element = refetchElement(process.pid, row?.id ?? -1, undefined, 2_000);
		try {
			performAction(element, "AXPress");
		} finally {
			releaseAXElement(element);
		}

		expect(koffiMock.observableState.pressedTitles).toEqual(["row-2"]);
	});
});

describe("#given an observation that grew its budget past the default", () => {
	it("#when an action names an id past the default budget without a budget #then that element is pressed", async () => {
		const { extractAccessibilityTree, performActionByIndex } = await import("./accessibility.js");
		koffiMock.windowElement.children = Array.from({ length: 2_100 }, (_, index) => ({
			type: "ax",
			attributes: { AXRole: "AXButton", AXTitle: `button-${index}` },
			actions: ["AXPress"],
			children: [],
		}));
		const observed = extractAccessibilityTree(process.pid, {
			windowId: 42,
			maxElements: 4_000,
			readBudgetMs: 60_000,
		});
		const button = observed.elements.find((element) => element.label === "button-2050");

		performActionByIndex(process.pid, button?.id ?? -1, "AXPress");

		expect(button?.id).toBeGreaterThan(2_000);
		expect(koffiMock.observableState.pressedTitles).toEqual(["button-2050"]);
	});
});

describe("#given an Electron app bundle", () => {
	let bundle = "";

	beforeEach(async () => {
		const { restoreAxActivation } = await import("./accessibility.js");
		// Earlier tests observed this pid as a plain process; restoring also forgets that.
		restoreAxActivation();
		bundle = mkdtempSync(join(tmpdir(), "opencua-ax-activation-"));
		mkdirSync(join(bundle, "Fixture.app/Contents/Frameworks/Electron Framework.framework"), { recursive: true });
		koffiMock.executable.path = join(bundle, "Fixture.app/Contents/MacOS/Fixture");
		koffiMock.accessibilityFunctions.AXUIElementSetAttributeValue.mockClear();
	});

	afterEach(async () => {
		const { restoreAxActivation } = await import("./accessibility.js");
		restoreAxActivation();
		koffiMock.executable.path = "";
		rmSync(bundle, { recursive: true, force: true });
	});

	function manualAccessibilityWrites(): Array<string | undefined> {
		return koffiMock.accessibilityFunctions.AXUIElementSetAttributeValue.mock.calls
			.filter(
				([element, attribute]) =>
					element === koffiMock.applicationElement && attribute.value === "AXManualAccessibility",
			)
			.map(([, , value]) => value.value);
	}

	it("#when it is observed twice #then AXManualAccessibility is set once, before the first walk", async () => {
		const { extractAccessibilityTree } = await import("./accessibility.js");
		extractAccessibilityTree(process.pid, { windowId: 42 });
		extractAccessibilityTree(process.pid, { windowId: 42 });

		expect(manualAccessibilityWrites()).toEqual(["kCFBooleanTrue"]);
	});

	it("#when activation is restored #then the app gets its prior value back", async () => {
		const { extractAccessibilityTree, restoreAxActivation } = await import("./accessibility.js");
		extractAccessibilityTree(process.pid, { windowId: 42 });

		const restored = restoreAxActivation(process.pid);

		expect(restored).toEqual([
			{ pid: process.pid, attribute: "AXManualAccessibility", restoredTo: false, restored: true },
		]);
		expect(manualAccessibilityWrites()).toEqual(["kCFBooleanTrue", "kCFBooleanFalse"]);
	});
});

describe("#given a window covered by a sheet, popover, dialog or modal window", () => {
	const noFrame = { x: 0, y: 0, width: 0, height: 0 };

	it("#when the window is walked #then the sheet is reported as an overlay with its element id", async () => {
		const { extractAccessibilityTree } = await import("./accessibility.js");
		koffiMock.windowElement.children = [koffiMock.textField, koffiMock.targetButton, koffiMock.sheetElement];

		const state = extractAccessibilityTree(process.pid, { windowId: 42 });

		const sheet = state.elements.find((element) => element.role === "AXSheet");
		if (sheet === undefined) throw new Error("the sheet was not walked");
		expect(state.overlays).toEqual([{ elementId: sheet.id, role: "AXSheet", title: "Save", frame: noFrame }]);
	});

	it("#when the app is walked #then dialog-subrole, modal and popover elements are overlays and plain windows are not", async () => {
		const { extractAccessibilityTree } = await import("./accessibility.js");
		const popover = { type: "ax", attributes: { AXRole: "AXPopover", AXDescription: "Font" }, children: [] };
		const alert = {
			type: "ax",
			attributes: { AXRole: "AXWindow", AXSubrole: "AXDialog", AXTitle: "Alert" },
			children: [],
		};
		const modal = {
			type: "ax",
			attributes: { AXRole: "AXWindow", AXSubrole: "AXStandardWindow", AXModal: "true", AXTitle: "Print" },
			children: [],
		};
		const plain = {
			type: "ax",
			attributes: { AXRole: "AXWindow", AXSubrole: "AXStandardWindow", AXModal: "false", AXTitle: "Other" },
			children: [],
		};
		koffiMock.windowElement.children = [koffiMock.textField, popover];
		koffiMock.applicationElement.children = [koffiMock.windowElement, alert, modal, plain];

		const state = extractAccessibilityTree(process.pid);

		const idOf = (label: string): number => {
			const id = state.elements.find((element) => element.label === label)?.id;
			if (id === undefined) throw new Error(`${label} was not walked`);
			return id;
		};
		expect(state.overlays).toEqual([
			{ elementId: idOf("Font"), role: "AXPopover", title: "Font", frame: noFrame },
			{ elementId: idOf("Alert"), role: "AXDialog", title: "Alert", frame: noFrame },
			{ elementId: idOf("Print"), role: "AXWindow", title: "Print", frame: noFrame },
		]);
	});

	it("#when the observed main window itself has the dialog subrole #then it is not reported as an overlay", async () => {
		const { extractAccessibilityTree } = await import("./accessibility.js");
		// System Settings' main window is an AXWindow with subrole AXDialog.
		const settings = {
			type: "ax",
			attributes: {
				AXRole: "AXWindow",
				AXSubrole: "AXDialog",
				AXMain: "true",
				AXTitle: "Displays",
				AXWindowId: "43",
			},
			children: [koffiMock.targetButton],
		};
		koffiMock.applicationElement.children = [settings];
		koffiMock.applicationElement.windows = [settings];

		const scoped = extractAccessibilityTree(process.pid, { windowId: 43 });
		const unscoped = extractAccessibilityTree(process.pid);

		expect(scoped.elements[0]?.label).toBe("Displays");
		expect(scoped.overlays).toBeUndefined();
		expect(unscoped.overlays).toBeUndefined();
	});

	it("#when a sheet covers a main window with the dialog subrole #then only the sheet is an overlay", async () => {
		const { extractAccessibilityTree } = await import("./accessibility.js");
		const settings = {
			type: "ax",
			attributes: {
				AXRole: "AXWindow",
				AXSubrole: "AXDialog",
				AXMain: "true",
				AXTitle: "Displays",
				AXWindowId: "43",
			},
			children: [koffiMock.targetButton, koffiMock.sheetElement],
		};
		koffiMock.applicationElement.children = [settings];
		koffiMock.applicationElement.windows = [settings];

		const state = extractAccessibilityTree(process.pid, { windowId: 43 });

		const sheet = state.elements.find((element) => element.role === "AXSheet");
		if (sheet === undefined) throw new Error("the sheet was not walked");
		expect(state.overlays).toEqual([{ elementId: sheet.id, role: "AXSheet", title: "Save", frame: noFrame }]);
	});

	it("#when nothing covers the window #then the walk carries no overlays", async () => {
		const { extractAccessibilityTree } = await import("./accessibility.js");

		const state = extractAccessibilityTree(process.pid, { windowId: 42 });

		expect(state.elements.length).toBeGreaterThan(0);
		expect(state.overlays).toBeUndefined();
	});
});

describe("#given TextEdit's window as read live: a zoom button whose glyph group gains a child while the app draws itself active", () => {
	type Fixture = typeof koffiMock.windowElement;
	const button = (subrole: string, children: Fixture[] = []): Fixture => ({
		type: "ax",
		attributes: { AXRole: "AXButton", AXSubrole: subrole },
		actions: ["AXPress"],
		children,
	});

	function saveSheetWindow() {
		const glyph: Fixture = { type: "ax", attributes: { AXRole: "AXGroup" }, children: [] };
		const nameLabel: Fixture = {
			type: "ax",
			attributes: { AXRole: "AXStaticText", AXValue: "Save As:" },
			children: [],
		};
		const nameField: Fixture = {
			type: "ax",
			attributes: { AXRole: "AXTextField", AXIdentifier: "saveAsNameTextField", AXValue: "Untitled.rtf" },
			actions: ["AXConfirm"],
			children: [],
		};
		koffiMock.windowElement.children = [
			koffiMock.targetButton,
			button("AXCloseButton"),
			button("AXZoomButton", [glyph]),
			button("AXMinimizeButton"),
			{ type: "ax", attributes: { AXRole: "AXSheet", AXDescription: "save" }, children: [nameLabel, nameField] },
		];
		return {
			nameField,
			drawActive: () => {
				glyph.children = [{ type: "ax", attributes: { AXRole: "AXGroup" }, children: [] }];
			},
		};
	}

	it("#when the app is read idle and again while held active #then the Save sheet's name field keeps its id", async () => {
		const { extractAccessibilityTree } = await import("./accessibility.js");
		const fixture = saveSheetWindow();
		const idOfField = () =>
			extractAccessibilityTree(process.pid, { windowId: 42 }).elements.find(
				(element) => element.role === "AXTextField" && element.value === "Untitled.rtf",
			)?.id;

		const idle = idOfField();
		fixture.drawActive();
		const active = idOfField();

		expect(idle).toBeDefined();
		expect(active).toBe(idle);
	});

	it("#when set_value gives the name field a path #then it is refused with nothing written: the panel would save one colon-named file in the folder it shows", async () => {
		const { extractAccessibilityTree, setValueByIndex } = await import("./accessibility.js");
		saveSheetWindow();
		const field = extractAccessibilityTree(process.pid, { windowId: 42 }).elements.find(
			(element) => element.value === "Untitled.rtf",
		);
		if (field === undefined) throw new Error("the name field was not walked");
		koffiMock.accessibilityFunctions.AXUIElementSetAttributeValue.mockClear();

		const refusal: unknown = (() => {
			try {
				setValueByIndex(process.pid, field.id, "~/Documents/notes.txt");
				return undefined;
			} catch (error) {
				return error;
			}
		})();

		expect(refusal).toMatchObject({ code: "SAVE_NAME_IS_PATH", delivery: "not_sent" });
		expect(koffiMock.accessibilityFunctions.AXUIElementSetAttributeValue).not.toHaveBeenCalled();
	});

	it("#when an id is looked up again by walking #then the walk skips the same title-bar glyphs and finds the field", async () => {
		const { extractAccessibilityTree, refetchElement } = await import("./accessibility.js");
		const fixture = saveSheetWindow();
		fixture.drawActive();
		const state = extractAccessibilityTree(process.pid, { windowId: 42 });
		const field = state.elements.find((element) => element.value === "Untitled.rtf");
		if (field === undefined) throw new Error("the name field was not walked");

		expect(refetchElement(process.pid, field.id, 30, 5_000)).toBe(fixture.nameField);
	});
});

describe("#given the Go to Folder sheet as read live: a path field and a Close button that first clears the path, then closes", () => {
	type Element = typeof koffiMock.windowElement;
	const presses = { close: 0 };
	const performAction = koffiMock.accessibilityFunctions.AXUIElementPerformAction;
	const recordingPress = performAction.getMockImplementation();

	function goToFolder(path: string): { readonly close: Element; readonly field: Element } {
		const field: Element = {
			type: "ax",
			attributes: { AXRole: "AXTextField", AXIdentifier: "PathTextField", AXValue: path },
			actions: ["AXShowMenu", "AXConfirm"],
			children: [],
		};
		const close: Element = {
			type: "ax",
			attributes: { AXRole: "AXButton", AXIdentifier: "CloseButton", AXTitle: "", AXDescription: "Close" },
			actions: ["AXPress"],
			children: [],
		};
		const sheet: Element = {
			type: "ax",
			attributes: { AXRole: "AXSheet", AXIdentifier: "GoToWindow", AXWindowId: "86" },
			children: [close, field],
		};
		close.parent = sheet;
		field.parent = sheet;
		sheet.parent = koffiMock.windowElement;
		koffiMock.windowElement.children = [sheet];
		presses.close = 0;
		performAction.mockImplementation((element, action) => {
			if (element === close && action.value === "AXPress") {
				presses.close += 1;
				if (field.attributes !== undefined) field.attributes["AXValue"] = "";
				return 0;
			}
			return element.actions?.includes(action.value ?? "") === true ? 0 : -25206;
		});
		return { close, field };
	}

	afterEach(() => {
		if (recordingPress !== undefined) performAction.mockImplementation(recordingPress);
	});

	const observedId = async (
		matches: (element: { role: string; label: string | null; value: string | null }) => boolean,
	) => {
		const { extractAccessibilityTree } = await import("./accessibility.js");
		const found = extractAccessibilityTree(process.pid, { windowId: 42 }).elements.find(matches);
		if (found === undefined) throw new Error("the Go to Folder control was not observed");
		return found.id;
	};

	it("#when Close is pressed while the field holds a path #then it is pressed again once the path is cleared, which closes the sheet", async () => {
		const { performActionByIndex } = await import("./accessibility.js");
		goToFolder("/Users/someone/Documents");
		const close = await observedId((element) => element.role === "AXButton" && element.label === "Close");

		performActionByIndex(process.pid, close, "AXPress");

		expect(presses.close).toBe(2);
	});

	it("#when Close is pressed with the field empty #then one press closes the sheet", async () => {
		const { performActionByIndex } = await import("./accessibility.js");
		goToFolder("");
		const close = await observedId((element) => element.role === "AXButton" && element.label === "Close");

		performActionByIndex(process.pid, close, "AXPress");

		expect(presses.close).toBe(1);
	});

	it("#when AXConfirm is asked of its path field #then it is refused with nothing sent, since it leaves the sheet open and Return then does nothing", async () => {
		const { performActionByIndex } = await import("./accessibility.js");
		goToFolder("/Users/someone/Documents");
		const field = await observedId((element) => element.role === "AXTextField");
		koffiMock.accessibilityFunctions.AXUIElementPerformAction.mockClear();

		let refusal: unknown;
		try {
			performActionByIndex(process.pid, field, "AXConfirm");
		} catch (error) {
			refusal = error;
		}

		expect(refusal).toMatchObject({ delivery: "not_sent", retry: "safe" });
		expect(koffiMock.accessibilityFunctions.AXUIElementPerformAction).not.toHaveBeenCalled();
	});
});

describe("#given the Go to Folder sheet as read live: its close button has an empty title and says Close in its description", () => {
	it("#when the sheet is walked #then the button is labelled Close", async () => {
		const { extractAccessibilityTree } = await import("./accessibility.js");
		koffiMock.windowElement.children = [
			{
				type: "ax",
				attributes: { AXRole: "AXSheet", AXIdentifier: "GoToWindow" },
				children: [
					{
						type: "ax",
						attributes: { AXRole: "AXButton", AXTitle: "", AXDescription: "Close" },
						actions: ["AXPress"],
						children: [],
					},
				],
			},
		];

		const buttons = extractAccessibilityTree(process.pid, { windowId: 42 }).elements.filter(
			(element) => element.role === "AXButton",
		);

		expect(buttons.map((element) => element.label)).toEqual(["Close"]);
	});
});

describe("#given a file list whose outline holds a selected row and an unselected one", () => {
	it("#when the list is walked #then only the selected row says so", async () => {
		const { extractAccessibilityTree } = await import("./accessibility.js");
		const row = (name: string, selected: boolean): typeof koffiMock.windowElement => ({
			type: "ax",
			attributes: { AXRole: "AXRow", AXTitle: name, AXSelected: String(selected) },
			children: [],
		});
		koffiMock.windowElement.children = [
			{
				type: "ax",
				attributes: { AXRole: "AXOutline", AXDescription: "list view" },
				children: [row("bridge.mjs", true), row("ocua", false)],
			},
		];

		const rows = extractAccessibilityTree(process.pid, { windowId: 42 }).elements.filter(
			(element) => element.role === "AXRow",
		);

		expect(rows.map((element) => [element.label, element.selected])).toEqual([
			["bridge.mjs", true],
			["ocua", undefined],
		]);
	});
});

describe("#given a login form with a password field beside a name field", () => {
	it("#when the form is walked #then only the secure field says so", async () => {
		const { extractAccessibilityTree } = await import("./accessibility.js");
		const field = (title: string, subrole?: string): typeof koffiMock.windowElement => ({
			type: "ax",
			attributes: {
				AXRole: "AXTextField",
				AXTitle: title,
				...(subrole === undefined ? {} : { AXSubrole: subrole }),
			},
			children: [],
		});
		koffiMock.windowElement.children = [field("Account"), field("Passphrase", "AXSecureTextField")];

		const fields = extractAccessibilityTree(process.pid, { windowId: 42 }).elements.filter(
			(element) => element.role === "AXTextField",
		);

		expect(fields.map((element) => [element.label, element.secure])).toEqual([
			["Account", undefined],
			["Passphrase", true],
		]);
	});
});

describe("#given an app with two windows and a menu bar at its top level", () => {
	it("#when one window is walked #then each top-level element is asked its window id once, and the next walk asks again", async () => {
		const { extractAccessibilityTree } = await import("./accessibility.js");
		const getWindow = koffiMock.accessibilityFunctions._AXUIElementGetWindow;
		const { windowElement, hiddenWindowElement, menuBarElement } = koffiMock;
		const topLevel = [windowElement, hiddenWindowElement, menuBarElement];
		koffiMock.applicationElement.children = topLevel;
		koffiMock.applicationElement.windows = [windowElement, hiddenWindowElement];
		const setWindowId = (element: typeof windowElement, id: string): void => {
			if (element.attributes !== undefined) element.attributes["AXWindowId"] = id;
		};
		const askedPerElement = (): number[] =>
			topLevel.map((element) => getWindow.mock.calls.filter(([candidate]) => candidate === element).length);
		try {
			getWindow.mockClear();
			const first = extractAccessibilityTree(process.pid, { windowId: 42 });

			expect(first.windowTitle).toBe("Fixture");
			expect(askedPerElement()).toEqual([1, 1, 1]);

			// The ids change hands between walks; the next walk reads them again instead of remembering the last answers.
			setWindowId(windowElement, "43");
			setWindowId(hiddenWindowElement, "42");
			getWindow.mockClear();
			const second = extractAccessibilityTree(process.pid, { windowId: 42 });

			expect(second.elements.map((element) => element.label)).toEqual([
				"Hidden Fixture",
				"Hidden Editable",
				"Hidden Target Button",
			]);
			expect(askedPerElement()).toEqual([1, 1, 1]);
		} finally {
			setWindowId(windowElement, "42");
			setWindowId(hiddenWindowElement, "17182");
		}
	});
});

describe("#given a window walked twice", () => {
	it("#when the second walk reads it #then every batched read takes one kept attribute list and still answers what each element says now", async () => {
		const { extractAccessibilityTree } = await import("./accessibility.js");
		const batched = koffiMock.accessibilityFunctions.AXUIElementCopyMultipleAttributeValues;
		const { CFArrayCreate } = koffiMock.coreFoundationFunctions;
		extractAccessibilityTree(process.pid, { windowId: 42 });
		batched.mockClear();
		CFArrayCreate.mockClear();
		if (koffiMock.targetButton.attributes !== undefined) koffiMock.targetButton.attributes["AXTitle"] = "Renamed";

		const tree = extractAccessibilityTree(process.pid, { windowId: 42 });

		expect(tree.elements.map((element) => element.label)).toEqual(["Fixture", "Editable", "Renamed"]);
		expect(batched).toHaveBeenCalledTimes(3);
		expect(new Set(batched.mock.calls.map(([, attributes]) => attributes)).size).toBe(1);
		expect(CFArrayCreate).not.toHaveBeenCalled();
	});
});

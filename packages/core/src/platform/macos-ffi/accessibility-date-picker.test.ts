import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { vi } from "@opencua/test-support";
import { dateTimeKeyboardText } from "../../accessibility/date-time-value.js";
import { ToolFailure } from "../../computer/tool-failure.js";

const fake = vi.hoisted(() => {
	type Reference = {
		readonly type: string;
		value?: string;
		number?: number;
		/** A CFDate's seconds since 1 January 2001 UTC. */
		absolute?: number;
		children?: Reference[];
	};
	interface Node extends Reference {
		attributes: Record<string, Reference>;
		/** The attributes the element takes a write of. */
		settable: string[];
		/** The kind of AXValue the element takes; another kind is answered -25201, as AppKit's picker answers text. */
		takes: "date" | "string" | "number";
		/** A write is answered as taken and then not kept. */
		drops: boolean;
		actions: string[];
		nodes: Node[];
		parent?: Node;
	}

	const text = (value: string): Reference => ({ type: "string", value });
	const number = (value: number): Reference => ({ type: "number", number: value });
	const date = (absolute: number): Reference => ({ type: "date", absolute });
	const TYPE_IDS: Record<string, number> = { string: 1, number: 2, boolean: 3, ax: 4, array: 6, null: 7, date: 8 };

	const windowElement: Node = {
		type: "ax",
		attributes: { AXRole: text("AXWindow"), AXTitle: text("Fixture") },
		settable: [],
		takes: "string",
		drops: false,
		actions: [],
		nodes: [],
	};
	const applicationElement: Node = {
		type: "ax",
		attributes: { AXRole: text("AXApplication"), AXTitle: text("Fixture") },
		settable: [],
		takes: "string",
		drops: false,
		actions: [],
		nodes: [windowElement],
	};
	windowElement.parent = applicationElement;

	function node(
		role: string,
		attributes: Record<string, Reference>,
		options: Partial<Pick<Node, "settable" | "takes" | "actions" | "drops">> & { readonly nodes?: Node[] } = {},
	): Node {
		const created: Node = {
			type: "ax",
			attributes: { AXRole: text(role), ...attributes },
			settable: options.settable ?? [],
			takes: options.takes ?? "string",
			drops: options.drops ?? false,
			actions: options.actions ?? [],
			nodes: options.nodes ?? [],
		};
		for (const child of created.nodes) child.parent = created;
		return created;
	}

	/** Every write and action the app was sent, in order. */
	const sent: { readonly element: Node; readonly attribute: string; readonly value: Reference }[] = [];
	const performed: { readonly element: Node; readonly action: string }[] = [];

	const coreFoundationFunctions = {
		CFGetTypeID: vi.fn((reference: Reference) => TYPE_IDS[reference.type] ?? 0),
		CFRetain: vi.fn((reference: Reference) => reference),
		CFRelease: vi.fn(),
		CFStringCreateWithCString: vi.fn((_allocator: null, value: string) => text(value)),
		CFStringGetLength: vi.fn((reference: Reference) => reference.value?.length ?? 0),
		CFStringGetMaximumSizeForEncoding: vi.fn((length: number) => length * 4 + 1),
		CFStringGetCString: vi.fn((reference: Reference, buffer: Buffer) => {
			buffer.write(`${reference.value ?? ""}\0`, "utf8");
			return true;
		}),
		CFArrayCreate: vi.fn((_allocator: null, values: readonly Reference[] | null) => ({
			type: "array",
			children: [...(values ?? [])],
		})),
		CFArrayGetCount: vi.fn((reference: Reference) => reference.children?.length ?? 0),
		CFArrayGetValueAtIndex: vi.fn((reference: Reference, index: number) => reference.children?.[index] ?? null),
		CFStringGetTypeID: vi.fn(() => TYPE_IDS["string"]),
		CFNumberGetTypeID: vi.fn(() => TYPE_IDS["number"]),
		CFNumberGetValue: vi.fn((reference: Reference, _type: number, buffer: Buffer) => {
			buffer.writeDoubleLE(reference.number ?? 0, 0);
			return true;
		}),
		CFNumberCreate: vi.fn((_allocator: null, _type: number, buffer: Buffer) => number(buffer.readDoubleLE(0))),
		CFBooleanGetTypeID: vi.fn(() => TYPE_IDS["boolean"]),
		CFBooleanGetValue: vi.fn((reference: Reference) => reference.value === "true"),
		CFArrayGetTypeID: vi.fn(() => TYPE_IDS["array"]),
		CFNullGetTypeID: vi.fn(() => TYPE_IDS["null"]),
		CFDateGetTypeID: vi.fn(() => TYPE_IDS["date"]),
		CFDateGetAbsoluteTime: vi.fn((reference: Reference) => reference.absolute ?? 0),
		CFDateCreate: vi.fn((_allocator: null, absolute: number) => date(absolute)),
	};

	function attributeOf(element: Node, attribute: string | undefined): Reference | undefined {
		if (attribute === "AXChildren") return { type: "array", children: element.nodes };
		if (attribute === "AXWindows" && element === applicationElement)
			return { type: "array", children: [windowElement] };
		if (attribute === "AXParent") return element.parent;
		return attribute === undefined ? undefined : element.attributes[attribute];
	}

	const accessibilityFunctions = {
		AXIsProcessTrusted: vi.fn(() => true),
		AXUIElementCreateApplication: vi.fn(() => applicationElement),
		AXUIElementCreateSystemWide: vi.fn(),
		AXUIElementSetMessagingTimeout: vi.fn(() => 0),
		AXUIElementCopyElementAtPosition: vi.fn(),
		AXUIElementGetPid: vi.fn(),
		AXUIElementGetTypeID: vi.fn(() => TYPE_IDS["ax"]),
		AXValueGetTypeID: vi.fn(() => 5),
		AXValueGetType: vi.fn(),
		AXValueGetValue: vi.fn(),
		AXValueCreate: vi.fn(),
		AXUIElementPerformAction: vi.fn((element: Node, action: Reference) => {
			if (action.value === undefined || !element.actions.includes(action.value)) return -25206;
			performed.push({ element, action: action.value });
			return 0;
		}),
		AXUIElementIsAttributeSettable: vi.fn((element: Node, attribute: Reference, settable: Uint8Array) => {
			settable[0] = element.settable.includes(attribute.value ?? "") ? 1 : 0;
			return 0;
		}),
		AXUIElementSetAttributeValue: vi.fn((element: Node, attribute: Reference, value: Reference) => {
			const name = attribute.value ?? "";
			if (element === applicationElement && name === "AXManualAccessibility") return 0;
			if (!element.settable.includes(name)) return -25205;
			if (name === "AXValue" && value.type !== element.takes) return -25201;
			sent.push({ element, attribute: name, value });
			if (!element.drops) element.attributes[name] = value;
			return 0;
		}),
		AXUIElementCopyAttributeValue: vi.fn((element: Node, attribute: Reference, out: Array<Reference | null>) => {
			const value = attributeOf(element, attribute.value);
			if (value === undefined) return -25205;
			out[0] = value;
			return 0;
		}),
		AXUIElementCopyActionNames: vi.fn((element: Node, out: Array<Reference | null>) => {
			out[0] = { type: "array", children: element.actions.map(text) };
			return 0;
		}),
		AXUIElementCopyMultipleAttributeValues: vi.fn(
			(element: Node, attributes: Reference, _options: number, out: Array<Reference | null>) => {
				out[0] = {
					type: "array",
					children: (attributes.children ?? []).map(
						(attribute) => attributeOf(element, attribute.value) ?? { type: "null" },
					),
				};
				return 0;
			},
		),
		_AXUIElementGetWindow: vi.fn(() => -25205),
	};
	const libSystemFunctions = { proc_pidpath: vi.fn(() => 0) };

	return {
		accessibilityFunctions,
		date,
		node,
		number,
		performed,
		sent,
		text,
		windowElement,
		module: {
			load: vi.fn((path: string) => ({
				func: vi.fn((name: string | number) => {
					const source = String(name);
					const functionName = source.match(/\s([A-Za-z_][A-Za-z0-9_]*)\(/)?.[1] ?? source;
					const library = path.includes("ApplicationServices.framework")
						? accessibilityFunctions
						: path.includes("CoreFoundation.framework")
							? coreFoundationFunctions
							: libSystemFunctions;
					const nativeFunction = library[functionName as keyof typeof library];
					if (nativeFunction === undefined) throw new Error(`Unexpected native function: ${functionName}`);
					return nativeFunction;
				}),
				symbol: vi.fn((name: string) => ({ type: "symbol", value: name })),
			})),
			decode: vi.fn(() => ({ type: "boolean", value: "true" })),
			opaque: vi.fn(() => ({ type: "opaque" })),
			pointer: vi.fn((name: unknown) => ({ type: "pointer", name })),
			out: vi.fn((type: unknown) => ({ type: "out", inner: type })),
		},
	};
});

vi.mock("koffi", () => fake.module);

const { extractAccessibilityTree, releaseAccessibilitySnapshot, setValueByIndex } = await import("./accessibility.js");

type FakeNode = ReturnType<typeof fake.node>;

/** A local wall-clock instant as a CFDate's absolute time, so no assertion depends on the machine's time zone. */
function absolute(year: number, month: number, day: number, hour = 0, minute = 0, second = 0): number {
	return new Date(year, month - 1, day, hour, minute, second).getTime() / 1000 - 978_307_200;
}

/** AppKit's picker as probed: its value a date it takes writes of, the elements it shows as a number. */
function appKitPicker(identifier: string, elements: number): FakeNode {
	return fake.node(
		"AXDateTimeArea",
		{
			AXIdentifier: fake.text(identifier),
			AXDescription: fake.text(identifier),
			AXValue: fake.date(absolute(2026, 12, 5, 10, 30, 20)),
			AXDateTimeComponents: fake.number(elements),
		},
		{
			settable: ["AXValue", "AXFocused"],
			takes: "date",
			actions: ["AXIncrement", "AXDecrement"],
			nodes: [
				fake.node("AXIncrementor", { AXValue: fake.number(0.5) }, { actions: ["AXIncrement", "AXDecrement"] }),
			],
		},
	);
}

function componentField(label: string, value: string, options: { readonly drops?: boolean } = {}): FakeNode {
	return fake.node(
		"AXTextField",
		{ AXDescription: fake.text(label), AXValue: fake.text(value) },
		{ settable: ["AXValue"], actions: ["AXConfirm"], drops: options.drops ?? false },
	);
}

function show(...nodes: FakeNode[]): void {
	fake.windowElement.nodes = nodes;
	for (const child of nodes) child.parent = fake.windowElement;
}

function shownValue(label: string): string | null | undefined {
	return extractAccessibilityTree(process.pid).elements.find((element) => element.label === label)?.value;
}

function write(label: string, value: string) {
	const element = extractAccessibilityTree(process.pid).elements.find((entry) => entry.label === label);
	return setValueByIndex(process.pid, element?.id ?? -1, value);
}

function refusal(action: () => unknown): ToolFailure {
	try {
		action();
	} catch (error) {
		if (error instanceof ToolFailure) return error;
		throw error;
	}
	throw new Error("the write was not refused");
}

const valueWrites = () => fake.sent.filter((entry) => entry.attribute === "AXValue");

beforeEach(() => {
	fake.sent.length = 0;
	fake.performed.length = 0;
});

afterEach(() => {
	releaseAccessibilitySnapshot(process.pid);
});

describe("#given AppKit's date pickers, whose value is a date and never text (probed on macOS 27: an AXDateTimeArea with a settable CFDate, answering a string write with AXError -25201)", () => {
	beforeEach(() => {
		show(appKitPicker("date", 224), appKitPicker("time", 12), appKitPicker("both", 236));
	});

	it("#when the window is read #then each picker's value reads as the date, the time or both that it shows", () => {
		expect([shownValue("date"), shownValue("time"), shownValue("both")]).toEqual([
			"2026-12-05",
			"10:30",
			"2026-12-05 10:30",
		]);
	});

	it("#when a date is set as text #then the picker is written that date as a date, with the time of day it held", () => {
		const written = write("date", "15 January 2027");

		expect(valueWrites().map((entry) => [entry.value.type, entry.value.absolute])).toEqual([
			["date", absolute(2027, 1, 15, 10, 30, 20)],
		]);
		expect(written).toEqual({ beganEdit: false });
		expect(shownValue("date")).toBe("2027-01-15");
	});

	it("#when a time is set on the time picker #then its time changes and its day is kept", () => {
		write("time", "9:00 AM");

		expect(valueWrites().map((entry) => entry.value.absolute)).toEqual([absolute(2026, 12, 5, 9, 0, 20)]);
		expect(shownValue("time")).toBe("09:00");
	});

	it("#when a date and a time are set on the picker that shows both #then both change in one write", () => {
		write("both", "2027-01-15 09:00");

		expect(valueWrites().map((entry) => entry.value.absolute)).toEqual([absolute(2027, 1, 15, 9, 0, 20)]);
		expect(shownValue("both")).toBe("2027-01-15 09:00");
	});

	it("#when the text is no date or time #then nothing is written and the refusal says so", () => {
		const failure = refusal(() => write("date", "soon"));

		expect(failure).toMatchObject({ code: "INVALID_DATE_TIME", delivery: "not_sent", retry: "safe" });
		expect(fake.sent).toEqual([]);
	});

	it("#when the text names a time and the picker shows only a date #then nothing is written", () => {
		const failure = refusal(() => write("date", "2027-01-15 09:00"));

		expect(failure).toMatchObject({ code: "INVALID_DATE_TIME", delivery: "not_sent" });
		expect(failure.message).toMatch(/shows no time/);
		expect(fake.sent).toEqual([]);
	});
});

describe("#given a picker made of one field per component, with no value of its own", () => {
	let fields: Record<string, FakeNode>;

	beforeEach(() => {
		fields = {
			month: componentField("Month", "12"),
			day: componentField("Day", "5"),
			year: componentField("Year", "2026"),
			hour: componentField("Hour", "10"),
			minute: componentField("Minute", "30"),
			meridiem: componentField("AM/PM", "AM"),
		};
		show(
			fake.node(
				"AXDateTimeArea",
				{ AXDescription: fake.text("due date") },
				{
					nodes: [fields["month"], fields["day"], fields["year"]].filter((field) => field !== undefined),
				},
			),
			fake.node(
				"AXDateTimeArea",
				{ AXDescription: fake.text("due time") },
				{
					nodes: [fields["hour"], fields["minute"], fields["meridiem"]].filter((field) => field !== undefined),
				},
			),
		);
	});

	const writesTo = (component: string) =>
		valueWrites()
			.filter((entry) => entry.element === fields[component])
			.map((entry) => entry.value.value);

	it("#when the window is read #then the picker's value reads as what its fields spell", () => {
		expect([shownValue("due date"), shownValue("due time")]).toEqual(["2026-12-05", "10:30"]);
	});

	it("#when a date is set #then each field is written its component and confirmed, and the picker reads the date", () => {
		const written = write("due date", "15 January 2027");

		expect([writesTo("month"), writesTo("day"), writesTo("year")]).toEqual([["1"], ["15"], ["2027"]]);
		expect(fake.performed.map((entry) => [entry.element.attributes["AXDescription"]?.value, entry.action])).toEqual([
			["Month", "AXConfirm"],
			["Day", "AXConfirm"],
			["Year", "AXConfirm"],
		]);
		expect(written).toEqual({ beganEdit: false });
		expect(shownValue("due date")).toBe("2027-01-15");
	});

	it("#when a time past noon is set and there is a meridiem field #then the hour goes on the 12-hour clock", () => {
		write("due time", "21:05");

		expect([writesTo("hour"), writesTo("minute"), writesTo("meridiem")]).toEqual([["9"], ["05"], ["PM"]]);
		expect(shownValue("due time")).toBe("21:05");
	});

	it("#when the request names a component the picker has no field for #then nothing is written", () => {
		const failure = refusal(() => write("due date", "2027-01-15 09:00"));

		expect(failure).toMatchObject({ code: "INVALID_DATE_TIME", delivery: "not_sent" });
		expect(fake.sent).toEqual([]);
	});

	it("#when a field takes its write and does not keep it #then the write fails as sent and not read back", () => {
		const day = fields["day"];
		if (day !== undefined) day.drops = true;

		const failure = refusal(() => write("due date", "2027-01-15"));

		expect(failure).toMatchObject({ code: "DATE_TIME_NOT_SET", delivery: "sent", retry: "unsafe" });
		expect(failure.message).toMatch(/day/);
	});
});

describe("#given a picker that takes no date and has no component fields over accessibility", () => {
	it("#when a date is set #then the picker is given the focus and the keys that enter the date are handed back, with no value write", () => {
		show(
			fake.node(
				"AXDateTimeArea",
				{
					AXDescription: fake.text("keys only"),
					AXValue: fake.date(absolute(2026, 12, 5, 10, 30)),
					AXDateTimeComponents: fake.number(224),
				},
				{ settable: ["AXFocused"], takes: "date" },
			),
		);

		const written = write("keys only", "15 January 2027");

		expect(written).toEqual({
			beganEdit: false,
			keys: dateTimeKeyboardText({ year: 2027, month: 1, day: 15 }),
		});
		expect(fake.sent.map((entry) => entry.attribute)).toEqual(["AXFocused"]);
	});

	it("#when only a time is set on a picker that shows a date too #then the keys spell every component it shows", () => {
		show(
			fake.node(
				"AXDateTimeArea",
				{
					AXDescription: fake.text("keys only"),
					AXValue: fake.date(absolute(2026, 12, 5, 10, 30)),
					AXDateTimeComponents: fake.number(236),
				},
				{ settable: ["AXFocused"], takes: "date" },
			),
		);

		expect(write("keys only", "9:00 AM").keys).toBe(
			dateTimeKeyboardText({ year: 2026, month: 12, day: 5, hour: 9, minute: 0 }),
		);
	});

	it("#when it takes no focus either #then the write is refused with nothing sent", () => {
		show(
			fake.node("AXDateTimeArea", {
				AXDescription: fake.text("inert"),
				AXValue: fake.date(absolute(2026, 12, 5)),
				AXDateTimeComponents: fake.number(224),
			}),
		);

		const failure = refusal(() => write("inert", "2027-01-15"));

		expect(failure).toMatchObject({ code: "DATE_TIME_NOT_SETTABLE", delivery: "not_sent" });
		expect(fake.sent).toEqual([]);
	});
});

describe("#given a date field whose value is text it takes writes of (a web page's)", () => {
	it("#when it is set #then the text is written as it was given, as any text field is", () => {
		show(
			fake.node(
				"AXDateField",
				{ AXDescription: fake.text("web date"), AXValue: fake.text("2026-12-05") },
				{ settable: ["AXValue"] },
			),
		);

		write("web date", "2027-01-15");

		expect(valueWrites().map((entry) => [entry.value.type, entry.value.value])).toEqual([["string", "2027-01-15"]]);
	});
});

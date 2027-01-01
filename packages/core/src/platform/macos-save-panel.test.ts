import { afterEach, beforeEach, expect, it } from "bun:test";
import { vi } from "@opencua/test-support";
import { runInInputScope } from "../computer/input-scope.js";

interface Element {
	readonly windowId?: number;
	readonly AXRole: string;
	readonly AXParent?: Element;
	readonly AXWindow?: Element;
	readonly AXIdentifier?: string;
	AXValue?: string;
}

const observed = { AXRole: "AXWindow", windowId: 41 };
const other = { AXRole: "AXWindow", windowId: 42 };
const sheet = { AXRole: "AXSheet", windowId: 51, AXParent: observed };
const events: string[] = [];
let field: Element;

// The app reports the observed window even when its live focused control is in another panel.
const native: Record<string, unknown> = {
	objc_getClass: () => ({}),
	sel_registerName: () => ({}),
	AXIsProcessTrusted: () => true,
	AXUIElementCreateApplication: () => ({ AXFocusedWindow: observed, AXFocusedUIElement: field }),
	AXUIElementSetMessagingTimeout: () => 0,
	AXUIElementCopyAttributeValue: (element: Record<string, unknown>, name: string, out: unknown[]) => {
		if (element[name] === undefined) return -25205;
		out[0] = element[name];
		return 0;
	},
	_AXUIElementGetWindow: (element: Element, out: Uint32Array) => {
		if (element.windowId === undefined) return -25205;
		out[0] = element.windowId;
		return 0;
	},
	AXUIElementSetAttributeValue: (element: Element, name: string, value: string) => {
		events.push(`${name}=${value}`);
		if (name === "AXValue") element.AXValue = value;
		return 0;
	},
};

vi.mock("./macos-ffi/koffi.js", () => ({
	koffi: {
		opaque: () => ({}),
		pointer: () => ({}),
		struct: () => ({}),
		load: () => ({
			func: (signature: string) => {
				const name = /(\w+)\(/.exec(signature)?.[1] ?? signature;
				if (native[name] !== undefined) return native[name];
				return () => {
					throw new Error(`Unexpected native call: ${name}`);
				};
			},
		}),
	},
}));
vi.mock("./macos-ffi/corefoundation.js", () => ({
	cfRelease: () => undefined,
	cfRetain: (element: Element) => element,
	isCFString: (value: unknown) => typeof value === "string",
	fromCFString: (value: string) => value,
	toCFString: (value: string) => value,
	withCFString: <T>(value: string, use: (s: string) => T) => use(value),
}));
vi.mock("./keyboard-fence.js", () => ({
	awaitKeyboardFence: async () => ({ waited: false, events: 0, elapsedMs: 0 }),
	PendingWrites: class {
		note(): void {}
		async settle(): Promise<void> {}
		clear(): void {}
	},
}));

const { MacOSInputController } = await import("./macos-input.js");
const { MacOSHostComputer } = await import("./macos.js");
const { setProcessStartTimeForTesting } = await import("./macos-ffi/process-info.js");
let computer: InstanceType<typeof MacOSHostComputer>;
const bound = (send: () => Promise<void>) =>
	runInInputScope({ target: { pid: process.pid, windowId: observed.windowId } }, send);

beforeEach(() => {
	setProcessStartTimeForTesting(() => "100.1");
	events.length = 0;
	field = { AXRole: "AXTextField", AXIdentifier: "saveAsNameTextField", AXValue: "draft" };
	vi.spyOn(MacOSInputController.prototype, "typeText").mockImplementation(async (text) => {
		events.push(`type:${text}`);
	});
	vi.spyOn(MacOSInputController.prototype, "pressKey").mockImplementation(async (key) => {
		events.push(`key:${key}`);
	});
	computer = new MacOSHostComputer({ delivery: "background", defaultTargetPid: process.pid });
});
afterEach(async () => {
	vi.restoreAllMocks();
	await computer.close();
});

for (const action of ["type", "key"] as const) {
	it.each([
		{ where: "another window", owner: { windowId: other.windowId, AXParent: other } },
		{ where: "an unidentifiable window", owner: { windowId: 0 } },
		{ where: "a sheet attached elsewhere", owner: { AXParent: { ...sheet, AXParent: other } } },
		{ where: "a foreign field under a matching parent", owner: { windowId: other.windowId, AXParent: observed } },
		{ where: "a foreign AXWindow despite a matching AXParent", owner: { AXWindow: other, AXParent: observed } },
		{ where: "a foreign AXParent despite a matching AXWindow", owner: { AXWindow: observed, AXParent: other } },
		{
			where: "a foreign parent window despite matching field and AXWindow IDs",
			owner: { windowId: observed.windowId, AXWindow: observed, AXParent: other },
		},
		{
			where: "a sheet attached elsewhere despite matching field and AXWindow IDs",
			owner: { windowId: observed.windowId, AXWindow: observed, AXParent: { ...sheet, AXParent: other } },
		},
		{ where: "an empty foreign panel", owner: { AXValue: "", windowId: other.windowId } },
	])(`${action} / refuses $where without writing or sending input`, async ({ owner }) => {
		field = { ...field, ...owner };
		const original = field.AXValue;

		const failure = await bound(() => computer[action]("/")).catch((error: unknown) => error);

		expect(events).toEqual([]);
		expect(field.AXValue).toBe(original);
		expect(failure).toMatchObject({ code: "KEY_FOCUS_NOT_OWNED", delivery: "not_sent" });
	});

	it(`${action} / clears the name on an attached Save sheet before sending the slash`, async () => {
		field = { ...field, windowId: sheet.windowId, AXParent: { AXRole: "AXGroup", AXParent: sheet } };

		await bound(() => computer[action]("/"));

		expect(field.AXValue).toBe("");
		expect(events).toEqual(["AXValue=", `${action}:/`]);
	});
}

it("does not treat an explicit zero window id as unbound", async () => {
	const result = runInInputScope({ target: { pid: process.pid, windowId: 0 } }, () => computer.type("/"));

	await expect(result).rejects.toMatchObject({ code: "KEY_FOCUS_NOT_OWNED", delivery: "not_sent" });
	expect(events).toEqual([]);
});

it("preserves unbound slash delivery when no window has been observed", async () => {
	await computer.type("/");

	expect(events).toEqual(["AXValue=", "type:/"]);
});

it.each([sheet.windowId, observed.windowId])("accepts an attached sheet with field window ID %i", async (windowId) => {
	field = { ...field, AXWindow: observed, AXParent: sheet, windowId };

	await bound(() => computer.type("/"));

	expect(events).toEqual(["AXValue=", "type:/"]);
});

it("accepts a directly bound sheet without requiring its document to match the sheet ID", async () => {
	field = { ...field, windowId: sheet.windowId, AXWindow: sheet, AXParent: sheet };

	await runInInputScope({ target: { pid: process.pid, windowId: sheet.windowId } }, () => computer.key("/"));

	expect(events).toEqual(["AXValue=", "key:/"]);
});

it("accepts the bound panel by the field's own id without requiring a parent", async () => {
	field = { ...field, windowId: observed.windowId };

	await bound(() => computer.type("/"));

	expect(events).toEqual(["AXValue=", "type:/"]);
});

it("sends slash without writing to an already empty owned panel", async () => {
	field = { ...field, AXValue: "", AXParent: sheet };

	await bound(() => computer.key("/"));

	expect(events).toEqual(["key:/"]);
});

it("does not require Save ownership for a normal text field", async () => {
	field = { ...field, AXIdentifier: "search" };

	await bound(() => computer.type("/"));

	expect(events).toEqual(["type:/"]);
});

it("leaves a modified slash to normal key routing without touching the name", async () => {
	await bound(() => computer.key("/", { modifiers: ["shift"] }));

	expect(events).toEqual(["key:/"]);
});

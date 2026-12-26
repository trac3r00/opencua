import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { exhaustive, forAll, forAllAsync, gen, withOffThreadForm } from "@opencua/test-support";
import type { Gen } from "@opencua/test-support";
import type { AXElementFrame } from "./accessibility.js";

interface AxNode {
	readonly kind: "ax";
	readonly name: string;
	readonly role: string;
	subrole?: string;
	frame?: AXElementFrame;
	settableReply?: { code: number; byte: number } | "throw";
	children: AxNode[];
	windowId: number | undefined;
	windows: AxNode[] | undefined;
	visibleRows: AxNode[] | undefined;
	readonly actions: readonly string[];
}
interface StrRef {
	readonly kind: "str";
	readonly value: string;
}
interface ArrRef {
	readonly kind: "arr";
	readonly items: readonly Ref[];
}
interface NullRef {
	readonly kind: "null";
}
interface PairRef {
	readonly kind: "pair";
	/** 1 for a point, 2 for a size, as AXValueGetType names them. */
	readonly type: 1 | 2;
	readonly pair: readonly [number, number];
}
type Ref = AxNode | StrRef | ArrRef | NullRef | PairRef;

interface FakeState {
	app: AxNode;
	retains: Map<Ref, number>;
	releases: Map<Ref, number>;
	op: string;
	target: AxNode | null;
	timeouts: number;
	/** Off-thread calls sent and not answered yet, and the most there were at once. */
	inFlight: number;
	mostInFlight: number;
	/** Calls that ran on an element nothing held any more. */
	ranOnReleased: number;
	valueQueries: string[];
	offThreadValueQueries: number;
	actionQueries: number;
}

const NULL_REF: NullRef = { kind: "null" };
const AX_CANNOT_COMPLETE = -25204;
const AX_NO_VALUE = -25212;
const FACT_ORDER = [
	"AXRole",
	"AXTitle",
	"AXDescription",
	"AXValue",
	"AXPosition",
	"AXSize",
	"AXChildren",
	"AXSubrole",
	"AXModal",
] as const;

function makeNode(
	all: AxNode[],
	role: string,
	children: AxNode[] = [],
	windowId: number | undefined = undefined,
): AxNode {
	const node: AxNode = {
		kind: "ax",
		name: `n${all.length}`,
		role,
		children,
		windowId,
		windows: undefined,
		visibleRows: undefined,
		actions: ["AXPress"],
	};
	all.push(node);
	return node;
}

const fake: FakeState = {
	app: makeNode([], "AXApplication"),
	retains: new Map(),
	releases: new Map(),
	op: "",
	target: null,
	timeouts: 0,
	inFlight: 0,
	mostInFlight: 0,
	ranOnReleased: 0,
	valueQueries: [],
	offThreadValueQueries: 0,
	actionQueries: 0,
};

function bump(map: Map<Ref, number>, ref: Ref | null): void {
	if (ref !== null && typeof ref === "object" && ref.kind === "ax") {
		map.set(ref, (map.get(ref) ?? 0) + 1);
	}
}

function typeIdOf(ref: Ref): number {
	if (ref.kind === "ax") return 4;
	if (ref.kind === "str") return 1;
	if (ref.kind === "arr") return 6;
	if (ref.kind === "pair") return 5;
	return 7;
}

function attributeOf(element: AxNode, name: string): Ref | null {
	switch (name) {
		case "AXRole":
			return { kind: "str", value: element.role };
		case "AXSubrole":
			return element.subrole === undefined ? null : { kind: "str", value: element.subrole };
		case "AXTitle":
			return { kind: "str", value: element.name };
		case "AXChildren":
			return { kind: "arr", items: element.children };
		case "AXPosition":
			return element.frame === undefined
				? null
				: { kind: "pair", type: 1, pair: [element.frame.x, element.frame.y] };
		case "AXSize":
			return element.frame === undefined
				? null
				: { kind: "pair", type: 2, pair: [element.frame.width, element.frame.height] };
		case "AXWindows":
			return element.windows === undefined ? null : { kind: "arr", items: element.windows };
		case "AXVisibleRows":
		case "AXVisibleChildren":
			return element.visibleRows === undefined ? null : { kind: "arr", items: element.visibleRows };
		default:
			return null;
	}
}

const cfFunctions: Record<string, (...args: never[]) => unknown> = {
	CFGetTypeID: (ref: Ref) => typeIdOf(ref),
	CFRetain: (ref: Ref) => {
		bump(fake.retains, ref);
		return ref;
	},
	CFRelease: (ref: Ref | null) => {
		bump(fake.releases, ref);
	},
	CFStringCreateWithCString: (_allocator: null, value: string): StrRef => ({ kind: "str", value }),
	CFStringGetLength: (ref: StrRef) => ref.value.length,
	CFStringGetMaximumSizeForEncoding: (length: number) => length * 4 + 1,
	CFStringGetCString: (ref: StrRef, buffer: Buffer) => {
		buffer.write(ref.value, "utf8");
		return true;
	},
	CFArrayCreate: (_allocator: null, values: readonly Ref[] | null): ArrRef => ({
		kind: "arr",
		items: Array.isArray(values) ? values : [],
	}),
	CFArrayGetCount: (ref: ArrRef) => ref.items.length,
	CFArrayGetValueAtIndex: (ref: ArrRef, index: number) => ref.items[index] ?? null,
	CFStringGetTypeID: () => 1,
	CFNumberGetTypeID: () => 2,
	CFNumberGetValue: () => false,
	CFBooleanGetTypeID: () => 3,
	CFBooleanGetValue: () => false,
	CFArrayGetTypeID: () => 6,
	CFNullGetTypeID: () => 7,
};

const axFunctions: Record<string, (...args: never[]) => unknown> = {
	AXIsProcessTrusted: () => true,
	AXUIElementCreateApplication: () => {
		bump(fake.retains, fake.app);
		return fake.app;
	},
	AXUIElementCreateSystemWide: () => null,
	AXUIElementCopyElementAtPosition: () => -25205,
	AXUIElementGetPid: () => -25205,
	AXUIElementGetTypeID: () => 4,
	AXValueGetTypeID: () => 5,
	AXValueGetType: (ref: Ref) => (ref.kind === "pair" ? ref.type : 0),
	AXValueGetValue: (ref: Ref, _type: number, out: Buffer) => {
		if (ref.kind !== "pair") return false;
		out.writeDoubleLE(ref.pair[0], 0);
		out.writeDoubleLE(ref.pair[1], 8);
		return true;
	},
	AXUIElementPerformAction: () => 0,
	AXUIElementSetAttributeValue: () => 0,
	AXUIElementIsAttributeSettable: (element: AxNode, attribute: StrRef, out: Uint8Array) => {
		fake.valueQueries.push(element.name);
		const reply = element.settableReply;
		if (attribute.value !== "AXValue" || reply === undefined) return -25205;
		if (reply === "throw") throw new Error("AX query failed");
		out[0] = reply.byte;
		return reply.code;
	},
	AXUIElementSetMessagingTimeout: () => 0,
	AXUIElementCopyAttributeValue: (element: AxNode, attribute: StrRef, out: Array<Ref | null>) => {
		const name = attribute.value;
		if (
			(fake.op === "scope" && name === "AXWindows") ||
			(fake.op === "single" && element === fake.target) ||
			(fake.op === "visible" && name === "AXVisibleRows")
		) {
			fake.timeouts += 1;
			return AX_CANNOT_COMPLETE;
		}
		const value = attributeOf(element, name);
		if (value === null) return AX_NO_VALUE;
		out[0] = value;
		return 0;
	},
	AXUIElementCopyMultipleAttributeValues: (
		element: AxNode,
		_attributes: ArrRef,
		_options: number,
		out: Array<Ref | null>,
	) => {
		if (element === fake.target) {
			if (fake.op === "batch") {
				fake.timeouts += 1;
				return AX_CANNOT_COMPLETE;
			}
			if (fake.op === "single" || fake.op === "unbatched") return -25205;
		}
		out[0] = { kind: "arr", items: FACT_ORDER.map((name) => attributeOf(element, name) ?? NULL_REF) };
		return 0;
	},
	AXUIElementCopyActionNames: (element: AxNode, out: Array<Ref | null>) => {
		fake.actionQueries += 1;
		if (fake.op === "actions" && element === fake.target) {
			fake.timeouts += 1;
			return AX_CANNOT_COMPLETE;
		}
		out[0] = { kind: "arr", items: element.actions.map((value): StrRef => ({ kind: "str", value })) };
		return 0;
	},
	_AXUIElementGetWindow: (element: AxNode, out: Uint32Array) => {
		if (element.windowId === undefined) return -25205;
		out[0] = element.windowId;
		return 0;
	},
};

function lookup(path: string, name: string | number): (...args: never[]) => unknown {
	const source = String(name);
	const key = source.match(/([A-Za-z_][A-Za-z0-9_]*)\s*\(/)?.[1] ?? source;
	const table = path.includes("ApplicationServices")
		? axFunctions
		: path.includes("CoreFoundation")
			? cfFunctions
			: {};
	const native = table[key] ?? (() => 0);
	const offThread = withOffThreadForm((...args: never[]) => {
		if (key === "AXUIElementIsAttributeSettable") fake.offThreadValueQueries += 1;
		const [element] = args as readonly unknown[] as readonly (Ref | undefined)[];
		if (element?.kind === "ax" && (fake.retains.get(element) ?? 0) <= (fake.releases.get(element) ?? 0)) {
			fake.ranOnReleased += 1;
		}
		return native(...args);
	});
	const send = offThread.async;
	return Object.assign(native, {
		async(...args: unknown[]): void {
			const done = args.pop();
			if (typeof done !== "function") throw new Error("no callback");
			fake.inFlight += 1;
			fake.mostInFlight = Math.max(fake.mostInFlight, fake.inFlight);
			send(...args, (failure: unknown, result: unknown) => {
				fake.inFlight -= 1;
				done(failure, result);
			});
		},
	});
}

const koffiModule = {
	load: (path: string) => ({
		func: (name: string | number) => lookup(path, name),
		symbol: () => ({}),
	}),
	opaque: () => ({ type: "opaque" }),
	pointer: (name: unknown) => ({ type: "pointer", name }),
	out: (inner: unknown) => ({ type: "out", inner }),
	decode: () => NULL_REF,
};

mock.module("koffi", () => ({ default: koffiModule, ...koffiModule }));

const ax = await import("./accessibility.js");

const PID = process.pid;
const BUDGET = 600_000;
const ROLES = ["AXButton", "AXStaticText", "AXTextField", "AXGroup", "AXOutline", "AXApplication", "AXCheckBox"];
const OPS = ["batch", "single", "scope", "actions", "visible"] as const;

interface World {
	readonly app: AxNode;
	readonly all: AxNode[];
	readonly target: AxNode;
}

const worldGen: Gen<World> = (random, size) => {
	const all: AxNode[] = [];
	const fan = Math.min(3, 1 + Math.floor(size / 8));
	const subtree = (depth: number): AxNode => {
		const kids =
			depth > 0 && random.bool(0.5) ? Array.from({ length: random.int(0, fan) }, () => subtree(depth - 1)) : [];
		const node = makeNode(all, random.pick(ROLES), kids);
		if (node.role === "AXOutline" && kids.length > 0) node.visibleRows = kids.slice(0, random.int(0, kids.length));
		return node;
	};
	const target = makeNode(all, "AXButton");
	const rows = [makeNode(all, "AXRow"), makeNode(all, "AXRow")];
	const outline = makeNode(all, "AXOutline", rows);
	outline.visibleRows = rows.slice(0, 1);
	const extras = Array.from({ length: random.int(0, 2) }, () => subtree(2));
	const first = makeNode(all, "AXWindow", [target, outline, ...extras], 41);
	const others = Array.from({ length: random.int(0, 2) }, (_, index) =>
		makeNode(all, "AXWindow", [subtree(2)], 42 + index),
	);
	const appChildren = [first, ...others];
	if (random.bool(0.3)) appChildren.push(makeNode(all, "AXApplication", [subtree(1)]));
	if (random.bool(0.3)) appChildren.push(makeNode(all, "AXMenuBar", [makeNode(all, "AXMenuBarItem")]));
	const app = makeNode(all, "AXApplication", appChildren);
	app.windows = random.bool(0.3) ? [...others, first, makeNode(all, "AXWindow", [], 60)] : [first, ...others];
	return { app, all, target };
};

function install(world: World): void {
	ax.releaseAccessibilitySnapshot(PID);
	fake.retains = new Map();
	fake.releases = new Map();
	fake.app = world.app;
	fake.op = "";
	fake.target = null;
	fake.timeouts = 0;
	fake.inFlight = 0;
	fake.mostInFlight = 0;
	fake.ranOnReleased = 0;
	fake.valueQueries = [];
	fake.offThreadValueQueries = 0;
	fake.actionQueries = 0;
}

function assertBalanced(world: World): void {
	for (const node of world.all) {
		const retained = fake.retains.get(node) ?? 0;
		const released = fake.releases.get(node) ?? 0;
		if (retained !== released) {
			throw new Error(`${node.name} ${node.role} retained ${retained} released ${released}`);
		}
	}
}

function byName(world: World): Map<string, AxNode> {
	return new Map(world.all.map((node) => [node.name, node]));
}

const special = [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -5, 0, 0.5, 1, 3, 1e308];
const wildFrame: Gen<AXElementFrame> = gen.record({
	x: gen.pick(special),
	y: gen.pick(special),
	width: gen.pick(special),
	height: gen.pick(special),
});
const finiteFrame: Gen<AXElementFrame> = gen.record({
	x: gen.pick([-3, 0, 10, 11.999, 12, 12.001, 14, 100]),
	y: gen.pick([-20, 0, 5, 40]),
	width: gen.pick([-2, 0, 2, 10]),
	height: gen.pick([-1, 0, 1, 18]),
});
const maybe = (frame: Gen<AXElementFrame>): Gen<AXElementFrame | undefined> =>
	gen.oneOf<AXElementFrame | undefined>(gen.constant(undefined), frame);

describe("AXValue writability evidence", () => {
	for (const [mode, walk] of [
		["sync", ax.extractAccessibilityTree],
		["async", ax.readAccessibilityTree],
	] as const) {
		it(`${mode} walks text fields without a writability call by default`, async () => {
			const all: AxNode[] = [];
			const field = makeNode(all, "AXTextField");
			field.settableReply = { code: 0, byte: 1 };
			const app = makeNode(all, "AXApplication", [field]);
			install({ app, all, target: field });

			const tree = await walk(PID);
			ax.releaseAccessibilitySnapshot(PID);

			expect(tree.elements[1]?.role).toBe("AXTextField");
			expect(tree.elements[1]).not.toHaveProperty("valueSettable");
			expect(fake.valueQueries).toEqual([]);
		});

		it(`${mode} keeps only explicit answers, including after falling back to individual attributes`, async () => {
			const all: AxNode[] = [];
			const writable = makeNode(all, "AXTextField");
			writable.settableReply = { code: 0, byte: 1 };
			const readOnly = makeNode(all, "AXTextArea");
			readOnly.settableReply = { code: 0, byte: 0 };
			const unsupported = makeNode(all, "AXComboBox");
			unsupported.settableReply = { code: -25205, byte: 1 };
			const failed = makeNode(all, "AXTextField");
			failed.settableReply = "throw";
			const search = makeNode(all, "AXSearchField");
			search.settableReply = { code: 0, byte: 1 };
			const timeout = makeNode(all, "AXTextField");
			timeout.settableReply = { code: AX_CANNOT_COMPLETE, byte: 0 };
			const password = makeNode(all, "AXTextField");
			password.subrole = "AXSecureTextField";
			const fields = [writable, readOnly, unsupported, failed, search, timeout];
			const window = makeNode(all, "AXWindow", [...fields, password, makeNode(all, "AXStaticText")], 41);
			const app = makeNode(all, "AXApplication", [window]);
			app.windows = [window];
			const world = { app, all, target: search };
			install(world);
			fake.op = "unbatched";
			fake.target = search;

			const tree = await walk(PID, { windowId: 41, readBudgetMs: BUDGET, probeValueSettable: true });
			ax.releaseAccessibilitySnapshot(PID);

			expect(tree.truncated).toBe(false);
			const labels = [window, ...window.children].map((node) => node.name);
			expect(tree.elements.map((element) => element.label)).toEqual(labels);
			const evidence = tree.elements.filter((element) => "valueSettable" in element);
			expect(evidence.map((element) => [element.label, element.valueSettable])).toEqual([
				[writable.name, true],
				[readOnly.name, false],
				[search.name, true],
			]);
			expect(tree.elements.find((e) => e.label === password.name)?.secure).toBe(true);
			expect(fake.valueQueries).toEqual(fields.map((field) => field.name));
			expect(fake.offThreadValueQueries).toBe(mode === "async" ? fields.length : 0);
			expect(fake.ranOnReleased).toBe(0);
			assertBalanced(world);
		});
	}

	it("reads the field of a box that itself lies outside the window, without asking for actions", async () => {
		const all: AxNode[] = [];
		const field = makeNode(all, "AXTextField");
		field.frame = { x: 0, y: 50, width: 100, height: 10 };
		const wrapper = makeNode(all, "AXGroup", [field]);
		wrapper.frame = { x: 0, y: -200, width: 100, height: 20 };
		const window = makeNode(all, "AXWindow", [wrapper], 41);
		window.frame = { x: 0, y: 0, width: 100, height: 100 };
		const app = makeNode(all, "AXApplication", [window]);
		app.windows = [window];
		const world = { app, all, target: window };
		install(world);

		const tree = ax.extractAccessibilityTree(PID, { windowId: 41, signatureOnly: true, withoutActions: true });

		expect(tree.elements.map(({ label }) => label)).toEqual([window.name, wrapper.name, field.name]);
		expect(tree.elements[2]?.frame).toEqual({ x: 0, y: 50, width: 100, height: 10 });
		expect(tree.elements.flatMap(({ actions }) => actions)).toEqual([]);
		const offThread = await ax.readAccessibilityTree(PID, {
			windowId: 41,
			signatureOnly: true,
			withoutActions: true,
		});
		expect(offThread.elements).toEqual(tree.elements);
		expect(fake.actionQueries).toBe(0);
		assertBalanced(world);
	});

	it("does not spend AX calls on writability during a settle poll", () => {
		const all: AxNode[] = [];
		const field = makeNode(all, "AXTextField");
		const app = makeNode(all, "AXApplication", [field]);
		install({ app, all, target: field });

		const poll = ax.extractAccessibilityTree(PID, { signatureOnly: true, probeValueSettable: true });

		expect(poll.elements.map((element) => element.label)).toContain(field.name);
		expect(fake.valueQueries).toEqual([]);
	});
});

describe("accessibility properties", () => {
	const hostTimeout = process.env["OPENCUA_AX_TIMEOUT_SECONDS"];
	beforeEach(() => {
		Reflect.deleteProperty(process.env, "OPENCUA_AX_TIMEOUT_SECONDS");
	});
	afterEach(() => {
		if (hostTimeout !== undefined) process.env["OPENCUA_AX_TIMEOUT_SECONDS"] = hostTimeout;
	});

	it.each([
		{ walk: ax.readAccessibilityTree, delay: 10_000, attempts: 1 },
		{ walk: ax.extractAccessibilityTree, delay: 10_000, attempts: 1 },
		{ walk: ax.readAccessibilityTree, delay: 1_510, attempts: 2 },
		{ walk: ax.extractAccessibilityTree, delay: 1_510, attempts: 2 },
	])(
		"stops after a failed recovery that consumed the read budget and releases outstanding references",
		async ({ walk, delay, attempts }) => {
			const all: AxNode[] = [];
			const button = makeNode(all, "AXButton");
			const window = makeNode(all, "AXWindow", [button, makeNode(all, "AXButton")], 41);
			const app = makeNode(all, "AXApplication", [window]);
			app.windows = [window];
			const world = { app, all, target: button };
			install(world);
			fake.op = "batch";
			fake.target = button;
			const clock = Date.now;
			const start = clock();
			try {
				Date.now = () => start + fake.timeouts * delay;
				const tree = await walk(PID, { windowId: 41, readBudgetMs: 1500 });
				expect(fake.timeouts).toBe(attempts);
				expect(tree.timedOut).toBe(true);
				expect(tree.elements.map((entry) => entry.role)).toEqual(["AXWindow", "AXUnknown"]);
				expect(fake.inFlight).toBe(0);
			} finally {
				Date.now = clock;
				fake.op = "";
				ax.releaseAccessibilitySnapshot(PID);
			}
			assertBalanced(world);
		},
	);

	it("#given a fake AX tree and one read that keeps timing out #when extractAccessibilityTree walks it #then a slow scope aborts after one call, a slow control costs two, and every retain is balanced (fix 7568b07)", () => {
		const run = forAll(
			gen.tuple(
				worldGen,
				gen.pick(OPS),
				gen.int(2, 5),
				gen.int(4, 200),
				gen.bool(),
				gen.bool(),
				gen.bool(),
				gen.bool(),
			),
			([world, op, maxDepth, maxElements, useWindow, visible, includeMenuBar, targetHasChild]) => {
				if (targetHasChild) world.target.children = [makeNode(world.all, "AXStaticText")];
				install(world);
				fake.op = op;
				fake.target = world.target;
				const windowId = op === "scope" || useWindow ? 41 : undefined;
				let message = "";
				try {
					ax.extractAccessibilityTree(PID, {
						maxDepth,
						maxElements,
						includeMenuBar,
						windowId,
						visibleOnly: op === "visible" || visible,
						readBudgetMs: BUDGET,
					});
				} catch (error) {
					message = error instanceof Error ? error.message : String(error);
				}
				fake.op = "";
				if (op === "scope") {
					expect(message).toMatch(/messaging timeout/);
					expect(fake.timeouts).toBe(1);
				} else {
					expect(message).toBe("");
					expect(fake.timeouts).toBeGreaterThanOrEqual(2);
					expect(fake.timeouts % 2).toBe(0);
				}
				ax.releaseAccessibilitySnapshot(PID);
				assertBalanced(world);
			},
		);
		expect(run.cases).toBe(200);
	});

	it("#given a fake AX tree, walk limits and one read that keeps timing out #when readAccessibilityTree reads it #then it answers what extractAccessibilityTree answers, runs no call on an element it let go of, leaves no call out and balances every retain", async () => {
		const run = await forAllAsync(
			gen.tuple(
				worldGen,
				gen.pick(["", ...OPS] as const),
				gen.int(0, 5),
				gen.int(1, 200),
				gen.bool(),
				gen.bool(),
				gen.bool(),
				gen.bool(),
			),
			async ([world, op, maxDepth, maxElements, useWindow, visible, includeMenuBar, targetHasChild]) => {
				if (targetHasChild) world.target.children = [makeNode(world.all, "AXStaticText")];
				const options = {
					maxDepth,
					maxElements,
					includeMenuBar,
					windowId: op === "scope" || useWindow ? 41 : undefined,
					visibleOnly: op === "visible" || visible,
					readBudgetMs: BUDGET,
				};
				const outcome = async (read: () => unknown): Promise<unknown> => {
					install(world);
					fake.op = op;
					fake.target = world.target;
					try {
						return { tree: await read() };
					} catch (error) {
						return { failed: error instanceof Error ? error.message : String(error) };
					} finally {
						fake.op = "";
						ax.releaseAccessibilitySnapshot(PID);
					}
				};
				const walked = await outcome(() => ax.extractAccessibilityTree(PID, options));
				const read = await outcome(() => ax.readAccessibilityTree(PID, options));

				expect(read).toEqual(walked);
				expect(fake.inFlight).toBe(0);
				expect(fake.ranOnReleased).toBe(0);
				assertBalanced(world);
			},
		);
		expect(run.cases).toBe(200);
	});

	it("#given a window with two controls #when readAccessibilityTree reads it #then an element's facts and action names are out together and the next element is asked before the walk reaches it", async () => {
		const all: AxNode[] = [];
		const controls = [makeNode(all, "AXButton"), makeNode(all, "AXButton")];
		const window = makeNode(all, "AXWindow", controls, 41);
		const app = makeNode(all, "AXApplication", [window]);
		app.windows = [window];
		const world: World = { app, all, target: window };
		install(world);

		const tree = await ax.readAccessibilityTree(PID, { windowId: 41, readBudgetMs: BUDGET });

		expect(tree.elements.map((element) => element.label)).toEqual([window, ...controls].map((node) => node.name));
		// Two calls per element, and both controls asked while the walk waits for the first.
		expect(fake.mostInFlight).toBe(4);
		ax.releaseAccessibilitySnapshot(PID);
		assertBalanced(world);
	});

	it("#given random extract, refetch and relocate sequences #when the snapshot is finally released #then every AX reference is balanced (fix 40f9b90)", () => {
		const opGen = gen.record({
			kind: gen.pick(["extract", "refetch", "relocate"] as const),
			index: gen.int(-1, 15),
			signatureOnly: gen.bool(),
			scoped: gen.bool(),
		});
		const run = forAll(gen.tuple(worldGen, gen.array(opGen, { min: 1, max: 6 })), ([world, ops]) => {
			install(world);
			for (const op of ops) {
				try {
					if (op.kind === "extract") {
						ax.extractAccessibilityTree(PID, {
							windowId: op.scoped ? 41 : undefined,
							signatureOnly: op.signatureOnly,
							maxDepth: 4,
							maxElements: 60,
							readBudgetMs: BUDGET,
						});
					} else if (op.kind === "refetch") {
						ax.releaseAXElement(ax.refetchElement(PID, op.index));
					} else {
						ax.relocatedElementFrame(PID, op.index);
					}
				} catch {}
			}
			ax.releaseAccessibilitySnapshot(PID);
			assertBalanced(world);
		});
		expect(run.cases).toBe(200);
	});

	it("#given a snapshot and later hierarchy mutations #when refetchElement resolves each id #then it returns the element observed with that id and rejects unobserved ids (fix 5a056e5)", () => {
		const mutationGen = gen.tuple(
			gen.pick(["insert", "remove", "reverse"] as const),
			gen.int(0, 1000),
			gen.int(0, 1000),
		);
		const run = forAll(
			gen.tuple(worldGen, gen.int(1, 5), gen.int(1, 80), gen.array(mutationGen, { min: 1, max: 4 }), gen.int(0, 5)),
			([world, maxDepth, maxElements, mutations, beyond]) => {
				install(world);
				const result = ax.extractAccessibilityTree(PID, { maxDepth, maxElements, readBudgetMs: BUDGET });
				const names = byName(world);
				for (const [kind, a, b] of mutations) {
					const parent = world.all[a % world.all.length];
					if (parent === undefined) continue;
					if (kind === "insert") {
						const inserted: AxNode = {
							kind: "ax",
							name: `x${world.all.length}`,
							role: "AXButton",
							children: [],
							windowId: undefined,
							windows: undefined,
							visibleRows: undefined,
							actions: ["AXPress"],
						};
						world.all.push(inserted);
						parent.children.splice(b % (parent.children.length + 1), 0, inserted);
					} else if (kind === "remove") {
						if (parent.children.length > 0) parent.children.splice(b % parent.children.length, 1);
					} else {
						parent.children.reverse();
					}
				}
				for (const element of result.elements) {
					const ref = ax.refetchElement(PID, element.id);
					expect(Object.is(ref, names.get(element.label ?? ""))).toBe(true);
					ax.releaseAXElement(ref);
				}
				expect(() => ax.refetchElement(PID, result.elements.length + beyond)).toThrow();
				ax.releaseAccessibilitySnapshot(PID);
				assertBalanced(world);
			},
		);
		expect(run.cases).toBe(200);
	});

	it.failing(
		"#given caret frames with non-finite or degenerate values #when caretFrameFrom combines them #then the result is undefined or finite with width at least 1 and positive height (invariant inv-586)",
		() => {
			const run = forAll(gen.tuple(maybe(wildFrame), maybe(wildFrame)), ([atCaret, before]) => {
				const result = ax.caretFrameFrom(atCaret, before);
				if (result === undefined) return;
				expect(Number.isFinite(result.x)).toBe(true);
				expect(Number.isFinite(result.y)).toBe(true);
				expect(Number.isFinite(result.width)).toBe(true);
				expect(Number.isFinite(result.height)).toBe(true);
				expect(result.width).toBeGreaterThanOrEqual(1);
				expect(result.height).toBeGreaterThan(0);
			});
			expect(run.cases).toBe(200);
		},
	);

	it("#given random AX trees and walk budgets #when an id is refetched without a snapshot #then the rewalk resolves the same element the walk numbered (invariant inv-609)", () => {
		const run = forAll(gen.tuple(worldGen, gen.int(0, 6), gen.int(1, 200)), ([world, maxDepth, maxElements]) => {
			install(world);
			const result = ax.extractAccessibilityTree(PID, { maxDepth, maxElements, readBudgetMs: BUDGET });
			ax.releaseAccessibilitySnapshot(PID);
			const names = byName(world);
			for (const element of result.elements) {
				const ref = ax.refetchElement(PID, element.id, maxDepth, maxElements);
				expect(Object.is(ref, names.get(element.label ?? ""))).toBe(true);
				ax.releaseAXElement(ref);
			}
		});
		expect(run.cases).toBe(200);
	});

	it("#given finite caret frames around the same-line threshold #when caretFrameFrom picks a branch #then same-line takes y and height from before with width 1 and otherwise keeps atCaret (invariant inv-588)", () => {
		const run = forAll(gen.tuple(maybe(finiteFrame), maybe(finiteFrame)), ([atCaret, before]) => {
			const result = ax.caretFrameFrom(atCaret, before);
			if (
				atCaret !== undefined &&
				before !== undefined &&
				Math.abs(atCaret.x - (before.x + before.width)) < 2 &&
				before.height > 0
			) {
				expect(result?.y).toBe(before.y);
				expect(result?.height).toBe(before.height);
				expect(result?.width).toBe(1);
			} else if (atCaret !== undefined && atCaret.height > 0) {
				expect(result?.x).toBe(atCaret.x);
				expect(result?.y).toBe(atCaret.y);
				expect(result?.height).toBe(atCaret.height);
			}
		});
		expect(run.cases).toBe(200);
	});

	it.failing(
		"#given walks with finite, infinite and NaN depth and element bounds #when their walk keys are compared #then different traversals never share a key (invariant inv-589)",
		() => {
			const all: AxNode[] = [];
			const leaf = makeNode(all, "AXButton");
			const window = makeNode(all, "AXWindow", [leaf, makeNode(all, "AXGroup", [makeNode(all, "AXButton")])], 41);
			const app = makeNode(all, "AXApplication", [window]);
			app.windows = [window];
			install({ app, all, target: leaf });
			const bounds = [2, Number.POSITIVE_INFINITY, Number.NaN];
			const configs = bounds.flatMap((depth) => bounds.map((elements) => [depth, elements] as const));
			const keys = configs.map(
				([maxDepth, maxElements]) =>
					ax.extractAccessibilityTree(PID, { maxDepth, maxElements, readBudgetMs: BUDGET }).walkKey,
			);
			const indices = configs.map((_, index) => index);
			const run = exhaustive<[number, number]>([indices, indices], (i, j) => {
				if (i === j) return;
				expect(keys[i]).not.toBe(keys[j]);
			});
			expect(run.cases).toBe(81);
		},
	);
});

import { afterAll, expect, it, mock } from "bun:test";
import { forAll, gen } from "@opencua/test-support";

type Ref =
	| { readonly kind: "el"; readonly name: string }
	| { readonly kind: "str"; readonly s: string }
	| { readonly kind: "arr"; readonly items: readonly Ref[] }
	| { readonly kind: "axv"; readonly type: number; readonly a: number; readonly b: number }
	| { readonly kind: "other" };

const attrs = new Map<Ref, Map<string, Ref>>();
const apps = new Map<number, Ref>();
const alive = new Set<number>();
const world = { multiOK: true };
const typeIds: Record<Ref["kind"], number> = { el: 4, str: 1, arr: 6, axv: 5, other: 9 };
const str = (s: string): Ref => ({ kind: "str", s });

const natives: Record<string, unknown> = {
	AXIsProcessTrusted: () => true,
	AXUIElementGetTypeID: () => 4,
	AXValueGetTypeID: () => 5,
	AXValueGetType: (v: Ref) => (v.kind === "axv" ? v.type : -1),
	AXValueGetValue: (v: Ref, _t: number, b: Buffer) => {
		if (v.kind !== "axv") return false;
		b.writeDoubleLE(v.a, 0);
		b.writeDoubleLE(v.b, 8);
		return true;
	},
	AXUIElementCreateApplication: (pid: number) => apps.get(pid) ?? null,
	AXUIElementCreateSystemWide: () => null,
	AXUIElementCopyElementAtPosition: () => -25205,
	AXUIElementGetPid: () => -25205,
	AXUIElementPerformAction: () => 0,
	AXUIElementSetAttributeValue: () => 0,
	AXUIElementCopyAttributeValue: (el: Ref, a: Ref, out: Array<Ref | null>) => {
		const v = a.kind === "str" ? attrs.get(el)?.get(a.s) : undefined;
		if (v === undefined) return -25205;
		out[0] = v;
		return 0;
	},
	AXUIElementCopyActionNames: (_e: Ref, out: Array<Ref | null>) => {
		out[0] = { kind: "arr", items: [] };
		return 0;
	},
	AXUIElementCopyMultipleAttributeValues: (el: Ref, list: Ref, _o: number, out: Array<Ref | null>) => {
		if (!world.multiOK || list.kind !== "arr") return -25205;
		out[0] = {
			kind: "arr",
			items: list.items.map(
				(a): Ref =>
					(a.kind === "str" ? attrs.get(el)?.get(a.s) : undefined) ?? { kind: "axv", type: 5, a: 0, b: 0 },
			),
		};
		return 0;
	},
};

mock.module("./window-list.js", () => ({ listWindows: () => [] }));
mock.module("./corefoundation.js", () => ({
	cfArrayLength: (v: Ref) => (v.kind === "arr" ? v.items.length : 0),
	cfArrayValueAt: (v: Ref, i: number) => (v.kind === "arr" ? (v.items[i] ?? null) : null),
	cfBooleanTrue: (): Ref => ({ kind: "other" }),
	cfGetTypeId: (v: Ref) => typeIds[v.kind],
	cfRelease: () => undefined,
	cfRetain: (v: Ref) => v,
	fromCFBoolean: () => false,
	fromCFDate: () => 0,
	fromCFNumber: () => 0,
	fromCFString: (v: Ref) => (v.kind === "str" ? v.s : ""),
	isCFArray: (v: Ref) => v.kind === "arr",
	isCFBoolean: () => false,
	isCFDate: () => false,
	isCFNull: () => false,
	isCFNumber: () => false,
	isCFString: (v: Ref) => v.kind === "str",
	toCFDate: (): Ref => ({ kind: "other" }),
	toCFNumber: (): Ref => ({ kind: "other" }),
	toCFString: str,
	withCFArray: <T>(items: readonly Ref[], fn: (a: Ref) => T): T => fn({ kind: "arr", items }),
	withCFString: <T>(s: string, fn: (a: Ref) => T): T => fn(str(s)),
}));

mock.module("./koffi.js", () => ({
	koffi: {
		load: () => ({
			func: (name: string) => {
				const m = /([A-Za-z_][A-Za-z0-9_]*)\(/.exec(name);
				const key = m?.[1] ?? name;
				const f = natives[key];
				if (f === undefined) throw new Error(`no ${key}`);
				return f;
			},
			symbol: () => null,
		}),
		pointer: () => ({}),
		opaque: () => ({}),
		decode: () => null,
	},
}));

mock.module("./ax-activation.js", () => ({
	DEFAULT_WALK_BUDGET: 50,
	DEFAULT_WALK_DEPTH: 5,
	looksFlat: () => false,
	createAxActivation: () => ({
		walkLimits: () => ({ maxElements: 50, maxDepth: 5 }),
		beforeWalk: () => undefined,
		afterWalk: () => undefined,
		forgetExcept: () => undefined,
		restore: () => [],
	}),
}));

mock.module("./ax-timeout.js", () => ({
	AX_ERROR_CANNOT_COMPLETE: -25204,
	DEFAULT_AX_MESSAGING_TIMEOUT_SECONDS: 0,
	isAxMessagingTimeout: () => false,
	resolveAxMessagingTimeoutSeconds: () => 0,
}));

mock.module("./process-info.js", () => ({
	processStartTime: () => undefined,
	parentProcessId: () => undefined,
	listProcessIds: () => [],
	parseProcessArguments: () => undefined,
	processArguments: () => undefined,
	processExecutablePath: () => undefined,
	responsibleProcess: () => undefined,
}));
mock.module("../../computer/cursor-scope.js", () => ({ currentCursorIdentity: () => undefined }));
mock.module("../cursor-lanes.js", () => ({ hasCursorLanes: () => false }));

const realKill = process.kill;
process.kill = ((pid: number) => {
	if (alive.has(pid)) return true;
	throw new Error("ESRCH");
}) as typeof process.kill;
afterAll(() => {
	process.kill = realKill;
});

const ax = await import("./accessibility.js");

function el(name: string, a: Record<string, Ref>): Ref {
	const r: Ref = { kind: "el", name };
	attrs.set(r, new Map(Object.entries(a)));
	return r;
}

function setupApp(pid: number, child: Record<string, Ref>): void {
	const win = el(`w${pid}`, child);
	apps.set(pid, el(`a${pid}`, { AXRole: str("AXApplication"), AXChildren: { kind: "arr", items: [win] } }));
	alive.add(pid);
}

type Op =
	| { readonly op: "install"; readonly pid: number }
	| { readonly op: "release"; readonly pid: number }
	| { readonly op: "sweep"; readonly running: number[] };

const PIDS = [101, 102, 103, 104];

it("#given snapshot installs releases and sweeps #when releaseSnapshotsForExitedPids runs #then remaining pids are running and the count matches removals (invariant inv-591)", () => {
	const opGen = gen.oneOf<Op>(
		gen.map(gen.pick(PIDS), (pid): Op => ({ op: "install", pid })),
		gen.map(gen.pick(PIDS), (pid): Op => ({ op: "release", pid })),
		gen.map(gen.array(gen.pick([...PIDS, 0, -1, 999]), { max: 6 }), (running): Op => ({ op: "sweep", running })),
	);
	const run = forAll(gen.array(opGen, { max: 12 }), (ops) => {
		for (const pid of PIDS) setupApp(pid, { AXRole: str("AXWindow") });
		ax.releaseSnapshotsForExitedPids([]);
		for (const o of ops) {
			if (o.op === "install") {
				ax.extractAccessibilityTree(o.pid);
				continue;
			}
			if (o.op === "release") {
				ax.releaseAccessibilitySnapshot(o.pid);
				continue;
			}
			const before = ax.accessibilitySnapshotPids().length;
			const count = ax.releaseSnapshotsForExitedPids(o.running);
			const after = ax.accessibilitySnapshotPids();
			expect(after.every((p) => o.running.includes(p))).toBe(true);
			expect(count).toBe(before - after.length);
		}
	});
	expect(run.cases).toBe(200);
});

it.failing(
	"#given an observed element whose attributes did not change #when refetchElement verifies it #then the identity check accepts it (invariant inv-614)",
	() => {
		const textGen = gen.oneOf<string | undefined>(gen.constant(undefined), gen.constant(""), gen.string({ max: 6 }));
		const run = forAll(
			gen.record({
				role: gen.pick(["AXButton", "AXWindow", "AXStaticText", "AXTextField"]),
				title: textGen,
				description: textGen,
				y: gen.pick([0, -0.4, 2.5, -3.5, 12.49, 1e9, Number.NaN]),
				walkMulti: gen.bool(),
			}),
			(c) => {
				const a: Record<string, Ref> = {
					AXRole: str(c.role),
					AXPosition: { kind: "axv", type: 1, a: 0, b: c.y },
					AXSize: { kind: "axv", type: 2, a: 10, b: 10 },
				};
				if (c.title !== undefined) a["AXTitle"] = str(c.title);
				if (c.description !== undefined) a["AXDescription"] = str(c.description);
				setupApp(201, a);
				world.multiOK = c.walkMulti;
				const tree = ax.extractAccessibilityTree(201);
				world.multiOK = true;
				expect(tree.elements.length).toBe(2);
				const ref = ax.refetchElement(201, 1);
				ax.releaseAXElement(ref);
			},
		);
		expect(run.cases).toBe(200);
	},
);

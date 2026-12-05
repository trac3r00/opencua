import { beforeEach, expect, it, mock } from "bun:test";
import { forAll, gen } from "@opencua/test-support";

interface FakeApp {
	readonly type: "application";
	name: string;
	bundleId: string;
	pid: number;
	path: string;
}

type IndexedMode = "null" | "empty" | "correct";

const state: { apps: FakeApp[]; indexed: IndexedMode; startTimes: Map<number, string> } = {
	apps: [],
	indexed: "null",
	startTimes: new Map<number, string>(),
};

const poolAllocation = { type: "pool-allocation" };
const pool = { type: "pool" };
const workspace = { type: "workspace" };
const runningApplicationClass = { type: "class", name: "NSRunningApplication" };
const bundleClass = { type: "class", name: "NSBundle" };
const stringClass = { type: "class", name: "NSString" };
const classes = new Map<string, object>([
	["NSAutoreleasePool", { type: "class", name: "NSAutoreleasePool" }],
	["NSBundle", bundleClass],
	["NSRunningApplication", runningApplicationClass],
	["NSString", stringClass],
	["NSWorkspace", workspace],
]);

const nsStr = (value: string) => ({ type: "string", value });

function typeOf(value: unknown): unknown {
	return typeof value === "object" && value !== null ? Reflect.get(value, "type") : undefined;
}

function isApp(value: unknown): value is FakeApp {
	return typeOf(value) === "application";
}

function stringValue(value: unknown): string | undefined {
	if (typeOf(value) !== "string") return undefined;
	const inner: unknown = Reflect.get(value as object, "value");
	return typeof inner === "string" ? inner : undefined;
}

function arrayValues(value: unknown): readonly unknown[] | undefined {
	if (typeOf(value) !== "array") return undefined;
	const inner: unknown = Reflect.get(value as object, "values");
	return Array.isArray(inner) ? inner : undefined;
}

const send = (receiver: unknown, selector: unknown, value?: unknown): unknown => {
	if (selector === "alloc") return poolAllocation;
	if (receiver === poolAllocation && selector === "init") return pool;
	if (receiver === pool && selector === "release") return null;
	if (selector === "sharedWorkspace") return workspace;
	if (receiver === workspace && selector === "runningApplications") return { type: "array", values: [...state.apps] };
	if (receiver === workspace && selector === "fullPathForApplication:") return null;
	if (receiver === bundleClass && selector === "bundleWithPath:") return null;
	if (receiver === runningApplicationClass && selector === "runningApplicationWithProcessIdentifier:") {
		return state.apps.find((app) => app.pid === value) ?? null;
	}
	if (receiver === runningApplicationClass && selector === "runningApplicationsWithBundleIdentifier:") {
		if (state.indexed === "null") return null;
		if (state.indexed === "empty") return { type: "array", values: [] };
		const wanted = stringValue(value);
		return { type: "array", values: state.apps.filter((app) => app.bundleId === wanted) };
	}
	if (receiver === stringClass && selector === "stringWithUTF8String:") {
		return typeof value === "string" ? nsStr(value) : null;
	}
	const values = arrayValues(receiver);
	if (values !== undefined && selector === "count") return values.length;
	if (values !== undefined && selector === "objectAtIndex:") return values[Number(value)] ?? null;
	if (isApp(receiver)) {
		if (selector === "localizedName") return nsStr(receiver.name);
		if (selector === "bundleIdentifier") return nsStr(receiver.bundleId);
		if (selector === "processIdentifier") return receiver.pid;
		if (selector === "activationPolicy") return 0;
		if (selector === "isActive") return false;
		if (selector === "bundleURL") return { type: "url", owner: receiver };
	}
	if (typeOf(receiver) === "url" && selector === "path") {
		const owner: unknown = Reflect.get(receiver as object, "owner");
		return isApp(owner) ? nsStr(owner.path) : null;
	}
	const text = stringValue(receiver);
	if (text !== undefined && selector === "UTF8String") return text;
	return null;
};

const func = (name: string): unknown => {
	if (name === "objc_getClass") return (className: string) => classes.get(className) ?? null;
	if (name === "sel_registerName") return (selector: string) => selector;
	if (name === "objc_msgSend") return send;
	return () => 0;
};

const load = (_path: string) => ({ func });

mock.module("koffi", () => ({ load, default: { load } }));
const realProcessInfo: Record<string, unknown> = { ...(await import("./process-info.js")) };
mock.module("./process-info.js", () => ({
	...realProcessInfo,
	processStartTime: (pid: number): string | undefined => state.startTimes.get(pid),
}));

const { findRunningApplication } = await import("./workspace.js");

const RUNNING_IDS = [
	"com.apple.finder",
	"com.example.one",
	"com.example.two",
	"com.example.é",
	"org.x.한",
	"a",
] as const;
const NOT_RUNNING_IDS = ["com.example.missing", "com.apple-cua.not-running", "org.y.😀", "b", " "] as const;

beforeEach(() => {
	state.apps = [];
	state.indexed = "null";
	state.startTimes.clear();
});

it("#given a faked running application list and an indexed query that answers null or empty #when findRunningApplication looks up a bundle id #then it returns the listed app with that id iff one is running (fix e2e5c55)", () => {
	const run = forAll(
		gen.tuple(
			gen.array(
				gen.record({
					name: gen.string({ chars: "abcXYZ é한", min: 1, max: 6 }),
					bundle: gen.pick(RUNNING_IDS),
					pid: gen.int(1, 2_000_000),
				}),
				{ max: 8 },
			),
			gen.bool(),
			gen.int(0, 50),
			gen.pick(["null", "empty"] as const),
		),
		([raw, fromList, index, mode]) => {
			const seenBundles = new Set<string>();
			const seenPids = new Set<number>();
			const apps: FakeApp[] = [];
			for (const entry of raw) {
				if (seenBundles.has(entry.bundle) || seenPids.has(entry.pid)) continue;
				seenBundles.add(entry.bundle);
				seenPids.add(entry.pid);
				apps.push({
					type: "application",
					name: entry.name,
					bundleId: entry.bundle,
					pid: entry.pid,
					path: `/Applications/${entry.bundle}.app`,
				});
			}
			state.apps = apps;
			state.indexed = mode;
			state.startTimes.clear();
			const listedApp = apps[index % Math.max(apps.length, 1)];
			const query =
				fromList && listedApp !== undefined
					? listedApp.bundleId
					: (NOT_RUNNING_IDS[index % NOT_RUNNING_IDS.length] ?? "b");
			const expected = apps.find((app) => app.bundleId === query);
			const actual = findRunningApplication(query);
			if (expected === undefined) {
				expect(actual).toBeUndefined();
			} else {
				expect(actual).toEqual({
					name: expected.name,
					bundleId: expected.bundleId,
					pid: expected.pid,
					isActive: false,
					path: expected.path,
				});
			}
		},
		{ cases: 150 },
	);
	expect(run.cases).toBe(150);
});

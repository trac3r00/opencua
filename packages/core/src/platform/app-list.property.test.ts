import { afterEach, describe, expect, it } from "bun:test";
import { forAll, forAllAsync, gen } from "@opencua/test-support";
import type { Gen } from "@opencua/test-support";
import {
	type RunningAppInfo,
	findRunningApp,
	getRunningMacOSApps,
	parseRunningApps,
	setRunningApplicationLookupForTesting,
} from "./app-list.js";
import type { WorkspaceRunningApplication } from "./macos-ffi/workspace.js";

afterEach(() => {
	setRunningApplicationLookupForTesting(undefined);
});

const nonEmpty = gen.string({ min: 1, max: 8 });

const jxaKeptEntry: Gen<Record<string, unknown>> = (random, size) => {
	const entry: Record<string, unknown> = {
		name: nonEmpty(random, size),
		bundleId: nonEmpty(random, size),
		pid: random.pick([1, 2, 489, 2 ** 31, 2 ** 53 + 2, 1e21]),
	};
	const active = random.pick<boolean | null | "missing">([true, false, null, "missing"]);
	if (active !== "missing") entry["isActive"] = active;
	if (random.bool()) entry["path"] = gen.string({ max: 8 })(random, size);
	return entry;
};

function keptByJxaFilter(entry: Record<string, unknown>): boolean {
	const name = entry["name"];
	const bundleId = entry["bundleId"];
	const pid = entry["pid"];
	return (
		typeof name === "string" &&
		name.length > 0 &&
		typeof bundleId === "string" &&
		bundleId.length > 0 &&
		Number.isInteger(pid) &&
		typeof pid === "number" &&
		pid > 0
	);
}

const workspaceApp: Gen<WorkspaceRunningApplication> = (random, size) => ({
	name: gen.string({ max: 6 })(random, size),
	bundleId: gen.string({ max: 6 })(random, size),
	pid: random.pick([-1, 0, 1, 42, 2 ** 31, 2 ** 53 + 2]),
	isActive: random.bool(),
	path: gen.string({ max: 6 })(random, size),
});

function hasValidatedShape(app: RunningAppInfo): boolean {
	return (
		Number.isSafeInteger(app.pid) &&
		app.pid > 0 &&
		typeof app.name === "string" &&
		typeof app.bundleId === "string" &&
		typeof app.path === "string" &&
		typeof app.isActive === "boolean" &&
		app.isRunning === true &&
		Object.keys(app).sort().join(",") === "bundleId,isActive,isRunning,name,path,pid"
	);
}

describe("app-list properties", () => {
	it.failing(
		"#given entries that survive the LIST_APPS_JXA filter #when parseRunningApps reads their JSON #then every entry parses (invariant inv-394)",
		() => {
			const run = forAll(
				gen.array(jxaKeptEntry, { min: 1, max: 5 }),
				(entries) => {
					expect(entries.every(keptByJxaFilter)).toBe(true);
					const parsed = parseRunningApps(JSON.stringify(entries));
					expect(parsed.length).toBe(entries.length);
				},
				{ cases: 200 },
			);
			expect(run.cases).toBe(200);
		},
	);

	it.failing(
		"#given an injected lookup returning arbitrary workspace apps #when getRunningMacOSApps and findRunningApp map them #then every result has the validated RunningAppInfo shape (invariant inv-395)",
		async () => {
			const run = await forAllAsync(
				gen.array(workspaceApp, { min: 1, max: 4 }),
				async (apps) => {
					setRunningApplicationLookupForTesting({
						getRunningApplications: () => apps,
						findRunningApplication: () => apps[0],
					});
					const listed = await getRunningMacOSApps();
					const found = await findRunningApp(1);
					expect(listed.every(hasValidatedShape)).toBe(true);
					expect(found === undefined || hasValidatedShape(found)).toBe(true);
				},
				{ cases: 200 },
			);
			expect(run.cases).toBe(200);
		},
	);
});

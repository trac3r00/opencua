import { afterEach, describe, expect, it } from "bun:test";
import { vi } from "@opencua/test-support";
import {
	type RunningApplicationLookup,
	findRunningApp,
	getRunningMacOSApps,
	parseRunningApps,
	setRunningApplicationLookupForTesting,
} from "./app-list.js";

const FINDER = {
	name: "Finder",
	bundleId: "com.apple.finder",
	pid: 489,
	isActive: false,
	path: "/System/Library/CoreServices/Finder.app",
} as const;
const TERMINAL = {
	name: "Terminal",
	bundleId: "com.apple.Terminal",
	pid: 422,
	isActive: true,
	path: "/System/Applications/Utilities/Terminal.app",
} as const;

afterEach(() => {
	setRunningApplicationLookupForTesting(undefined);
});

describe("#given mocked AppKit running applications #when enumerating #then JXA-compatible sorted records are returned", () => {
	it("reuses a stable native inventory without sharing results, and observes the next generation", async () => {
		let version = 1;
		const lookup = {
			...mockLookup([FINDER, TERMINAL]),
			generation: () => version,
		};
		setRunningApplicationLookupForTesting(lookup);
		const [first, second] = await Promise.all([getRunningMacOSApps(), getRunningMacOSApps()]);
		expect(first).toEqual(second);
		expect(first[0]).not.toBe(second[0]);
		expect(lookup.getRunningApplications).toHaveBeenCalledTimes(1);

		version++;
		lookup.getRunningApplications.mockReturnValue([{ ...FINDER, isActive: true, pid: 900 }]);
		expect(await getRunningMacOSApps()).toEqual([{ ...FINDER, isActive: true, pid: 900, isRunning: true }]);
	});

	it("does not reuse a previous inventory when notifications are unavailable", async () => {
		const lookup = mockLookup([FINDER]);
		setRunningApplicationLookupForTesting(lookup);
		expect((await getRunningMacOSApps()).map((app) => app.pid)).toEqual([489]);
		lookup.getRunningApplications.mockReturnValue([TERMINAL]);
		expect((await getRunningMacOSApps()).map((app) => app.pid)).toEqual([422]);
	});

	it("rejects a dead PID before AppKit catches up and reads the replacement after PID reuse", async () => {
		let identity: string | null = "first";
		let generation = 1;
		const lookup = { ...mockLookup([FINDER]), generation: () => generation, identity: () => identity };
		setRunningApplicationLookupForTesting(lookup);
		expect((await getRunningMacOSApps())[0]?.name).toBe("Finder");
		identity = null;
		expect(await getRunningMacOSApps()).toEqual([]);
		generation++;
		expect(await getRunningMacOSApps()).toEqual([]);
		identity = "second";
		lookup.getRunningApplications.mockReturnValue([{ ...TERMINAL, pid: FINDER.pid }]);
		expect((await getRunningMacOSApps())[0]?.name).toBe("Terminal");
	});

	it("keeps a workspace app that never exposed a kernel start time", async () => {
		const lookup = { ...mockLookup([FINDER]), generation: () => 1, identity: () => undefined };
		setRunningApplicationLookupForTesting(lookup);
		expect((await getRunningMacOSApps()).map((app) => app.pid)).toEqual([489]);
		expect((await getRunningMacOSApps()).map((app) => app.pid)).toEqual([489]);
	});

	it("requires independent PID confirmation when a first listing has no live kernel process", async () => {
		const lookup = { ...mockLookup([FINDER]), generation: () => 1, identity: () => null };
		setRunningApplicationLookupForTesting(lookup);
		expect((await getRunningMacOSApps()).map((app) => app.pid)).toEqual([489]);
		lookup.findRunningApplication.mockReturnValue(undefined);
		expect(await getRunningMacOSApps()).toEqual([]);
		expect(await getRunningMacOSApps()).toEqual([]);
	});

	it("maps the FFI fields to the existing RunningAppInfo shape", async () => {
		const lookup = mockLookup([TERMINAL, FINDER]);
		setRunningApplicationLookupForTesting(lookup);

		const applications = await getRunningMacOSApps();
		const jxaDerived = parseRunningApps(JSON.stringify([TERMINAL, FINDER]));

		expect(applications).toEqual(jxaDerived);
		expect(applications).toEqual([
			{ ...FINDER, isRunning: true },
			{ ...TERMINAL, isRunning: true },
		]);
		expect(lookup.getRunningApplications).toHaveBeenCalledOnce();
	});
});

describe("#given AppKit's pid lookup answering with nothing for an app that still runs (a loaded machine)", () => {
	it("#when the app is found by pid #then the enumeration of running apps answers instead", async () => {
		const lookup = { ...mockLookup([FINDER, TERMINAL]), findRunningApplication: vi.fn(() => undefined) };
		setRunningApplicationLookupForTesting(lookup);

		expect(await findRunningApp(FINDER.pid)).toEqual({ ...FINDER, isRunning: true });
	});

	it("#when the pid has really quit #then it is still reported missing", async () => {
		const lookup = { ...mockLookup([TERMINAL]), findRunningApplication: vi.fn(() => undefined) };
		setRunningApplicationLookupForTesting(lookup);

		expect(await findRunningApp(FINDER.pid)).toBeUndefined();
	});
});

describe("#given a pid or bundle identifier #when finding one running app #then full enumeration is avoided", () => {
	it("delegates pid lookup directly to NSRunningApplication", async () => {
		const lookup = mockLookup([FINDER]);
		setRunningApplicationLookupForTesting(lookup);

		const application = await findRunningApp(FINDER.pid);

		expect(application).toEqual({ ...FINDER, isRunning: true });
		expect(lookup.findRunningApplication).toHaveBeenCalledWith(FINDER.pid);
		expect(lookup.getRunningApplications).not.toHaveBeenCalled();
	});

	it("returns undefined when the direct bundle lookup has no match", async () => {
		const lookup = mockLookup([]);
		setRunningApplicationLookupForTesting(lookup);

		await expect(findRunningApp("com.example.absent")).resolves.toBeUndefined();
		expect(lookup.getRunningApplications).not.toHaveBeenCalled();
	});
});

function mockLookup(applications: ReturnType<RunningApplicationLookup["getRunningApplications"]>) {
	return {
		getRunningApplications: vi.fn(() => applications),
		findRunningApplication: vi.fn((identifier: Parameters<RunningApplicationLookup["findRunningApplication"]>[0]) =>
			applications.find((application) =>
				typeof identifier === "number"
					? application.pid === identifier
					: application.bundleId === identifier || application.name === identifier,
			),
		),
	} satisfies RunningApplicationLookup;
}

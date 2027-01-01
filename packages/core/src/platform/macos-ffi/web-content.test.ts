import { beforeEach, describe, expect, it } from "bun:test";
import { vi } from "@opencua/test-support";

const PAGE = "/System/Library/Frameworks/WebKit.framework/XPCServices/com.apple.WebKit.WebContent.xpc/WebContent";
const owners = new Map<number, number>();
const paths = new Map<number, string>();
vi.mock("./process-info.js", () => ({
	processStartTime: () => undefined,
	parentProcessId: () => undefined,
	listProcessIds: () => [...paths.keys()],
	parseProcessArguments: () => undefined,
	processArguments: () => undefined,
	processExecutablePath: (pid: number) => paths.get(pid),
	responsibleProcess: (pid: number) => owners.get(pid),
}));
const { hostsWebPages } = await import("./web-content.js");

describe("whether an app has a web page open", () => {
	beforeEach(() => {
		owners.clear();
		paths.clear();
		paths.set(10, "/Applications/App.app/Contents/MacOS/App").set(20, "/Applications/Other.app/Contents/MacOS/Other");
	});

	it("counts a page to the app it runs for, and to every app when macOS names none", () => {
		expect(hostsWebPages(10)).toBe(false);
		paths.set(30, PAGE);
		owners.set(30, 10);
		expect([hostsWebPages(10), hostsWebPages(20)]).toEqual([true, false]);
		owners.delete(30);
		expect([hostsWebPages(10), hostsWebPages(20)]).toEqual([true, true]);
	});
});

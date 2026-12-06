import { afterEach, describe, expect, it } from "bun:test";
import type { AppOpenLauncher, TopLevelWindow } from "@opencua/core";
import { cleanupLedger, setCleanupDepsForTesting } from "./cleanup-ledger.js";
import { createHarness, jsonPayload } from "./protocol-client-harness.js";
import { FakeGuardedComputer } from "./protocol-test-harness.js";

let closeHarness: (() => Promise<void>) | undefined;

afterEach(async () => {
	if (closeHarness !== undefined) {
		await closeHarness();
		closeHarness = undefined;
	}
});

const DOCUMENT = import.meta.path;
const DOCUMENT_WINDOW: TopLevelWindow = {
	id: 501,
	ownerPid: 1234,
	ownerName: "Finder",
	title: "open-document.protocol.test.ts",
	bounds: { x: 0, y: 0, width: 400, height: 300 },
};

/** A background launcher whose open of the document makes its window appear in the window listing. */
function documentLauncher(): {
	readonly launcher: AppOpenLauncher;
	readonly opens: [string, string | undefined][];
	readonly probe: () => Promise<readonly TopLevelWindow[]>;
} {
	const opens: [string, string | undefined][] = [];
	return {
		opens,
		launcher: {
			background: true,
			async launch(target: string, file?: string): Promise<void> {
				opens.push([target, file]);
			},
		},
		probe: async () => (opens.length > 0 ? [DOCUMENT_WINDOW] : []),
	};
}

describe("#given a document path #when open_app opens it in a running app #then the answer names the window it opened", () => {
	it("opens the file in the background and reports the new window", async () => {
		const { launcher, opens, probe } = documentLauncher();
		const harness = await createHarness(new FakeGuardedComputer(), probe, launcher);
		closeHarness = harness.close;

		const result = await harness.client.callTool({ name: "open_app", arguments: { name: "Finder", file: DOCUMENT } });

		expect(result.isError).toBeFalsy();
		expect(opens).toEqual([["com.apple.finder", DOCUMENT]]);
		expect(jsonPayload(result)).toMatchObject({
			opened: true,
			pid: 1234,
			activated: false,
			window: { window_id: 501, title: "open-document.protocol.test.ts" },
		});
	});

	it("#when the path is a folder and the app is Finder #then it opens in a background Finder window and the window is reported", async () => {
		const { launcher, opens, probe } = documentLauncher();
		const harness = await createHarness(new FakeGuardedComputer(), probe, launcher);
		closeHarness = harness.close;

		const result = await harness.client.callTool({
			name: "open_app",
			arguments: { name: "Finder", file: import.meta.dir },
		});

		expect(result.isError).toBeFalsy();
		expect(opens).toEqual([["com.apple.finder", import.meta.dir]]);
		expect(jsonPayload(result)).toMatchObject({ opened: true, activated: false, window: { window_id: 501 } });
	});

	it("#when the path is a folder and the app is not Finder #then it is refused and nothing opens", async () => {
		const { launcher, opens, probe } = documentLauncher();
		const harness = await createHarness(new FakeGuardedComputer(), probe, launcher);
		closeHarness = harness.close;

		const result = await harness.client.callTool({
			name: "open_app",
			arguments: { name: "Other", file: import.meta.dir },
		});

		expect(result.isError).toBe(true);
		expect(jsonPayload(result)).toMatchObject({ opened: false });
		expect(opens).toEqual([]);
	});
});

describe("#given open_app quit=true", () => {
	afterEach(() => {
		setCleanupDepsForTesting(undefined);
	});

	function quitDeps(quits: number[]) {
		setCleanupDepsForTesting({
			nameOf: (pid) => `pid ${pid}`,
			cancelPanel: () => "closed",
			stalePanels: () => [],
			frontmostPid: () => undefined,
			isRunning: () => true,
			quit: (pid) => {
				quits.push(pid);
				return true;
			},
			setFrame: async () => true,
		});
	}

	it("#when this session launched the app #then it is quit gracefully, without activating it", async () => {
		const quits: number[] = [];
		quitDeps(quits);
		cleanupLedger.noteLaunched({ pid: 5678, name: "Other", bundleId: "com.example.other" });
		const { launcher, opens, probe } = documentLauncher();
		const harness = await createHarness(new FakeGuardedComputer(), probe, launcher);
		closeHarness = harness.close;

		const result = await harness.client.callTool({ name: "open_app", arguments: { name: "Other", quit: true } });

		expect(result.isError).toBeFalsy();
		expect(jsonPayload(result)).toMatchObject({ quit: true, pid: 5678 });
		expect(quits).toEqual([5678]);
		expect(opens).toEqual([]);
	});

	it("#when the session did not launch the app #then it is refused and nothing is quit", async () => {
		const quits: number[] = [];
		quitDeps(quits);
		const { launcher, probe } = documentLauncher();
		const harness = await createHarness(new FakeGuardedComputer(), probe, launcher);
		closeHarness = harness.close;

		const result = await harness.client.callTool({ name: "open_app", arguments: { name: "Finder", quit: true } });

		expect(result.isError).toBe(true);
		expect(JSON.stringify(result.content)).toContain("did not launch");
		expect(quits).toEqual([]);
	});
});

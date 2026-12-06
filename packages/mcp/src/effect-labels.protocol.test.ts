import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TopLevelWindow } from "@opencua/core";
import { createHarness, jsonPayload, observe } from "./protocol-client-harness.js";
import { FakeGuardedComputer } from "./protocol-test-harness.js";

let closeHarness: (() => Promise<void>) | undefined;
let scratch: string | undefined;

afterEach(async () => {
	if (closeHarness !== undefined) {
		await closeHarness();
		closeHarness = undefined;
	}
	if (scratch !== undefined) {
		rmSync(scratch, { recursive: true, force: true });
		scratch = undefined;
	}
});

async function start(computer: FakeGuardedComputer, probe?: () => Promise<readonly TopLevelWindow[]>) {
	const harness = await createHarness(computer, probe);
	closeHarness = harness.close;
	computer.postActionSummary = { added: 0, removed: 0, changed: 0 };
	return harness;
}

describe("#given a field whose post-action read cannot be compared with the observation (Go to Folder's)", () => {
	it("#when set_value writes it #then the reply still carries the next token, since it holds the whole window", async () => {
		const computer = new FakeGuardedComputer();
		const harness = await start(computer);
		computer.postActionSummary = undefined;
		const token = await observe(harness);

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "set_value",
				arguments: { app: "Finder", observation_token: token, element_index: 20, value: "~/Documents" },
			}),
		);

		expect(payload).toMatchObject({ setValue: { verified: true }, paused: false });
		expect(payload["observation_token"]).toEqual(expect.any(String));
	});
});

describe("#given Edit > Copy writing the clipboard, with nothing in the window changing", () => {
	it("#when run_steps runs it #then the batch is confirmed on the clipboard's change, as invoke_menu is", async () => {
		const computer = new FakeGuardedComputer();
		computer.menuCopies = true;
		const harness = await start(computer);
		const token = await observe(harness);

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "run_steps",
				arguments: {
					app: "Finder",
					observation_token: token,
					steps: [{ type: "invoke_menu", path: ["Edit", "Copy"] }],
				},
			}),
		);

		expect(payload).toMatchObject({ effect: "confirmed" });
		expect(payload["evidence"]).toContainEqual({ kind: "clipboard_change" });
	});
});

/** Finder with a context menu open on a file: its Copy item writes the clipboard when pressed. */
class ContextMenuFinder extends FakeGuardedComputer {
	constructor() {
		super();
		this.extraElements.push({
			id: 300,
			role: "AXMenuItem",
			label: "Copy “notes.txt”",
			value: null,
			frame: { x: 40, y: 60, width: 160, height: 22 },
			actions: ["AXPress"],
			children: [],
		});
	}

	override async performAction(pid: number, observedId: number, action: string): Promise<void> {
		await super.performAction(pid, observedId, action);
		if (observedId === 300) this.clipboardChanges += 1;
	}
}

describe("#given a context menu's Copy item", () => {
	it("#when it is clicked and the clipboard changes #then the click is confirmed by that change, not a suspected no-op", async () => {
		const computer = new ContextMenuFinder();
		const harness = await start(computer);
		const token = await observe(harness);

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "click",
				arguments: { app: "Finder", observation_token: token, element_index: 300 },
			}),
		);

		expect(payload).toMatchObject({ effect: "confirmed" });
		expect(payload["evidence"]).toContainEqual({ kind: "clipboard_change" });
	});
});

/** A document app whose bound window has a file on disk; File > Save writes it. */
class SavingApp extends FakeGuardedComputer {
	constructor(
		readonly file: string,
		readonly writes: boolean,
	) {
		super();
	}

	documentFile(_pid: number, windowId: number): string | undefined {
		return windowId === this.windowId ? this.file : undefined;
	}

	override async invokeMenu(pid: number, path: readonly string[]) {
		const result = await super.invokeMenu(pid, path);
		if (this.writes && path.at(-1) === "Save") {
			utimesSync(this.file, new Date(2_000_000_000_000), new Date(2_000_000_000_000));
		}
		return result;
	}
}

function savedDocument(writes: boolean): SavingApp {
	scratch = mkdtempSync(join(tmpdir(), "opencua-save-"));
	const file = join(scratch, "notes.txt");
	writeFileSync(file, "notes");
	utimesSync(file, new Date(1_000_000_000_000), new Date(1_000_000_000_000));
	return new SavingApp(file, writes);
}

describe("#given File > Save on a document that already has a file", () => {
	it("#when the save writes the file #then the command is confirmed by the file's new modification time", async () => {
		const harness = await start(savedDocument(true));
		const token = await observe(harness);

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "invoke_menu",
				arguments: { app: "Finder", observation_token: token, path: ["File", "Save"] },
			}),
		);

		expect(payload).toMatchObject({ effect: "confirmed" });
		expect(payload["evidence"]).toContainEqual({ kind: "file_saved" });
	});

	it("#when the file is left as it was #then nothing claims the save happened", async () => {
		const harness = await start(savedDocument(false));
		const token = await observe(harness);

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "invoke_menu",
				arguments: { app: "Finder", observation_token: token, path: ["File", "Save"] },
			}),
		);

		expect(payload["effect"]).not.toBe("confirmed");
		expect(payload["evidence"]).not.toContainEqual({ kind: "file_saved" });
	});
});

/** An app whose share sheet is drawn by a service process working for it, as AirDrop's is. */
class SharingApp extends FakeGuardedComputer {
	serviceClientPid(pid: number): number | undefined {
		return pid === 7001 ? 1234 : undefined;
	}
}

describe("#given a click that opens a sheet a service process draws for the app (AirDrop's share sheet)", () => {
	it("#when the reply lists what the click opened #then the service's window is the app's new window, not a no-op", async () => {
		const computer = new SharingApp();
		const window = (id: number, ownerPid: number, ownerName: string, title: string): TopLevelWindow => ({
			id,
			ownerPid,
			ownerName,
			title,
			bounds: { x: 300, y: 150, width: 600, height: 400 },
			space: { spaceIds: [1], current: true },
		});
		const listed: TopLevelWindow[] = [window(71, 1234, "Finder", "Documents")];
		const harness = await start(computer, async () => listed);
		const token = await observe(harness);
		const original = computer.performAction.bind(computer);
		computer.performAction = async (pid, id, action) => {
			await original(pid, id, action);
			listed.push(window(95, 7001, "SharingUIService", "AirDrop"), window(96, 7002, "Mail", "New Message"));
		};

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "click",
				arguments: { app: "Finder", observation_token: token, element_index: 9 },
			}),
		);

		expect(payload["new_windows"]).toEqual([{ window_id: 95, title: "AirDrop", app: "SharingUIService" }]);
		expect(payload["effect"]).toBe("observed_change");
	});
});

describe("#given File > Close on a Finder window, which background delivery's listing keeps a moment ordered out on no Space", () => {
	it("#when run_steps runs it and nothing else changed #then the closed window is its evidence, not a suspected no-op", async () => {
		const computer = new FakeGuardedComputer();
		const window = (id: number, onSpace: boolean): TopLevelWindow => ({
			id,
			ownerPid: 1234,
			ownerName: "Finder",
			title: id === 71 ? "Documents" : "Downloads",
			bounds: { x: 300, y: 150, width: 600, height: 400 },
			...(onSpace ? { space: { spaceIds: [1], current: true } } : {}),
		});
		let listed: TopLevelWindow[] = [window(71, true), window(72, true)];
		const harness = await start(computer, async () => listed);
		const token = await observe(harness);
		const original = computer.invokeMenu.bind(computer);
		computer.invokeMenu = async (pid, path) => {
			const result = await original(pid, path);
			listed = [window(71, false), window(72, true)];
			return result;
		};

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "run_steps",
				arguments: {
					app: "Finder",
					observation_token: token,
					steps: [{ type: "invoke_menu", path: ["File", "Close"] }],
				},
			}),
		);

		expect(payload["runSteps"]).toMatchObject({ closed_windows: [{ window_id: 71 }] });
		expect(payload["effect"]).toBe("observed_change");
	});
});

/** Finder's Copy: the press returns first, and the pasteboard is written a moment later. */
class LateCopy extends FakeGuardedComputer {
	override async invokeMenu(pid: number, path: readonly string[]) {
		const result = await super.invokeMenu(pid, path);
		if (path.at(-1) === "Copy") {
			setTimeout(() => {
				this.clipboardChanges += 1;
			}, 40);
		}
		return result;
	}
}

describe("#given Edit > Copy whose pasteboard write lands a moment after the press returns", () => {
	it.each(["invoke_menu", "run_steps"])(
		"#when %s runs it #then the late change still confirms the copy",
		async (tool) => {
			const computer = new LateCopy();
			const harness = await start(computer);
			const token = await observe(harness);
			const path = ["Edit", "Copy"];

			const payload = jsonPayload(
				await harness.client.callTool(
					tool === "invoke_menu"
						? { name: tool, arguments: { app: "Finder", observation_token: token, path } }
						: {
								name: tool,
								arguments: { app: "Finder", observation_token: token, steps: [{ type: "invoke_menu", path }] },
							},
				),
			);

			expect(payload).toMatchObject({ effect: "confirmed" });
			expect(payload["evidence"]).toContainEqual({ kind: "clipboard_change" });
		},
	);
});

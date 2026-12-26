import { afterEach, describe, expect, it } from "bun:test";
import type { AXTreeElement, TopLevelWindow } from "@opencua/core";
import { createHarness, jsonPayload, observe } from "./protocol-client-harness.js";
import { FakeGuardedComputer } from "./protocol-test-harness.js";

const FINDER_PID = 1234;
const UNCHANGED = { added: 0, removed: 0, changed: 0 };

let closeHarness: (() => Promise<void>) | undefined;

afterEach(async () => {
	if (closeHarness !== undefined) {
		await closeHarness();
		closeHarness = undefined;
	}
});

async function start(windowProbe?: () => Promise<readonly TopLevelWindow[]>) {
	const computer = new FakeGuardedComputer();
	// The window's tree shows none of these actions: the read after them finds it as it was.
	computer.postActionSummary = UNCHANGED;
	const harness = await createHarness(computer, windowProbe);
	closeHarness = harness.close;
	return harness;
}

function fileRow(row: number, name: string, selected: boolean): AXTreeElement[] {
	const frame = { x: 0, y: 200 + (row - 410) * 4, width: 400, height: 40 };
	return [
		{
			id: row,
			role: "AXRow",
			label: null,
			value: null,
			frame,
			actions: ["AXOpen"],
			children: [row + 1],
			...(selected ? { selected: true as const } : {}),
		},
		{ id: row + 1, role: "AXCell", label: null, value: null, frame, actions: [], children: [row + 2] },
		{ id: row + 2, role: "AXTextField", label: null, value: name, frame, actions: [], children: [] },
	];
}

function showFiles(computer: FakeGuardedComputer, selected: string): void {
	const rows = ["Bids_Reviewed", "untitled folder"].flatMap((name, index) =>
		fileRow(410 + index * 10, name, name === selected),
	);
	computer.extraElements.splice(0, computer.extraElements.length, ...rows);
}

const call = async (harness: Awaited<ReturnType<typeof start>>, name: string, args: Record<string, unknown>) =>
	jsonPayload(await harness.client.callTool({ name, arguments: { app: "Finder", ...args } }));

const fastToken = async (harness: Awaited<ReturnType<typeof start>>): Promise<string> =>
	String((await call(harness, "get_app_state", { profile: "fast" }))["observation_token"]);

describe("#given actions whose effect shows nowhere in the window's tree", () => {
	it("#when select_text sets a selection the element reports back #then the effect is confirmed by that read-back, not a suspected no-op", async () => {
		const harness = await start();
		harness.computer.selectionVerified = true;

		const payload = await call(harness, "select_text", {
			observation_token: await observe(harness),
			element_index: "20",
			text: "draft",
		});

		expect(payload["effect"]).toBe("confirmed");
		expect(payload["evidence"]).toEqual([{ kind: "selection_readback" }]);
		expect(payload).not.toHaveProperty("escalation");
	});

	it("#when the element does not report the selection #then it stays a suspected no-op", async () => {
		const harness = await start();
		harness.computer.selectionVerified = false;

		const payload = await call(harness, "select_text", {
			observation_token: await observe(harness),
			element_index: "20",
			text: "draft",
		});

		expect(payload["effect"]).toBe("suspected_noop");
	});

	it.each([
		{ drawn: "a stroke", path: { waypoints: [{ x: 60, y: 40 }] }, effect: "unverifiable" },
		{ drawn: "a straight drag", path: {}, effect: "suspected_noop" },
	])("#when run_hands completes $drawn #then the effect is $effect", async ({ path, effect }) => {
		const harness = await start();

		const payload = await call(harness, "run_hands", {
			observation_token: await observe(harness),
			pointer: [{ type: "drag", from_x: 10, from_y: 10, to_x: 100, to_y: 80, ...path }],
			outcome: "live",
		});

		expect(payload).toMatchObject({ actionDispatched: true, observationStatus: "unchanged", effect });
	});

	it("#when Edit > Copy moves the pasteboard's change count #then the effect is confirmed by the clipboard, not no_change", async () => {
		const harness = await start();
		harness.computer.menuCopies = true;

		const payload = await call(harness, "invoke_menu", {
			observation_token: await observe(harness),
			path: ["Edit", "Copy"],
		});

		expect(payload["effect"]).toBe("confirmed");
		expect(payload["evidence"]).toEqual([{ kind: "clipboard_change" }]);
	});

	it("#when Edit > Copy changes the clipboard with another window's selection (the app's key window was another agent's) #then it is not confirmed and the reply says so", async () => {
		const harness = await start();
		harness.computer.menuCopies = true;
		harness.computer.copiedFrom = "other_window";

		const payload = await call(harness, "invoke_menu", {
			observation_token: await observe(harness),
			path: ["Edit", "Copy"],
		});

		expect(payload["effect"]).not.toBe("confirmed");
		expect(payload["evidence"]).not.toContainEqual({ kind: "clipboard_change" });
		expect(payload["clipboard"]).toBe("not_from_bound_window");
	});

	it("#when Edit > Copy puts the bound window's own selection on the clipboard #then it is confirmed by the clipboard", async () => {
		const harness = await start();
		harness.computer.menuCopies = true;
		harness.computer.copiedFrom = "bound_window";

		const payload = await call(harness, "invoke_menu", {
			observation_token: await observe(harness),
			path: ["Edit", "Copy"],
		});

		expect(payload["effect"]).toBe("confirmed");
		expect(payload["evidence"]).toEqual([{ kind: "clipboard_change" }]);
	});

	it("#when Edit > Copy leaves the pasteboard as it was #then it is still no_change", async () => {
		const harness = await start();

		const payload = await call(harness, "invoke_menu", {
			observation_token: await observe(harness),
			path: ["Edit", "Copy"],
		});

		expect(payload["effect"]).toBe("no_change");
	});

	it("#when a batch selects text and copies it #then the batch is confirmed as each step alone is, with both read-backs as evidence", async () => {
		const harness = await start();
		harness.computer.selectionVerified = true;
		harness.computer.menuCopies = true;

		const payload = await call(harness, "run_steps", {
			observation_token: await observe(harness),
			steps: [
				{ type: "select_text", element_index: "20", text: "draft" },
				{ type: "invoke_menu", path: ["Edit", "Copy"] },
			],
		});

		expect(payload["effect"]).toBe("confirmed");
		expect(payload["evidence"]).toEqual([{ kind: "selection_readback" }, { kind: "clipboard_change" }]);
		expect(payload).not.toHaveProperty("escalation");
	});
});

describe("#given a Go to Folder sheet over a Save sheet, whose closing leaves the tree of the window under it as it was", () => {
	const window = (id: number, title: string, width: number): TopLevelWindow => ({
		id,
		ownerPid: FINDER_PID,
		ownerName: "Finder",
		title,
		bounds: { x: 0, y: 0, width, height: 300 },
	});

	it("#when Return answers the sheet and its window is gone afterwards #then the effect is an observed change naming the closed window", async () => {
		let open = [window(71, "Documents", 500), window(90, "Go to Folder", 460)];
		const harness = await start(async () => open);
		const token = await observe(harness);
		harness.computer.inputGate = async () => {
			open = [window(71, "Documents", 500)];
		};

		const payload = await call(harness, "press_keys", { observation_token: token, keys: "return" });

		expect(payload["effect"]).toBe("observed_change");
		expect(payload["evidence"]).toEqual([{ kind: "window_change" }]);
		expect(payload["closed_windows"]).toEqual([{ window_id: 90, title: "Go to Folder" }]);
	});

	it("#when windows of this app and another are listed without asking for their Space #then only the closed window is named", async () => {
		const shown = { spaceIds: [1], current: true };
		const other: TopLevelWindow = { ...window(12, "Other", 500), ownerPid: 5678, spaceNotAsked: true };
		let open: TopLevelWindow[] = [
			other,
			{ ...window(71, "Documents", 500), space: shown },
			{ ...window(72, "Downloads", 500), space: shown },
			{ ...window(90, "Go to Folder", 460), space: shown },
		];
		const harness = await start(async () => open);
		const token = await observe(harness);
		harness.computer.inputGate = async () => {
			open = [
				other,
				{ ...window(71, "Documents", 500), space: shown },
				{ ...window(72, "Downloads", 500), spaceNotAsked: true },
				window(90, "Go to Folder", 460),
			];
		};

		const payload = await call(harness, "press_keys", { observation_token: token, keys: "return" });

		expect(payload["closed_windows"]).toEqual([{ window_id: 90, title: "Go to Folder" }]);
	});

	it("#when the app is hidden after the action and a window left the listing #then no window is said to have closed", async () => {
		let open: TopLevelWindow[] = [window(71, "Documents", 500), window(90, "Go to Folder", 460)];
		const harness = await start(async () => open);
		const token = await observe(harness);
		harness.computer.inputGate = async () => {
			open = [{ ...window(71, "Documents", 500), hidden: true }];
		};

		const payload = await call(harness, "press_keys", { observation_token: token, keys: "return" });

		expect(payload).not.toHaveProperty("closed_windows");
	});

	it("#when only a helper strip went away #then nothing is called a change", async () => {
		let open = [window(71, "Documents", 500), window(91, "", 20)];
		const harness = await start(async () => open);
		const token = await observe(harness);
		harness.computer.inputGate = async () => {
			open = [window(71, "Documents", 500)];
		};

		const payload = await call(harness, "press_keys", { observation_token: token, keys: "return" });

		expect(payload["effect"]).toBe("suspected_noop");
		expect(payload).not.toHaveProperty("closed_windows");
	});
});

describe("#given Finder's file list observed with the fast profile, the way agents observe between actions", () => {
	it("#when set_value writes the name field of a file row #then it is refused unsent: the field changes nothing on disk", async () => {
		const harness = await start();
		showFiles(harness.computer, "Bids_Reviewed");

		const result = await harness.client.callTool({
			name: "set_value",
			arguments: {
				app: "Finder",
				observation_token: await fastToken(harness),
				element_index: "412",
				value: "Bids_Final",
			},
		});

		expect(result.isError).toBe(true);
		expect(JSON.stringify(result.content)).toContain("File > Rename");
		expect(harness.computer.effects.some((effect) => effect.kind === "setValue")).toBe(false);
	});

	it("#when the selection moved before the newest observation #then File > Rename is checked against that observation, not an older one", async () => {
		const harness = await start();
		showFiles(harness.computer, "Bids_Reviewed");
		await observe(harness);
		showFiles(harness.computer, "untitled folder");

		const payload = await call(harness, "invoke_menu", {
			observation_token: await fastToken(harness),
			path: ["File", "Rename"],
		});

		expect(JSON.stringify(payload)).not.toContain("finder-selection-moved");
		expect(harness.computer.effects.some((effect) => effect.kind === "invokeMenu")).toBe(true);
	});

	it("#when the selection moves after the newest observation #then File > Rename is refused naming what that observation showed", async () => {
		const harness = await start();
		showFiles(harness.computer, "Bids_Reviewed");
		const token = await observe(harness);
		showFiles(harness.computer, "untitled folder");

		const payload = await call(harness, "invoke_menu", { observation_token: token, path: ["File", "Rename"] });

		expect(payload["reason"]).toBe("finder-selection-moved");
		expect(String(payload["message"])).toContain('"Bids_Reviewed" was observed selected');
		expect(harness.computer.effects.some((effect) => effect.kind === "invokeMenu")).toBe(false);
	});
});

describe("#given a token this server process never issued, as after the server restarted for a changed build", () => {
	it("#when an action presents it #then the refusal says the server restarted and to observe again, and nothing is sent", async () => {
		const harness = await start();
		await observe(harness);

		const result = await harness.client.callTool({
			name: "press_keys",
			arguments: { app: "Finder", observation_token: "5b6f0c7e-0000-4000-8000-000000000000", keys: "return" },
		});

		expect(result.isError).toBe(true);
		expect(JSON.stringify(result.content)).toContain("server restarted");
		expect(harness.computer.effects.some((effect) => effect.kind === "key")).toBe(false);
	});
});

describe("#given Finder's File > New Folder, which names the new folder in an editor only while that editor opens", () => {
	const newFolderThenName = async (harness: Awaited<ReturnType<typeof start>>) =>
		await call(harness, "run_steps", {
			observation_token: await observe(harness),
			steps: [
				{ type: "invoke_menu", path: ["File", "New Folder"] },
				{ type: "type_text", text: "Sources" },
			],
		});

	it("#when the folder is made but no name editor opens #then the name is not typed: the letters would select a file instead", async () => {
		const harness = await start();
		showFiles(harness.computer, "untitled folder");

		const payload = await newFolderThenName(harness);

		expect(payload["runSteps"]).toMatchObject({ refused: "finder-name-editor-closed", completed: 1 });
		expect(harness.computer.effects.some((effect) => effect.kind === "type")).toBe(false);
	});

	it("#when the name editor is open over the new folder's row #then the name is typed into it", async () => {
		const harness = await start();
		const frame = { x: 0, y: 240, width: 400, height: 40 };
		harness.computer.extraElements.push(
			{ id: 430, role: "AXRow", label: null, value: null, frame, actions: [], children: [431], selected: true },
			{ id: 431, role: "AXCell", label: null, value: null, frame, actions: [], children: [] },
			{ id: 500, role: "AXTextField", label: null, value: "untitled folder", frame, actions: [], children: [] },
		);

		const payload = await newFolderThenName(harness);

		expect(payload["runSteps"]).toMatchObject({ completed: 2, stoppedEarly: false });
		expect(harness.computer.effects.some((effect) => effect.kind === "type")).toBe(true);
	});
});

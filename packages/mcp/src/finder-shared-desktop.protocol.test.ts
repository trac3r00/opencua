import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AXTreeElement } from "@opencua/core";
import { createHarness, jsonPayload, observe } from "./protocol-client-harness.js";
import { FakeGuardedComputer } from "./protocol-test-harness.js";

let closeHarness: (() => Promise<void>) | undefined;

afterEach(async () => {
	if (closeHarness !== undefined) {
		await closeHarness();
		closeHarness = undefined;
	}
});

async function start(computer = new FakeGuardedComputer()) {
	const harness = await createHarness(computer);
	closeHarness = harness.close;
	return harness;
}

const LIST = 400;

/** A Finder list: one row per name, each a row holding a cell holding the name's text field, 40 px apart from y 200. */
function finderList(names: readonly string[], selected: ReadonlySet<string>): AXTreeElement[] {
	const elements: AXTreeElement[] = [
		{
			id: LIST,
			role: "AXOutline",
			label: null,
			value: null,
			frame: { x: 0, y: 200, width: 400, height: 40 * names.length },
			actions: [],
			children: names.map((_name, index) => 410 + index * 10),
		},
	];
	for (const [index, name] of names.entries()) {
		const row = 410 + index * 10;
		const frame = { x: 0, y: 200 + index * 40, width: 400, height: 40 };
		elements.push(
			{
				id: row,
				role: "AXRow",
				label: null,
				value: null,
				frame,
				actions: ["AXOpen"],
				children: [row + 1],
				...(selected.has(name) ? { selected: true as const } : {}),
			},
			{ id: row + 1, role: "AXCell", label: null, value: null, frame, actions: [], children: [row + 2] },
			{ id: row + 2, role: "AXTextField", label: null, value: name, frame, actions: [], children: [] },
		);
	}
	return elements;
}

function showList(computer: FakeGuardedComputer, names: readonly string[], selected: readonly string[]): void {
	computer.extraElements.splice(0, computer.extraElements.length, ...finderList(names, new Set(selected)));
}

const FILES = ["Repairs_2026", "notes.txt", "trip_research.txt"] as const;

describe("#given one clipboard shared by every agent #when this session pastes without having copied", () => {
	it("#then press_keys Cmd-V says the clipboard was not written by this session", async () => {
		const harness = await start();
		harness.computer.clipboardOwned = false;
		const token = await observe(harness);

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "press_keys",
				arguments: { app: "Finder", observation_token: token, keys: ["cmd+v"] },
			}),
		);

		expect(payload["clipboard"]).toBe("not_written_by_this_session");
	});

	it("#then invoke_menu Move Item Here says so in its report", async () => {
		const harness = await start();
		harness.computer.clipboardOwned = false;
		const token = await observe(harness);

		const result = await harness.client.callTool({
			name: "invoke_menu",
			arguments: { app: "Finder", observation_token: token, path: ["Edit", "Move Item Here"] },
		});

		expect(jsonPayload(result)["invokeMenu"]).toMatchObject({ clipboard: "not_written_by_this_session" });
	});

	it("#then a run_steps press_keys step reports it", async () => {
		const harness = await start();
		harness.computer.clipboardOwned = false;
		const token = await observe(harness);

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "run_steps",
				arguments: {
					app: "Finder",
					observation_token: token,
					steps: [{ type: "press_keys", keys: ["cmd+v"] }],
				},
			}),
		);

		expect(JSON.stringify(payload)).toContain('"clipboard":"not_written_by_this_session"');
	});

	it("#when the session did copy #then no note is added", async () => {
		const harness = await start();
		const token = await observe(harness);

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "press_keys",
				arguments: { app: "Finder", observation_token: token, keys: ["cmd+v"] },
			}),
		);

		expect(payload).not.toHaveProperty("clipboard");
	});
});

describe("#given a Finder list whose selection moved after it was observed (an Escape snapped it back)", () => {
	it("#when Return would rename the selection #then it is refused naming both files and no key is sent", async () => {
		const harness = await start();
		showList(harness.computer, FILES, ["notes.txt"]);
		const token = await observe(harness);
		showList(harness.computer, FILES, ["trip_research.txt"]);

		const result = await harness.client.callTool({
			name: "press_keys",
			arguments: { app: "Finder", observation_token: token, keys: ["return"] },
		});

		expect(result.isError).toBe(true);
		const text = JSON.stringify(result.content);
		expect(text).toContain("trip_research.txt");
		expect(text).toContain("notes.txt");
		expect(harness.computer.effects.some((effect) => effect.kind === "key")).toBe(false);
	});

	it("#when File > Rename would act on it #then it is refused and the menu is not invoked", async () => {
		const harness = await start();
		showList(harness.computer, FILES, ["notes.txt"]);
		const token = await observe(harness);
		showList(harness.computer, FILES, ["trip_research.txt"]);

		const result = await harness.client.callTool({
			name: "invoke_menu",
			arguments: { app: "Finder", observation_token: token, path: ["File", "Rename"] },
		});

		expect(result.isError).toBe(true);
		expect(harness.computer.effects.some((effect) => effect.kind === "invokeMenu")).toBe(false);
	});

	it("#when the selection is still the observed one #then Return goes out", async () => {
		const harness = await start();
		showList(harness.computer, FILES, ["notes.txt"]);
		const token = await observe(harness);

		const result = await harness.client.callTool({
			name: "press_keys",
			arguments: { app: "Finder", observation_token: token, keys: ["return"] },
		});

		expect(result.isError).toBeFalsy();
		expect(harness.computer.effects).toContainEqual({ kind: "key", key: "return" });
	});
});

describe("#given a run_steps click on one Finder row that selects another row", () => {
	it("#when Return follows in the batch #then it is refused because the clicked row is not the selected one", async () => {
		class SnappingFinder extends FakeGuardedComputer {
			override async performAction(pid: number, observedId: number, action: string): Promise<void> {
				await super.performAction(pid, observedId, action);
				showList(this, FILES, ["trip_research.txt"]);
			}
		}
		const computer = new SnappingFinder();
		computer.rowsPressable = true;
		showList(computer, FILES, []);
		for (const element of computer.extraElements) {
			if (element.role === "AXRow") element.actions = ["AXPress", "AXOpen"];
		}
		const harness = await start(computer);
		const token = await observe(harness);

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "run_steps",
				arguments: {
					app: "Finder",
					observation_token: token,
					steps: [
						{ type: "click", element_index: "410" },
						{ type: "press_keys", keys: ["return"] },
					],
				},
			}),
		);

		const steps = JSON.stringify(payload);
		expect(steps).toContain("Repairs_2026");
		expect(steps).toContain("trip_research.txt");
		expect(computer.effects.some((effect) => effect.kind === "key")).toBe(false);
	});
});

describe("#given selected Finder files dragged onto a folder row", () => {
	const dragOnto = {
		from_x: 100,
		from_y: 260,
		to_x: 100,
		to_y: 220,
	};

	it("#when Finder still lists every dragged file afterwards #then the drag reports no_change with the files", async () => {
		const harness = await start();
		showList(harness.computer, FILES, ["notes.txt"]);
		const token = await observe(harness);

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "drag",
				arguments: { app: "Finder", observation_token: token, ...dragOnto },
			}),
		);

		expect(payload).toMatchObject({ effect: "no_change", dragged_items: { items: ["notes.txt"], moved: false } });
	});

	it("#when the dragged file left the list #then the drag reports that it moved", async () => {
		class MovingFinder extends FakeGuardedComputer {
			override async drag(options: Parameters<FakeGuardedComputer["drag"]>[0]): Promise<void> {
				await super.drag(options);
				showList(this, ["Repairs_2026", "trip_research.txt"], []);
			}
		}
		const harness = await start(new MovingFinder());
		showList(harness.computer, FILES, ["notes.txt"]);
		const token = await observe(harness);

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "drag",
				arguments: { app: "Finder", observation_token: token, ...dragOnto },
			}),
		);

		expect(payload).toMatchObject({ dragged_items: { items: ["notes.txt"], moved: true, to: "Repairs_2026" } });
		expect(payload["effect"]).not.toBe("no_change");
	});
});

const EDITOR = 590;

/**
 * Finder's list as read live: each row holds a name cell with the name field, then a date cell. While a row is renamed
 * its name cell is empty and the editor is a text field outside the window's tree, drawn over the row.
 */
function liveFinderList(
	names: readonly string[],
	selected: readonly string[],
	editing?: { readonly row: string; readonly value: string },
): AXTreeElement[] {
	const elements: AXTreeElement[] = [];
	for (const [index, name] of names.entries()) {
		const row = 510 + index * 10;
		const frame = { x: 164, y: 121 + index * 20, width: 756, height: 20 };
		const renamed = editing?.row === name;
		elements.push(
			{
				id: row,
				role: "AXRow",
				label: null,
				value: null,
				frame,
				actions: ["AXShowDefaultUI", "AXShowAlternateUI"],
				children: [row + 1, row + 3],
				...(selected.includes(name) ? { selected: true as const } : {}),
			},
			{
				id: row + 1,
				role: "AXCell",
				label: null,
				value: null,
				frame: { ...frame, x: 190, width: 321 },
				actions: ["AXOpen"],
				children: renamed ? [] : [row + 2],
			},
			{
				id: row + 3,
				role: "AXCell",
				label: null,
				value: null,
				frame: { ...frame, x: 511, width: 181 },
				actions: [],
				children: [row + 4],
			},
			{
				id: row + 4,
				role: "AXStaticText",
				label: null,
				value: "Today at 8:14 AM",
				frame: { ...frame, x: 517, width: 169 },
				actions: [],
				children: [],
			},
		);
		if (renamed) {
			elements.push({
				id: EDITOR,
				role: "AXTextField",
				label: null,
				value: editing.value,
				frame: { x: 210, y: frame.y + 2, width: 56, height: 17 },
				actions: [],
				children: [],
			});
		} else {
			elements.push({
				id: row + 2,
				role: "AXTextField",
				label: null,
				value: name,
				frame: { ...frame, x: 210, width: 60 },
				actions: ["AXOpen", "AXShowMenu", "AXConfirm"],
				children: [],
			});
		}
	}
	return elements;
}

const LIVE = ["alpha.txt", "Budget", "notes.txt", "Raw"] as const;
const rowId = (name: (typeof LIVE)[number]): number => 510 + LIVE.indexOf(name) * 10;

/** Finder as it behaved live: select moves the selection, File > Rename opens the editor, Return commits what it holds. */
class LiveFinder extends FakeGuardedComputer {
	names: string[] = [...LIVE];
	selection: string[] = [];
	editing: { row: string; value: string } | undefined;
	/** A popup over the editor takes Return, so the name stays uncommitted. */
	popupTakesReturn = false;
	/** The selection another agent's click leaves behind right after this session's select. */
	snapsTo: string | undefined;
	/** File > Rename opens the selected item's editor; Finder told it is not active right after the press opens none. */
	renameOpensEditor = true;

	show(): void {
		this.extraElements.splice(
			0,
			this.extraElements.length,
			...liveFinderList(this.names, this.selection, this.editing),
		);
	}

	override async performAction(pid: number, observedId: number, action: string): Promise<void> {
		await super.performAction(pid, observedId, action);
		const name = this.names[(observedId - 510) / 10];
		if (name === undefined) return;
		if (action === "select") this.selection = [name];
		if (action === "select_add") this.selection = [...this.selection, name];
		if (this.snapsTo !== undefined) this.selection = [this.snapsTo];
		this.show();
	}

	override async invokeMenu(pid: number, path: readonly string[]) {
		const result = await super.invokeMenu(pid, path);
		const [row] = this.selection;
		if (path.at(-1) === "Rename" && row !== undefined && this.renameOpensEditor) {
			this.editing = { row, value: row };
			this.show();
		}
		return result;
	}

	override async setValue(pid: number, id: number, value: string): Promise<void> {
		await super.setValue(pid, id, value);
		if (id === EDITOR && this.editing !== undefined) {
			this.editing = { ...this.editing, value };
			this.show();
		}
	}

	override async key(key: string): Promise<void> {
		await super.key(key);
		const editing = this.editing;
		if (key !== "return" || editing === undefined || this.popupTakesReturn) return;
		this.names = this.names.map((name) => (name === editing.row ? editing.value : name));
		this.selection = [editing.value];
		this.editing = undefined;
		this.show();
	}
}

async function liveFinder(selection: readonly string[]) {
	const computer = new LiveFinder();
	computer.selection = [...selection];
	computer.show();
	return { ...(await start(computer)), computer };
}

function runSteps(harness: Pick<Awaited<ReturnType<typeof start>>, "client">, token: string, steps: readonly object[]) {
	return harness.client.callTool({
		name: "run_steps",
		arguments: { app: "Finder", observation_token: token, steps },
	});
}

describe("#given Finder with Raw selected when it was observed", () => {
	it("#when one batch selects Budget and then runs File > Open #then the menu acts on the row the batch selected", async () => {
		const harness = await liveFinder(["Raw"]);
		const token = await observe(harness);

		const payload = jsonPayload(
			await runSteps(harness, token, [
				{ type: "perform_secondary_action", element_index: String(rowId("Budget")), action: "select" },
				{ type: "invoke_menu", path: ["File", "Open"] },
			]),
		);

		expect(payload["runSteps"]).not.toHaveProperty("refused");
		expect(harness.computer.effects).toContainEqual({ kind: "invokeMenu", pid: 1234, path: ["File", "Open"] });
	});

	it("#when the batch adds a second row with select_add #then Move to Trash acts on both rows", async () => {
		const harness = await liveFinder(["Raw"]);
		const token = await observe(harness);

		const payload = jsonPayload(
			await runSteps(harness, token, [
				{ type: "perform_secondary_action", element_index: String(rowId("alpha.txt")), action: "select" },
				{ type: "perform_secondary_action", element_index: String(rowId("notes.txt")), action: "select_add" },
				{ type: "invoke_menu", path: ["File", "Move to Trash"] },
			]),
		);

		expect(payload["runSteps"]).not.toHaveProperty("refused");
		expect(harness.computer.effects.some((effect) => effect.kind === "invokeMenu")).toBe(true);
	});

	it("#when another agent's click moves the selection after the batch's select #then File > Open is refused naming the row the batch selected", async () => {
		const computer = new LiveFinder();
		computer.selection = ["Raw"];
		computer.snapsTo = "alpha.txt";
		computer.show();
		const harness = await start(computer);
		const token = await observe(harness);

		const payload = jsonPayload(
			await runSteps(harness, token, [
				{ type: "perform_secondary_action", element_index: String(rowId("Budget")), action: "select" },
				{ type: "invoke_menu", path: ["File", "Open"] },
			]),
		);

		expect(payload["runSteps"]).toMatchObject({ refused: "finder-selection-moved" });
		expect(JSON.stringify(payload)).toContain('\\"Budget\\" was targeted');
		expect(computer.effects.some((effect) => effect.kind === "invokeMenu")).toBe(false);
	});
});

describe("#given a Finder name being edited: the row's name cell is empty and the next text in the row is its date", () => {
	it("#when the batch that started the rename presses Return #then the key commits the name instead of being refused", async () => {
		const harness = await liveFinder(["notes.txt"]);
		const token = await observe(harness);

		const payload = jsonPayload(
			await runSteps(harness, token, [
				{ type: "invoke_menu", path: ["File", "Rename"] },
				{ type: "set_value", target: { role: "TextField", value_contains: "notes.txt" }, value: "minutes.txt" },
				{ type: "press_keys", keys: "return" },
			]),
		);

		expect(payload["runSteps"]).not.toHaveProperty("refused");
		expect(harness.computer.effects).toContainEqual({ kind: "key", key: "return" });
		expect(harness.computer.names).toContain("minutes.txt");
	});

	it("#when Return is pressed from an observation taken before the rename began #then it is not refused over the date cell", async () => {
		const harness = await liveFinder(["notes.txt"]);
		const token = await observe(harness);
		harness.computer.editing = { row: "notes.txt", value: "minutes.txt" };
		harness.computer.show();

		const result = await harness.client.callTool({
			name: "press_keys",
			arguments: { app: "Finder", observation_token: token, keys: "return" },
		});

		expect(result.isError).toBeFalsy();
		expect(JSON.stringify(result.content)).not.toContain("Today at 8:14 AM");
		expect(harness.computer.effects).toContainEqual({ kind: "key", key: "return" });
	});

	it("#when a file command follows the committed rename in the same batch #then it acts on the renamed file", async () => {
		const harness = await liveFinder(["notes.txt"]);
		const token = await observe(harness);

		const payload = jsonPayload(
			await runSteps(harness, token, [
				{ type: "invoke_menu", path: ["File", "Rename"] },
				{ type: "set_value", target: { role: "TextField", value_contains: "notes.txt" }, value: "minutes.txt" },
				{ type: "press_keys", keys: "return" },
				{ type: "invoke_menu", path: ["File", "Open"] },
			]),
		);

		expect(payload["runSteps"]).not.toHaveProperty("refused");
		expect(harness.computer.effects).toContainEqual({ kind: "invokeMenu", pid: 1234, path: ["File", "Open"] });
	});

	it("#when the selection is read while the name is edited #then the row is named by its editor, never by its date", async () => {
		const harness = await liveFinder(["notes.txt"]);
		harness.computer.editing = { row: "notes.txt", value: "notes.txt" };
		harness.computer.show();
		const token = await observe(harness);
		harness.computer.selection = ["Raw"];
		harness.computer.editing = undefined;
		harness.computer.show();

		const result = await harness.client.callTool({
			name: "invoke_menu",
			arguments: { app: "Finder", observation_token: token, path: ["File", "Open"] },
		});

		expect(result.isError).toBe(true);
		const text = JSON.stringify(result.content);
		expect(text).toContain("notes.txt");
		expect(text).not.toContain("Today at 8:14 AM");
	});
});

describe("#given a popup over Finder's name editor that takes Return, so the name stays uncommitted", () => {
	async function editing() {
		const harness = await liveFinder(["notes.txt"]);
		harness.computer.editing = { row: "notes.txt", value: "minutes.txt" };
		harness.computer.popupTakesReturn = true;
		harness.computer.show();
		return harness;
	}

	it("#when press_keys sends Return #then the reply says the rename is still pending and names the edited value", async () => {
		const harness = await editing();
		const token = await observe(harness);

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "press_keys",
				arguments: { app: "Finder", observation_token: token, keys: "return" },
			}),
		);

		expect(payload["rename_pending"]).toMatchObject({ name: "minutes.txt" });
	});

	it("#when a run_steps batch ends on that Return #then its report carries the same warning", async () => {
		const harness = await editing();
		const token = await observe(harness);

		const payload = jsonPayload(await runSteps(harness, token, [{ type: "press_keys", keys: "return" }]));

		expect(payload["runSteps"]).toMatchObject({ rename_pending: { name: "minutes.txt" } });
	});

	it("#when Return commits the name #then no warning is added", async () => {
		const harness = await editing();
		harness.computer.popupTakesReturn = false;
		const token = await observe(harness);

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "press_keys",
				arguments: { app: "Finder", observation_token: token, keys: "return" },
			}),
		);

		expect(payload).not.toHaveProperty("rename_pending");
		expect(harness.computer.names).toContain("minutes.txt");
	});
});

/** Finder whose list rows hold their names in text fields (row 410 + 10n, its cell +1, its name field +2). */
class RowFieldFinder extends FakeGuardedComputer {
	async rowTextField(_pid: number, elementIndex: number): Promise<boolean> {
		return elementIndex >= 410 && elementIndex % 10 === 2;
	}
}

describe("#given a Finder list row whose name is a text field, which an accessibility press does not select", () => {
	it("#when the name is clicked #then the row's own select action selects it instead of a press that does nothing", async () => {
		const computer = new RowFieldFinder();
		showList(computer, ["alpha.txt", "notes.txt"], []);
		const harness = await start(computer);
		const token = await observe(harness);

		await harness.client.callTool({
			name: "click",
			arguments: { app: "Finder", observation_token: token, element_index: 422 },
		});

		expect(computer.effects.filter((effect) => effect.kind === "performAction")).toEqual([
			{ kind: "performAction", pid: 1234, id: 422, action: "select" },
		]);
	});

	it("#when a button outside the rows is clicked #then it is still pressed", async () => {
		const computer = new RowFieldFinder();
		showList(computer, ["alpha.txt"], []);
		const harness = await start(computer);
		const token = await observe(harness);

		await harness.client.callTool({
			name: "click",
			arguments: { app: "Finder", observation_token: token, element_index: 9 },
		});

		expect(computer.effects.filter((effect) => effect.kind === "performAction")).toEqual([
			{ kind: "performAction", pid: 1234, id: 9, action: "AXPress" },
		]);
	});
});

describe("#given Finder's alert about the name's extension, put up by Return over its name editor", () => {
	it("#when press_keys sends Return #then the pending rename names that alert as what holds it, not a popup", async () => {
		const harness = await liveFinder(["notes.txt"]);
		harness.computer.editing = { row: "notes.txt", value: "minutes" };
		harness.computer.popupTakesReturn = true;
		harness.computer.show();
		const token = await observe(harness);
		harness.computer.stateExtras = {
			focusedDialog: { windowId: 612, role: "AXDialog", title: "Are you sure you want to remove the extension?" },
		};

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "press_keys",
				arguments: { app: "Finder", observation_token: token, keys: "return" },
			}),
		);

		expect(payload["rename_pending"]).toMatchObject({
			name: "minutes",
			blocked_by: { window_id: 612, role: "AXDialog" },
		});
	});
});

describe("#given Finder making a new folder from its toolbar's New Folder button", () => {
	it("#when the click opens no name editor (as in the background) #then the reply says so and names File > Rename's way", async () => {
		const harness = await liveFinder(["notes.txt"]);
		harness.computer.elementLabelOverrides.set(9, "New Folder");
		const token = await observe(harness);

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "click",
				arguments: { app: "Finder", observation_token: token, element_index: 9 },
			}),
		);

		expect(payload["name_editor"]).toBe("closed");
		expect(typeof payload["name_editor_hint"]).toBe("string");
		expect(payload).not.toHaveProperty("rename_pending");
	});

	it("#when File > New Folder leaves the editor open #then the reply says it is open, with no pending rename (no Return was pressed)", async () => {
		const harness = await liveFinder(["notes.txt"]);
		const token = await observe(harness);
		harness.computer.names = [...harness.computer.names, "untitled folder"];
		harness.computer.editing = { row: "untitled folder", value: "untitled folder" };
		harness.computer.show();

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "invoke_menu",
				arguments: { app: "Finder", observation_token: token, path: ["File", "New Folder"] },
			}),
		);

		expect(payload["name_editor"]).toBe("open");
		expect(payload).not.toHaveProperty("rename_pending");
	});
});

describe("#given Finder renaming its selected item with File > Rename", () => {
	it("#when the command opens the item's name editor #then the reply says the editor is open", async () => {
		const harness = await liveFinder(["notes.txt"]);
		const token = await observe(harness);
		harness.computer.editing = { row: "notes.txt", value: "notes.txt" };
		harness.computer.show();

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "invoke_menu",
				arguments: { app: "Finder", observation_token: token, path: ["File", "Rename"] },
			}),
		);

		expect(payload["name_editor"]).toBe("open");
		expect(payload["name_editor_hint"]).toContain("Return");
	});

	it("#when no editor opens #then the reply says so instead of leaving it to be guessed from no_change", async () => {
		const harness = await liveFinder(["notes.txt"]);
		harness.computer.renameOpensEditor = false;
		const token = await observe(harness);

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "invoke_menu",
				arguments: { app: "Finder", observation_token: token, path: ["File", "Rename"] },
			}),
		);

		expect(payload["name_editor"]).toBe("closed");
		expect(payload["name_editor_hint"]).toContain("File > Rename");
	});
});

describe("#given a Finder drag of notes.txt onto the Repairs_2026 row, whose list lags behind the move", () => {
	const dragOnto = { from_x: 100, from_y: 260, to_x: 100, to_y: 220 };
	let folder: string | undefined;

	afterEach(() => {
		if (folder !== undefined) rmSync(folder, { recursive: true, force: true });
		folder = undefined;
	});

	it("#when the file is in the folder it was dropped on while the list still shows it #then the drag reports that it moved", async () => {
		const shown = mkdtempSync(join(tmpdir(), "opencua-drag-"));
		folder = shown;
		mkdirSync(join(shown, "Repairs_2026"));
		class LaggingFinder extends FakeGuardedComputer {
			documentFile(): string {
				return shown;
			}

			override async drag(options: Parameters<FakeGuardedComputer["drag"]>[0]): Promise<void> {
				await super.drag(options);
				writeFileSync(join(shown, "Repairs_2026", "notes.txt"), "notes");
			}
		}
		const harness = await start(new LaggingFinder());
		showList(harness.computer, FILES, ["notes.txt"]);
		const token = await observe(harness);

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "drag",
				arguments: { app: "Finder", observation_token: token, ...dragOnto },
			}),
		);

		expect(payload).toMatchObject({ dragged_items: { items: ["notes.txt"], moved: true, to: "Repairs_2026" } });
		expect(payload["effect"]).not.toBe("no_change");
	});

	it("#when the file leaves the list a moment after the drag returned #then a run_steps drag reports that it moved", async () => {
		class LateFinder extends FakeGuardedComputer {
			override async drag(options: Parameters<FakeGuardedComputer["drag"]>[0]): Promise<void> {
				await super.drag(options);
				setTimeout(() => showList(this, ["Repairs_2026", "trip_research.txt"], []), 60);
			}
		}
		const harness = await start(new LateFinder());
		showList(harness.computer, FILES, ["notes.txt"]);
		const token = await observe(harness);

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "run_steps",
				arguments: { app: "Finder", observation_token: token, steps: [{ type: "drag", ...dragOnto }] },
			}),
		);

		expect(JSON.stringify(payload)).not.toContain("nothing moved");
		expect(payload["runSteps"]).toMatchObject({
			steps: [{ status: "dispatched", detail: { dragged_items: { moved: true, to: "Repairs_2026" } } }],
		});
	});
});

describe("#given Finder with alpha.txt selected, and an agent command-clicking notes.txt to add it", () => {
	it("#when the row's name field is command-clicked by id #then the row joins the selection through select_add, with no pointer click", async () => {
		const computer = new RowFieldFinder();
		showList(computer, ["alpha.txt", "notes.txt"], ["alpha.txt"]);
		computer.elementFrames.set(422, { x: 0, y: 240, width: 400, height: 40 });
		const harness = await start(computer);
		const token = await observe(harness);

		await harness.client.callTool({
			name: "click",
			arguments: { app: "Finder", observation_token: token, element_index: 422, modifiers: ["cmd"] },
		});

		expect(computer.effects).toContainEqual({ kind: "performAction", pid: 1234, id: 422, action: "select_add" });
		expect(computer.effects.filter((effect) => effect.kind === "click")).toEqual([]);
	});

	it("#when a pointer command-click on the row replaces the selection instead #then the step fails saying so, never an observed change", async () => {
		class ReplacingFinder extends RowFieldFinder {
			override async click(
				point: Parameters<FakeGuardedComputer["click"]>[0],
				options?: Parameters<FakeGuardedComputer["click"]>[1],
			) {
				await super.click(point, options);
				showList(this, ["alpha.txt", "notes.txt"], ["notes.txt"]);
			}
		}
		const computer = new ReplacingFinder();
		showList(computer, ["alpha.txt", "notes.txt"], ["alpha.txt"]);
		computer.elementFrames.set(420, { x: 0, y: 240, width: 400, height: 40 });
		const harness = await start(computer);
		const token = await observe(harness);

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "run_steps",
				arguments: {
					app: "Finder",
					observation_token: token,
					steps: [{ type: "click", element_index: "420", modifiers: ["command"] }],
				},
			}),
		);

		expect(payload["runSteps"]).toMatchObject({
			steps: [{ status: "failed", reason: expect.stringContaining("replaced the selection") }],
		});
		expect(payload["effect"]).not.toBe("observed_change");
	});
});

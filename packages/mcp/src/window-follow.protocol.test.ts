import { afterEach, describe, expect, it } from "bun:test";
import type { AppState, AppStateOptions, TopLevelWindow, TopLevelWindowOptions } from "@opencua/core";
import { windowNotAccessible } from "@opencua/core";
import { setCleanupDepsForTesting } from "./cleanup-ledger.js";
import { createHarness, jsonPayload } from "./protocol-client-harness.js";
import { type Effect, FakeGuardedComputer } from "./protocol-test-harness.js";

let closeHarness: (() => Promise<void>) | undefined;

afterEach(async () => {
	if (closeHarness !== undefined) {
		await closeHarness();
		closeHarness = undefined;
	}
});

const BOUNDS = { x: 300, y: 150, width: 1000, height: 800 };
const DOCUMENT = 71;

interface Dialog {
	readonly role: string;
	readonly title: string;
	readonly ownerWindowId?: number;
	readonly filePanel?: "open" | "save";
}

/**
 * TextEdit with one document (71). A key press, an element action or a menu command runs `onKey` first, as the app
 * would react to it: open or close windows and move its focus. A read of a closed window fails as the native driver's
 * does. A window closed with `linger` stays in the listing ordered out on no Space, as background delivery's
 * all-windows listing still shows a window AppKit has just closed; `focused` 0 is an app with no focused window.
 */
class DialogApp extends FakeGuardedComputer {
	readonly titles = new Map<number, string>([[DOCUMENT, "notes.txt"]]);
	readonly open = new Set<number>([DOCUMENT]);
	readonly lingering = new Set<number>();
	readonly dialogs = new Map<number, Dialog>();
	focused = DOCUMENT;
	/** The window that takes the app's focus right after the next read: a panel the app shows after answering the press. */
	focusAfterRead: number | undefined;
	onKey: ((key: string) => void) | undefined;

	constructor() {
		super();
		this.inputGate = async (effect: Effect) => {
			if (effect.kind === "key") this.onKey?.(effect.key);
		};
	}

	override async performAction(pid: number, observedId: number, action: string): Promise<void> {
		this.onKey?.(action);
		await super.performAction(pid, observedId, action);
	}

	override async invokeMenu(pid: number, path: readonly string[]) {
		this.onKey?.(path.join(" > "));
		return await super.invokeMenu(pid, path);
	}

	override async getAppState(targetPid = 1234, options?: AppStateOptions): Promise<AppState> {
		const id = options?.windowId ?? this.focused;
		const appOnly = options?.appOnly === true;
		if (!appOnly && !this.open.has(id)) {
			this.stateOptions.push(options);
			throw new Error(`No visible target window available for pid ${targetPid}`);
		}
		if (!appOnly) this.windowId = id;
		const dialog = this.dialogs.get(this.focused);
		const state = await super.getAppState(targetPid, options);
		if (this.focusAfterRead !== undefined) {
			this.focused = this.focusAfterRead;
			this.focusAfterRead = undefined;
		}
		return {
			...state,
			...(appOnly ? {} : { windowId: id, windowTitle: this.titles.get(id) ?? "" }),
			windowCandidates: [...this.open].map((open) => ({
				id: open,
				title: this.titles.get(open) ?? "",
				bounds: BOUNDS,
			})),
			...(dialog === undefined ? {} : { focusedDialog: { windowId: this.focused, ...dialog } }),
		};
	}

	openWindow(id: number, title: string, dialog?: Dialog): void {
		this.open.add(id);
		// AppKit shows a closed sheet or panel again under its old window id (Go to Folder, an Open panel).
		this.lingering.delete(id);
		this.titles.set(id, title);
		if (dialog !== undefined) this.dialogs.set(id, dialog);
		this.focused = id;
	}

	closeWindow(id: number, focus: number, linger = false): void {
		this.open.delete(id);
		this.dialogs.delete(id);
		if (linger) this.lingering.add(id);
		this.focused = focus;
	}
}

async function start() {
	const computer = new DialogApp();
	const listed = (id: number) => ({
		id,
		ownerPid: 1234,
		ownerName: "TextEdit",
		title: computer.titles.get(id) ?? "",
		bounds: BOUNDS,
	});
	const probe = async (): Promise<readonly TopLevelWindow[]> => [
		...[...computer.open].map((id) => ({ ...listed(id), space: { spaceIds: [1], current: true } })),
		...[...computer.lingering].map(listed),
	];
	const harness = await createHarness(computer, probe);
	closeHarness = harness.close;
	return { harness, computer };
}

type Started = Awaited<ReturnType<typeof start>>;
type Harness = Started["harness"];

async function observeWindow(harness: Harness, windowId: number): Promise<Record<string, unknown>> {
	return jsonPayload(
		await harness.client.callTool({ name: "get_app_state", arguments: { app: "Finder", window_id: windowId } }),
	);
}

/** The session's own action opens window `id` beside the document; the app's focus then returns to the document. */
async function openOwnWindow({ harness, computer }: Started, id: number, title: string): Promise<void> {
	const observed = await observeWindow(harness, DOCUMENT);
	computer.onKey = () => computer.openWindow(id, title);
	const created = await pressKeys(harness, observed["observation_token"], "cmd+n");
	expect(created["new_windows"]).toEqual([expect.objectContaining({ window_id: id })]);
	computer.onKey = undefined;
	computer.focused = DOCUMENT;
}

async function invokeMenu(harness: Harness, token: unknown, path: readonly string[]): Promise<Record<string, unknown>> {
	return jsonPayload(
		await harness.client.callTool({
			name: "invoke_menu",
			arguments: { app: "Finder", observation_token: token, path },
		}),
	);
}

async function pressKeys(harness: Harness, token: unknown, keys: string): Promise<Record<string, unknown>> {
	return jsonPayload(
		await harness.client.callTool({
			name: "press_keys",
			arguments: { app: "Finder", observation_token: token, keys },
		}),
	);
}

describe("#given an agent bound to a document window", () => {
	it("#when its action opens an app-modal dialog #then reads and input follow the dialog and the reply says so", async () => {
		const { harness, computer } = await start();
		computer.onKey = () => computer.openWindow(80, "Open", { role: "AXDialog", title: "Open" });
		const observed = await observeWindow(harness, DOCUMENT);

		const opened = await pressKeys(harness, observed["observation_token"], "cmd+o");
		const inDialog = await pressKeys(harness, opened["observation_token"], "cmd+shift+g");

		expect(opened).toMatchObject({
			followed_window: { window_id: 80, title: "Open", role: "AXDialog", reason: "dialog_opened" },
			windowId: 80,
			paused: false,
			effect: "observed_change",
		});
		expect(opened["observation_token"]).toEqual(expect.any(String));
		expect(opened["new_windows"]).toEqual([]);
		expect(inDialog).toMatchObject({ actionDispatched: true, paused: false });
		expect(computer.targetedInputs.map((input) => input.windowId)).toEqual([DOCUMENT, 80]);
	});

	it("#when a sheet of that window takes focus #then the reply names the sheet and reads stay on the document", async () => {
		const { harness, computer } = await start();
		computer.onKey = () =>
			computer.openWindow(81, "Save", { role: "AXSheet", title: "Save", ownerWindowId: DOCUMENT });
		const observed = await observeWindow(harness, DOCUMENT);

		const sheet = await pressKeys(harness, observed["observation_token"], "cmd+shift+s");

		expect(sheet).toMatchObject({
			followed_window: { window_id: 81, title: "Save", role: "AXSheet", reason: "dialog_opened" },
			windowId: DOCUMENT,
			paused: false,
		});
		expect(sheet["observation_token"]).toEqual(expect.any(String));
		expect(computer.stateOptions.at(-1)?.windowId).toBe(DOCUMENT);
	});

	it("#when its action opens a new document window #then the reply lists it in new_windows and stays bound", async () => {
		const { harness, computer } = await start();
		computer.onKey = () => computer.openWindow(82, "Untitled 2");
		const observed = await observeWindow(harness, DOCUMENT);

		const created = await pressKeys(harness, observed["observation_token"], "cmd+n");

		expect(created).toMatchObject({
			new_windows: [{ window_id: 82, title: "Untitled 2", app: "TextEdit" }],
			windowId: DOCUMENT,
		});
		expect(created).not.toHaveProperty("followed_window");
		expect(computer.stateOptions.at(-1)?.windowId).toBe(DOCUMENT);
	});

	it("#when its menu command opens an Open panel that takes focus only after the first read #then the panel is followed", async () => {
		const { harness, computer } = await start();
		computer.onKey = () => {
			computer.openWindow(80, "Open", { role: "AXWindow", title: "Open" });
			computer.focused = DOCUMENT;
			computer.focusAfterRead = 80;
		};
		const observed = await observeWindow(harness, DOCUMENT);

		const opened = await invokeMenu(harness, observed["observation_token"], ["File", "Open…"]);

		expect(opened).toMatchObject({
			followed_window: { window_id: 80, title: "Open", reason: "dialog_opened" },
			windowId: 80,
		});
		expect(opened["new_windows"]).toEqual([]);
	});

	it("#when its action opens the same sheet again and again under its reused window id #then every opening is reported", async () => {
		const { harness, computer } = await start();
		let token = (await observeWindow(harness, DOCUMENT))["observation_token"];

		for (let round = 0; round < 3; round += 1) {
			computer.onKey = () =>
				computer.openWindow(81, "Go to Folder", {
					role: "AXSheet",
					title: "Go to Folder",
					ownerWindowId: DOCUMENT,
				});
			const opened = await pressKeys(harness, token, "cmd+shift+g");
			expect(opened).toMatchObject({ followed_window: { window_id: 81, reason: "dialog_opened" } });
			computer.onKey = () => computer.closeWindow(81, DOCUMENT, true);
			const closed = await pressKeys(harness, opened["observation_token"], "Escape");
			token = closed["observation_token"];
		}
	});
});

describe("#given a Save sheet open on the document", () => {
	it("#when a key opens Go to Folder on the Save sheet #then the reply names that sheet as opened", async () => {
		const { harness, computer } = await start();
		computer.openWindow(81, "Save", { role: "AXSheet", title: "Save", ownerWindowId: DOCUMENT });
		const observed = await observeWindow(harness, DOCUMENT);
		computer.onKey = () =>
			computer.openWindow(86, "Go to Folder", { role: "AXSheet", title: "Go to Folder", ownerWindowId: 81 });

		const opened = await pressKeys(harness, observed["observation_token"], "cmd+shift+g");

		expect(opened).toMatchObject({
			followed_window: { window_id: 86, title: "Go to Folder", reason: "dialog_opened" },
			windowId: DOCUMENT,
		});
	});

	it("#when Go to Folder, observed by its own id, closes #then the session returns to the Save sheet still open", async () => {
		const { harness, computer } = await start();
		computer.openWindow(81, "Save", { role: "AXSheet", title: "Save", ownerWindowId: DOCUMENT });
		computer.openWindow(86, "Go to Folder", { role: "AXSheet", title: "Go to Folder", ownerWindowId: 81 });
		const goTo = await observeWindow(harness, 86);
		computer.onKey = () => computer.closeWindow(86, 81);

		const closed = await pressKeys(harness, goTo["observation_token"], "Escape");

		expect(closed).toMatchObject({ followed_window: { window_id: 81, reason: "dialog_closed" }, windowId: 81 });
	});
});

describe("#given an agent bound to a dialog it observed directly, never followed into", () => {
	it("#when its action closes the dialog and only windows it did not open remain #then none is followed and the reply says the dialog closed", async () => {
		const { harness, computer } = await start();
		computer.openWindow(80, "Go to Folder", { role: "AXDialog", title: "Go to Folder" });
		const dialog = await observeWindow(harness, 80);
		computer.onKey = () => computer.closeWindow(80, DOCUMENT);

		const closed = await pressKeys(harness, dialog["observation_token"], "Escape");

		expect(closed).not.toHaveProperty("followed_window");
		expect(closed["bound_window_closed"]).toEqual({ window_id: 80, reason: "dialog_closed" });
		expect(closed).toMatchObject({ appOnly: true, paused: false });
		expect(closed).not.toHaveProperty("windowless");
		expect(computer.stateOptions.some((options) => options?.windowId === DOCUMENT)).toBe(false);
	});
});

describe("#given an agent bound to a sheet or dialog of a document", () => {
	it("returns to the originating document after clicking Save even when another document takes focus", async () => {
		const { harness, computer } = await start();
		computer.openWindow(83, "notes.txt");
		computer.focused = DOCUMENT;
		const document = await observeWindow(harness, DOCUMENT);
		const saveButton = 30;
		computer.onKey = () => {
			computer.openWindow(81, "Save", { role: "AXWindow", title: "Save", filePanel: "save" });
			computer.extraElements.push({
				id: saveButton,
				role: "AXButton",
				label: "Save",
				value: null,
				frame: { x: 400, y: 350, width: 60, height: 24 },
				actions: ["AXPress"],
				children: [],
			});
		};
		const panel = await pressKeys(harness, document["observation_token"], "cmd+s");
		computer.onKey = () => {
			computer.closeWindow(81, 83);
			computer.extraElements.length = 0;
		};
		const closed = jsonPayload(
			await harness.client.callTool({
				name: "click",
				arguments: { app: "Finder", observation_token: panel["observation_token"], element_index: `${saveButton}` },
			}),
		);
		expect(computer.effects.filter((effect) => effect.kind === "performAction")).toEqual([
			{ kind: "performAction", pid: 1234, id: saveButton, action: "AXPress" },
		]);
		expect(closed).toMatchObject({ windowId: DOCUMENT, followed_window: { window_id: DOCUMENT } });
		expect(computer.stateOptions.some((options) => options?.windowId === 83)).toBe(false);
	});

	it("does not follow a new unrelated document when Save closes with its owner", async () => {
		const { harness, computer } = await start();
		const observed = await observeWindow(harness, DOCUMENT);
		computer.onKey = () => computer.openWindow(81, "Save", { role: "AXWindow", title: "Save", filePanel: "save" });
		const panel = await pressKeys(harness, observed["observation_token"], "cmd+s");
		expect(panel).toMatchObject({ followed_window: { window_id: 81 } });
		computer.onKey = () => {
			computer.closeWindow(81, DOCUMENT);
			computer.closeWindow(DOCUMENT, 0);
			computer.openWindow(94, "unrelated.txt");
		};
		const closed = await pressKeys(harness, panel["observation_token"], "Return");
		expect(closed["bound_window_closed"]).toMatchObject({ window_id: 81 });
		expect(closed).not.toHaveProperty("followed_window");
		expect(computer.stateOptions.some((options) => options?.windowId === 94)).toBe(false);
	});

	it("#when its action closes the sheet #then the outcome is read and verified on the owner without pausing", async () => {
		const { harness, computer } = await start();
		computer.openWindow(81, "Save", { role: "AXSheet", title: "Save", ownerWindowId: DOCUMENT });
		const sheet = await observeWindow(harness, 81);
		computer.onKey = () => computer.closeWindow(81, DOCUMENT);

		const saved = await pressKeys(harness, sheet["observation_token"], "Return");

		expect(saved).toMatchObject({
			followed_window: { window_id: DOCUMENT, title: "notes.txt", reason: "dialog_closed" },
			windowId: DOCUMENT,
			paused: false,
			needsExplicitObservation: false,
			effect: "observed_change",
		});
		expect(saved["observation_token"]).toEqual(expect.any(String));
		expect(computer.stateOptions.at(-1)?.windowId).toBe(DOCUMENT);
	});

	it("#when a followed dialog closes #then the session returns to the window that opened it", async () => {
		const { harness, computer } = await start();
		computer.openWindow(83, "notes 2.txt");
		computer.focused = DOCUMENT;
		computer.onKey = () => computer.openWindow(80, "Open", { role: "AXDialog", title: "Open" });
		const observed = await observeWindow(harness, DOCUMENT);
		const opened = await pressKeys(harness, observed["observation_token"], "cmd+o");
		computer.onKey = () => computer.closeWindow(80, 83);

		const closed = await pressKeys(harness, opened["observation_token"], "Escape");

		expect(closed).toMatchObject({
			followed_window: { window_id: DOCUMENT, reason: "dialog_closed" },
			windowId: DOCUMENT,
			paused: false,
		});
	});
});

describe("#given background delivery's listing, where a closed document lingers ordered out on no Space", () => {
	const OTHER = 83;

	async function twoDocuments(focusAfterClose = OTHER) {
		const started = await start();
		await openOwnWindow(started, OTHER, "other.txt");
		started.computer.onKey = () => started.computer.closeWindow(DOCUMENT, focusAfterClose, true);
		return started;
	}

	const followedOther = {
		followed_window: { window_id: OTHER, title: "other.txt", reason: "window_closed" },
		windowId: OTHER,
		paused: false,
		effect: "observed_change",
	};

	it("#when a key closes the observed document #then the session follows the app's focused window instead of pausing", async () => {
		const { harness } = await twoDocuments();
		const observed = jsonPayload(
			await harness.client.callTool({ name: "get_app_state", arguments: { app: "Finder" } }),
		);

		const closed = await pressKeys(harness, observed["observation_token"], "cmd+w");

		expect(closed).toMatchObject(followedOther);
		expect(closed["observation_token"]).toEqual(expect.any(String));
	});

	it("#when a click on its close sheet's Delete closes the bound document #then the session follows without pausing", async () => {
		const { harness } = await twoDocuments();
		const observed = await observeWindow(harness, DOCUMENT);

		const closed = jsonPayload(
			await harness.client.callTool({
				name: "click",
				arguments: { app: "Finder", observation_token: observed["observation_token"], element_index: 9 },
			}),
		);

		expect(closed).toMatchObject(followedOther);
	});

	it("#when a menu command closes the bound document #then the session follows without pausing", async () => {
		const { harness } = await twoDocuments();
		const observed = await observeWindow(harness, DOCUMENT);

		const result = await harness.client.callTool({
			name: "invoke_menu",
			arguments: { app: "Finder", observation_token: observed["observation_token"], path: ["File", "Close"] },
		});
		// invoke_menu appends its resolved path as a second JSON block after the outcome.
		const blocks = Array.isArray(result.content) ? result.content : [];
		const closed = Object.assign(
			{},
			...blocks.map((block: { readonly text?: unknown }) =>
				typeof block.text === "string" ? JSON.parse(block.text) : {},
			),
		);

		expect(closed).toMatchObject(followedOther);
	});

	it("#when the app in the background names no focused window after the close #then the session follows its remaining window", async () => {
		const { harness } = await twoDocuments(0);
		const observed = await observeWindow(harness, DOCUMENT);

		const closed = await pressKeys(harness, observed["observation_token"], "cmd+w");

		expect(closed).toMatchObject(followedOther);
	});
});

describe("#given an agent bound to a document #when its action closes that window", () => {
	it("#then the session follows its own window the app focused and says so instead of pausing", async () => {
		const started = await start();
		const { harness, computer } = started;
		await openOwnWindow(started, 83, "other.txt");
		computer.onKey = () => computer.closeWindow(DOCUMENT, 83);
		const observed = await observeWindow(harness, DOCUMENT);

		const closed = await pressKeys(harness, observed["observation_token"], "cmd+w");

		expect(closed).toMatchObject({
			followed_window: { window_id: 83, title: "other.txt", reason: "window_closed" },
			bound_window_closed: { window_id: DOCUMENT, reason: "window_closed" },
			windowId: 83,
			paused: false,
			effect: "observed_change",
		});
		expect(closed["observation_token"]).toEqual(expect.any(String));
	});

	it("#when the only window left is one the session did not open #then it is not followed and the reply says the bound window closed", async () => {
		const { harness, computer } = await start();
		computer.openWindow(83, "person's notes.txt");
		computer.onKey = () => computer.closeWindow(DOCUMENT, 83);
		const observed = await observeWindow(harness, DOCUMENT);

		const closed = await pressKeys(harness, observed["observation_token"], "cmd+w");

		expect(closed).not.toHaveProperty("followed_window");
		expect(closed["bound_window_closed"]).toEqual({ window_id: DOCUMENT, reason: "window_closed" });
		expect(closed).toMatchObject({ appOnly: true, paused: false });
		expect(closed).not.toHaveProperty("windowless");
		expect(computer.stateOptions.at(-1)).toMatchObject({ appOnly: true });
		expect(computer.stateOptions.some((options) => options?.windowId === 83)).toBe(false);
	});

	it("#when the window left is one the session's own action opened #then it is followed as the session's own", async () => {
		const { harness, computer } = await start();
		const observed = await observeWindow(harness, DOCUMENT);
		computer.onKey = () => computer.openWindow(85, "Untitled 2");
		const created = await pressKeys(harness, observed["observation_token"], "cmd+n");
		expect(created["new_windows"]).toEqual([expect.objectContaining({ window_id: 85 })]);
		const again = await observeWindow(harness, DOCUMENT);
		computer.onKey = () => computer.closeWindow(DOCUMENT, 85);

		const closed = await pressKeys(harness, again["observation_token"], "cmd+w");

		expect(closed["followed_window"]).toEqual({
			window_id: 85,
			title: "Untitled 2",
			role: "AXWindow",
			reason: "window_closed",
		});
	});

	it("#when another agent's Open panel holds the app's focus #then the session follows its own remaining document, not that panel", async () => {
		const started = await start();
		const { harness, computer } = started;
		await openOwnWindow(started, 83, "other.txt");
		computer.openWindow(90, "Open", { role: "AXWindow", title: "Open" });
		computer.focused = DOCUMENT;
		computer.onKey = () => computer.closeWindow(DOCUMENT, 90);
		const observed = await observeWindow(harness, DOCUMENT);

		const closed = await pressKeys(harness, observed["observation_token"], "cmd+w");

		expect(closed).toMatchObject({
			followed_window: { window_id: 83, title: "other.txt", reason: "window_closed" },
			windowId: 83,
		});
	});
});

describe("#given an agent working inside a sheet that is already open on its document", () => {
	it("#when a key changes nothing #then the reply neither names the sheet as opened again nor counts a window change", async () => {
		const { harness, computer } = await start();
		computer.onKey = () => computer.openWindow(81, "", { role: "AXSheet", title: "", ownerWindowId: DOCUMENT });
		const observed = await observeWindow(harness, DOCUMENT);
		const opened = await pressKeys(harness, observed["observation_token"], "cmd+shift+g");
		computer.onKey = undefined;
		computer.postActionSummary = { added: 0, removed: 0, changed: 0 };

		const ignored = await pressKeys(harness, opened["observation_token"], "Return");

		expect(opened).toMatchObject({ followed_window: { window_id: 81, reason: "dialog_opened" } });
		expect(ignored).not.toHaveProperty("followed_window");
		expect(ignored["evidence"]).toEqual([]);
		expect(ignored["effect"]).not.toBe("observed_change");
	});
});

/**
 * The app as read live right after a close: accessibility already has no such window (the native read refuses it as
 * not-in-ax under the window's id), while the WindowServer still lists it on its Space, for `listings` more listings (a
 * document closed by File > Close, an Open panel after Open) or for good (a Save sheet's window that stays listed long
 * after).
 */
class ReleasedWindows extends DialogApp {
	readonly released = new Map<number, number>();

	release(id: number, focus: number, listings: number): void {
		this.closeWindow(id, focus);
		this.released.set(id, listings);
	}

	override async getAppState(targetPid = 1234, options?: AppStateOptions): Promise<AppState> {
		const id = options?.windowId ?? this.focused;
		if (options?.appOnly === true || !this.released.has(id)) {
			return await super.getAppState(targetPid, options);
		}
		this.stateOptions.push(options);
		throw windowNotAccessible({ app: "TextEdit", windowId: id }, "not-in-ax");
	}
}

async function startReleasing() {
	const computer = new ReleasedWindows();
	const listed = (id: number) => ({
		id,
		ownerPid: 1234,
		ownerName: "TextEdit",
		title: computer.titles.get(id) ?? "",
		bounds: BOUNDS,
		space: { spaceIds: [1], current: true },
	});
	const probe = async (): Promise<readonly TopLevelWindow[]> => {
		const lagging = [...computer.released.keys()];
		for (const [id, left] of computer.released) {
			if (left <= 1) computer.released.delete(id);
			else computer.released.set(id, left - 1);
		}
		return [...computer.open, ...lagging].map(listed);
	};
	const harness = await createHarness(computer, probe);
	closeHarness = harness.close;
	return { harness, computer };
}

describe("#given a window the app has let go of while the WindowServer still lists it on its Space for a moment", () => {
	it("#when File > Close closes the bound document and no window of the session is left #then the reply says the bound window closed", async () => {
		const { harness, computer } = await startReleasing();
		const observed = await observeWindow(harness, DOCUMENT);
		computer.onKey = () => computer.release(DOCUMENT, 0, 2);

		const closed = await invokeMenu(harness, observed["observation_token"], ["File", "Close"]);

		expect(closed["bound_window_closed"]).toEqual({ window_id: DOCUMENT, reason: "window_closed" });
		expect(closed).not.toHaveProperty("followed_window");
	});

	it("#when Open closes a followed Open panel #then the session returns to the document that opened it and lists the new document", async () => {
		const { harness, computer } = await startReleasing();
		computer.onKey = () => computer.openWindow(80, "Open", { role: "AXDialog", title: "Open" });
		const observed = await observeWindow(harness, DOCUMENT);
		const panel = await pressKeys(harness, observed["observation_token"], "cmd+o");
		computer.onKey = () => {
			computer.release(80, DOCUMENT, 2);
			computer.openWindow(90, "alpha.txt");
		};

		const opened = await pressKeys(harness, panel["observation_token"], "Return");

		expect(opened).toMatchObject({
			followed_window: { window_id: DOCUMENT, reason: "dialog_closed" },
			windowId: DOCUMENT,
			new_windows: [expect.objectContaining({ window_id: 90 })],
		});
	});

	it("#when the window never leaves the listing #then nothing is called closed", async () => {
		const { harness, computer } = await startReleasing();
		const observed = await observeWindow(harness, DOCUMENT);
		computer.onKey = () => computer.release(DOCUMENT, 0, Number.POSITIVE_INFINITY);

		const result = await invokeMenu(harness, observed["observation_token"], ["View", "Enter Full Screen"]);

		expect(result).not.toHaveProperty("bound_window_closed");
		expect(result).not.toHaveProperty("followed_window");
	});
});

describe("#given a Save sheet's window that stays listed on its Space long after the sheet closed, as read live", () => {
	it("#when an Open panel opened from that sheet closes #then the reply follows the document still open, never the stale sheet", async () => {
		const { harness, computer } = await startReleasing();
		computer.openWindow(81, "Save", { role: "AXSheet", title: "Save", ownerWindowId: DOCUMENT });
		const sheet = await observeWindow(harness, 81);
		computer.onKey = () => computer.openWindow(80, "Open", { role: "AXDialog", title: "Open" });
		const panel = await pressKeys(harness, sheet["observation_token"], "cmd+o");
		computer.release(81, 80, Number.POSITIVE_INFINITY);
		computer.onKey = () => computer.closeWindow(80, DOCUMENT);

		const opened = await pressKeys(harness, panel["observation_token"], "Return");

		expect(opened).toMatchObject({
			followed_window: { window_id: DOCUMENT, title: "notes.txt", reason: "dialog_closed" },
			windowId: DOCUMENT,
		});
	});

	it("#when no window of the session's is readable any more #then the reply says the dialog closed and follows nothing", async () => {
		const { harness, computer } = await startReleasing();
		computer.openWindow(81, "Save", { role: "AXSheet", title: "Save", ownerWindowId: DOCUMENT });
		const sheet = await observeWindow(harness, 81);
		computer.onKey = () => computer.openWindow(80, "Open", { role: "AXDialog", title: "Open" });
		const panel = await pressKeys(harness, sheet["observation_token"], "cmd+o");
		computer.release(81, 80, Number.POSITIVE_INFINITY);
		computer.release(DOCUMENT, 80, Number.POSITIVE_INFINITY);
		computer.onKey = () => computer.closeWindow(80, 0);

		const opened = await pressKeys(harness, panel["observation_token"], "Return");

		expect(opened).not.toHaveProperty("followed_window");
		expect(opened["bound_window_closed"]).toEqual({ window_id: 80, reason: "dialog_closed" });
	});
});

/**
 * The listing as the native one answers it: every open window on the Space shown, a released one still listed there, and
 * where a window is drawn only for a caller that asks (withStacking), as listTopLevelWindows does.
 */
function listingDrawnOnRequest(computer: ReleasedWindows) {
	const listed = (id: number) => ({
		id,
		ownerPid: 1234,
		ownerName: "TextEdit",
		title: computer.titles.get(id) ?? "",
		bounds: BOUNDS,
		space: { spaceIds: [1], current: true },
	});
	return async (options?: TopLevelWindowOptions): Promise<readonly TopLevelWindow[]> => [
		...[...computer.open].map((id, z) => ({
			...listed(id),
			...(options?.withStacking === true ? { stacking: { z, occludedBy: [], visibleFraction: 1 } } : {}),
		})),
		...[...computer.released.keys()].map(listed),
	];
}

describe("#given an Open panel observed by its own id, which AppKit keeps listed on the Space shown after it closes, drawn nowhere, for its next panel (read live)", () => {
	async function startDrawn() {
		const computer = new ReleasedWindows();
		const harness = await createHarness(computer, listingDrawnOnRequest(computer));
		closeHarness = harness.close;
		return { harness, computer };
	}

	it("#when its Cancel closes it #then the reply says the bound panel closed, instead of failing the read after the action", async () => {
		const { harness, computer } = await startDrawn();
		computer.openWindow(80, "Open", { role: "AXWindow", title: "Open", filePanel: "open" });
		const panel = await observeWindow(harness, 80);
		computer.onKey = () => computer.release(80, DOCUMENT, Number.POSITIVE_INFINITY);

		const cancelled = await pressKeys(harness, panel["observation_token"], "Escape");

		expect(cancelled).not.toHaveProperty("code");
		expect(cancelled["bound_window_closed"]).toMatchObject({ window_id: 80 });
	});
});

describe("#given a pop-up list the session's press opened from its window and then observed by its own id, which the app keeps listed on the Space shown once a pick closes it, drawn nowhere (Reminders' date suggestions, from a recorded run)", () => {
	const POPUP = 90;
	const PICKER = 91;

	const press = (harness: Harness, token: unknown) =>
		harness.client.callTool({
			name: "click",
			arguments: { app: "Finder", observation_token: token, element_index: "9" },
		});

	/** The document's date field is pressed, its suggestions open as a window of their own, and that window is observed. */
	async function startPopup() {
		const computer = new ReleasedWindows();
		const harness = await createHarness(computer, listingDrawnOnRequest(computer));
		closeHarness = harness.close;
		const observed = await observeWindow(harness, DOCUMENT);
		computer.onKey = () => computer.openWindow(POPUP, "Window");
		const opened = jsonPayload(await press(harness, observed["observation_token"]));
		expect(opened["new_windows"]).toEqual([expect.objectContaining({ window_id: POPUP })]);
		computer.onKey = undefined;
		return { harness, computer, popup: await observeWindow(harness, POPUP) };
	}

	it("#when a pick in it closes it and opens a date picker #then the reply returns to the window it came from, says the pop-up closed and lists the picker", async () => {
		const { harness, computer, popup } = await startPopup();
		computer.onKey = () => {
			computer.release(POPUP, DOCUMENT, Number.POSITIVE_INFINITY);
			computer.openWindow(PICKER, "");
		};

		const picked = await press(harness, popup["observation_token"]);
		const reply = jsonPayload(picked);

		expect(picked.isError).not.toBe(true);
		expect(reply).toMatchObject({
			bound_window_closed: { window_id: POPUP, reason: "window_closed" },
			followed_window: { window_id: DOCUMENT, title: "notes.txt", reason: "window_closed" },
			windowId: DOCUMENT,
			new_windows: [expect.objectContaining({ window_id: PICKER })],
		});
		expect(reply["observation_token"]).toEqual(expect.any(String));
	});

	it("#when keys sent to the date picker close it too #then the reply returns to the window the work started in", async () => {
		const { harness, computer, popup } = await startPopup();
		computer.onKey = () => {
			computer.release(POPUP, DOCUMENT, Number.POSITIVE_INFINITY);
			computer.openWindow(PICKER, "");
		};
		await press(harness, popup["observation_token"]);
		const picker = await observeWindow(harness, PICKER);
		computer.onKey = () => computer.release(PICKER, DOCUMENT, Number.POSITIVE_INFINITY);

		const typed = await pressKeys(harness, picker["observation_token"], "1");

		expect(typed).not.toHaveProperty("code");
		expect(typed).toMatchObject({
			bound_window_closed: { window_id: PICKER, reason: "window_closed" },
			followed_window: { window_id: DOCUMENT, reason: "window_closed" },
			windowId: DOCUMENT,
		});
	});

	it("#when the picker opened beside the pop-up and one key closes both #then the reply returns past the closed pop-up to the document", async () => {
		const { harness, computer, popup } = await startPopup();
		computer.onKey = () => computer.openWindow(PICKER, "");
		await press(harness, popup["observation_token"]);
		const picker = await observeWindow(harness, PICKER);
		computer.onKey = () => {
			computer.release(POPUP, DOCUMENT, Number.POSITIVE_INFINITY);
			computer.release(PICKER, DOCUMENT, Number.POSITIVE_INFINITY);
		};

		const closed = await pressKeys(harness, picker["observation_token"], "Return");

		expect(closed).toMatchObject({
			bound_window_closed: { window_id: PICKER, reason: "window_closed" },
			followed_window: { window_id: DOCUMENT, reason: "window_closed" },
			windowId: DOCUMENT,
		});
	});
});

describe("#given a Save sheet observed by its own id, which accessibility does not expose for one read right after its name is written (read live)", () => {
	class BlinkingSheet extends DialogApp {
		unexposedReads = 0;

		override async setValue(pid: number, id: number, value: string): Promise<void> {
			await super.setValue(pid, id, value);
			this.unexposedReads = 1;
		}

		override async getAppState(targetPid = 1234, options?: AppStateOptions): Promise<AppState> {
			if (options?.windowId === 81 && this.unexposedReads > 0) {
				this.unexposedReads -= 1;
				throw windowNotAccessible({ app: "TextEdit", windowId: 81 }, "not-in-ax");
			}
			return await super.getAppState(targetPid, options);
		}
	}

	it("#when set_value writes the name field #then the value is read back and nothing reports a failed read", async () => {
		const computer = new BlinkingSheet();
		computer.valueWriteEffect = "apply";
		const probe = async (): Promise<readonly TopLevelWindow[]> =>
			[...computer.open].map((id) => ({
				id,
				ownerPid: 1234,
				ownerName: "TextEdit",
				title: computer.titles.get(id) ?? "",
				bounds: BOUNDS,
				space: { spaceIds: [1], current: true },
			}));
		const harness = await createHarness(computer, probe);
		closeHarness = harness.close;
		const observed = await observeWindow(harness, DOCUMENT);
		computer.onKey = () =>
			computer.openWindow(81, "Save", { role: "AXSheet", title: "Save", ownerWindowId: DOCUMENT });
		await pressKeys(harness, observed["observation_token"], "cmd+s");
		computer.onKey = undefined;
		const sheet = await observeWindow(harness, 81);

		const written = jsonPayload(
			await harness.client.callTool({
				name: "set_value",
				arguments: {
					app: "Finder",
					observation_token: sheet["observation_token"],
					element_index: "20",
					value: "notes.pdf",
				},
			}),
		);

		expect(written).not.toHaveProperty("code");
		expect(written["setValue"]).toMatchObject({ element_index: 20, requested_value: "notes.pdf" });
	});
});

/** An app whose next window reaches the listing only `listings` listings after the key that asked for it. */
async function startLate() {
	const computer = new DialogApp();
	let pending: { open: () => void; listings: number } | undefined;
	let listings = 0;
	const probe = async (): Promise<readonly TopLevelWindow[]> => {
		listings += 1;
		if (pending !== undefined) {
			pending.listings -= 1;
			if (pending.listings < 0) {
				pending.open();
				pending = undefined;
			}
		}
		return [...computer.open].map((id) => ({
			id,
			ownerPid: 1234,
			ownerName: "TextEdit",
			title: computer.titles.get(id) ?? "",
			bounds: BOUNDS,
			space: { spaceIds: [1], current: true },
		}));
	};
	const harness = await createHarness(computer, probe);
	closeHarness = harness.close;
	computer.postActionSummary = { added: 0, removed: 0, changed: 0 };
	return {
		harness,
		computer,
		listings: () => listings,
		later: (open: () => void, after: number) => {
			pending = { open, listings: after };
		},
	};
}

describe("#given a Save sheet on the document and Go to Folder, which the panel service shows a moment after cmd+shift+g (read live: the key call returned in 184 ms with nothing changed)", () => {
	const goToFolder = (computer: DialogApp) => () =>
		computer.openWindow(86, "Go to Folder", { role: "AXSheet", title: "Go to Folder", ownerWindowId: 81 });

	it("#when press_keys sends the shortcut #then the reply waits for the sheet and names it as opened", async () => {
		const { harness, computer, later } = await startLate();
		computer.openWindow(81, "Save", { role: "AXSheet", title: "Save", ownerWindowId: DOCUMENT });
		const observed = await observeWindow(harness, DOCUMENT);
		computer.onKey = () => later(goToFolder(computer), 2);

		const opened = await pressKeys(harness, observed["observation_token"], "cmd+shift+g");

		expect(opened).toMatchObject({
			followed_window: { window_id: 86, reason: "dialog_opened" },
			effect: "observed_change",
		});
	});

	it("#when a run_steps batch ends on the shortcut #then its reply names the sheet as well", async () => {
		const { harness, computer, later } = await startLate();
		computer.openWindow(81, "Save", { role: "AXSheet", title: "Save", ownerWindowId: DOCUMENT });
		const observed = await observeWindow(harness, DOCUMENT);
		computer.onKey = () => later(goToFolder(computer), 2);

		const opened = jsonPayload(
			await harness.client.callTool({
				name: "run_steps",
				arguments: {
					app: "Finder",
					observation_token: observed["observation_token"],
					steps: [{ type: "press_keys", keys: "cmd+shift+g" }],
				},
			}),
		);

		expect(opened).toMatchObject({
			followed_window: { window_id: 86, reason: "dialog_opened" },
			effect: "observed_change",
		});
	});

	it("#when a plain key changes nothing #then the listing is read once before and once after, with no wait for a window", async () => {
		const { harness, computer, listings } = await startLate();
		computer.openWindow(81, "Save", { role: "AXSheet", title: "Save", ownerWindowId: DOCUMENT });
		const observed = await observeWindow(harness, DOCUMENT);
		const before = listings();

		const result = await pressKeys(harness, observed["observation_token"], "down");

		expect(result).toMatchObject({ effect: "suspected_noop" });
		expect(listings() - before).toBe(2);
	});
});

describe("#given an Open panel the document opened, whose chosen documents reach the listing a moment after it closes (read live: about 3 s)", () => {
	const openPanel: Dialog = { role: "AXWindow", title: "Open", filePanel: "open" };

	async function panelOpenedFromDocument(started: Awaited<ReturnType<typeof startLate>>) {
		const observed = await observeWindow(started.harness, DOCUMENT);
		started.computer.onKey = () => started.computer.openWindow(80, "Open", openPanel);
		const panel = await pressKeys(started.harness, observed["observation_token"], "cmd+o");
		expect(panel).toMatchObject({ followed_window: { window_id: 80, reason: "dialog_opened" } });
		return panel;
	}

	it("#when Open closes the panel #then the reply waits for the documents and follows the newest, not the document that opened it", async () => {
		const started = await startLate();
		const { harness, computer, later } = started;
		const panel = await panelOpenedFromDocument(started);
		computer.onKey = () => {
			computer.closeWindow(80, DOCUMENT);
			later(() => {
				computer.openWindow(90, "alpha.txt");
				computer.openWindow(91, "beta.txt");
			}, 3);
		};

		const opened = await pressKeys(harness, panel["observation_token"], "Return");

		expect(opened).toMatchObject({
			followed_window: { window_id: 91, title: "beta.txt", reason: "dialog_closed" },
			bound_window_closed: { window_id: 80, reason: "dialog_closed" },
			windowId: 91,
			new_windows: [expect.objectContaining({ window_id: 90 })],
		});
	});

	it("#when Escape cancels the panel #then the reply returns to the document without waiting for documents", async () => {
		const started = await startLate();
		const { harness, computer, listings } = started;
		const panel = await panelOpenedFromDocument(started);
		computer.onKey = () => computer.closeWindow(80, DOCUMENT);
		const before = listings();

		const cancelled = await pressKeys(harness, panel["observation_token"], "Escape");

		expect(cancelled).toMatchObject({
			followed_window: { window_id: DOCUMENT, reason: "dialog_closed" },
			windowId: DOCUMENT,
		});
		expect(listings() - before).toBeLessThan(6);
	});
});

describe("#given an Open panel observed by its own id, with no window of this session's to return to", () => {
	it("#when its action opens two documents and the panel closes #then the newest opened document is followed, not the app's menu bar", async () => {
		const { harness, computer } = await start();
		computer.openWindow(80, "Open", { role: "AXDialog", title: "Open" });
		const panel = await observeWindow(harness, 80);
		computer.onKey = () => {
			computer.openWindow(90, "report.txt");
			computer.openWindow(91, "budget.txt");
			computer.closeWindow(80, 91);
		};

		const closed = await pressKeys(harness, panel["observation_token"], "Return");

		expect(closed).toMatchObject({
			followed_window: { window_id: 91, title: "budget.txt", reason: "dialog_closed" },
			bound_window_closed: { window_id: 80, reason: "dialog_closed" },
			windowId: 91,
		});
	});
});

describe("#given an Open panel this session's menu command opened and left open", () => {
	afterEach(() => setCleanupDepsForTesting(undefined));

	it("#when the script cleans up #then that panel is cancelled, and a panel the session only observed is not", async () => {
		const cancelled: number[] = [];
		setCleanupDepsForTesting({
			nameOf: () => "TextEdit",
			frontmostPid: () => undefined,
			isRunning: () => true,
			quit: () => true,
			setFrame: async () => true,
			cancelPanel: (_pid, windowId) => {
				cancelled.push(windowId);
				return "cancelled";
			},
			stalePanels: () => [],
		});
		const { harness, computer } = await start();
		computer.openWindow(81, "Save", { role: "AXWindow", title: "Save", filePanel: "save" });
		await observeWindow(harness, 81);
		computer.focused = DOCUMENT;
		const observed = await observeWindow(harness, DOCUMENT);
		computer.onKey = () => computer.openWindow(80, "Open", { role: "AXWindow", title: "Open", filePanel: "open" });
		const opened = await invokeMenu(harness, observed["observation_token"], ["File", "Open…"]);
		expect(opened["followed_window"]).toMatchObject({ window_id: 80 });

		const cleaned = jsonPayload(
			await harness.client.callTool({ name: "run_script", arguments: { code: "return await apple.cleanUp();" } }),
		);

		expect(cancelled).toEqual([80]);
		expect(cleaned["value"]).toMatchObject({ cancelledPanels: [{ app: "TextEdit", windowId: 80, ok: true }] });
	});
});

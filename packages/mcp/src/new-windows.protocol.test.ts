import { afterEach, describe, expect, it } from "bun:test";
import {
	type AppState,
	type AppStateOptions,
	type InputObservation,
	type InvokeMenuResult,
	type TopLevelWindow,
	hasCursorLanes,
	splitAppByWindow,
	withCursorIdentity,
} from "@opencua/core";
import { CursorKeyedObservations } from "../../core/src/platform/cursor-observations.js";
import type { OsascriptRun } from "./applescript-session.js";
import { GuardedSession } from "./guarded-session.js";
import { createHarness, jsonPayload, observe } from "./protocol-client-harness.js";
import { Deferred, FakeGuardedComputer } from "./protocol-test-harness.js";

const BOUNDS = { x: 300, y: 150, width: 1000, height: 800 };
const DOCUMENT = 71;

let closeHarness: (() => Promise<void>) | undefined;

/** Every JSON block of a reply in one object: invoke_menu answers its outcome and its menu report in two. */
function replyFields(result: unknown): Record<string, unknown> {
	const content =
		typeof result === "object" && result !== null && "content" in result && Array.isArray(result.content)
			? result.content
			: [];
	const fields: Record<string, unknown> = {};
	for (const item of content) {
		if (typeof item === "object" && item !== null && "text" in item && String(item.text).startsWith("{")) {
			Object.assign(fields, jsonPayload({ content: [item] }));
		}
	}
	return fields;
}

afterEach(async () => {
	if (closeHarness !== undefined) {
		await closeHarness();
		closeHarness = undefined;
	}
});

/**
 * TextEdit (pid 1234) with one document. As a real app does, File > New answers the menu press first and its window
 * reaches the WindowServer only while the app is next read. Observations are kept per cursor, as the native driver
 * keeps them for an app split by window. The server did not launch the app and the observations here name no window,
 * so the document is not the session's own: the reply to an action that opens a window goes on in that window
 * (followed_window, `window_opened`), and new_windows lists what else it opened.
 */
class TextEdit extends FakeGuardedComputer {
	readonly open = new Map<number, string>([[DOCUMENT, "notes.txt"]]);
	private readonly cursorObservations = new CursorKeyedObservations<InputObservation>(hasCursorLanes);
	private pendingWindow: { readonly id: number; readonly title: string } | undefined;
	newWindowId: number | undefined = 82;

	override async invokeMenu(pid: number, path: readonly string[]): Promise<InvokeMenuResult> {
		const answer = await super.invokeMenu(pid, path);
		if (path.at(-1) === "New" && this.newWindowId !== undefined) {
			this.pendingWindow = { id: this.newWindowId, title: `Untitled ${this.newWindowId}` };
		}
		return answer;
	}

	override async getAppState(targetPid = 1234, options?: AppStateOptions): Promise<AppState> {
		const pending = this.pendingWindow;
		if (pending !== undefined) {
			this.pendingWindow = undefined;
			this.open.set(pending.id, pending.title);
		}
		const state = await super.getAppState(targetPid, options);
		const observation = super.getInputObservation(targetPid);
		if (observation !== undefined && options?.includeAccessibilityTree !== false && options?.probe !== true) {
			this.cursorObservations.set(targetPid, { ...observation, windowId: options?.windowId ?? this.windowId });
		}
		return { ...state, ...(options?.windowId === undefined ? {} : { windowId: options.windowId }) };
	}

	override getInputObservation(targetPid: number): InputObservation | undefined {
		return this.cursorObservations.get(targetPid);
	}

	readonly probe = async (): Promise<readonly TopLevelWindow[]> => [
		...[...this.open].map(([id, title]) => ({ id, ownerPid: 1234, ownerName: "TextEdit", title, bounds: BOUNDS })),
		{ id: 5, ownerPid: 5678, ownerName: "Other", title: "elsewhere", bounds: BOUNDS },
	];
}

describe("#given an observed TextEdit document #when invoke_menu runs File > New", () => {
	it("#when the new window reaches the WindowServer after the press #then the reply still names it, and goes on in it", async () => {
		const computer = new TextEdit();
		const harness = await createHarness(computer, computer.probe);
		closeHarness = harness.close;
		const token = await observe(harness);

		const created = replyFields(
			await harness.client.callTool({
				name: "invoke_menu",
				arguments: { app: "Finder", observation_token: token, path: ["File", "New"] },
			}),
		);

		expect(created).toMatchObject({
			windowId: 82,
			followed_window: { window_id: 82, reason: "window_opened" },
			new_windows: [],
		});
		expect(created["effect"]).toBe("observed_change");
	});

	it("#when the press is answered but no window opens and nothing changes #then the effect is no_change", async () => {
		const computer = new TextEdit();
		computer.newWindowId = undefined;
		computer.postActionSummary = { added: 0, removed: 0, changed: 0 };
		const harness = await createHarness(computer, computer.probe);
		closeHarness = harness.close;
		const token = await observe(harness);

		const result = await harness.client.callTool({
			name: "invoke_menu",
			arguments: { app: "Finder", observation_token: token, path: ["File", "New Window"] },
		});

		expect(result.isError).not.toBe(true);
		const answer = replyFields(result);
		expect(answer).toMatchObject({ effect: "no_change", invokeMenu: { action: "AXPress" } });
		expect(answer["new_windows"]).toEqual([]);
	});
});

describe("#given a document selected in Finder #when invoke_menu runs File > Open With > Preview (default)", () => {
	/** Finder handing the document to Preview, whose window reaches the listing a few listings after the press. */
	class HandsToPreview extends TextEdit {
		listingsUntilOpen: number | undefined;

		override async invokeMenu(pid: number, path: readonly string[]): Promise<InvokeMenuResult> {
			if (path.at(-2) === "Open With") this.listingsUntilOpen = 4;
			return await super.invokeMenu(pid, path);
		}

		readonly listing = async (): Promise<readonly TopLevelWindow[]> => {
			const listed = await this.probe();
			if (this.listingsUntilOpen === undefined) return listed;
			if (this.listingsUntilOpen > 0) {
				this.listingsUntilOpen -= 1;
				return listed;
			}
			return [...listed, { id: 90, ownerPid: 4321, ownerName: "Preview", title: "photo.png", bounds: BOUNDS }];
		};
	}

	it("#then new_windows names the window Preview opened for it", async () => {
		const computer = new HandsToPreview();
		computer.newWindowId = undefined;
		const harness = await createHarness(computer, computer.listing);
		closeHarness = harness.close;
		const token = await observe(harness);

		const opened = replyFields(
			await harness.client.callTool({
				name: "invoke_menu",
				arguments: { app: "Finder", observation_token: token, path: ["File", "Open With", "Preview (default)"] },
			}),
		);

		expect(opened["new_windows"]).toEqual([{ window_id: 90, title: "photo.png", app: "Preview" }]);
	});
});

describe("#given Finder's File > New Folder, whose folder shows up as a row of the window", () => {
	it("#when the menu command runs #then its outcome is read whole, comparable with the observation", async () => {
		const computer = new TextEdit();
		computer.newWindowId = undefined;
		const harness = await createHarness(computer, computer.probe);
		closeHarness = harness.close;
		const token = await observe(harness);

		const created = replyFields(
			await harness.client.callTool({
				name: "invoke_menu",
				arguments: { app: "Finder", observation_token: token, path: ["File", "New Folder"] },
			}),
		);

		expect(computer.stateOptions.at(-1)?.maxElements).toBeUndefined();
		expect(created["effect"]).toBe("observed_change");
	});

	it("#when the outcome read cannot be compared with the observation #then the reply does not claim no_change", async () => {
		const computer = new TextEdit();
		computer.newWindowId = undefined;
		computer.postActionSummary = undefined;
		const harness = await createHarness(computer, computer.probe);
		closeHarness = harness.close;
		const token = await observe(harness);

		const created = replyFields(
			await harness.client.callTool({
				name: "invoke_menu",
				arguments: { app: "Finder", observation_token: token, path: ["File", "New Folder"] },
			}),
		);

		expect(created["effect"]).toBe("unverifiable");
	});
});

describe("#given TextEdit observed by its window 71, with window 72 another session's", () => {
	/** TextEdit whose sheets each sit on a window, as accessibility tells (a sheet is a child of the window it is on). */
	class WithSheets extends TextEdit {
		readonly owners = new Map<number, number>();

		sheetOwners(): ReadonlyMap<number, number> {
			return this.owners;
		}
	}

	async function openDuringFileNew(owners: readonly (readonly [number, number])[]) {
		const computer = new WithSheets();
		computer.open.set(72, "other session's");
		for (const [sheet, owner] of owners) computer.owners.set(sheet, owner);
		const harness = await createHarness(computer, computer.probe);
		closeHarness = harness.close;
		const observed = jsonPayload(
			await harness.client.callTool({ name: "get_app_state", arguments: { app: "Finder", window_id: DOCUMENT } }),
		);
		return replyFields(
			await harness.client.callTool({
				name: "invoke_menu",
				arguments: { app: "Finder", observation_token: observed["observation_token"], path: ["File", "New"] },
			}),
		);
	}

	it("#when the window that opens is a sheet on window 72 #then new_windows leaves it out", async () => {
		const answer = await openDuringFileNew([[82, 72]]);

		expect(answer["new_windows"]).toEqual([]);
	});

	it("#when it is a sheet on the observed window #then new_windows names it", async () => {
		const answer = await openDuringFileNew([[82, DOCUMENT]]);

		expect(answer["new_windows"]).toEqual([{ window_id: 82, title: "Untitled 82", app: "TextEdit" }]);
	});

	it("#when it is a sheet on a sheet of the observed window (Go to Folder on its Save sheet) #then new_windows names it", async () => {
		const answer = await openDuringFileNew([
			[82, 81],
			[81, DOCUMENT],
		]);

		expect(answer["new_windows"]).toEqual([{ window_id: 82, title: "Untitled 82", app: "TextEdit" }]);
	});
});

describe("#given windows that appear in the listing during a File > New call", () => {
	const current = { spaceIds: [1], current: true };

	async function fileNew(computer: TextEdit, appearing: readonly TopLevelWindow[]) {
		let pressed = false;
		const press = computer.invokeMenu.bind(computer);
		computer.invokeMenu = async (pid, path) => {
			pressed = true;
			return await press(pid, path);
		};
		const harness = await createHarness(computer, async () => [
			...(await computer.probe()).map((window) => ({ ...window, space: current })),
			...(pressed ? appearing : []),
		]);
		closeHarness = harness.close;
		const token = await observe(harness);
		return replyFields(
			await harness.client.callTool({
				name: "invoke_menu",
				arguments: { app: "Finder", observation_token: token, path: ["File", "New"] },
			}),
		);
	}

	const listed = (id: number, extra: Partial<TopLevelWindow> = {}): TopLevelWindow => ({
		id,
		ownerPid: 1234,
		ownerName: "TextEdit",
		title: `window ${id}`,
		bounds: BOUNDS,
		space: current,
		...extra,
	});

	it("#when a helper surface (734x16), an ordered-out window (on no Space) and a hidden app's window appear #then only the standard window is new", async () => {
		const computer = new TextEdit();
		const { space: _onNoSpace, ...orderedOut } = listed(91);
		const created = await fileNew(computer, [
			listed(90, { bounds: { x: 0, y: 0, width: 734, height: 16 } }),
			orderedOut,
			listed(92, { hidden: true }),
		]);

		expect(created).toMatchObject({ followed_window: { window_id: 82, reason: "window_opened" }, new_windows: [] });
	});

	it("#when macOS puts the new window on a Space not shown now #then it is new all the same, marked as there, and not the one the reply goes on in", async () => {
		const computer = new TextEdit();
		const created = await fileNew(computer, [listed(93, { space: { spaceIds: [2], current: false } })]);

		expect(created["followed_window"]).toMatchObject({ window_id: 82, reason: "window_opened" });
		expect(created["new_windows"]).toEqual([{ window_id: 93, title: "window 93", app: "TextEdit", space: "other" }]);
	});

	it("#when another agent's older window merely becomes listed (shown or focused) #then it is not reported as new", async () => {
		const computer = new TextEdit();
		computer.newWindowId = undefined;
		const created = await fileNew(computer, [listed(64, { title: "Agent B's notes" })]);

		expect(created["new_windows"]).toEqual([]);
	});

	it("#when the app's focus moves to some other window while the observation named none #then the reply goes on in the window the action opened, not in the one that took focus", async () => {
		const computer = new TextEdit();
		computer.open.set(64, "someone else's window");
		const press = computer.invokeMenu.bind(computer);
		computer.invokeMenu = async (pid, path) => {
			const answer = await press(pid, path);
			computer.windowId = 64;
			return answer;
		};
		const harness = await createHarness(computer, computer.probe);
		closeHarness = harness.close;
		const token = await observe(harness);

		const created = replyFields(
			await harness.client.callTool({
				name: "invoke_menu",
				arguments: { app: "Finder", observation_token: token, path: ["File", "New"] },
			}),
		);

		expect(created["windowId"]).toBe(82);
		expect(created["followed_window"]).toMatchObject({ window_id: 82, reason: "window_opened" });
		expect(created["new_windows"]).toEqual([]);
	});

	it("#when the observation named the document #then the reply stays on it and lists the new window", async () => {
		const computer = new TextEdit();
		const harness = await createHarness(computer, computer.probe);
		closeHarness = harness.close;
		const named = jsonPayload(
			await harness.client.callTool({ name: "get_app_state", arguments: { app: "Finder", window_id: DOCUMENT } }),
		);

		const created = replyFields(
			await harness.client.callTool({
				name: "invoke_menu",
				arguments: { app: "Finder", observation_token: named["observation_token"], path: ["File", "New"] },
			}),
		);

		expect(created["windowId"]).toBe(DOCUMENT);
		expect(created).not.toHaveProperty("followed_window");
		expect(created["new_windows"]).toEqual([{ window_id: 82, title: "Untitled 82", app: "TextEdit" }]);
	});
});

describe("#given a script that makes a window in the app it tells #when run_applescript runs it", () => {
	it("#then the reply names the window it made in new_windows, not another app's", async () => {
		const computer = new TextEdit();
		const runner = async (): Promise<OsascriptRun> => {
			computer.open.set(83, "Untitled 83");
			return { exitCode: 0, stdout: "", stderr: "", timedOut: false };
		};
		const harness = await createHarness(
			computer,
			async () => [
				...(await computer.probe()),
				...(computer.open.has(83)
					? [{ id: 6, ownerPid: 5678, ownerName: "Other", title: "unrelated", bounds: BOUNDS }]
					: []),
			],
			undefined,
			{ serverOptions: { toolset: "full", osascriptRunner: runner } },
		);
		closeHarness = harness.close;

		const payload = jsonPayload(
			await harness.client.callTool({
				name: "run_applescript",
				arguments: { source: 'tell application "Finder" to make new document' },
			}),
		);

		expect(payload).toMatchObject({
			ok: true,
			new_windows: [{ window_id: 83, title: "Untitled 83", app: "TextEdit" }],
		});
	});
});

describe("#given an app split between two cursors", () => {
	async function observeAs(session: GuardedSession, cursor: string, windowId: number): Promise<string> {
		const token = jsonPayload(
			await withCursorIdentity(cursor, () => session.observe({ app: "Finder", windowId, diffOnly: false })),
		)["observation_token"];
		if (typeof token !== "string") throw new Error(`cursor ${cursor} got no token`);
		return token;
	}

	function newWindowIds(result: unknown): number[] {
		const listed = jsonPayload(result)["new_windows"];
		return Array.isArray(listed) ? listed.map((entry: { readonly window_id: number }) => entry.window_id) : [];
	}

	it("#when both run File > New at the same moment #then each reply claims one window and never the same one", async () => {
		const computer = new TextEdit();
		computer.delivery = "background";
		computer.open.set(72, "draft.txt");
		const session = new GuardedSession(computer, computer.probe);
		const unsplit = splitAppByWindow(1234);
		try {
			const tokens = { a: await observeAs(session, "a", DOCUMENT), b: await observeAs(session, "b", 72) };
			const bothOpened = new Deferred<undefined>();
			let opened = 0;
			const fileNew = (cursor: "a" | "b", windowId: number) =>
				withCursorIdentity(cursor, () =>
					session.mutate(
						tokens[cursor],
						"Finder",
						() => undefined,
						async () => {
							computer.open.set(windowId, `Untitled ${windowId}`);
							opened += 1;
							if (opened === 2) bothOpened.resolve(undefined);
							await bothOpened.promise;
							return { route: "accessibility", delivery: "background" } as const;
						},
					),
				);

			const [a, b] = await Promise.all([fileNew("a", 81), fileNew("b", 82)]);

			const claimed = [newWindowIds(a), newWindowIds(b)];
			expect(claimed.map((ids) => ids.length)).toEqual([1, 1]);
			expect(claimed.flat().sort()).toEqual([81, 82]);
		} finally {
			unsplit();
			await session.close();
		}
	});

	it("#when a window another cursor observes appears during this cursor's call #then it is not this call's new window", async () => {
		const computer = new TextEdit();
		computer.delivery = "background";
		computer.open.set(72, "draft.txt");
		const session = new GuardedSession(computer, computer.probe);
		const unsplit = splitAppByWindow(1234);
		try {
			const tokens = { a: await observeAs(session, "a", DOCUMENT), b: await observeAs(session, "b", 72) };
			const acting = new Deferred<undefined>();
			const release = new Deferred<undefined>();
			const keys = withCursorIdentity("b", () =>
				session.mutate(
					tokens.b,
					"Finder",
					() => undefined,
					async () => {
						acting.resolve(undefined);
						await release.promise;
						return { route: "synthetic_events", delivery: "background" } as const;
					},
				),
			);
			await acting.promise;
			computer.open.set(90, "Agent A's window");
			await observeAs(session, "a", 90);
			release.resolve(undefined);

			expect(newWindowIds(await keys)).toEqual([]);
			void tokens.a;
		} finally {
			unsplit();
			await session.close();
		}
	});
});

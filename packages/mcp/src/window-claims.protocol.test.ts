import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	type AppState,
	type AppStateOptions,
	MacOSHostComputer,
	type TopLevelWindow,
	WindowClaims,
} from "@opencua/core";
import { vi } from "@opencua/test-support";
import { createNativeComputer } from "./native-policy.js";
import { createHarness, jsonPayload } from "./protocol-client-harness.js";
import { type Effect, FakeGuardedComputer } from "./protocol-test-harness.js";
import { withWindowClaims } from "./window-claim-gate.js";

const BOUNDS = { x: 300, y: 150, width: 1000, height: 800 };
const APP_PID = 1234;
const DOCUMENTS = 71;
const DOWNLOADS = 72;
const SESSION_A = 101;
const SESSION_B = 102;
const SESSION_C = 103;
const IDLE_MS = 600_000;

interface Dialog {
	readonly role: string;
	readonly title: string;
	readonly ownerWindowId?: number;
	readonly filePanel?: "open" | "save";
}

/**
 * One app (the fake's Finder, pid 1234) as every session sees it: its open windows, which of them has its focus, and
 * the dialogs among them. Each session has its own server and its own view of this app, as each opencua process does.
 */
class SharedApp {
	readonly titles = new Map<number, string>([
		[DOCUMENTS, "Documents"],
		[DOWNLOADS, "Downloads"],
	]);
	readonly open = new Set<number>([DOCUMENTS, DOWNLOADS]);
	readonly dialogs = new Map<number, Dialog>();
	/** Windows the app shows that the WindowServer's listing does not show yet. */
	readonly unlisted = new Set<number>();
	focused = DOCUMENTS;

	openWindow(id: number, title: string, dialog?: Dialog): void {
		this.open.add(id);
		this.titles.set(id, title);
		if (dialog !== undefined) this.dialogs.set(id, dialog);
		this.focused = id;
	}

	closeWindow(id: number, focus: number): void {
		this.open.delete(id);
		this.dialogs.delete(id);
		this.focused = focus;
	}

	readonly listing = async (): Promise<readonly TopLevelWindow[]> =>
		[...this.open]
			.filter((id) => !this.unlisted.has(id))
			.map((id) => ({
				id,
				ownerPid: APP_PID,
				ownerName: "Finder",
				title: this.titles.get(id) ?? "",
				bounds: BOUNDS,
				space: { spaceIds: [1], current: true },
			}));
}

/** One session's computer: reads and input reach the shared app, and `onInput` is how the app reacts to an input. */
class SessionView extends FakeGuardedComputer {
	onInput: ((input: string) => void) | undefined;

	constructor(private readonly app: SharedApp) {
		super();
		this.inputGate = async (effect: Effect) => {
			if (effect.kind === "key") this.onInput?.(effect.key);
		};
	}

	override async invokeMenu(pid: number, path: readonly string[]) {
		this.onInput?.(path.join(" > "));
		return await super.invokeMenu(pid, path);
	}

	override async getAppState(targetPid = APP_PID, options?: AppStateOptions): Promise<AppState> {
		const id = options?.windowId ?? this.app.focused;
		const appOnly = options?.appOnly === true;
		if (!appOnly && !this.app.open.has(id)) {
			this.stateOptions.push(options);
			throw new Error(`No visible target window available for pid ${targetPid}`);
		}
		if (!appOnly) this.windowId = id;
		const dialog = this.app.dialogs.get(this.app.focused);
		const state = await super.getAppState(targetPid, options);
		return {
			...state,
			...(appOnly ? {} : { windowId: id, windowTitle: this.app.titles.get(id) ?? "" }),
			windowCandidates: [...this.app.open].map((open) => ({
				id: open,
				title: this.app.titles.get(open) ?? "",
				bounds: BOUNDS,
			})),
			...(dialog === undefined ? {} : { focusedDialog: { windowId: this.app.focused, ...dialog } }),
		};
	}
}

let stateDir = "";
let running: Map<number, string>;
let now = 0;
let app: SharedApp;
const closers: (() => Promise<void>)[] = [];

beforeEach(() => {
	stateDir = mkdtempSync(join(tmpdir(), "opencua-claims-protocol-"));
	running = new Map([
		[SESSION_A, "started-a"],
		[SESSION_B, "started-b"],
		[SESSION_C, "started-c"],
	]);
	now = 1_000_000;
	app = new SharedApp();
});

afterEach(async () => {
	for (const close of closers.splice(0)) await close();
	rmSync(stateDir, { recursive: true, force: true });
});

/** A server process named `name` with pid `pid`, sharing the state directory with the others. */
async function session(pid: number, name: string) {
	const computer = new SessionView(app);
	const claims = new WindowClaims({
		stateDir: () => stateDir,
		clock: () => now,
		idleMs: IDLE_MS,
		identify: (candidate) => running.get(candidate),
		ownerPid: pid,
		session: () => name,
	});
	const harness = await createHarness(withWindowClaims(computer, claims), app.listing);
	closers.push(harness.close);
	const call = async (tool: string, args: Record<string, unknown>) =>
		await harness.client.callTool({ name: tool, arguments: { app: "Finder", ...args } });
	return {
		harness,
		computer,
		claims,
		call,
		observe: async (windowId?: number) =>
			jsonPayload(await call("get_app_state", windowId === undefined ? {} : { window_id: windowId })),
		sent: () => computer.effects.filter((effect) => effect.kind !== "close"),
	};
}

type Session = Awaited<ReturnType<typeof session>>;

async function refusedObservation(asker: Session, windowId?: number): Promise<Record<string, unknown>> {
	const result = await asker.call("get_app_state", windowId === undefined ? {} : { window_id: windowId });
	expect(result.isError).toBe(true);
	return jsonPayload(result);
}

describe("#given two sessions in two opencua processes and one Finder window", () => {
	it("#when the second binds the window the first observed #then it is refused WINDOW_LEASED before anything is read, and the first works on", async () => {
		const first = await session(SESSION_A, "agent-a");
		const second = await session(SESSION_B, "agent-b");
		const bound = await first.observe(DOCUMENTS);
		now += 7_000;
		const readsBefore = second.computer.stateCalls;

		const refused = await refusedObservation(second, DOCUMENTS);

		expect(refused).toMatchObject({
			code: "WINDOW_LEASED",
			retry: "safe",
			disposition: {
				delivery: "not_sent",
				retry: "safe",
				evidence: {
					window_id: DOCUMENTS,
					app_pid: APP_PID,
					holder: { session: "agent-a", pid: SESSION_A, held_ms: 7_000, via: "observed" },
				},
			},
		});
		expect(String(refused["error"])).toContain('"agent-a", process 101');
		expect(String(refused["suggestion"])).toContain("window of your own");
		expect(second.computer.stateCalls).toBe(readsBefore);

		const clicked = await first.call("click", { observation_token: bound["observation_token"], element_index: "9" });
		expect(jsonPayload(clicked)).toMatchObject({ actionDispatched: true });
		expect(second.sent()).toEqual([]);
	});

	it("#when the second still holds a token from before the first took the window #then its input is refused with nothing sent", async () => {
		const first = await session(SESSION_A, "agent-a");
		const second = await session(SESSION_B, "agent-b");
		const stale = await second.observe(DOCUMENTS);
		now += IDLE_MS + 1;
		await first.observe(DOCUMENTS);

		const result = await second.call("click", {
			observation_token: stale["observation_token"],
			element_index: "9",
		});

		expect(result.isError).toBe(true);
		expect(jsonPayload(result)).toMatchObject({
			actionDispatched: false,
			reason: "window-leased",
			code: "WINDOW_LEASED",
			retry: "safe",
			disposition: { delivery: "not_sent", evidence: { holder: { session: "agent-a", pid: SESSION_A } } },
		});
		expect(second.sent()).toEqual([]);
	});

	it("#when each session works in its own window of the app #then neither is refused", async () => {
		const first = await session(SESSION_A, "agent-a");
		const second = await session(SESSION_B, "agent-b");
		const left = await first.observe(DOCUMENTS);
		const right = await second.observe(DOWNLOADS);

		const typedLeft = await first.call("type_text", { observation_token: left["observation_token"], text: "a" });
		const typedRight = await second.call("type_text", { observation_token: right["observation_token"], text: "b" });

		expect(typedLeft.isError).not.toBe(true);
		expect(typedRight.isError).not.toBe(true);
		expect(first.computer.targetedInputs.map((input) => input.windowId)).toEqual([DOCUMENTS]);
		expect(second.computer.targetedInputs.map((input) => input.windowId)).toEqual([DOWNLOADS]);
	});
});

describe("#given the app's focused window belongs to another session #when a session observes the app without naming a window", () => {
	it("#given it holds a window of the app itself #then the read goes to its own window", async () => {
		const first = await session(SESSION_A, "agent-a");
		const second = await session(SESSION_B, "agent-b");
		await second.observe(DOWNLOADS);
		await first.observe(DOCUMENTS);
		app.focused = DOCUMENTS;

		const observed = await second.observe();

		expect(observed).toMatchObject({ windowId: DOWNLOADS, windowTitle: "Downloads" });
		expect(observed["observation_token"]).toEqual(expect.any(String));
	});

	it("#given it holds no window of the app #then it is refused and told whose the focused window is", async () => {
		const first = await session(SESSION_A, "agent-a");
		const third = await session(SESSION_C, "agent-c");
		await first.observe(DOCUMENTS);
		app.focused = DOCUMENTS;

		const refused = await refusedObservation(third);

		expect(refused).toMatchObject({
			code: "WINDOW_LEASED",
			disposition: { delivery: "not_sent", evidence: { window_id: DOCUMENTS, holder: { session: "agent-a" } } },
		});
		expect(String(refused["error"])).toContain('window 71 ("Documents") of Finder');
	});

	it("#given find_elements and click_target instead #then they are refused the same way and nothing is pressed", async () => {
		const first = await session(SESSION_A, "agent-a");
		const third = await session(SESSION_C, "agent-c");
		await first.observe(DOCUMENTS);

		const found = await third.call("find_elements", { query: { label: "Open" } });
		const clicked = await third.call("click_target", { query: { label: "Open" }, window_id: DOCUMENTS });

		expect(jsonPayload(found)).toMatchObject({ code: "WINDOW_LEASED" });
		expect(jsonPayload(clicked)).toMatchObject({ code: "WINDOW_LEASED", disposition: { delivery: "not_sent" } });
		expect(third.sent()).toEqual([]);
	});
});

describe("#given a window another session holds #when a session only reads", () => {
	it("#when it reads the window without the accessibility tree #then it gets the read and no token", async () => {
		const first = await session(SESSION_A, "agent-a");
		const second = await session(SESSION_B, "agent-b");
		await first.observe(DOCUMENTS);

		const read = await second.call("get_app_state", { window_id: DOCUMENTS, include_accessibility_tree: false });

		expect(read.isError).not.toBe(true);
		expect(jsonPayload(read)).toMatchObject({ windowId: DOCUMENTS });
		expect(jsonPayload(read)).not.toHaveProperty("observation_token");
	});

	it("#when it lists windows #then the list says which windows are another session's", async () => {
		const first = await session(SESSION_A, "agent-a");
		const second = await session(SESSION_B, "agent-b");
		await first.observe(DOCUMENTS);
		await second.observe(DOWNLOADS);

		const listed = jsonPayload(await second.harness.client.callTool({ name: "list_windows", arguments: {} }));

		expect(listed["windows"]).toEqual([
			expect.objectContaining({ window_id: DOCUMENTS, leased_to: "agent-a" }),
			expect.not.objectContaining({ leased_to: expect.anything() }),
		]);
	});
});

describe("#given File > Open in two sessions", () => {
	const openPanel = (id: number) => () =>
		app.openWindow(id, "Open", { role: "AXWindow", title: "Open", filePanel: "open" });

	it("#when each opens its own panel #then each follows its own and is refused the other's", async () => {
		const first = await session(SESSION_A, "agent-a");
		const second = await session(SESSION_B, "agent-b");
		const left = await first.observe(DOCUMENTS);
		const right = await second.observe(DOWNLOADS);

		first.computer.onInput = openPanel(90);
		const firstPanel = jsonPayload(
			await first.call("invoke_menu", { observation_token: left["observation_token"], path: ["File", "Open…"] }),
		);
		second.computer.onInput = openPanel(91);
		const secondPanel = jsonPayload(
			await second.call("invoke_menu", { observation_token: right["observation_token"], path: ["File", "Open…"] }),
		);

		expect(firstPanel).toMatchObject({ followed_window: { window_id: 90, reason: "dialog_opened" }, windowId: 90 });
		expect(secondPanel).toMatchObject({ followed_window: { window_id: 91, reason: "dialog_opened" }, windowId: 91 });
		expect(await refusedObservation(second, 90)).toMatchObject({
			code: "WINDOW_LEASED",
			disposition: { evidence: { holder: { session: "agent-a", via: "opened" } } },
		});
		expect(await refusedObservation(first, 91)).toMatchObject({
			code: "WINDOW_LEASED",
			disposition: { evidence: { holder: { session: "agent-b", via: "opened" } } },
		});
	});

	it("#when the second's command only brings the first's panel to the app's focus #then the second does not follow or list that panel", async () => {
		const first = await session(SESSION_A, "agent-a");
		const second = await session(SESSION_B, "agent-b");
		const left = await first.observe(DOCUMENTS);
		const right = await second.observe(DOWNLOADS);
		first.computer.onInput = openPanel(90);
		await first.call("invoke_menu", { observation_token: left["observation_token"], path: ["File", "Open…"] });
		// The first's panel is not in the listing the second's action starts from, so only its claim says whose it is.
		app.unlisted.add(90);
		app.focused = DOWNLOADS;
		second.computer.onInput = () => {
			app.unlisted.delete(90);
			app.focused = 90;
		};

		const answered = jsonPayload(
			await second.call("invoke_menu", { observation_token: right["observation_token"], path: ["File", "Open…"] }),
		);

		expect(answered).not.toHaveProperty("followed_window");
		expect(answered["new_windows"]).toEqual([]);
		expect(answered).toMatchObject({ windowId: DOWNLOADS });
		expect(second.computer.stateOptions.some((options) => options?.windowId === 90)).toBe(false);
	});

	it("#when a panel has closed and the app shows the other session's next panel under its window id #then that session follows it", async () => {
		const first = await session(SESSION_A, "agent-a");
		const second = await session(SESSION_B, "agent-b");
		const left = await first.observe(DOCUMENTS);
		const right = await second.observe(DOWNLOADS);
		first.computer.onInput = openPanel(90);
		await first.call("invoke_menu", { observation_token: left["observation_token"], path: ["File", "Open…"] });
		// The person closes the first's panel: no call of the first session sees it go.
		app.closeWindow(90, DOWNLOADS);
		now += 15_000;

		second.computer.onInput = openPanel(90);
		const reopened = jsonPayload(
			await second.call("invoke_menu", { observation_token: right["observation_token"], path: ["File", "Open…"] }),
		);

		expect(reopened).toMatchObject({ followed_window: { window_id: 90 }, windowId: 90 });
		expect(await refusedObservation(first, 90)).toMatchObject({
			disposition: { evidence: { holder: { session: "agent-b" } } },
		});
	});

	it("#when the opener closes its own panel #then the panel's window id is free at once", async () => {
		const first = await session(SESSION_A, "agent-a");
		const left = await first.observe(DOCUMENTS);
		first.computer.onInput = openPanel(90);
		const panel = jsonPayload(
			await first.call("invoke_menu", { observation_token: left["observation_token"], path: ["File", "Open…"] }),
		);

		first.computer.onInput = () => app.closeWindow(90, DOCUMENTS);
		await first.call("press_keys", { observation_token: panel["observation_token"], keys: "Escape" });

		expect((await session(SESSION_B, "agent-b")).claims.holderOf(90)).toBeUndefined();
	});

	it("#when a session's action opens a new document window #then that window is the session's from the reply on", async () => {
		const first = await session(SESSION_A, "agent-a");
		const second = await session(SESSION_B, "agent-b");
		const left = await first.observe(DOCUMENTS);
		first.computer.onInput = () => {
			app.openWindow(95, "Untitled");
			app.focused = DOCUMENTS;
		};

		const created = jsonPayload(
			await first.call("invoke_menu", { observation_token: left["observation_token"], path: ["File", "New"] }),
		);

		expect(created["new_windows"]).toEqual([expect.objectContaining({ window_id: 95 })]);
		expect(await refusedObservation(second, 95)).toMatchObject({
			code: "WINDOW_LEASED",
			disposition: { evidence: { holder: { session: "agent-a", via: "opened" } } },
		});
	});
});

describe("#given a session that holds a window #when it lets go", () => {
	it("#when its server closes #then another session binds the window", async () => {
		const first = await session(SESSION_A, "agent-a");
		const second = await session(SESSION_B, "agent-b");
		await first.observe(DOCUMENTS);

		await first.harness.close();

		expect((await second.observe(DOCUMENTS))["observation_token"]).toEqual(expect.any(String));
	});

	it("#when its process is gone without a word #then another session binds the window", async () => {
		const first = await session(SESSION_A, "agent-a");
		const second = await session(SESSION_B, "agent-b");
		await first.observe(DOCUMENTS);

		running.delete(SESSION_A);

		expect((await second.observe(DOCUMENTS))["observation_token"]).toEqual(expect.any(String));
	});

	it("#when it releases its session #then another session binds the window", async () => {
		const first = await session(SESSION_A, "agent-a");
		const second = await session(SESSION_B, "agent-b");
		await first.observe(DOCUMENTS);

		await first.harness.client.callTool({ name: "manage_workers", arguments: { op: "release_session" } });

		expect((await second.observe(DOCUMENTS))["observation_token"]).toEqual(expect.any(String));
	});

	it("#when it has left the window unused for the idle limit #then another session binds it, and the first is refused in turn", async () => {
		const first = await session(SESSION_A, "agent-a");
		const second = await session(SESSION_B, "agent-b");
		await first.observe(DOCUMENTS);

		now += IDLE_MS + 1;

		expect((await second.observe(DOCUMENTS))["observation_token"]).toEqual(expect.any(String));
		expect(await refusedObservation(first, DOCUMENTS)).toMatchObject({
			disposition: { evidence: { holder: { session: "agent-b" } } },
		});
	});
});

describe("#given a worker assigned to a window its coordinator observed", () => {
	it("#when the worker is assigned and later released #then the window is the worker's, then free", async () => {
		const first = await session(SESSION_A, "agent-a");
		const second = await session(SESSION_B, "agent-b");
		await first.observe(DOCUMENTS);

		const assigned = await first.harness.client.callTool({
			name: "manage_workers",
			arguments: {
				op: "assign",
				assignments: [{ worker_id: "filer", task: "sort the folder", app: "Finder", window_id: DOCUMENTS }],
			},
		});

		expect(assigned.isError).not.toBe(true);
		expect(await refusedObservation(second, DOCUMENTS)).toMatchObject({
			code: "WINDOW_LEASED",
			disposition: { evidence: { holder: { session: "filer", pid: SESSION_A } } },
		});

		await first.harness.client.callTool({ name: "manage_workers", arguments: { op: "release", worker_id: "filer" } });

		expect((await second.observe(DOCUMENTS))["observation_token"]).toEqual(expect.any(String));
	});
});

describe("#given a computer without window claims", () => {
	it("#then it is the very same object, not a wrapper around it", () => {
		const computer = new FakeGuardedComputer();

		expect(withWindowClaims(computer, undefined)).toBe(computer);
	});
});

describe("#given the native host computer", () => {
	afterEach(() => vi.unstubAllEnvs());

	it("#when nothing turns them off #then it carries window claims kept in the state directory", async () => {
		vi.stubEnv("OPENCUA_STATE_DIR", stateDir);
		vi.stubEnv("OPENCUA_WINDOW_CLAIMS", "");
		const computer = createNativeComputer("darwin");
		try {
			expect(computer.windowClaims).toBeInstanceOf(WindowClaims);
			expect(computer.preflightInput).not.toBe(MacOSHostComputer.prototype.preflightInput);
		} finally {
			await computer.close();
		}
	});

	it.each(["off", "0", "false", " OFF "])("#when OPENCUA_WINDOW_CLAIMS is %j #then it carries none", async (value) => {
		vi.stubEnv("OPENCUA_STATE_DIR", stateDir);
		vi.stubEnv("OPENCUA_WINDOW_CLAIMS", value);
		const computer = createNativeComputer("darwin");
		try {
			expect(computer.windowClaims).toBeUndefined();
			expect(computer.preflightInput).toBe(MacOSHostComputer.prototype.preflightInput);
		} finally {
			await computer.close();
		}
	});
});

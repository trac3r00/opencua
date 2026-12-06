import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AXTreeElement, KNOWN_MAX_BYTES, KnowledgeStore } from "@opencua/core";
import { vi } from "@opencua/test-support";
import { createHarness, jsonPayload } from "./protocol-client-harness.js";
import { type Effect, FakeGuardedComputer } from "./protocol-test-harness.js";

const root = mkdtempSync(join(tmpdir(), "app-knowledge-protocol-"));
const FINDER = "com.apple.finder";
const OPEN = 9;
const NAME = 31;
const DONE = 32;

type Harness = Awaited<ReturnType<typeof createHarness>>;
const open: Harness[] = [];

afterEach(async () => {
	vi.unstubAllEnvs();
	for (const harness of open.splice(0)) {
		await harness.close();
	}
});

afterAll(() => {
	rmSync(root, { recursive: true, force: true });
});

function pressOf(id: number): (effect: Effect) => boolean {
	return (effect) => effect.kind === "performAction" && effect.id === id;
}

function lastPress(effects: readonly Effect[], id: number): number {
	return effects.map(pressOf(id)).lastIndexOf(true);
}

/**
 * The fake app with a sheet: pressing Open shows a Rename sheet (a Name field and Done), and Done closes it. The
 * sheet shows `afterReads` reads after the press, as a sheet that animates in does.
 */
function sheetApp(afterReads = 0): FakeGuardedComputer {
	const computer = new FakeGuardedComputer();
	let seenPress = -1;
	let readsSince = 0;
	computer.onStateCall = () => {
		const pressed = lastPress(computer.effects, OPEN);
		const closed = lastPress(computer.effects, DONE);
		readsSince = pressed === seenPress ? readsSince + 1 : 0;
		seenPress = pressed;
		const sheet: AXTreeElement[] = [
			{
				id: 30,
				role: "AXSheet",
				label: "Rename",
				value: null,
				frame: { x: 100, y: 80, width: 300, height: 200 },
				actions: [],
				children: [NAME, DONE],
			},
			{
				id: NAME,
				role: "AXTextField",
				label: "Name",
				value: computer.fieldValues.get(NAME) ?? null,
				frame: { x: 120, y: 120, width: 200, height: 24 },
				actions: ["AXConfirm"],
				children: [],
			},
			{
				id: DONE,
				role: "AXButton",
				label: "Done",
				value: null,
				frame: { x: 300, y: 240, width: 60, height: 24 },
				actions: ["AXPress"],
				children: [],
			},
		];
		computer.extraElements.length = 0;
		if (pressed > closed && readsSince >= afterReads) {
			computer.extraElements.push(...sheet);
		}
	};
	return computer;
}

async function start(
	dir: string,
	computer = sheetApp(),
	knowledge: { readonly version?: string; readonly enabled?: boolean } = {},
): Promise<Harness> {
	const harness = await createHarness(computer, undefined, undefined, {
		serverOptions: {
			toolset: "full",
			knowledge: {
				stateDir: dir,
				versionOf: () => knowledge.version ?? "1.0",
				...(knowledge.enabled === undefined ? {} : { enabled: () => knowledge.enabled === true }),
			},
		},
	});
	open.push(harness);
	return harness;
}

function freshDir(): string {
	return mkdtempSync(join(root, "case-"));
}

/** A counted tool call: the reply's JSON, with the calls made so far kept on the harness it went to. */
const calls = new WeakMap<Harness, number>();

async function call(harness: Harness, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
	calls.set(harness, (calls.get(harness) ?? 0) + 1);
	return jsonPayload(await harness.client.callTool({ name, arguments: { app: "Finder", ...args } }));
}

function tokenOf(reply: Record<string, unknown>): string {
	const token = reply["observation_token"];
	if (typeof token !== "string") {
		throw new Error(`the reply carries no token: ${JSON.stringify(reply).slice(0, 300)}`);
	}
	return token;
}

function stored(dir: string) {
	const record = new KnowledgeStore({ stateDir: dir }).read(FINDER);
	if (record === undefined) {
		throw new Error("nothing was stored");
	}
	return record;
}

function fileText(dir: string): string {
	return readFileSync(join(dir, "knowledge", `${FINDER}.json`), "utf8");
}

const SHEET_GONE = { checks: [{ target: { label: "Done" }, exists: false }] };

/** A first session that has to look twice: it finds the sheet only by opening it, then renames and verifies. */
async function exploreAndRename(dir: string, name: string): Promise<Harness> {
	const cold = await start(dir);
	const first = await call(cold, "get_app_state", {});
	const pressed = await call(cold, "click", { observation_token: tokenOf(first), element_index: String(OPEN) });
	expect(pressed["actionDispatched"]).toBe(true);
	const second = await call(cold, "get_app_state", {});
	const written = await call(cold, "set_value", {
		observation_token: tokenOf(second),
		element_index: String(NAME),
		value: name,
	});
	const done = await call(cold, "click", { observation_token: tokenOf(written), element_index: String(DONE) });
	const verified = await call(cold, "verify_state", { observation_token: tokenOf(done), ...SHEET_GONE });
	expect(verified["verified"]).toBe(true);
	return cold;
}

describe("app knowledge #given a first session that explored an app #when a second session observes it #then it gets what was learned and finishes in fewer calls", () => {
	it("carries the proven route in known, and one batch built from it does what took six calls", async () => {
		const dir = freshDir();
		const cold = await exploreAndRename(dir, "Quarterly report");
		const first = await call(await start(freshDir()), "get_app_state", {});
		expect(first["known"]).toBeUndefined();

		const warm = await start(dir);
		const observed = await call(warm, "get_app_state", {});
		const known = observed["known"] as { routes: { steps: Record<string, unknown>[]; ok: number }[] };
		expect(known.routes).toEqual([
			{
				steps: [
					{ type: "click", control: "Open" },
					{ type: "set_value", control: "Name", value: "<text>" },
					{ type: "click", control: "Done" },
				],
				ok: 1,
			},
		]);
		const steps = (known.routes[0]?.steps ?? []).map((step) =>
			step["value"] === "<text>" ? { ...step, value: "Budget review" } : step,
		);
		const ran = await call(warm, "run_steps", { observation_token: tokenOf(observed), steps, expect: SHEET_GONE });

		expect(ran["verification"]).toMatchObject({ verified: true });
		expect(warm.computer.effects.filter((effect) => effect.kind !== "close")).toEqual([
			{ kind: "performAction", pid: 1234, id: OPEN, action: "AXPress" },
			{ kind: "setValue", pid: 1234, id: NAME, value: "Budget review" },
			{ kind: "performAction", pid: 1234, id: DONE, action: "AXPress" },
		]);
		expect(calls.get(cold)).toBe(6);
		expect(calls.get(warm)).toBe(2);
		expect(stored(dir).routes[0]).toMatchObject({ ok: 2, fail: 0 });
	});

	it("puts known right after the token, within the byte cap, and only on the app's first observation", async () => {
		const dir = freshDir();
		await exploreAndRename(dir, "Quarterly report");
		const warm = await start(dir);

		const reply = await warm.client.callTool({ name: "get_app_state", arguments: { app: "Finder" } });
		const observed = jsonPayload(reply);
		const again = await call(warm, "get_app_state", {});

		expect(Object.keys(observed).slice(0, 2)).toEqual(["observation_token", "known"]);
		expect(Buffer.byteLength(JSON.stringify(observed["known"]))).toBeLessThanOrEqual(KNOWN_MAX_BYTES);
		expect(observed["known"]).toEqual({
			v: "1.0",
			routes: [
				{
					steps: [
						{ type: "click", control: "Open" },
						{ type: "set_value", control: "Name", value: "<text>" },
						{ type: "click", control: "Done" },
					],
					ok: 1,
				},
			],
			controls: [
				{ control: "Name", in: "sheet Rename", does: "sets its value" },
				{ control: "Done", in: "sheet Rename" },
			],
			use: expect.any(String),
		});
		expect(again["known"]).toBeUndefined();
	});
});

describe("app knowledge #given what a session typed and read #when it is learned from #then nothing of the person's reaches the file", () => {
	it("stores neither the typed name, nor a field's value, nor a label made of typed text", async () => {
		const dir = freshDir();
		const cold = await exploreAndRename(dir, "Operation Bluebird");
		cold.computer.onStateCall = undefined;
		cold.computer.extraElements.length = 0;
		cold.computer.extraElements.push({
			id: 40,
			role: "AXButton",
			label: "Operation Bluebird",
			value: null,
			frame: { x: 200, y: 20, width: 80, height: 24 },
			actions: ["AXPress"],
			children: [],
		});
		const observed = await call(cold, "get_app_state", {});
		await call(cold, "type_text", { observation_token: tokenOf(observed), text: "hunter2" });

		const text = fileText(dir);
		for (const secret of ["Bluebird", "hunter2", "draft", "queued"]) {
			expect(text).not.toContain(secret);
		}
		expect(stored(dir).routes[0]?.steps).toContainEqual({ type: "set_value", control: "Name", value: "<text>" });
	});

	it("learns nothing when the session's knowledge is off, by option or by OPENCUA_LEARNING", async () => {
		const byOption = freshDir();
		const byEnvironment = freshDir();
		const off = await start(byOption, sheetApp(), { enabled: false });
		vi.stubEnv("OPENCUA_LEARNING", "off");
		const envOff = await start(byEnvironment);

		for (const harness of [off, envOff]) {
			const observed = await call(harness, "get_app_state", {});
			expect(observed["known"]).toBeUndefined();
			await call(harness, "click", { observation_token: tokenOf(observed), element_index: String(OPEN) });
		}

		expect(existsSync(join(byOption, "knowledge"))).toBe(false);
		expect(existsSync(join(byEnvironment, "knowledge"))).toBe(false);
	});
});

describe("app knowledge #given a control the app no longer has #when a step names it #then nothing is sent and the knowledge is weakened", () => {
	it("skips the step, leaves the route out of known, and drops both after repeated misses", async () => {
		const dir = freshDir();
		await exploreAndRename(dir, "Quarterly report");
		const renamed = sheetApp();
		renamed.elementLabelOverrides.set(OPEN, "Launch");
		const warm = await start(dir, renamed);

		const observed = await call(warm, "get_app_state", {});
		expect((observed["known"] as { routes?: unknown } | undefined)?.routes).toBeUndefined();
		let token = tokenOf(observed);
		for (let attempt = 1; attempt <= 3; attempt += 1) {
			const ran = await call(warm, "run_steps", {
				observation_token: token,
				steps: [
					{ type: "click", control: "Open" },
					{ type: "set_value", control: "Name", value: "x" },
					{ type: "click", control: "Done" },
				],
			});
			expect(ran["runSteps"]).toMatchObject({
				completed: 0,
				stoppedEarly: true,
				steps: [{ step: 0, status: "skipped", input_dispatched: false }],
			});
			token = tokenOf(await call(warm, "get_app_state", {}));
		}

		expect(warm.computer.effects.filter((effect) => effect.kind !== "close")).toEqual([]);
		const record = stored(dir);
		expect(record.routes).toEqual([]);
		expect(record.controls["document|AXButton|Open"]).toBeUndefined();
		expect(record.controls["document|AXButton|Launch"]).toMatchObject({ seen: 1 });
	});

	it("drops every route when the app's version changed, and offers a control again once it is seen", async () => {
		const dir = freshDir();
		await exploreAndRename(dir, "Quarterly report");
		const updated = await start(dir, sheetApp(), { version: "2.0" });

		const observed = await call(updated, "get_app_state", {});

		expect(observed["known"]).toBeUndefined();
		expect(stored(dir)).toMatchObject({ version: "2.0", routes: [] });
		expect(stored(dir).controls["sheet:Rename|AXButton|Done"]).toMatchObject({ seen: 0 });
	});
});

describe("app knowledge #given a step that names a control in a sheet still opening #when the batch runs #then the step waits for it instead of missing", () => {
	it("finds Done two reads after the press that opens its sheet", async () => {
		const dir = freshDir();
		await exploreAndRename(dir, "Quarterly report");
		const slow = await start(dir, sheetApp(2));
		const observed = await call(slow, "get_app_state", {});

		const ran = await call(slow, "run_steps", {
			observation_token: tokenOf(observed),
			steps: [
				{ type: "click", control: "Open" },
				{ type: "click", control: "Done" },
			],
		});

		expect(ran["runSteps"]).toMatchObject({ completed: 2, stoppedEarly: false });
		expect(slow.computer.effects.filter(pressOf(DONE))).toHaveLength(1);
	});

	it("does not wait for a name knowledge does not hold: it is matched once, as a label", async () => {
		const harness = await start(freshDir(), sheetApp(2));
		const observed = await call(harness, "get_app_state", {});

		const ran = await call(harness, "run_steps", {
			observation_token: tokenOf(observed),
			steps: [
				{ type: "click", control: "Open" },
				{ type: "click", control: "Done" },
			],
		});

		expect(ran["runSteps"]).toMatchObject({ completed: 1, stoppedEarly: true });
		expect(harness.computer.effects.filter(pressOf(OPEN))).toHaveLength(1);
		expect(harness.computer.effects.filter(pressOf(DONE))).toHaveLength(0);
	});

	it("refuses a step that names its element both by control and by id", async () => {
		const harness = await start(freshDir());
		const observed = await call(harness, "get_app_state", {});

		const reply = await harness.client.callTool({
			name: "run_steps",
			arguments: {
				app: "Finder",
				observation_token: tokenOf(observed),
				steps: [{ type: "click", control: "Open", element_index: String(OPEN) }],
			},
		});

		expect(reply.isError).toBe(true);
		expect(harness.computer.effects.filter((effect) => effect.kind !== "close")).toEqual([]);
	});
});

describe("app knowledge #given a script #when its batch names known controls #then the route runs inside one run_script call", () => {
	it("builds control steps with apple.steps and with plain step objects alike", async () => {
		const dir = freshDir();
		await exploreAndRename(dir, "Quarterly report");
		const warm = await start(dir);

		const reply = await call(warm, "run_script", {
			code: `
				const finder = apple.app("Finder");
				await finder.observe();
				const ran = await finder.batch([
					apple.steps.click({ control: "Open" }),
					{ type: "set_value", control: "Name", value: "Budget review" },
					apple.steps.click({ control: "Done" }),
				]);
				return ran.runSteps.completed;
			`,
		});

		expect(reply).toMatchObject({ ok: true, value: 3 });
		expect(warm.computer.effects.filter((effect) => effect.kind !== "close")).toEqual([
			{ kind: "performAction", pid: 1234, id: OPEN, action: "AXPress" },
			{ kind: "setValue", pid: 1234, id: NAME, value: "Budget review" },
			{ kind: "performAction", pid: 1234, id: DONE, action: "AXPress" },
		]);
	});
});

describe("app knowledge #given a fresh token and a label knowledge holds as a control #when it is targeted #then no new read is made before the press", () => {
	it("presses a known control from the token's own read, and reads first for a label it does not know", async () => {
		const dir = freshDir();
		await exploreAndRename(dir, "Quarterly report");
		const known = await start(dir);
		const unknown = await start(freshDir(), sheetApp(), { enabled: false });
		const readsToPress = async (harness: Harness): Promise<number> => {
			await call(harness, "get_app_state", {});
			const before = harness.computer.stateCalls;
			let atPress = -1;
			harness.computer.inputGate = undefined;
			const press = harness.computer.performAction.bind(harness.computer);
			harness.computer.performAction = async (pid, id, action) => {
				atPress = harness.computer.stateCalls - before;
				await press(pid, id, action);
			};
			const reply = await call(harness, "click_target", { query: { label: "Open" } });
			expect(reply["found"]).toBe(true);
			expect(reply["reused_observation"]).toBe(harness === known ? true : undefined);
			return atPress;
		};

		expect(await readsToPress(known)).toBe(0);
		expect(await readsToPress(unknown)).toBeGreaterThanOrEqual(1);
		expect(known.computer.effects.filter(pressOf(OPEN))).toHaveLength(1);
	});

	it("answers find_elements from the token's read, and that token still acts", async () => {
		const dir = freshDir();
		await exploreAndRename(dir, "Quarterly report");
		const warm = await start(dir);
		const token = tokenOf(await call(warm, "get_app_state", {}));
		const before = warm.computer.stateCalls;

		const found = await call(warm, "find_elements", { query: { label: "Open", role: "button" } });
		const content = await call(warm, "find_elements", { query: { text: "Open" } });

		expect(found).toMatchObject({ found: true, reused_observation: true, observation_token: token });
		expect(content["reused_observation"]).toBeUndefined();
		expect(warm.computer.stateCalls - before).toBe(1);
	});

	it("reads again when the window guard refuses the token's read, and sends nothing on its own", async () => {
		const dir = freshDir();
		await exploreAndRename(dir, "Quarterly report");
		const warm = await start(dir);
		await call(warm, "get_app_state", {});
		const before = warm.computer.stateCalls;
		warm.computer.preflightResult = { ok: false, reason: "window-bounds-changed" };

		const reply = await warm.client.callTool({
			name: "click_target",
			arguments: { app: "Finder", query: { label: "Open" } },
		});

		expect(jsonPayload(reply)["reused_observation"]).toBeUndefined();
		expect(warm.computer.stateCalls - before).toBeGreaterThanOrEqual(1);
		expect(warm.computer.effects.filter((effect) => effect.kind !== "close")).toEqual([]);
	});
});

describe("app knowledge #given a menu command with a key equivalent #when it is invoked #then the path and its keys are known next time", () => {
	it("stores the path with the shortcut the app publishes and offers it in known", async () => {
		const dir = freshDir();
		const computer = sheetApp();
		computer.menuShortcuts.set("File > Export…", "cmd+shift+e");
		const first = await start(dir, computer);
		const observed = await call(first, "get_app_state", {});

		const invoked = await call(first, "invoke_menu", {
			observation_token: tokenOf(observed),
			path: ["File", "Export…"],
		});
		const second = await call(await start(dir), "get_app_state", {});

		expect(invoked["invokeMenu"]).toMatchObject({ shortcut: "cmd+shift+e" });
		expect(stored(dir).menus["File > Export…"]).toMatchObject({ keys: "cmd+shift+e", uses: 1 });
		expect(second["known"]).toMatchObject({ menus: [{ path: ["File", "Export…"], keys: "cmd+shift+e" }] });
	});
});

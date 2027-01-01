import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AXTreeElement, AppKnowledge, type AppState, KnowledgeStore } from "@opencua/core";
import {
	ACTION_MAP_MAX_BYTES,
	type ActionMap,
	type KnowledgeRecall,
	buildActionMap,
	unsupportedActionMap,
} from "./action-map.js";
import { GuardedSession } from "./guarded-session.js";
import { createHarness, jsonPayload } from "./protocol-client-harness.js";
import { FakeGuardedComputer } from "./protocol-test-harness.js";

const root = mkdtempSync(join(tmpdir(), "action-map-protocol-"));
const FINDER = "com.apple.finder";
const OPEN = 9;
const NOTE = 20;

type Harness = Awaited<ReturnType<typeof createHarness>>;
const open: Harness[] = [];

afterEach(async () => {
	for (const harness of open.splice(0)) {
		await harness.close();
	}
});

afterAll(() => {
	rmSync(root, { recursive: true, force: true });
});

function freshDir(): string {
	return mkdtempSync(join(root, "case-"));
}

async function start(
	dir: string,
	computer = new FakeGuardedComputer(),
	learning: { readonly enabled?: boolean } = {},
): Promise<Harness> {
	const harness = await createHarness(computer, undefined, undefined, {
		serverOptions: {
			toolset: "full",
			knowledge: {
				stateDir: dir,
				versionOf: () => "1.0",
				...(learning.enabled === undefined ? {} : { enabled: () => learning.enabled === true }),
			},
		},
	});
	open.push(harness);
	return harness;
}

async function call(harness: Harness, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
	return jsonPayload(await harness.client.callTool({ name, arguments: { app: "Finder", ...args } }));
}

function mapOf(reply: Record<string, unknown>): ActionMap {
	const map = reply["action_map"];
	if (typeof map !== "object" || map === null) {
		throw new Error(`the reply carries no action_map: ${JSON.stringify(reply).slice(0, 300)}`);
	}
	return map as ActionMap;
}

function tokenOf(reply: Record<string, unknown>): string {
	const token = reply["observation_token"];
	if (typeof token !== "string") {
		throw new Error(`the reply carries no token: ${JSON.stringify(reply).slice(0, 300)}`);
	}
	return token;
}

function inputs(computer: FakeGuardedComputer): unknown[] {
	return computer.effects.filter((effect) => effect.kind !== "close");
}

async function readWith(elements: AXTreeElement[]): Promise<AppState> {
	const session = new GuardedSession(new FakeGuardedComputer());
	const token = tokenOf(jsonPayload(await session.observe({ app: "Finder", diffOnly: false })));
	let read: AppState | undefined;
	await session.verify(token, "Finder", { checks: [{ element_index: String(OPEN), exists: true }] }, (state) => {
		read = { ...state, elements };
	});
	if (read === undefined) {
		throw new Error("no fresh state");
	}
	return read;
}

function textField(id: number, label: string, actions: string[] = []) {
	return {
		id,
		role: "AXTextField",
		label,
		value: "",
		frame: { x: 200, y: id, width: 120, height: 24 },
		actions,
		children: [],
	};
}

function knowledgeFile(dir: string): string | undefined {
	const path = join(dir, "knowledge", `${FINDER}.json`);
	return existsSync(path) ? readFileSync(path, "utf8") : undefined;
}

const DEFAULT_ROUTE = [
	{ type: "click", control: "Open" },
	{ type: "set_value", control: "Name", value: "<text>" },
	{ type: "click", control: "Done" },
];

/**
 * What earlier runs of Finder learned: Open opened a Rename sheet with a Name field and Done, the route through them
 * held twice, File > Rename… opened the same sheet, and an Archive button the fake's window does not have.
 */
function seed(dir: string, routeSteps: readonly Record<string, unknown>[] = DEFAULT_ROUTE): void {
	const now = Date.now();
	new KnowledgeStore({ stateDir: dir }).update({ bundleId: FINDER, app: "Finder", version: "1.0" }, (record) => {
		const control = (role: string, label: string, kind: string, effects: Record<string, number>, uses: number) => {
			record.controls[`${kind}|${role}|${label}`] = {
				role,
				label,
				in: kind,
				path: "",
				at: [0.5, 0.5],
				actions: ["AXPress"],
				seen: 2,
				lastSeen: now,
				uses,
				misses: 0,
				effects,
			};
		};
		control("AXButton", "Open", "document", { "opens:sheet:Rename": 2 }, 3);
		control("AXTextField", "Name", "sheet:Rename", { sets_value: 2 }, 2);
		control("AXButton", "Done", "sheet:Rename", { "closes:dialog": 2 }, 2);
		control("AXButton", "Archive", "document", {}, 1);
		record.windows["sheet:Rename"] = {
			kind: "sheet",
			role: "AXSheet",
			title: "Rename",
			seen: 2,
			lastSeen: now,
			appearMs: { n: 2, avg: 200, max: 240 },
		};
		record.menus["File > Rename…"] = {
			path: ["File", "Rename…"],
			keys: "cmd+r",
			uses: 2,
			lastUsed: now,
			effects: { "opens:sheet:Rename": 2 },
		};
		record.routes.push({
			id: "seeded",
			steps: routeSteps as never,
			ends: "closes:dialog",
			ok: 2,
			fail: 0,
			streak: 0,
			lastUsed: now,
		});
	});
}

describe("action map #given no action_goal #when an app is observed #then the reply and its cost are as before", () => {
	it("carries no action_map, and a goal costs no extra read and sends no input", async () => {
		const harness = await start(freshDir());
		const before = harness.computer.stateCalls;
		const plain = await call(harness, "get_app_state", {});
		const plainReads = harness.computer.stateCalls - before;
		expect(harness.computer.stateOptions.at(-1)?.probeValueSettable).toBeUndefined();
		const goal = await call(harness, "get_app_state", { action_goal: "open" });
		expect(harness.computer.stateOptions.at(-1)?.probeValueSettable).toBe(true);

		expect(plain["action_map"]).toBeUndefined();
		expect(Object.keys(goal).filter((key) => key !== "action_map")).toEqual(
			Object.keys(plain).filter((key) => key !== "known"),
		);
		expect(harness.computer.stateCalls - before - plainReads).toBe(plainReads);
		expect(mapOf(goal).read).toBe("complete");
		expect(inputs(harness.computer)).toEqual([]);
	});

	it("refuses a blank or unbounded goal instead of ignoring it", async () => {
		const harness = await start(freshDir());
		for (const action_goal of ["   ", "x".repeat(201)]) {
			const reply = await harness.client
				.callTool({ name: "get_app_state", arguments: { app: "Finder", action_goal } })
				.then((result) => (result as { isError?: boolean }).isError === true)
				.catch(() => true);
			expect(reply).toBe(true);
		}
		expect(harness.computer.stateCalls).toBe(0);
	});
});

describe("action map #given a live read and what earlier runs learned #when a goal is named #then live controls, routes, menus and hints are told apart", () => {
	it("ranks the live controls with their ids, actions, risks and learned effects, and never repeats a value", async () => {
		const dir = freshDir();
		seed(dir);
		const harness = await start(dir);

		const map = mapOf(await call(harness, "get_app_state", { action_goal: "open the rename sheet" }));

		expect(map.controls[0]).toEqual({
			id: OPEN,
			role: "button",
			label: "Open",
			can: ["click"],
			status: "usable",
			m: 75,
			did: ["opens:sheet:Rename"],
			risk: ["opens_window"],
		});
		expect(map.controls.find((control) => control.id === NOTE)).toEqual({
			id: NOTE,
			role: "textfield",
			label: "Note",
			can: ["set_value"],
			status: "usable",
			m: 0,
			risk: ["overwrites_value"],
		});
		expect(map.reversible).toBe("unknown");
		expect(map.v).toBe("1.0");
		const text = JSON.stringify(map);
		expect(text).not.toContain("draft");
		expect(text).not.toContain("queued");
		expect(inputs(harness.computer)).toEqual([]);
	});

	it("offers the verified route as ready from its live first step, the menu path, and unverified chains through the sheet", async () => {
		const dir = freshDir();
		seed(dir);
		const harness = await start(dir);

		const map = mapOf(await call(harness, "get_app_state", { action_goal: "rename the name" }));

		expect(map.combos[0]).toEqual({
			from: "route",
			steps: [
				{ type: "click", control: "Open" },
				{ type: "set_value", control: "Name", value: "<text>" },
				{ type: "click", control: "Done" },
			],
			ids: [OPEN, null, null],
			status: "ready",
			verified: true,
			ok: 2,
			ends: "closes:dialog",
			m: 67,
			risk: ["closes_window"],
		});
		expect(map.combos).toContainEqual({
			from: "effect_chain",
			steps: [
				{ type: "invoke_menu", path: ["File", "Rename…"] },
				{ type: "set_value", control: "Name", value: "<text>" },
			],
			ids: [null, null],
			status: "unconfirmed",
			verified: false,
			ends: "opens:sheet:Rename",
			m: 67,
			risk: ["app_wide", "opens_window"],
		});
		expect(map.menus).toEqual([
			{
				path: ["File", "Rename…"],
				from: "learned",
				keys: "cmd+r",
				did: ["opens:sheet:Rename"],
				m: 67,
				risk: ["app_wide", "opens_window"],
			},
		]);
		expect(map.hints).toContainEqual({
			name: "Name",
			role: "textfield",
			status: "unconfirmed",
			needs: "sheet:Rename",
			did: ["sets_value"],
			uses: 2,
			m: 67,
		});
		expect(map.hints).toContainEqual({ name: "Archive", role: "button", status: "not_in_read", uses: 1, m: 0 });
		expect(map.matched).toBeGreaterThan(0);
		expect(inputs(harness.computer)).toEqual([]);
	});

	it("still recalls the learned route on a repeated request, after known was spent, and writes nothing for it", async () => {
		const dir = freshDir();
		seed(dir);
		const harness = await start(dir);
		const first = await call(harness, "get_app_state", { action_goal: "rename" });
		const stored = knowledgeFile(dir);

		const again = await call(harness, "get_app_state", { action_goal: "rename" });

		expect(first["known"]).toBeDefined();
		expect(again["known"]).toBeUndefined();
		expect(mapOf(again).combos.map((combo) => combo.from)).toContain("route");
		expect(mapOf(again)).toEqual(mapOf(first));
		expect(knowledgeFile(dir)).toBe(stored);
	});

	it("calls a learned control missing from a whole read stale, and only unconfirmed when the read was cut short", async () => {
		const dir = freshDir();
		seed(dir);
		const computer = new FakeGuardedComputer();
		computer.elementLabelOverrides.set(OPEN, "Launch");
		const harness = await start(dir, computer);

		const whole = mapOf(await call(harness, "get_app_state", { action_goal: "rename" }));
		computer.elementsTruncated = true;
		const cut = mapOf(await call(harness, "get_app_state", { action_goal: "rename" }));

		expect(whole.read).toBe("complete");
		expect(whole.combos.find((combo) => combo.from === "route")).toMatchObject({
			status: "stale",
			ids: [null, null, null],
		});
		expect(whole.hints).toContainEqual(expect.objectContaining({ name: "Open", status: "not_in_read" }));
		expect(cut.read).toBe("partial");
		expect(cut.combos.find((combo) => combo.from === "route")).toMatchObject({ status: "unconfirmed" });
		expect(cut.hints).toContainEqual(expect.objectContaining({ name: "Open", status: "unconfirmed" }));
		expect(cut.hints).toContainEqual(expect.objectContaining({ name: "Archive", status: "unconfirmed" }));
	});
});

describe("action map #given controls a name alone cannot use #when a goal names them #then each says why", () => {
	it("ranks by label without recall, preserving overwrite risk without revealing or ranking values", async () => {
		const state = await readWith([
			{ ...textField(1, "Private memo", ["AXSetValue"]), value: "Quartz" },
			textField(2, "Quartz address", ["AXSetValue"]),
		]);
		const map = buildActionMap({ state, goal: "quartz" });

		expect(map.controls).toEqual([
			{ id: 2, role: "textfield", can: ["set_value"], status: "usable", m: 100 },
			{ id: 1, role: "textfield", can: ["set_value"], status: "usable", m: 0, risk: ["overwrites_value"] },
		]);
		expect(map.matched).toBe(1);
		expect(JSON.stringify(map).toLowerCase()).not.toContain("quartz");
	});

	it("withholds credentials even when the field reports writable", async () => {
		const labels = ["API Key", "비밀번호", "密码", "パスワード", "One-time code"];
		const fields = labels.map((label, index) => ({
			...textField(index, label, ["AXPress", "AXSetValue"]),
			valueSettable: true,
		}));
		const map = buildActionMap({ state: await readWith(fields), goal: labels.join(" ") });

		expect(map.controls).toEqual(
			fields.map(({ id }) => ({ id, role: "textfield", can: [], status: "secure", m: 0 })),
		);
	});

	it("marks two same-named buttons ambiguous, a button with no action, and a secure field without its label", async () => {
		const computer = new FakeGuardedComputer();
		const button = (id: number, label: string, actions: string[]) => ({
			id,
			role: "AXButton",
			label,
			value: null,
			frame: { x: 200, y: id, width: 40, height: 20 },
			actions,
			children: [],
		});
		computer.extraElements.push(
			button(40, "Export", ["AXPress"]),
			button(41, "Export", ["AXPress"]),
			button(42, "Archive", []),
			{
				id: 43,
				role: "AXSecureTextField",
				label: "Password",
				value: "hunter2",
				frame: { x: 200, y: 50, width: 120, height: 24 },
				actions: ["AXSetValue"],
				children: [],
				secure: true,
			},
			{
				id: 52,
				role: "AXTextField",
				label: "Token",
				value: "s3cr3t",
				frame: { x: 200, y: 80, width: 120, height: 24 },
				actions: ["AXSetValue"],
				children: [],
				secure: true,
			},
		);
		const harness = await start(freshDir(), computer);

		const map = mapOf(await call(harness, "get_app_state", { action_goal: "export or archive" }));

		const byId = new Map(map.controls.map((control) => [control.id, control]));
		expect(byId.get(40)).toMatchObject({ label: "Export", status: "usable", same: 2, m: 33 });
		expect(byId.get(41)).toMatchObject({ label: "Export", same: 2 });
		expect(byId.get(42)).toEqual({ id: 42, role: "button", label: "Archive", can: [], status: "no_action", m: 33 });
		expect(byId.get(43)).toEqual({ id: 43, role: "securetextfield", can: [], status: "secure", m: 0 });
		expect(byId.get(52)).toEqual({ id: 52, role: "textfield", can: [], status: "secure", m: 0 });
		const text = JSON.stringify(map);
		expect(text).not.toContain("Password");
		expect(text).not.toContain("hunter2");
		expect(text).not.toContain("Token");
		expect(text).not.toContain("s3cr3t");
	});

	it("calls a text field without AXSetValue unconfirmed, never usable, while one with it stays usable", async () => {
		const computer = new FakeGuardedComputer();
		computer.extraElements.push({
			id: 71,
			role: "AXTextField",
			label: "Memo",
			value: "",
			frame: { x: 200, y: 71, width: 120, height: 24 },
			actions: [],
			children: [],
		});
		const harness = await start(freshDir(), computer, { enabled: false });

		const map = mapOf(await call(harness, "get_app_state", { action_goal: "memo" }));

		expect(map.controls.find((control) => control.id === 71)).toEqual({
			id: 71,
			role: "textfield",
			label: "Memo",
			can: [],
			unconfirmed: ["set_value"],
			status: "unconfirmed",
			m: 100,
		});
		expect(map.controls.find((control) => control.id === NOTE)).toMatchObject({
			can: ["set_value"],
			status: "usable",
		});
		expect(map.controls.some((control) => control.status === "usable" && control.can.includes("set_value"))).toBe(
			true,
		);
	});

	it("prefers explicit text writability over actions and only guesses when both are missing", async () => {
		const state = await readWith([
			{ ...textField(1, "Body"), role: "AXTextArea", valueSettable: true },
			{ ...textField(2, "Query", ["AXSetValue"]), role: "AXSearchField", valueSettable: false },
			{ ...textField(3, "City", ["AXPress"]), role: "AXComboBox", valueSettable: false },
			textField(4, "Name", ["AXSetValue"]),
			textField(5, "Memo"),
			{ ...textField(6, "Open", ["AXPress"]), role: "AXButton", valueSettable: true },
		]);
		const map = buildActionMap({ state, goal: "edit" });
		const byId = new Map(map.controls.map((control) => [control.id, control]));

		expect(byId.get(1)).toMatchObject({ can: ["set_value"], status: "usable" });
		expect(byId.get(2)).toMatchObject({ can: [], status: "no_action" });
		expect(byId.get(3)).toMatchObject({ can: ["click"], status: "usable" });
		expect(byId.get(4)).toMatchObject({ can: ["set_value"], status: "usable" });
		expect(byId.get(5)).toMatchObject({ can: [], status: "unconfirmed", unconfirmed: ["set_value"] });
		expect(byId.get(6)).toMatchObject({ can: ["click"], status: "usable" });
		expect(map.controls.filter((entry) => entry.unconfirmed).map((entry) => entry.id)).toEqual([5]);
	});

	it("detects secure fields by role and credential label with no knowledge attached, listing no action or label", async () => {
		const computer = new FakeGuardedComputer();
		const field = (id: number, role: string, label: string) => ({
			id,
			role,
			label,
			value: "hunter2",
			frame: { x: 200, y: id, width: 120, height: 24 },
			actions: ["AXSetValue", "AXConfirm"],
			children: [],
		});
		computer.extraElements.push(
			field(60, "AXSecureTextField", "Field"),
			field(61, "AXTextField", "Account Password"),
			field(62, "AXTextField", "비밀번호"),
		);
		const harness = await createHarness(computer, undefined, undefined, { serverOptions: { toolset: "full" } });
		open.push(harness);

		const map = mapOf(await call(harness, "get_app_state", { action_goal: "password" }));

		const byId = new Map(map.controls.map((control) => [control.id, control]));
		for (const id of [60, 61, 62]) {
			expect(byId.get(id)).toMatchObject({ can: [], status: "secure", m: 0 });
			expect(byId.get(id)).not.toHaveProperty("label");
			expect(byId.get(id)).not.toHaveProperty("unconfirmed");
		}
		const text = JSON.stringify(map);
		expect(text).not.toContain("hunter2");
		expect(text).not.toContain("Password");
	});
});

describe("action map #given a learned route #when its first action is not live in the read #then it is never ready", () => {
	function learn(dir: string, steps: Record<string, unknown>[]): void {
		seed(dir, [
			...steps,
			{ type: "set_value", control: "Name", value: "<text>" },
			{ type: "click", control: "Done" },
		]);
	}

	async function routeStatus(
		dir: string,
		computer: FakeGuardedComputer,
	): Promise<ActionMap["combos"][number] | undefined> {
		const harness = await start(dir, computer);
		return mapOf(await call(harness, "get_app_state", { action_goal: "open name done" })).combos.find(
			(combo) => combo.from === "route",
		);
	}

	it("is ready when its first control is live and supports the step", async () => {
		const dir = freshDir();
		learn(dir, [{ type: "click", control: "Open" }]);

		expect(await routeStatus(dir, new FakeGuardedComputer())).toMatchObject({
			status: "ready",
			ids: [OPEN, null, null],
		});
	});

	it("resolves repeated qualified steps to the sorted matching role, not a same-named field", async () => {
		const dir = freshDir();
		learn(dir, [
			{ type: "click", control: "OPEN|button" },
			{ type: "click", control: "Open|button" },
		]);
		const computer = new FakeGuardedComputer();
		computer.extraElements.push(
			textField(75, "Open"),
			...[83, 72].map((id) => ({
				...textField(id, "Open"),
				role: "AXButton",
				actions: ["AXPress"],
			})),
		);
		expect(await routeStatus(dir, computer)).toMatchObject({
			status: "ambiguous",
			ids: [[OPEN, 72, 83], [OPEN, 72, 83], null, null],
		});
	});

	it("is unconfirmed when the label matches a control that has no press action", async () => {
		const dir = freshDir();
		learn(dir, [{ type: "click", control: "Open" }]);
		const computer = new FakeGuardedComputer();
		computer.elementActions.set(OPEN, []);

		expect(await routeStatus(dir, computer)).toMatchObject({ status: "unconfirmed", ids: [OPEN, null, null] });
	});

	it("is unconfirmed for a set_value first step on a field that shows no AXSetValue", async () => {
		const dir = freshDir();
		learn(dir, [{ type: "set_value", control: "Name", value: "<text>" }]);
		const computer = new FakeGuardedComputer();
		computer.extraElements.push({
			id: 72,
			role: "AXTextField",
			label: "Name",
			value: "",
			frame: { x: 200, y: 72, width: 120, height: 24 },
			actions: [],
			children: [],
		});

		expect(await routeStatus(dir, computer)).toMatchObject({ status: "unconfirmed", ids: [72, 72, null] });
	});

	it("checks the same writability evidence before calling a set_value route ready", async () => {
		for (const valueSettable of [true, false]) {
			const dir = freshDir();
			learn(dir, [{ type: "set_value", control: "Name", value: "<text>" }]);
			const computer = new FakeGuardedComputer();
			const field = textField(72, "Name", valueSettable ? [] : ["AXSetValue"]);
			computer.extraElements.push({ ...field, valueSettable });

			expect(await routeStatus(dir, computer)).toMatchObject({
				status: valueSettable ? "ready" : "unconfirmed",
				ids: [72, 72, null],
			});
		}
	});

	it("is unconfirmed when it starts with keys, typing or the clipboard, which no read can show", async () => {
		for (const first of [
			{ type: "press_keys", keys: ["cmd+n"] },
			{ type: "type_text", text: "<text>" },
			{ type: "clipboard_write", text: "<text>" },
		]) {
			const dir = freshDir();
			learn(dir, [first]);

			expect(await routeStatus(dir, new FakeGuardedComputer())).toMatchObject({ status: "unconfirmed" });
		}
	});

	it("is ambiguous for two same-named first controls, and unconfirmed for a menu path the read does not show", async () => {
		const dir = freshDir();
		learn(dir, [{ type: "click", control: "Open" }]);
		const computer = new FakeGuardedComputer();
		computer.extraElements.push({
			id: 70,
			role: "AXButton",
			label: "Open",
			value: null,
			frame: { x: 200, y: 70, width: 40, height: 20 },
			actions: ["AXPress"],
			children: [],
		});
		expect(await routeStatus(dir, computer)).toMatchObject({ status: "ambiguous", ids: [[OPEN, 70], null, null] });

		const menuDir = freshDir();
		learn(menuDir, [{ type: "invoke_menu", path: ["File", "Rename…"] }]);
		expect(await routeStatus(menuDir, new FakeGuardedComputer())).toMatchObject({
			status: "unconfirmed",
			ids: [null, null, null],
		});
	});
});

describe("action map #given text the agent wrote #when a goal repeats it #then neither the text nor the goal comes back", () => {
	it("leaves a control named after typed text unnamed, and echoes no goal word", async () => {
		const computer = new FakeGuardedComputer();
		const harness = await start(freshDir(), computer);
		const observed = await call(harness, "get_app_state", {});
		await call(harness, "set_value", {
			observation_token: tokenOf(observed),
			element_index: String(NOTE),
			value: "Zebra Quartz",
		});
		computer.extraElements.push({
			id: 44,
			role: "AXButton",
			label: "Zebra Quartz",
			value: null,
			frame: { x: 200, y: 44, width: 60, height: 20 },
			actions: ["AXPress"],
			children: [],
		});

		const map = mapOf(await call(harness, "get_app_state", { action_goal: "zebra quartz qqmarker" }));

		const text = JSON.stringify(map).toLowerCase();
		expect(text).not.toContain("zebra");
		expect(text).not.toContain("qqmarker");
		expect(map.omitted?.["unnamed"]).toBeGreaterThanOrEqual(1);
		expect(map.controls.find((control) => control.id === 44)).toBeUndefined();
	});
});

describe("action map #given many controls or a goal in another script #when ranked #then it stays bounded and matches literally", () => {
	it("bounds even a multibyte reason on an unsupported target", () => {
		const map = unsupportedActionMap("open", "가".repeat(1500));
		expect(map.read).toBe("none");
		expect(Buffer.byteLength(JSON.stringify(map))).toBeLessThanOrEqual(4096);
	});

	it("fits exactly 4096 bytes with omission counts and drops another entry if one byte over", async () => {
		const state = await readWith([]);
		const padded = (padding: number) => {
			const actions = [`AXShow${"X".repeat(padding)}`];
			const elements = [textField(1, "Memo", actions), textField(2, "Memo", actions)];
			return buildActionMap({ state: { ...state, elements }, goal: "memo" });
		};
		const small = padded(0);
		const one = { ...small, controls: small.controls.slice(0, 1), matched: 1, omitted: { controls: 1 } };
		const room = 4096 - Buffer.byteLength(JSON.stringify(one));

		const exact = padded(room);
		expect(Buffer.byteLength(JSON.stringify(exact))).toBe(4096);
		expect(exact.controls.map((control) => control.id)).toEqual([1]);
		expect(exact.omitted).toEqual({ controls: 1 });
		expect(exact.matched).toBe(1);

		const over = padded(room + 1);
		expect(Buffer.byteLength(JSON.stringify(over))).toBeLessThanOrEqual(4096);
		expect(over.controls).toEqual([]);
		expect(over.omitted).toEqual({ controls: 2 });
		expect(over.matched).toBe(0);
	});

	it("keeps at most twelve controls within the byte cap and counts the rest", async () => {
		const computer = new FakeGuardedComputer();
		for (let index = 0; index < 300; index += 1) {
			computer.extraElements.push({
				id: 1000 + index,
				role: "AXButton",
				label: `Tool ${index}`,
				value: null,
				frame: { x: 300, y: index, width: 40, height: 20 },
				actions: ["AXPress", "AXShowMenu"],
				children: [],
			});
		}
		const harness = await start(freshDir(), computer);

		const map = mapOf(await call(harness, "get_app_state", { action_goal: "tool" }));

		expect(map.controls).toHaveLength(12);
		expect(map.controls[0]).toMatchObject({ can: ["click", "secondary:AXShowMenu"], m: 100 });
		expect(Buffer.byteLength(JSON.stringify(map))).toBeLessThanOrEqual(ACTION_MAP_MAX_BYTES);
		expect(map.omitted?.["controls"]).toBeGreaterThan(280);
	});

	it("ranks a Korean label first for a Korean goal", async () => {
		const computer = new FakeGuardedComputer();
		computer.extraElements.push({
			id: 50,
			role: "AXButton",
			label: "이름 바꾸기",
			value: null,
			frame: { x: 200, y: 50, width: 60, height: 20 },
			actions: ["AXPress"],
			children: [],
		});
		const harness = await start(freshDir(), computer);

		const map = mapOf(await call(harness, "get_app_state", { action_goal: "이름을 바꾸기" }));

		expect(map.controls[0]).toMatchObject({ id: 50, label: "이름 바꾸기", m: 100 });
	});
});

describe("action map #given learning off, a diff or an image-only read #when a goal is named #then it says only what that read can", () => {
	it("names live controls but no history with learning off, and writes nothing", async () => {
		const dir = freshDir();
		seed(dir);
		const stored = knowledgeFile(dir);
		const harness = await start(dir, new FakeGuardedComputer(), { enabled: false });

		const map = mapOf(await call(harness, "get_app_state", { action_goal: "rename" }));

		expect(map.controls.find((control) => control.id === OPEN)).toMatchObject({ label: "Open", status: "usable" });
		expect(map.controls.some((control) => control.did !== undefined)).toBe(false);
		expect([map.combos, map.menus, map.hints]).toEqual([[], [], []]);
		expect(map.v).toBeUndefined();
		expect(knowledgeFile(dir)).toBe(stored);
	});

	it("lists no live ids for a diff read, and no tree for an image-only read that still has no token", async () => {
		const dir = freshDir();
		seed(dir);
		const harness = await start(dir);
		await call(harness, "get_app_state", {});

		const diff = mapOf(await call(harness, "get_app_state", { diff_only: true, action_goal: "rename" }));
		const visual = await call(harness, "get_app_state", { profile: "visual", action_goal: "rename" });

		expect(diff).toMatchObject({ read: "diff_only", controls: [] });
		expect(diff.hints).toContainEqual(expect.objectContaining({ name: "Archive", status: "unconfirmed" }));
		expect(mapOf(visual)).toMatchObject({ read: "none", reason: "no_tree_requested", controls: [] });
		expect(visual["observation_token"]).toBeUndefined();
	});
});

describe("GuardedSession.verify #given a fresh-state callback #when the check's read can carry a next token #then it gets that read once", () => {
	async function sessionWith(dir: string): Promise<{ session: GuardedSession; computer: FakeGuardedComputer }> {
		const computer = new FakeGuardedComputer();
		const session = new GuardedSession(computer);
		session.useKnowledge(new AppKnowledge({ stateDir: dir, versionOf: () => "1.0", enabled: () => true }));
		return { session, computer };
	}

	it("rejects an apparently writable field when only its resolved live label names a credential", async () => {
		const { session } = await sessionWith(freshDir());
		const token = tokenOf(jsonPayload(await session.observe({ app: "Finder", diffOnly: false })));
		const maps: ActionMap[] = [];
		const checks = { checks: [{ element_index: String(NOTE), exists: true }] };
		await session.verify(token, "Finder", checks, (state, recall) => {
			const live = recall?.live;
			const note = live?.controls.get(NOTE);
			if (live === undefined || note === undefined) {
				throw new Error("missing live Note field");
			}
			const controls = new Map(live.controls);
			controls.set(NOTE, { ...note, label: "암호" });
			maps.push(buildActionMap({ state, goal: "암호", recall: { ...recall, live: { ...live, controls } } }));
		});
		expect(maps[0]?.controls.find((control) => control.id === NOTE)).toEqual({
			id: NOTE,
			role: "textfield",
			can: [],
			status: "secure",
			m: 0,
		});
	});

	it("hands over the final read and recall for a valid token, which a pure action map ranks, and never the token", async () => {
		const dir = freshDir();
		seed(dir);
		const { session, computer } = await sessionWith(dir);
		const observed = jsonPayload(await session.observe({ app: "Finder", diffOnly: false }));
		const seen: { state: AppState; recall: KnowledgeRecall | undefined }[] = [];

		const reply = jsonPayload(
			await session.verify(
				tokenOf(observed),
				"Finder",
				{ checks: [{ element_index: String(OPEN), exists: true }] },
				(state, recall) => seen.push({ state, recall }),
			),
		);

		expect(reply["verified"]).toBe(true);
		expect(seen).toHaveLength(1);
		const fresh = seen[0];
		if (fresh === undefined) {
			throw new Error("no fresh state");
		}
		const next = tokenOf(reply);
		expect(JSON.stringify(fresh)).not.toContain(next);
		expect(fresh.recall?.history?.routes).toHaveLength(1);
		const map = buildActionMap({ goal: "rename", state: fresh.state, recall: fresh.recall });
		expect(map.combos[0]).toMatchObject({ from: "route", status: "ready", ids: [OPEN, null, null] });
		expect(inputs(computer)).toEqual([]);
	});

	it("withholds the fresh state when the read and its observation both drifted to another window or bundle", async () => {
		class Drifting extends FakeGuardedComputer {
			bundle: string | undefined;
			override async getAppState(...args: Parameters<FakeGuardedComputer["getAppState"]>): Promise<AppState> {
				const state = await super.getAppState(...args);
				return this.bundle === undefined ? state : { ...state, bundleId: this.bundle };
			}
			override getInputObservation(pid: number): ReturnType<FakeGuardedComputer["getInputObservation"]> {
				const observation = super.getInputObservation(pid);
				return observation === undefined || this.bundle === undefined
					? observation
					: { ...observation, bundleId: this.bundle };
			}
		}
		const outcomes: string[] = [];
		for (const drift of [
			(computer: Drifting) => {
				computer.windowId = 99;
			},
			(computer: Drifting) => {
				computer.bundle = "com.example.impostor";
			},
			() => undefined,
		]) {
			const computer = new Drifting();
			const session = new GuardedSession(computer);
			const token = tokenOf(jsonPayload(await session.observe({ app: "Finder", diffOnly: false })));
			drift(computer);
			let calls = 0;
			const checks = { checks: [{ element_index: String(OPEN), exists: true }] };
			const outcome = await session
				.verify(token, "Finder", checks, () => {
					calls += 1;
				})
				.then(
					(reply) => `answered:${String(jsonPayload(reply)["verified"])}`,
					() => "refused",
				);
			const replay = await session.verify(token, "Finder", {}).then(
				() => "answered",
				() => "refused",
			);
			outcomes.push(`${calls}:${outcome}:${replay}`);
		}

		expect(outcomes).toEqual(["0:refused:refused", "0:refused:refused", "1:answered:true:refused"]);

		const plainOutcomes: string[] = [];
		for (const drift of [
			(computer: Drifting) => {
				computer.windowId = 99;
			},
			(computer: Drifting) => {
				computer.bundle = "com.example.impostor";
			},
		]) {
			const computer = new Drifting();
			const session = new GuardedSession(computer);
			const token = tokenOf(jsonPayload(await session.observe({ app: "Finder", diffOnly: false })));
			drift(computer);
			const reply = jsonPayload(
				await session.verify(token, "Finder", { checks: [{ element_index: String(OPEN), exists: true }] }),
			);
			plainOutcomes.push(String(reply["verified"]));
		}
		expect(plainOutcomes).toEqual(["true", "true"]);
	});

	it("is not called for a spent, unknown or another app's token, and verify without it answers as before", async () => {
		const { session } = await sessionWith(freshDir());
		const observed = jsonPayload(await session.observe({ app: "Finder", diffOnly: false }));
		const token = tokenOf(observed);
		let calls = 0;
		const count = (): void => {
			calls += 1;
		};

		const plain = jsonPayload(
			await session.verify(token, "Finder", { checks: [{ element_index: String(OPEN), exists: true }] }),
		);
		const spent = await session.verify(token, "Finder", {}, count).then(
			() => "answered",
			() => "refused",
		);
		const unknown = await session.verify("no-such-token", "Finder", {}, count).then(
			() => "answered",
			() => "refused",
		);
		const fresh = tokenOf(jsonPayload(await session.observe({ app: "Finder", diffOnly: false })));
		const otherApp = await session.verify(fresh, "Other", {}, count).then(
			() => "answered",
			() => "refused",
		);

		expect(plain["verified"]).toBe(true);
		expect(typeof plain["observation_token"]).toBe("string");
		expect([spent, unknown, otherApp]).toEqual(["refused", "refused", "refused"]);
		expect(calls).toBe(0);
	});
});

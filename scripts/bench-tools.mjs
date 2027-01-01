#!/usr/bin/env bun
// Build core, then: bun scripts/bench-tools.mjs --runs 30 --rows 200 --replies compact
// Each timed request crosses the in-memory MCP transport. Token setup and assertions are outside the timer.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { TOOL_NAMES, toolNamesFor } from "../packages/mcp/src/tool-names.ts";

const { values } = parseArgs({
	options: {
		runs: { type: "string", default: "30" },
		rows: { type: "string", default: "200" },
		replies: { type: "string", default: "compact" },
	},
});
const rounds = Number(values.runs);
const rows = Number(values.rows);
assert(Number.isSafeInteger(rounds) && rounds > 0);
assert(Number.isSafeInteger(rows) && rows >= 0 && rows <= 10000);
assert(["compact", "verbose"].includes(values.replies));
const dir = mkdtempSync(join(tmpdir(), "opencua-tools-"));
process.env.OPENCUA_STATE_DIR = dir;
process.env.OPENCUA_CURSOR = "off";
process.env.OPENCUA_HUD = "off";

const app = "Finder";
const named = { app };
const worker = { worker_id: "bench" };
const field = { element_index: "20" };
const query = { label: "Open" };
const button = { element_index: "9" };
const step = (value) => ({ type: "set_value", ...field, value });
const samples = new Map();
const rejected = new Set();
const replayed = new Set();
const REPLAY = -3;

function report(name, durations) {
	const sorted = durations.sort((a, b) => a - b);
	const quantile = (q) => sorted[Math.ceil(q * sorted.length) - 1];
	return { name, n: sorted.length, p50_ms: quantile(0.5), p95_ms: quantile(0.95) };
}

async function runRound({ client, computer }, round) {
	const measured = new Set();
	const call = async (name, args, timed = true) => {
		if (timed) {
			assert(!measured.has(name), `duplicate case: ${name}`);
			measured.add(name);
		}
		const start = performance.now();
		const response = await client.callTool({ name, arguments: args });
		const elapsed = performance.now() - start;
		const text = response.content.findLast((item) => item.type === "text")?.text;
		assert(!response.isError, `${name}: ${text?.slice(0, 350)}`);
		assert(text, `missing answer for ${name}`);
		if (timed && round >= 0) {
			const durations = samples.get(name) ?? [];
			durations.push(elapsed);
			samples.set(name, durations);
		}
		return JSON.parse(text);
	};
	const token = async (target = app) => {
		const state = await call("get_app_state", { app: target }, false);
		assert.equal(typeof state.observation_token, "string");
		return { app: target, observation_token: state.observation_token };
	};
	const checkRefusal = async (name, args, observation_token) => {
		const effects = [...computer.effects];
		const failure = await client.callTool({ name, arguments: { app, observation_token, ...args } });
		assert.equal(failure.isError, true, `${name} accepted a stale observation`);
		const body = JSON.parse(failure.content.findLast((item) => item.type === "text").text);
		assert.equal(body.code, "STALE_REF", `${name}: ${body.code}`);
		assert.equal(body.input ?? body.disposition?.delivery, "not_sent", name);
		assert.deepEqual(computer.effects, effects, `${name} dispatched on a stale observation`);
	};
	const action = async (name, args, kind) => {
		if (round === -2) {
			await checkRefusal(name, args, "00000000-0000-4000-8000-000000000000");
			rejected.add(name);
		}
		const target = await token();
		computer.effects.length = 0;
		const out = await call(name, { ...target, ...args });
		assert(
			computer.effects.some((e) => e.kind === kind),
			`${name}: ${JSON.stringify(computer.effects)}`,
		);
		if (round === REPLAY) {
			// Replay the exact successful request, not just a made-up UUID.
			await checkRefusal(name, args, target.observation_token);
			replayed.add(name);
		}
		return out;
	};
	const apps = await call("list_apps", {});
	assert(Array.isArray(apps) ? apps.some((a) => a.pid === 1234) : apps.apps.some((a) => a.endsWith("\t1234")));
	assert.equal((await call("open_app", { name: app })).opened, true);
	assert.equal((await call("list_windows", named)).windows[0].window_id, 71);
	assert.equal((await call("list_displays", {})).displays[0].id, 1);
	assert.equal((await call("get_capabilities", {})).server.toolset, "full");
	assert.equal((await call("ask_user", { question: "Choose", options: ["Save", "Cancel"] })).choice, "Save");
	assert.equal((await call("analyze_screen", named)).visualAnalysis.elements[0].label, "Back");
	const state = await call("get_app_state", { app, diff_only: false });
	assert.equal(typeof state.observation_token, "string");
	const found = await call("find_elements", { app, query });
	assert.equal(found.matches[0].element_index, "9");
	const verify = await call("verify_state", { ...(await token()), checks: [{ ...button, label: "Open" }] });
	assert.equal(verify.verified, true);
	await action("click", { x: 250, y: 200 }, "click");
	// The centre of the 500×400 observation maps to the centre of a 1000×800 window at (300,150).
	assert.deepEqual(computer.effects.at(-1).point, { x: 800, y: 550 });
	computer.effects.length = 0;
	await call("click_target", { app, query });
	assert(computer.effects.some((e) => e.kind === "performAction" && e.id === 9));
	await action("perform_secondary_action", { ...button, action: "AXShowMenu" }, "performAction");
	assert.equal(computer.effects.at(-1).action, "AXShowMenu");
	const value = `v${round}`;
	await action("set_value", { ...field, value }, "setValue");
	assert.equal(computer.fieldValues.get(20), value);
	await action("set_fields", { updates: [{ ...field, value: "pair" }] }, "setValue");
	assert.equal(computer.fieldValues.get(20), "pair");
	await action("select_text", { ...field, text: "pair" }, "selectText");
	assert.equal(computer.effects.at(-1).id, 20);
	await action("drag", { from_x: 4, from_y: 6, to_x: 200, to_y: 100 }, "drag");
	await action("scroll", { ...button, direction: "down" }, "performAction");
	assert.equal(computer.effects[0].action, "AXScrollDownByPage");
	await action("pinch", { scale: 1.5, x: 10, y: 20 }, "pinch");
	assert.equal(computer.effects.at(-1).scale, 1.5);
	await action("type_text", { text: "hello" }, "type");
	assert.equal(computer.effects.at(-1).text, "hello");
	await action("press_keys", { keys: ["return"] }, "key");
	assert.equal(computer.effects.at(-1).key, "return");
	await action("invoke_menu", { path: ["File", "Open"] }, "invokeMenu");
	assert.deepEqual(computer.effects.at(-1).path, ["File", "Open"]);
	await action("set_window_frame", { x: 20, y: 30, width: 800, height: 600 }, "frame");
	assert.deepEqual(computer.effects.at(-1).requested, { x: 20, y: 30, width: 800, height: 600 });
	assert.equal((await call("clipboard_read", {})).text, "local");
	await action("clipboard_write", { text: "replace" }, "clipboardWrite");
	assert.equal(computer.effects.at(-1).input.text, "replace");
	await action("clipboard_clear", {}, "clipboardWrite");
	assert.equal(computer.effects.at(-1).input.text, "");
	await action("run_steps", { steps: [step("batch")] }, "setValue");
	assert.equal(computer.fieldValues.get(20), "batch");
	await action(
		"run_hands",
		{ keyboard: [{ type: "type_text", text: value }], pointer: [{ type: "click", x: 10, y: 20 }] },
		"type",
	);
	assert(computer.effects.some((e) => e.kind === "click"));
	assert.equal((await call("run_script", { code: "return 6 * 7;" })).value, 42);
	assert.equal((await call("run_applescript", { source: "return 42" })).result, "42");
	assert.equal((await call("surface", { op: "listen", pid: 1234 })).peak, 0.25);
	assert.deepEqual((await call("virtual_space", { op: "status" })).spaces, []);
	assert.deepEqual((await call("record_window", { op: "list" })).recordings, []);
	assert.equal((await call("phone", { op: "devices" })).count, 1);
	const observed = await call("observe_apps", { apps: [app, "Other"] });
	assert.deepEqual(
		observed.apps.map((entry) => entry.result.pid),
		[1234, 5678],
	);
	const batches = observed.apps.map((entry) => ({
		app: entry.app,
		observation_token: entry.result.observation_token,
		steps: [step(entry.app)],
	}));
	computer.effects.length = 0;
	const parallel = await call("run_parallel", { batches });
	assert.deepEqual(
		parallel.batches.map((entry) => entry.ok),
		[true, true],
	);
	assert.deepEqual(new Set(computer.effects.map((e) => e.pid)), new Set([1234, 5678]));
	const [assignment] = await call("manage_workers", { op: "assign", assignments: [{ ...worker, app, task: "Edit" }] });
	assert.equal(assignment.worker_id, worker.worker_id);
	try {
		const answer = await call("run_worker", {
			...worker,
			observation_token: assignment.observation_token,
			steps: [step("worker")],
			expect: { checks: [{ ...field, value: "worker" }] },
		});
		assert.equal(answer.verification.verified, true);
	} finally {
		await call("manage_workers", { op: "release", ...worker }, false);
	}
	assert((await call("get_tool_usage", {})).calls >= measured.size - 1);
	assert.deepEqual(measured, new Set(TOOL_NAMES));
}

try {
	const { connect } = await import("./fixtures/tool-bench-host.mjs");
	for (const profile of ["lean", "standard", "full"]) {
		const harness = await connect(profile, values.replies, dir, rows);
		try {
			const { tools } = await harness.client.listTools();
			assert.deepEqual(tools.map((tool) => tool.name).sort(), [...toolNamesFor(profile)].sort());
			if (profile === "full") {
				for (let round = -2; round < rounds; round++) await runRound(harness, round);
				await runRound(harness, REPLAY);
				assert.deepEqual(replayed, rejected);
			}
		} finally {
			await harness.close();
			await harness.client.close();
		}
	}
	const tools = TOOL_NAMES.map((name) => report(name, samples.get(name)));
	const sum_p50_ms = tools.reduce((total, tool) => total + tool.p50_ms, 0);
	const result = {
		rounds,
		rows,
		replies: values.replies,
		rejected: [...rejected],
		replayed: [...replayed],
		sum_p50_ms,
		tools,
	};
	process.stdout.write(`${JSON.stringify(result)}\n`);
} finally {
	rmSync(dir, { recursive: true, force: true });
}

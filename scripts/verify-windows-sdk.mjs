#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { pixels } from "./verify-windows-board.mjs";

const log = (message) => {
	process.stdout.write(`${message}\n`);
};

if (process.platform !== "win32") {
	process.stderr.write(`verify-windows-sdk.mjs must be run on Windows (current platform: ${process.platform}).\n`);
	process.exit(1);
}

// Run against the compiled packages alongside this script, including in an installed app tree.
const { connectOpenCUA, createOpenCUA, defaultServerCommand, resolveServerSpawn } = await import(
	"../packages/sdk/dist/index.js"
);
const { PowerShellWindowsDriver, WindowsHostComputer } = await import("../packages/core/dist/windows.js");
const { runInInputScope, withCursorIdentity } = await import("../packages/core/dist/light.js");
const fixturePath = fileURLToPath(new URL("./verify-windows-fixture.ps1", import.meta.url));
const observeOptions = { includeScreenshot: false, includeAccessibilityTree: true };

async function checkHost(cua) {
	log("1. Checking Windows permissions...");
	const perms = await cua.permissions();
	assert.equal(perms.accessibility, "authorized");
	assert.equal(perms.screen, "authorized");
	log(`   permissions: ${JSON.stringify(perms)}`);

	log("2. Listing top-level windows and running apps...");
	const [windows, apps] = await Promise.all([cua.windows(), cua.apps()]);
	log(`   found ${windows.length} visible window(s) and ${apps.length} windowed app(s)`);
	assert.ok(apps.length > 0, "expected at least one running Windows app");

	log("3. Checking defaultServerCommand & resolveServerSpawn...");
	const serverCmd = defaultServerCommand(process.env, "win32");
	const launch = resolveServerSpawn(serverCmd.command, serverCmd.args, "win32");
	log(`   resolved MCP server launch: ${JSON.stringify(launch)}`);
}

async function observeField(probe, expected) {
	const obs = await probe.session.observe(observeOptions);
	assert.equal(obs.pid, probe.target.pid);
	assert.equal(obs.windowId, probe.target.windowId);
	assert.equal(obs.windowTitle, probe.title);
	assert.equal(obs.elements.filter((el) => el.secure).length, 1, "password field was not marked secure");
	assert.ok(!JSON.stringify(obs.elements).includes("fixture-private-marker"), "password leaked into observation");
	const fields = obs.byRole("text field").filter((el) => !el.secure && el.label === probe.title);
	assert.equal(fields.length, 1, `expected one named primary edit in ${probe.title}`);
	const [field] = fields;
	assert.equal(field.label, probe.title);
	assert.equal(field.value, expected);
	return field.id;
}

async function checkMovie(call, refused, probe) {
	const directory = mkdtempSync(join(tmpdir(), "opencua-recording-"));
	const path = join(directory, "fixture.mov");
	const target = { app: String(probe.target.pid), window_id: probe.target.windowId };
	const audio = process.argv.includes("--check-audio");
	let recording;
	try {
		const before = await call("get_app_state", target);
		const field = before.elements.find((e) => e.role === "text field" && e.label === probe.title);
		assert.ok(field && !field.secure);
		const write = (observation_token, value) =>
			call("set_value", { app: target.app, observation_token, element_index: String(field.id), value });
		recording = await call("record_window", { op: "start", ...target, path, max_seconds: 10, audio });
		assert.equal(recording.window_id, target.window_id);
		assert.equal(recording.audio, audio);
		if (audio) {
			assert.equal(recording.audio_source, "app");
			assert.equal(recording.audio_scope, "single-process");
		}
		assert.equal(recording.frames, 1);
		const changed = await write(before.observation_token, "recording-stage-two");
		const deadline = performance.now() + 5000;
		const progress = async () => {
			const { recordings } = await call("record_window", { op: "list" });
			return recordings.find((entry) => entry.recording_id === recording.recording_id);
		};
		const goal = (await progress()).frames + 3;
		for (;;) {
			const current = await progress();
			assert.equal(current.state, "recording");
			if (current.frames >= goal) break;
			assert.ok(performance.now() < deadline, "recording did not advance");
			await delay(40);
		}
		const result = await call("record_window", { op: "stop", recording_id: recording.recording_id });
		recording = undefined;
		let token = changed.observation_token;
		if (audio) {
			const child = await write(token, "audio-child-check");
			token = child.observation_token;
			await refused(
				"record_window",
				{ op: "start", ...target, path: join(directory, "denied.mov"), max_seconds: 5, audio },
				/single-process app without children/,
			);
			assert.deepEqual(readdirSync(directory), ["fixture.mov"]);
			log("AUDIO_CHILD_REFUSED_OK");
		}
		await write(token, field.value);
		const bytes = readFileSync(path);
		assert.equal(result.bytes, bytes.length);
		if (audio) {
			// The fixture never plays sound. An idle engine may supply no buffers or all-zero buffers.
			assert.equal(result.audio_peak, 0, "unexpected sound in silent fixture");
			assert.equal(typeof result.has_audio, "boolean");
			log(`AUDIO_CAPTURE_OK has_audio=${result.has_audio} peak=${result.audio_peak}`);
		} else assert.equal(result.has_audio, false);
		assert.equal(result.duration_s, result.frames / 5);
		assert.equal(result.width, probe.bounds.width);
		assert.equal(result.height, probe.bounds.height);
		log(`MOV_OK frames=${result.frames} bytes=${result.bytes} seconds=${result.duration_s}`);
		if (process.argv.includes("--emit-test-movie")) log(`FIXTURE_MOV ${bytes.toString("base64")}`);
	} finally {
		try {
			if (recording) await call("record_window", { op: "stop", recording_id: recording.recording_id });
		} finally {
			rmSync(directory, { force: true, recursive: true });
		}
	}
}

const match = { prefix: "둘째 🌱", text: "선택", suffix: " 끝" };
const repeated = "선택 끝 / 둘째 🌱선택 중 / 둘째 🌱선택 끝";

async function checkSelection(call, refused, probe) {
	const target = { app: String(probe.target.pid), window_id: probe.target.windowId };
	const observe = async () => {
		const { elements, observation_token } = await call("get_app_state", target);
		const field = elements.find((e) => e.role === "text field" && e.label === probe.title);
		assert.equal(field.value, probe.value);
		return { app: target.app, observation_token, element_index: String(field.id) };
	};
	const request = { ...(await observe()), ...match };
	await call("select_text", request);
	await refused("select_text", request, /STALE_REF/);
	await refused("select_text", { ...(await observe()), ...match, suffix: " 없음" }, /not found/);
}

async function checkDesktops(call, pid, handles, workArea) {
	const { displays } = await call("list_displays", {});
	assert.deepEqual(displays.find((d) => d.isMain).workArea, workArea, "SPI_GETWORKAREA mismatch");
	const { windows } = await call("list_windows", { app: String(pid) });
	assert.deepEqual(windows.map((w) => w.id).sort(), [...handles].sort());
	// Tool windows can have a positive current-desktop answer but no GUID.
	// Require an actual GUID from the inventory, never a synthetic fallback.
	const inventory = await call("list_windows", {});
	const known = inventory.windows.filter((w) => w.space === "current" && w.desktopId);
	assert.equal(new Set(known.map((w) => w.desktopId)).size, 1, "no unique current desktop GUID");
	const { desktopId, space_ids } = known[0];
	assert.match(desktopId, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i);
	assert.ok(Number.isSafeInteger(space_ids[0]) && space_ids[0] > 0);
	for (const window of windows) {
		assert.equal(window.space, "current", "the new test form must be on the current desktop");
		if (window.desktopId !== undefined) {
			assert.equal(window.desktopId, desktopId);
			assert.deepEqual(window.space_ids, space_ids);
		} else assert.equal(window.space_ids, undefined);
	}
	const { value } = await call("run_script", {
		read_only: true,
		code: `const spaces = apple.spaces();
			const ids = ${JSON.stringify(handles)};
			const active = await spaces.active();
			const desktop = (await spaces.displays())[0]?.spaces.find(s => s.id === active.activeSpaceId);
			const here = (await spaces.layout())[0]?.spaces.find(s => s.current);
			return [active.activeSpaceId, desktop?.uuid, here?.windows.filter(id => ids.includes(id))];`,
	});
	assert.equal(value[0], space_ids[0]);
	assert.equal(value[1], desktopId);
	assert.deepEqual(value[2].sort(), [...handles].sort());
	const current = await call("run_script", { code: `return await apple.spaces().show(${handles[0]});` });
	assert.equal(current.value.already, true);
	log(`DESKTOP_OK forms=2 workArea=${workArea.width}x${workArea.height} no-switch`);
}

async function checkFrameCleanup(call, refused, driver, probe, requireLiveChild) {
	const { pid, windowId } = probe.target;
	const original = probe.bounds;
	const left = Math.min(...(await driver.listDisplays()).map((display) => display.x));
	assert.ok(original.x + original.width < left, "frame test must stay offscreen");
	const check = async (expected) => {
		requireLiveChild();
		const window = (await driver.listWindows()).find((w) => w.id === windowId && w.processId === pid);
		assert.equal(window?.title, probe.title);
		assert.deepEqual(window.bounds, expected);
	};
	const place = async (offset) => {
		const frame = { ...original, x: original.x - offset };
		const step = { type: "set_window_frame", ...frame };
		await call("run_script", {
			code: `return await apple.app("${pid}", {window:${windowId}}).step(${JSON.stringify(step)});`,
		});
		await check(frame);
	};
	const cleanup = async () => (await call("run_script", { code: "return await apple.cleanUp();" })).value;
	await check(original);
	await place(60);
	await place(120);
	assert.deepEqual((await cleanup()).restoredFrames, [{ app: String(pid), windowId, ok: true }]);
	await check(original);
	const move = { type: "set_window_frame", ...original, x: original.x - 90 };
	const batch = (steps) => ({
		code: `return await apple.app("${pid}", {window:${windowId}}).batch(${JSON.stringify(steps)});`,
	});
	await refused(
		"run_script",
		batch([move, { ...move, x: move.x - 20 }, { type: "wait_for", window_title: "never-matches", timeout_ms: 25 }]),
		/wait_for timed out/,
	);
	await check({ ...original, x: move.x - 20 });
	assert.deepEqual((await cleanup()).restoredFrames, [{ app: String(pid), windowId, ok: true }]);
	await check(original);
	await refused("run_script", batch([{ ...move, width: 280 }]), /did not accept the requested bounds/);
	await check({ ...original, x: move.x, width: 300 });
	assert.deepEqual((await cleanup()).restoredFrames, [{ app: String(pid), windowId, ok: true }]);
	await check(original);
	log("FRAME_RECOVERY_OK two moves then failed wait, native width clamped 280->300, both restored");
	await place(80);
	// A different driver simulates a later manual adjustment, still on our transparent fixture only.
	const adjusted = { ...original, x: original.x - 81 };
	requireLiveChild();
	await driver.setWindowFrame(pid, windowId, adjusted);
	await check(adjusted);
	const result = await cleanup();
	assert.deepEqual(result.kept, [{ app: String(pid), reason: "frame-changed" }]);
	assert.deepEqual(result.restoredFrames, []);
	await check(adjusted);
	requireLiveChild();
	await driver.setWindowFrame(pid, windowId, original);
	await check(original);
	log("FRAME_CLEANUP_OK two moves restored, independent one-pixel adjustment preserved");
}

async function checkHands(call, refused, probe) {
	const { pid, windowId } = probe.target;
	const observed = await call("get_app_state", { app: String(pid), window_id: windowId });
	assert.equal(observed.window_title, probe.title);
	assert.deepEqual(observed.window_bounds, probe.bounds);
	const key = { type: "press_keys", keys: "F8", hold_seconds: 0.25 };
	const drag = {
		type: "drag",
		from_x: 32,
		from_y: 76,
		waypoints: [{ x: 96, y: 78 }],
		to_x: 160,
		to_y: 80,
		duration_ms: 100,
	};
	const request = { app: String(pid), observation_token: observed.observation_token, overlap: "always" };
	const pair = { keyboard: [key], pointer: [drag] };
	await refused(
		"run_hands",
		{ ...request, chunks: [pair, { pointer: [{ type: "scroll", direction: "down" }] }] },
		/explicit pointer target/,
	);
	await refused(
		"run_hands",
		{ ...request, overlap: "never", chunks: [pair, { pointer: [{ ...drag, to_x: -2 }] }] },
		/outside observed window/,
	);
	await refused(
		"run_hands",
		{ ...request, chunks: [pair, { ...pair, pointer: [{ ...drag, duration_ms: 500 }] }] },
		/cannot overlap/,
	);
	// Only the first, transparent fixture is red during F8. It is blue before and after; its sibling is lime.
	const result = await call(
		"run_hands",
		{
			...request,
			...pair,
			keyboard: [{ ...key, hold_seconds: 0.8 }],
			vision: { settle_ms: 150, include_screenshot: true },
			include_screenshot: true,
		},
		true,
	);
	assert.equal(result.frames.length, 2);
	const watch = result.hands.vision;
	assert.equal(watch.captured, true);
	assert.equal(watch.schedule, "concurrent");
	assert.equal(watch.image_index, 1);
	const during = pixels(result.frames[watch.image_index], 320, 100);
	const after = pixels(result.frames[0], 320, 100);
	for (const x of [12, 160, 300]) {
		assert.deepEqual([...during(x, 90)], [255, 0, 0], "vision did not see F8 held");
		assert.deepEqual([...after(x, 90)], [0, 0, 255], "final screenshot predates key release");
	}
	log("HANDS_PIXELS_OK during=red final=blue sibling=excluded");
	assert.equal(result.ok, true);
	assert.ok(result.overlap_ms >= 90, "pointer path did not run inside the hold");
	assert.equal(result.window_id, windowId);
	await refused("run_hands", { ...request, ...pair }, /STALE_REF/);
	const click = { keyboard: [{ ...key, hold_seconds: 0.05 }], pointer: [{ type: "click", x: 64, y: 72 }] };
	const scripted = await call("run_script", {
		code: `const doc=apple.app("${pid}", {window:${windowId}});
			await doc.observe();
			const pair=${JSON.stringify(click)};
			const simultaneous=await doc.hands(pair);
			const ordered=await doc.hands({...pair, overlap:"never"});
			return [simultaneous.overlap_ms, ordered.overlap_ms];`,
	});
	assert.ok(scripted.value[0] > 0);
	assert.equal(scripted.value[1], 0);
	log(`HANDS_DISPATCH drag_ms=${result.overlap_ms} click_ms=${scripted.value[0]} serial_ms=${scripted.value[1]}`);
	const fresh = await call("get_app_state", { app: String(pid), window_id: windowId });
	const started = performance.now();
	const vision = await call("run_hands", {
		app: String(pid),
		observation_token: fresh.observation_token,
		chunks: [
			{ vision: { max_elements: 1, settle_ms: 100, include_screenshot: false } },
			{ vision: { include_screenshot: false } },
		],
	});
	assert.ok(performance.now() - started >= 95);
	assert.equal(vision.chunks[0].element_count, 1);
	assert.equal(vision.chunks[1].element_count, fresh.element_count);
	assert.ok(fresh.element_count > 1);
	log(`HANDS_VISION_OK limit=1 next=${fresh.element_count} no-untargeted-scroll`);
}

async function checkFields(call, refused, probes) {
	for (const [index, probe] of probes.entries()) {
		const app = String(probe.target.pid);
		const state = await call("get_app_state", { app, window_id: probe.target.windowId });
		const primary = state.elements.find((e) => e.label === probe.title && e.role === "text field");
		const details = state.elements.find((e) => e.label === `Details ${index}`);
		const secret = state.elements.find((e) => e.secure);
		assert.ok(primary?.writable && secret);
		assert.equal(details?.writable, index === 0);
		const request = { app, observation_token: state.observation_token };
		const first = { element_index: String(primary.id), value: "필드 확인" };
		const second = { element_index: String(details.id), value: "두 번째 🌱" };
		await refused(
			"set_fields",
			{ ...request, updates: [first, { element_index: String(secret.id), value: "must not run" }] },
			/protected/,
		);
		const batch = { ...request, updates: [first, second] };
		if (index === 1) await refused("set_fields", batch, /not editable/);
		const before = await probe.session.observe(observeOptions);
		assert.equal(
			before.elements.find((e) => e.label === probe.title && e.role === "text field").value,
			`초기값 ${index}`,
		);
		if (index === 1) continue;
		const normalized = JSON.parse(
			await refused(
				"set_fields",
				{ ...request, updates: [first, { ...second, value: "trim-me " }, { ...first, value: "must not run" }] },
				/Field verification failed|did not retain/,
			),
		);
		assert.equal(normalized.setFields?.inputDispatched, 2, "lost the native edit dispatch receipt");
		assert.equal(normalized.setFields.verified, 1);
		assert.equal(normalized.setFields.steps[1].observed_value, "trim-me");
		assert.equal(normalized.setFields.steps[1].status, "unverified");
		const changed = await probe.session.observe(observeOptions);
		assert.equal(changed.elements.find((e) => e.label === "Details 0").value, "trim-me");
		assert.equal(changed.elements.find((e) => e.label === probe.title && e.role === "text field").value, first.value);
		log("FIELDS_NORMALIZED_OK dispatched=2 verified=1 third=unsent");
		request.observation_token = normalized.observation_token;
		const partial = JSON.parse(
			await refused(
				"set_fields",
				{ ...request, updates: [first, { ...second, value: "reset-first" }, { ...first, value: "must not run" }] },
				/Field verification failed/,
			),
		);
		assert.equal(partial.setFields.inputDispatched, 2);
		assert.equal(partial.setFields.verified, 1);
		assert.equal(partial.setFields.stoppedEarly, true);
		assert.equal(partial.setFields.steps[0].observed_value, "cleared");
		const reset = await probe.session.observe(observeOptions);
		assert.equal(reset.elements.find((e) => e.label === probe.title && e.role === "text field").value, "cleared");
		log("FIELDS_PARTIAL_OK earlier field reset, third write withheld");
		const replaced = JSON.parse(
			await refused(
				"set_fields",
				{
					...request,
					observation_token: partial.observation_token,
					updates: [first, { ...second, value: "replace-first" }, { ...first, value: "must not run" }],
				},
				/Field verification failed/,
			),
		);
		const replacement = (await probe.session.observe(observeOptions)).elements.find((e) => e.id === primary.id);
		assert.equal(replacement.label, primary.label);
		assert.equal(replacement.role, primary.role);
		assert.equal(replacement.value, first.value);
		assert.deepEqual(replacement.frame, primary.frame);
		assert.ok(primary.runtimeId && replacement.runtimeId && primary.runtimeId !== replacement.runtimeId);
		assert.equal(replaced.setFields.inputDispatched, 2);
		assert.equal(replaced.setFields.verified, 1);
		assert.equal(replaced.setFields.steps[0].status, "unverified");
		log("FIELDS_REPLACED_OK same id/role/label/frame/value, different native edit, third=unsent");
		batch.observation_token = replaced.observation_token;
		const written = await call("set_fields", batch);
		assert.equal(written.verified, true);
		assert.equal(written.setFields.requested, 2);
		assert.equal(written.setFields.inputDispatched, 2);
		assert.equal(written.setFields.verified, 2);
		assert.equal(written.setFields.outcomeVerified, true);
		assert.deepEqual(
			written.setFields.steps.map((s) => s.observed_value),
			[first.value, second.value],
		);
		const after = await probe.session.observe(observeOptions);
		assert.equal(after.elements.find((e) => e.label === probe.title && e.role === "text field").value, first.value);
		assert.equal(after.elements.find((e) => e.label === "Details 0").value, second.value);
		await refused("set_fields", batch, /STALE_REF/);
		const subtree = await call("get_app_state", {
			app,
			window_id: probe.target.windowId,
			subtree_of: primary.id,
			max_elements: 500,
		});
		assert.equal(subtree.elements.length, 1);
		assert.equal(subtree.elements[0].id, 0);
		assert.equal(subtree.elements[0].runtimeId, replacement.runtimeId);
		const restored = await call("set_value", {
			app,
			observation_token: subtree.observation_token,
			element_index: "0",
			value: "초기값 0",
		});
		assert.equal(restored.setValue.verified, true);
		assert.equal(restored.setValue.observed_value, "초기값 0");
		assert.equal(restored.elements.length, 1);
		assert.equal(restored.elements[0].runtimeId, replacement.runtimeId);
		log("FIELDS_SUBTREE_OK same native edit at subtree root 0");
	}
	log("FIELDS_OK two verified by independent SDK, protected and read-only tails refused before first write");
}

async function checkWorkersAndSelection({ pid, handles, runId, workArea }, probes, requireLiveChild, driver) {
	const server = fileURLToPath(new URL("../packages/mcp/dist/server.js", import.meta.url));
	const client = await connectOpenCUA({
		command: process.execPath,
		args: [server],
		env: { OPENCUA_DELIVERY: "background", OPENCUA_CURSOR: "off", OPENCUA_TOOLSET: "full" },
		timeoutMs: 20_000,
	});
	try {
		const reply = await client.callTool("run_applescript", {
			source: `tell application "${pid}" to get id of every window`,
		});
		assert.equal(reply.isError, false, "the Windows MCP server refused the fixture query");
		const data = JSON.parse(reply.content.find((item) => item.type === "text").text);
		assert.equal(data.ok, true);
		assert.deepEqual(data.result.split(", ").map(Number).sort(), [...handles].sort(), "unexpected fixture HWNDs");
		const call = async (name, args, withFrames = false) => {
			requireLiveChild();
			const result = await client.callTool(
				name,
				name === "manage_workers" || name === "run_worker" ? { session_id: runId, ...args } : args,
			);
			const text = result.content.find((item) => item.type === "text")?.text;
			assert.equal(result.isError, false, `${name}: ${text}`);
			const payload = JSON.parse(text);
			if (withFrames)
				payload.frames = result.content.filter((item) => item.type === "image").map((item) => item.data);
			return payload;
		};
		const refused = async (name, args, reason) => {
			requireLiveChild();
			const result = await client.callTool(name, name === "run_worker" ? { session_id: runId, ...args } : args);
			assert.equal(result.isError, true, `expected ${name} refusal`);
			assert.match(result.content[0].text, reason);
			return result.content[0].text;
		};
		await checkDesktops(call, pid, handles, workArea);
		await checkFrameCleanup(call, refused, driver, probes[0], requireLiveChild);
		await checkHands(call, refused, probes[0]);
		const menuTarget = { app: String(pid), window_id: handles[1], app_only: true };
		await refused("get_app_state", { app: menuTarget.app, app_only: true }, /window_id/);
		const menu = await call("get_app_state", menuTarget);
		assert.equal(menu.app_only, true);
		assert.equal(menu.window_id, handles[1]);
		assert.equal(menu.window_title, undefined);
		assert.ok(menu.elements.every(({ role }) => role === "menu bar" || role === "menu item"));
		assert.deepEqual(
			menu.elements.map((item) => item.label),
			[null, "Fixture", "Mark", "Locked", "Duplicate", "Duplicate"],
		);
		const command = { app: menuTarget.app, observation_token: menu.observation_token };
		await refused("invoke_menu", { ...command, path: ["Fixture", "Locked"] }, /disabled/);
		await refused("invoke_menu", { ...command, path: ["Fixture", "Duplicate"] }, /ambiguous/);
		await refused("type_text", { ...command, text: "must not run" }, /app_only/);
		const marked = await call("invoke_menu", { ...command, path: ["Fixture", "Mark"] });
		assert.equal(marked.app_only, true);
		assert.deepEqual(marked.invokeMenu, { resolvedPath: ["Fixture", "Mark"], action: "WM_COMMAND" });
		await refused("invoke_menu", { ...command, path: ["Fixture", "Mark"] }, /STALE_REF/);
		await refused("click", { ...command, observation_token: marked.observation_token, x: 5, y: 5 }, /app_only/);
		await call("invoke_menu", {
			app: menuTarget.app,
			observation_token: marked.observation_token,
			path: ["Fixture", "Duplicate"],
			index: 1,
		});
		const scripted = await call("run_script", {
			code: `const doc=apple.app("${pid}", {window:${handles[1]}});
			    await doc.observe({appOnly:true});
			    await doc.waitFor({label:"Mark"});
			    return (await doc.menu("Fixture > Mark")).invokeMenu.action;`,
		});
		assert.equal(scripted.value, "WM_COMMAND");
		await checkMovie(call, refused, probes[0]);
		await checkFields(call, refused, probes);
		const initial = await Promise.all(
			handles.map((window_id) => call("get_app_state", { app: String(pid), window_id })),
		);
		const lanes = initial.map(({ observation_token, elements }, i) => ({
			id: `lane-${i}`,
			observation_token,
			steps: [
				[
					"set_value",
					i === 0 ? elements.find((e) => e.label === probes[i].title && e.role === "text field").id : 999999,
					"must not run",
				],
			],
		}));
		await refused("run_parallel", { lanes }, /STALE_REF/);
		const blocked = initial[1].elements.filter((e) => e.secure || e.label === "Details 1");
		assert.equal(blocked.length, 2);
		for (const field of blocked) {
			const guarded = { ...lanes[1], steps: [["set_value", field.id, "must not run"]] };
			await refused("run_parallel", { lanes: [lanes[0], guarded] }, /protected|not editable/);
		}
		const navigate = { type: "open_url", url: "https://example.invalid/never-open" };
		await refused(
			"run_steps",
			{ app: String(pid), observation_token: lanes[0].observation_token, steps: [...lanes[0].steps, navigate] },
			/owned WebView2 window/,
		);
		await refused("run_parallel", { lanes: [lanes[0], { ...lanes[1], steps: [navigate] }] }, /owned WebView2 window/);
		for (const [i, probe] of probes.entries()) await observeField(probe, `초기값 ${i}`);
		for (const lane of lanes) {
			await call("verify_state", { app: String(pid), observation_token: lane.observation_token });
		}
		log("FIELDS_PARALLEL_OK protected and read-only, no-partial-write tokens-intact");
		log("URL_PREFLIGHT_OK no-partial-write tokens-intact");
		const assignments = handles.map((window_id, i) => ({
			worker_id: `writer-${i}`,
			task: `Verify fixture ${i}`,
			app: String(pid),
			window_id,
		}));
		const { workers } = await call("manage_workers", { op: "assign", assignments });
		try {
			assert.equal(workers.length, 2);
			assert.deepEqual((await call("list_windows", { app: String(pid) })).windows, []);
			const reserved = await call("run_script", {
				read_only: true,
				code: `const ids = ${JSON.stringify(handles)};
					return (await apple.spaces().layout()).some(d => d.spaces.some(s => s.windows.some(id => ids.includes(id))));`,
			});
			assert.equal(reserved.value, false, "a worker-owned window leaked into Spaces");
			await refused("run_script", { code: `return await apple.spaces().show(${handles[0]});` }, /accessible list/);
			log("DESKTOP_RESERVED_OK");
			await refused("run_applescript", { source: `tell application "${pid}" to count windows` }, /different worker/);
			const requests = workers.map((worker, i) => {
				const { worker_id, observation_token, cursor_label } = worker;
				assert.equal(worker.window_id, handles[i]);
				assert.equal(worker.pid, pid);
				assert.equal(worker_id, assignments[i].worker_id);
				assert.equal(cursor_label, `${runId} · ${worker_id}`);
				const target = { role: "text field", label: probes[i].title };
				const value = `작업자 ${i} ${runId}`;
				return {
					worker_id,
					observation_token,
					steps: [{ type: "set_value", target, value }],
					expect: { checks: [{ target, value }] },
				};
			});
			const replies = await Promise.all(requests.map((request) => call("run_worker", request)));
			for (const [i, reply] of replies.entries()) {
				assert.equal(reply.verified, true);
				assert.equal(reply.window_id, handles[i]);
				assert.notEqual(reply.observation_token, requests[i].observation_token);
			}
			await refused("run_worker", requests[0], /STALE_REF/);
			const { worker_id, observation_token } = replies[0];
			const check = { worker_id, observation_token, steps: [{ type: "wait_for", window_title: probes[0].title }] };
			await call("manage_workers", { op: "pause", worker_id });
			await call("manage_workers", { op: "resume", worker_id });
			await refused("run_worker", check, /STALE_REF/);
			const fresh = await call("manage_workers", { op: "observe", worker_id });
			const renewed = { ...check, observation_token: fresh.observation_token };
			await refused("run_worker", { ...renewed, expect: { window_title: `missing-${runId}` } }, /window_title/);
			await refused("run_worker", renewed, /STALE_REF/);
			const recovery = await call("manage_workers", { op: "observe", worker_id });
			assert.equal(
				(
					await call("run_worker", {
						...check,
						observation_token: recovery.observation_token,
						expect: requests[0].expect,
					})
				).verified,
				true,
			);
		} finally {
			assert.equal((await call("manage_workers", { op: "release_session" })).released, 2);
		}
		await checkSdkEdits(pid, handles, runId, probes, requireLiveChild);
		await checkSelection(call, refused, probes[0]);
	} finally {
		await client.close();
	}
}

async function checkVisionCancel(driver, probes, fixture) {
	const scope = { target: probes[0].target };
	const sibling = { target: probes[1].target };
	const capture = await runInInputScope(scope, () => driver.prepareWindowCapture());
	const other = await runInInputScope(sibling, () => driver.prepareWindowCapture());
	const active = new AbortController();
	const queued = new AbortController();
	const armed = once(fixture.lines, "line", { signal: AbortSignal.timeout(5000) });
	fixture.child.stdin.write("arm\n");
	assert.equal((await armed)[0], "PRINT_ARMED");
	const started = once(fixture.lines, "line", { signal: AbortSignal.timeout(5000) });
	const pending = runInInputScope(scope, () => capture(active.signal));
	const cancelled = assert.rejects(pending, /active cancelled/);
	let elapsed;
	try {
		const [marker] = await Promise.race([started, cancelled.then(() => [])]);
		assert.match(marker, /^PRINT_STARTED (0317|0318|000F)$/);
		log(marker);
		const waiting = runInInputScope(sibling, () => other(queued.signal));
		queued.abort(new Error("queued cancelled"));
		await assert.rejects(waiting, /queued cancelled/);
		const before = performance.now();
		active.abort(new Error("active cancelled"));
		await cancelled;
		elapsed = performance.now() - before;
		assert.ok(elapsed < 3000, `capture took ${elapsed}ms to cancel`);
	} finally {
		fixture.child.stdin.write("release\n");
		active.abort(new Error("active cancelled"));
		await cancelled;
	}
	const next = await runInInputScope(scope, capture);
	assert.deepEqual([...pixels(next.data.toString("base64"), 320, 100)(160, 90)], [0, 0, 255]);
	const otherFrame = await runInInputScope(sibling, other);
	assert.ok(otherFrame.data.length > 0);
	log(`VISION_CANCEL_OK queued=unsent active=${Math.round(elapsed)}ms recovered=both`);
}

async function checkWindows({ cua, computer, driver, cursor }, fixture) {
	const { pid, handles, runId, child } = fixture;
	const requireLiveChild = () => {
		assert.ok(child.exitCode === null && child.signalCode === null, "fixture exited during verification");
	};
	assert.equal(handles.length, 2);
	assert.notEqual(handles[0], handles[1]);
	const windows = await cua.windows();
	const probes = [];
	for (const [index, windowId] of handles.entries()) {
		assert.ok(Number.isSafeInteger(windowId) && windowId > 0);
		const title = `OpenCUA-${runId}-${index}`;
		const win = windows.find((row) => row.processId === pid && row.id === windowId);
		assert.equal(win?.title, title, "fixture PID, HWND and run-specific title must agree");
		const session = await cua.app(pid, { windowId, cursorLabel: title });
		probes.push({
			session,
			title,
			target: { pid, windowId },
			bounds: win.bounds,
			origin: fixture.origins[index],
			value: `${repeated} 한글 입력 확인 ${index} ${runId}`,
			x: 40 + index * 80,
			y: 72,
		});
	}

	if (process.argv.includes("--check-vision-cancel")) await checkVisionCancel(driver, probes, fixture);
	log("4. Checking the Windows MCP window query, concurrent workers and stale token refusal...");
	requireLiveChild();
	for (const [i, probe] of probes.entries()) await observeField(probe, `초기값 ${i}`);
	await checkWorkersAndSelection(fixture, probes, requireLiveChild, driver);
	return checkTargets({ cua, computer, driver, cursor }, fixture, probes, requireLiveChild);
}

async function checkSdkEdits(pid, handles, runId, probes, requireLiveChild) {
	const menuClient = createOpenCUA({
		delivery: "background",
		windowsHostOptions: { cursorOverlayOptions: { enabled: false } },
	});
	try {
		requireLiveChild();
		const menu = await menuClient.app(pid, { windowId: handles[1] });
		const view = await menu.observe({ appOnly: true });
		assert.equal(view.state.appOnly, true);
		assert.equal(view.screenshot(), undefined);
		await assert.rejects(() => menu.click({ x: 40, y: 72 }), /menu observation only/i);
		await assert.rejects(() => menu.menu(["Fixture", "Duplicate"]), /ambiguous/);
		requireLiveChild();
		assert.equal((await menu.menu(["Fixture", "Mark"])).action, "WM_COMMAND");
	} finally {
		await menuClient.close();
	}

	log("5. Observing and writing Korean through UIA in two windows of one process...");
	for (const [index, probe] of probes.entries()) {
		const sample = await probe.session.observe({ ...observeOptions, probe: true });
		const sampleField = sample.byRole("text field").find((el) => !el.secure && el.label === probe.title);
		assert.ok(sampleField);
		requireLiveChild();
		await assert.rejects(() => probe.session.setValue(sampleField.id, "must not run"), /stale observation/i);
		const id = await observeField(probe, `작업자 ${index} ${runId}`);
		requireLiveChild();
		assert.deepEqual(await probe.session.setValue(id, probe.value), { typed: false });
		await observeField(probe, probe.value);
	}

	log("6. Checking exact UTF-16 selection ranges in separate background windows...");
	const second = probes[1];
	const selected = await second.session.observe(observeOptions);
	const protectedId = selected.elements.find((el) => el.secure).id;
	requireLiveChild();
	assert.equal(await second.session.selectText(protectedId, { selection: "text" }), undefined);
	for (const options of [
		{ selection: "text" },
		{ selection: "before" },
		{ selection: "after" },
		{ selection: "before", ...match },
		{ selection: "after", ...match },
	]) {
		const id = await observeField(second, second.value);
		requireLiveChild();
		assert.deepEqual(await second.session.selectText(id, options), { verified: true });
	}
}

async function checkTargets({ cua, computer, driver, cursor }, { pid, handles }, probes, requireLiveChild) {
	const [first, second] = probes;
	log("7. Checking scoped background virtual cursor delivery...");
	for (const probe of probes) {
		await observeField(probe, probe.value);
		const point = { x: probe.origin.x + probe.x, y: probe.origin.y + probe.y };
		requireLiveChild();
		await withCursorIdentity(probe.title, () =>
			runInInputScope({ target: probe.target }, () => computer.move(point)),
		);
		assert.deepEqual(cursor.last, { point, press: false, label: probe.title, target: probe.target });
		requireLiveChild();
		await withCursorIdentity(probe.title, () =>
			runInInputScope({ target: probe.target }, () => computer.scroll({ direction: "down", amount: 1 })),
		);
		assert.deepEqual(cursor.last, {
			point: probe.origin.center,
			press: false,
			label: probe.title,
			target: probe.target,
		});
	}

	log("8. Rejecting conflicting, missing and wrong-PID window targets...");
	const windowError = /\bwindow\b.*(?:missing|conflict|does not belong|outside)|\bhwnd\b.*(?:missing|mismatch)/i;
	const siblingPoint = { x: first.bounds.x + first.x, y: first.bounds.y + first.y };
	assert.ok(siblingPoint.y < second.bounds.y, "fixture windows must remain separated");
	requireLiveChild();
	await assert.rejects(
		() => runInInputScope({ target: second.target }, () => driver.move(siblingPoint, "background", pid)),
		/outside.*(?:client|window)/i,
	);
	await assert.rejects(
		() => runInInputScope({ target: first.target }, () => second.session.observe(observeOptions)),
		windowError,
	);
	// Only an impossible HWND or our own child's HWND. Check the worker too: SDK preflight can mask a fallback.
	for (const target of [
		{ pid, windowId: Number.MAX_SAFE_INTEGER },
		{ pid: process.pid, windowId: handles[0] },
	]) {
		requireLiveChild();
		const wrong = await cua.app(target.pid, { windowId: target.windowId });
		await assert.rejects(() => wrong.observe(observeOptions), windowError);
		await assert.rejects(
			() => driver.getAppState(target.pid, { ...observeOptions, windowId: target.windowId }),
			windowError,
		);
	}
	for (const probe of probes) await observeField(probe, probe.value);
	return probes.map(({ value, x, y, origin }, index) => ({
		value,
		details: index === 0 ? "두 번째 🌱" : "before",
		selectionStart: value.lastIndexOf("선택") + (index === 0 ? 0 : "선택".length),
		selectionLength: index === 0 ? "선택".length : 0,
		selectedText: index === 0 ? "선택" : "",
		privateSelectionLength: 0,
		x,
		y,
		moves: 1,
		hands: index === 0 ? "KD32,76;M96,78;M160,80;U160,80;kKD64,72;U64,72;kKkD64,72;U64,72;" : "",
		wheel: [1, origin.center.x, origin.center.y, -120],
		// Mark once by MCP, script and SDK; second duplicate adds ten.
		menuCommands: index === 1 ? 13 : 0,
		activated: false,
		protectedIntact: true,
	}));
}

async function verifyFixture(host) {
	const runId = randomUUID();
	const args = ["-NoProfile", "-NonInteractive", "-STA", "-ExecutionPolicy", "Bypass", "-File", fixturePath, runId];
	if (process.argv.includes("--check-audio")) args.push("-CheckAudio");
	if (process.argv.includes("--check-vision-cancel")) args.push("-CheckVisionCancel");
	const child = spawn("powershell.exe", args, { windowsHide: true, stdio: ["pipe", "pipe", "inherit"] });
	const lines = createInterface({ input: child.stdout });
	const closed = once(child, "close");
	const startup = setTimeout(() => child.kill(), 20_000);
	let expected;
	let report;
	let status;
	try {
		const [line] = await Promise.race([once(lines, "line"), closed.then(() => [])]);
		clearTimeout(startup);
		assert.ok(line, "WinForms fixture exited before reporting its HWNDs");
		const ready = JSON.parse(line);
		assert.equal(ready.pid, child.pid);
		lines.on("line", (result) => {
			if (!result.startsWith("PRINT_")) report = result;
		});
		expected = await checkWindows(host, { ...ready, runId, child, lines });
	} finally {
		clearTimeout(startup);
		// EOF also shuts down the message pump if the verifier itself exits unexpectedly.
		child.stdin.end();
		const deadline = setTimeout(() => child.kill(), 3_000);
		try {
			[status] = await closed;
		} finally {
			clearTimeout(deadline);
			lines.close();
		}
	}
	assert.equal(status, 0, "fixture did not exit cleanly");
	assert.ok(report, "fixture did not return its independent readback");
	const { windows, desktopChanged } = JSON.parse(report);
	assert.equal(desktopChanged, false, "foreground or OS pointer changed during the run; noninterference not verified");
	assert.deepEqual(windows, expected, "unexpected edit, activation or virtual cursor destination");
	log(`HANDS_RECEIVED_OK ${windows[0].hands} sibling=none`);
}

const driver = new PowerShellWindowsDriver();
// Record the virtual cursor's paint request instead of drawing on the desktop.
// The real driver must independently deliver the matching WM_MOUSEMOVE to each form.
const cursor = {
	async showAt(point, press, label, target) {
		this.last = { point, press, label, target };
	},
};
const computer = new WindowsHostComputer({ driver, delivery: "background", cursorOverlay: cursor });
const cua = createOpenCUA({ computer, delivery: "background", windowsHostOptions: { driver } });
try {
	await checkHost(cua);
	await verifyFixture({ cua, computer, driver, cursor });
} finally {
	await Promise.all([cua.close(), computer.close(), driver.close()]);
}
log("ALL WINDOWS SDK LIVE CHECKS PASSED.");

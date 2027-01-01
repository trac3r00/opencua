// An interactive Windows desktop is required. Never target an existing app or load a remote URL.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { boardMatches } from "./verify-windows-board.mjs";

if (process.platform !== "win32") throw new Error("Run this check on Windows");
const { PowerShellWindowsDriver } = await import("../packages/core/dist/windows.js");
const { connectOpenCUA } = await import("../packages/sdk/dist/index.js");
const server = fileURLToPath(new URL("../packages/mcp/dist/server.js", import.meta.url));
const scratch = mkdtempSync(join(tmpdir(), "opencua-board-check-"));
const client = await connectOpenCUA({
	command: process.execPath,
	args: [server],
	env: { OPENCUA_DELIVERY: "background", OPENCUA_CURSOR: "off", OPENCUA_TOOLSET: "full", TEMP: scratch, TMP: scratch },
}).catch((error) => {
	rmSync(scratch, { recursive: true, force: true });
	throw error;
});
const profiles = () => readdirSync(scratch).filter((name) => name.startsWith("opencua-webview-"));
const observer = new PowerShellWindowsDriver();

async function call(name, args) {
	const result = await client.callTool(name, args);
	const text = result.content.find((item) => item.type === "text")?.text;
	assert.equal(result.isError, false, `${name}: ${text}`);
	return { ...JSON.parse(text), image: result.content.find((item) => item.type === "image")?.data };
}

async function desktop() {
	return { pointer: await observer.getCursorPosition(), foreground: (await observer.activeWindow())?.id };
}

let owned;
try {
	const { displays } = await call("list_displays", {});
	const left = Math.min(...displays.map((d) => d.x));
	const initial = await desktop();
	owned = await call("surface", { op: "open", url: "opencua:board", frame: [left - 900, 0, 800, 600] });
	try {
		const target = { app: owned.app, window_id: owned.window_id };
		const window = (await observer.listWindows()).find((win) => win.id === owned.window_id);
		assert.equal(window?.processId, owned.pid);
		assert.equal(window.bundleId.toLowerCase(), "opencuasurface");
		assert.equal(profiles().length, 1, "expected one isolated WebView2 profile");
		assert.ok(window.bounds.x + window.bounds.width < left);
		assert.deepEqual(await desktop(), initial, "opening the surface changed the desktop");
		const read = () =>
			call("get_app_state", { ...target, include_screenshot: true, include_accessibility_tree: false });
		const before = await read();
		assert.ok(boardMatches(before, false), "expected blank white canvas before the stroke");
		const { screenshotWidth: w, screenshotHeight: h } = before;
		await call("drag", {
			app: target.app,
			observation_token: before.observation_token,
			from_x: Math.round(w / 4),
			from_y: Math.round(h / 2),
			to_x: Math.round((3 * w) / 4),
			to_y: Math.round((3 * h) / 4),
		});
		const deadline = Date.now() + 3000;
		let painted = false;
		do {
			painted = boardMatches(await read(), true);
		} while (!painted && Date.now() < deadline);
		assert.ok(painted, "expected a black stroke along the requested path and white pixels on both sides");
		const fresh = await read();
		const reset = await call("run_steps", {
			app: target.app,
			observation_token: fresh.observation_token,
			steps: [{ type: "open_url", url: "opencua:board" }],
		});
		assert.equal(reset.window_id, owned.window_id);
		assert.notEqual(reset.observation_token, fresh.observation_token);
		const resetDeadline = Date.now() + 3000;
		let cleared = false;
		do {
			cleared = boardMatches(await read(), false);
		} while (!cleared && Date.now() < resetDeadline);
		assert.ok(cleared, "opening the bundled board again did not clear the previous stroke");
		assert.equal(profiles().length, 1, "navigation must reuse the same profile");
		assert.equal((await call("surface", { op: "listen", pid: owned.pid, duration_ms: 100 })).playing, false);
		assert.deepEqual(await desktop(), initial, "surface input changed the desktop");
	} finally {
		const result = await call("surface", { op: "close", pid: owned.pid });
		assert.equal(result.closed, owned.pid);
	}
	assert.ok(!(await observer.listWindows()).some((w) => w.id === owned.window_id && w.processId === owned.pid));
	assert.deepEqual(profiles(), [], "WebView2 profile was not removed by close");
	assert.deepEqual(await desktop(), initial, "closing the surface changed the desktop");
	process.stdout.write(
		"Owned board: stroke and reload verified, profile removed, pointer and foreground unchanged at checkpoints\n",
	);
} finally {
	try {
		await Promise.all([client.close(), observer.close()]);
	} finally {
		rmSync(scratch, { recursive: true, force: true, maxRetries: 5 });
	}
}

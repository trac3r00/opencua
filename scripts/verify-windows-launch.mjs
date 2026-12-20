// Never launch an installed application. The only executable the test opens
// is its own transparent, nonactivating form, with an independent expiry.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

if (process.platform !== "win32") throw new Error("Run this check on Windows");
const { PowerShellWindowsDriver } = await import("../packages/core/dist/windows.js");
const { connectOpenCUA } = await import("../packages/sdk/dist/index.js");
const server = fileURLToPath(new URL("../packages/mcp/dist/server.js", import.meta.url));
const source = String.raw`
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows.Forms;

sealed class LaunchProbe : Form {
  [DllImport("user32")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
  static readonly string path = Application.ExecutablePath;
  bool activated, closedByMessage;
  protected override bool ShowWithoutActivation { get { return true; } }
  protected override CreateParams CreateParams {
    get {
      var p = base.CreateParams;
      p.ExStyle = (p.ExStyle & ~0x40000) | 0x08000080; // NOACTIVATE | TOOLWINDOW
      return p;
    }
  }
  protected override void WndProc(ref Message m) {
    if (m.Msg == 0x0010) closedByMessage = true;
    base.WndProc(ref m);
  }
  [STAThread] static void Main() {
    if (SetThreadDpiAwarenessContext(new IntPtr(-4)) == IntPtr.Zero) return;
    using (var form = new LaunchProbe())
    using (var timer = new System.Windows.Forms.Timer()) {
      form.Opacity = 0;
      form.Text = Path.GetFileNameWithoutExtension(path);
      form.FormBorderStyle = FormBorderStyle.None;
      form.StartPosition = FormStartPosition.Manual;
      form.Bounds = new Rectangle(SystemInformation.VirtualScreen.Left - 400, 0, 300, 100);
      IntPtr front = GetForegroundWindow();
      Point pointer = Cursor.Position;
      form.Activated += delegate { form.activated = true; };
      form.GotFocus += delegate { form.activated = true; };
      form.FormClosed += delegate { Application.ExitThread(); };
      var clock = Stopwatch.StartNew();
      timer.Interval = 40;
      timer.Tick += delegate {
        if (front != GetForegroundWindow() || pointer != Cursor.Position) form.activated = true;
        if (clock.ElapsedMilliseconds > 25000 || File.Exists(path + ".stop")) Application.ExitThread();
      };
      form.Show();
      long hwnd = form.Handle.ToInt64();
      timer.Start();
      Application.Run();
      File.AppendAllText(path + ".result", Process.GetCurrentProcess().Id + ":" + hwnd + ":" +
        form.closedByMessage + ":" + form.activated + Environment.NewLine);
    }
  }
}`;

const root = mkdtempSync(join(tmpdir(), "opencua-launch-"));
const name = `Cua${randomUUID().slice(0, 8)}`;
const executable = join(root, `${name}.exe`);
const observer = new PowerShellWindowsDriver();
const clients = [];
async function connect() {
	const client = await connectOpenCUA({
		command: process.execPath,
		args: [server],
		env: { OPENCUA_DELIVERY: "background", OPENCUA_CURSOR: "off", OPENCUA_STATE_DIR: root, OPENCUA_TOOLSET: "full" },
		timeoutMs: 15_000,
	});
	clients.push(client);
	return async (tool, args, rejection) => {
		const reply = await client.callTool(tool, args);
		const text = reply.content.find((item) => item.type === "text").text;
		assert.equal(reply.isError, Boolean(rejection), text);
		if (rejection) return assert.match(text, rejection);
		return JSON.parse(text);
	};
}

async function desktop() {
	return { foreground: (await observer.activeWindow())?.id, pointer: await observer.getCursorPosition() };
}

try {
	const build = spawnSync(
		"powershell.exe",
		[
			"-NoProfile",
			"-NonInteractive",
			"-Command",
			"$ErrorActionPreference='Stop'; Add-Type -ReferencedAssemblies System.Windows.Forms,System.Drawing -OutputAssembly $env:OC_PROBE -OutputType WindowsApplication -TypeDefinition ([Console]::In.ReadToEnd())",
		],
		{
			env: { ...process.env, OC_PROBE: executable },
			input: source,
			encoding: "utf8",
			timeout: 15000,
			windowsHide: true,
		},
	);
	if (build.error) throw build.error;
	assert.equal(build.status, 0, build.stderr);
	const owner = await connect();
	const other = await connect();
	const before = await desktop();
	const expected = [];
	for (const via of ["explicit", "cleanup", "keep"]) {
		const opened = await owner("open_app", { name: executable, timeout_ms: 5000 });
		assert.equal(opened.launched, true);
		assert.equal(opened.can_request_quit, true);
		assert.equal(opened.window_title, name);
		assert.ok(opened.pid > 0 && opened.window_id > 0);
		expected.push(`${opened.pid}:${opened.window_id}:True:False`);
		const quit = { name: String(opened.pid), quit: true };
		await other("open_app", quit, /did not launch/);
		assert.deepEqual(await desktop(), before);
		const again = await owner("open_app", { name: executable });
		assert.equal(again.pid, opened.pid);
		assert.equal(again.launched, false);
		assert.equal(again.can_request_quit, true);
		if (via === "keep") {
			const kept = await owner("run_script", { code: `return await apple.cleanUp({keep:["${opened.pid}"]});` });
			assert.deepEqual(kept.value.kept, [{ app: name, reason: "kept" }]);
			assert.deepEqual((await owner("run_script", { code: "return await apple.cleanUp();" })).value.quit, []);
			await owner("open_app", quit, /did not launch/);
			const existing = await owner("open_app", { name: executable });
			assert.equal(existing.pid, opened.pid);
			assert.equal(existing.can_request_quit, false);
			assert.deepEqual(await desktop(), before);
			process.stdout.write("LAUNCH_KEEP_OK existing-window-still-running ownership-released\n");
			continue;
		}
		if (via === "explicit") {
			assert.equal((await owner("open_app", quit)).quit, true);
		} else {
			const result = await owner("run_script", { code: "return await apple.cleanUp();" });
			assert.deepEqual(result.value.quit, [{ app: name, ok: true }]);
		}
		await owner("open_app", quit, /did not launch/);
		assert.deepEqual(await desktop(), before);
		assert.deepEqual(readFileSync(`${executable}.result`, "utf8").trim().split(/\r?\n/), expected);
		assert.ok(!(await observer.listWindows()).some((w) => w.processId === opened.pid && w.id === opened.window_id));
		process.stdout.write(`LAUNCH_OK ${via} WM_CLOSE no-activation cross-session-refused\n`);
	}
} finally {
	try {
		writeFileSync(`${executable}.stop`, "", { flag: "wx" });
		await Promise.allSettled(clients.map((client) => client.close()));
		const deadline = performance.now() + 5000;
		while ((await observer.listApps()).some((app) => app.path === executable)) {
			assert.ok(performance.now() < deadline, `Fixture did not exit: ${executable}`);
			await delay(50);
		}
	} finally {
		await observer.close();
		rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
	}
}

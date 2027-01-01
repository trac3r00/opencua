// Test screen -> HWND handoff with the real Windows MCP bundle and STA worker.
// Never switch desktops, read desktop pixels, or allow a request for a non-fixture HWND.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

if (process.platform !== "win32") throw new Error("Run this check on Windows");
const checkKorean = process.argv.includes("--check-korean");
const checkAuto = process.argv.includes("--check-auto");
const checkDisplayGuard = process.argv.includes("--check-display-guard");
const checkSeam = process.argv.includes("--check-display-seam");
const checkNewWindows = process.argv.includes("--check-new-windows");
const checkTakeover = process.argv.includes("--check-takeover");
const checkControlCli = process.argv.includes("--check-control-cli");
if (checkControlCli && !checkTakeover) throw new Error("--check-control-cli requires --check-takeover");
const checkOcr = process.argv.includes("--check-ocr") || checkKorean || checkAuto;
// Use the bundle's own core instance: a second copy has a different AsyncLocalStorage for the bound HWND.
const localCore = "../packages/mcp/node_modules/@opencua/core/dist/windows.js";
const { PowerShellWindowsDriver, WindowsHostComputer, WINDOWS_WORKER_SCRIPT } = await import(
	existsSync(new URL(localCore, import.meta.url)) ? localCore : "@opencua/core/windows"
);
const { createWindowsMcpServer } = await import("../packages/mcp/dist/windows-mcp-server.bundle.js");
const { runInInputScope, StopSwitch } = await import(
	existsSync(new URL(localCore, import.meta.url)) ? localCore.replace("windows.js", "light.js") : "@opencua/core/light"
);

const fixture = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type -ReferencedAssemblies @('System.Windows.Forms','System.Drawing',[PowerShell].Assembly.Location) -TypeDefinition @'
using System;
using System.Drawing;
using System.Management.Automation;
using System.Management.Automation.Runspaces;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;
public sealed class ScreenProbe : Form {
  static int captures;
  public static void SyntheticFrame(Graphics canvas) {
    canvas.Clear(Color.Blue);
    if (++captures % 3 != 2) return;
    // Both normal window inventories see exactly the same pair. The popup lives only inside the read.
    using (var transient = new ScreenProbe("OpenCUA transient",160)) {
      transient.Show();
      if (!transient.Visible) throw new Exception("Transient fixture was not shown");
      transient.Hide();
      if (transient.events != "") throw new Exception("Transient fixture received focus or input");
    }
  }
  [DllImport("user32",CharSet=CharSet.Unicode,SetLastError=true)]
  static extern IntPtr CreateDesktop(string name, IntPtr device, IntPtr mode, uint flags, uint access, IntPtr security);
  [DllImport("user32")] static extern bool SetThreadDesktop(IntPtr desktop);
  [DllImport("user32")] static extern bool CloseDesktop(IntPtr desktop);
  [DllImport("user32")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32")] static extern bool IsWindowVisible(IntPtr hwnd);
  [DllImport("user32")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr value);
  string events = "";
  ScreenProbe details;
  protected override bool ShowWithoutActivation { get { return true; } }
  protected override CreateParams CreateParams {
    get { var cp = base.CreateParams; cp.ExStyle |= 0x08000080; return cp; }
  }
  ScreenProbe(string name, int left) {
    Text = name;
    ShowInTaskbar = false;
    FormBorderStyle = FormBorderStyle.None;
    AutoScaleMode = AutoScaleMode.None;
    StartPosition = FormStartPosition.Manual;
    Bounds = new Rectangle(left,80,300,200);
    BackColor = Color.White;
    bool includeKorean = ${checkKorean ? "true" : "false"};
    Paint += delegate(object sender, PaintEventArgs args) {
      if (left == 230 && includeKorean) {
        using (var korean = new Font("Malgun Gothic", 26, FontStyle.Bold, GraphicsUnit.Pixel))
          args.Graphics.DrawString("\uBB38\uC11C \uC800\uC7A5", korean, Brushes.Black, 55, 2);
      }
      using (var font = new Font("Arial", 30, FontStyle.Bold, GraphicsUnit.Pixel))
        args.Graphics.DrawString(left == 230 ? "BLUE ORANGE" : "VIOLET", font, Brushes.Black, 30, 45);
    };
    int presses = 0;
    var mark = new Button { Text = "Mark", AccessibleName = "Mark", TabStop = false };
    mark.SetBounds(40,120,100,36);
    mark.Click += delegate {
      events += "P";
      presses++;
      if (${checkNewWindows ? "true" : "false"} && left == 230 && presses == 1) {
        details = new ScreenProbe("OpenCUA details", 570);
        details.Show(this);
        Console.WriteLine("DETAILS " + details.Handle.ToInt64());
      }
      Text = name + " mark " + presses;
    };
    mark.GotFocus += delegate { events += "FOCUSED"; };
    Controls.Add(mark);
    var locked = new Button { Text = "Locked", Enabled = false, TabStop = false };
    locked.SetBounds(150,120,100,36);
    locked.Click += delegate { events += "LOCKED"; };
    Controls.Add(locked);
    var check = new CheckBox { Text = "Option", TabStop = false };
    check.SetBounds(40,162,100,32);
    check.CheckedChanged += delegate { events += "CHECKED"; };
    Controls.Add(check);
    Activated += delegate { events += "ACTIVATED"; };
    GotFocus += delegate { events += "FOCUSED"; };
    LocationChanged += delegate {
      if (Left == 85) {
        Enabled = false;
        Text = "";
      }
    };
  }
  protected override void WndProc(ref Message m) {
    if (m.Msg == 0x100 || m.Msg == 0x101) {
      events += m.Msg == 0x100 ? "K" : "k";
      return;
    }
    if (m.Msg == 0x200 && (m.WParam.ToInt32() & 1) != 0) events += "DRAGGED";
    if (m.Msg == 0x200 && m.LParam.ToInt32() == ((30 << 16) | 270)) events += "H270,30;";
    if (m.Msg == 0x201 || m.Msg == 0x202 || m.Msg == 0x20a) {
      int xy = m.LParam.ToInt32();
      events += (m.Msg == 0x201 ? "D" : m.Msg == 0x202 ? "U" : "W") + (short)xy + "," + (short)(xy >> 16) + ";";
      if (m.Msg == 0x201 && (short)xy == 60 && (short)(xy >> 16) == 30) Console.WriteLine("TAKEOVER");
      if (m.Msg == 0x201 && (short)xy == 70 && (short)(xy >> 16) == 30) Console.WriteLine("QUICK_HANDOFF");
      return;
    }
    base.WndProc(ref m);
  }
  static void Run(IntPtr desk, string worker) {
    if (!SetThreadDesktop(desk) || SetThreadDpiAwarenessContext(new IntPtr(-4)) == IntPtr.Zero)
      throw new Exception("No private physical-pixel desktop");
    using (var back = new ScreenProbe("OpenCUA rear",80))
    using (var front = new ScreenProbe("OpenCUA front",230)) {
      back.Show();
      front.Show();
      Application.DoEvents();
      if (!IsWindowVisible(back.Handle) || !IsWindowVisible(front.Handle))
        throw new Exception("Private test forms are not visible; an interactive Windows session is required");
      Exception failure = null;
      var client = new Thread(delegate() {
        try {
          if (!SetThreadDesktop(desk)) throw new Exception("Worker did not join private desktop");
          using (var rs = RunspaceFactory.CreateRunspace())
          using (var ps = PowerShell.Create()) {
            rs.ThreadOptions = PSThreadOptions.UseCurrentThread;
            rs.Open();
            ps.Runspace = rs;
            ps.AddScript(worker).Invoke();
            if (ps.Streams.Error.Count > 0) throw new Exception(ps.Streams.Error[0].ToString());
          }
        } catch (Exception ex) {
          Console.Error.WriteLine("PRIVATE_WORKER_ERROR " + ex);
          failure = ex;
        }
        finally { back.BeginInvoke(new Action(Application.ExitThread)); }
      });
      client.SetApartmentState(ApartmentState.STA);
      Console.WriteLine(back.Handle.ToInt64() + "," + front.Handle.ToInt64());
      client.Start();
      Application.Run();
      client.Join();
      Application.DoEvents();
      if (failure != null) throw failure;
      if (front.details != null) {
        if (front.details.events != "") throw new Exception("Details window received input or focus");
        front.details.Dispose();
      }
      Console.WriteLine("EVENTS " + back.events + "|" + front.events);
    }
  }
  public static void Check(string worker) {
    if (!Environment.UserInteractive)
      throw new Exception("Noninteractive session " + System.Diagnostics.Process.GetCurrentProcess().SessionId +
        ": the visible window check requires an interactive Windows session");
    var fg = GetForegroundWindow();
    var cursor = Cursor.Position;
    IntPtr desk = CreateDesktop("OpenCUA-" + Guid.NewGuid().ToString("N"), IntPtr.Zero, IntPtr.Zero, 0, 0xc7, IntPtr.Zero);
    if (desk == IntPtr.Zero) throw new Exception("CreateDesktop failed");
    Exception failure = null;
    try {
      var thread = new Thread(delegate() {
        try { Run(desk,worker); } catch (Exception ex) { failure = ex; }
      });
      thread.SetApartmentState(ApartmentState.STA);
      thread.Start();
      thread.Join();
    } finally {
      if (!CloseDesktop(desk)) throw new Exception("CloseDesktop failed");
    }
    if (failure != null) throw failure;
    if (GetForegroundWindow() != fg || Cursor.Position != cursor) throw new Exception("Interactive desktop changed");
  }
}
'@
[ScreenProbe]::Check([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::ReadLine())))`;

// The fixture must never stop or resume another agent.
const privateDir = checkTakeover ? mkdtempSync(join(tmpdir(), "opencua-private-stop-")) : undefined;
if (privateDir) {
	process.env.OPENCUA_STATE_DIR = privateDir;
	process.on("exit", () => rmSync(privateDir, { force: true, recursive: true }));
}
const stop = privateDir ? new StopSwitch(privateDir) : undefined;
async function controlCli(command) {
	assert.ok(privateDir && stop?.path === join(privateDir, "stop.json"));
	const entry = fileURLToPath(new URL("../packages/cli/dist/cli.js", import.meta.url));
	const args = [...(process.versions.bun ? ["--no-install"] : []), entry, "--json", command];
	const proc = spawn(process.execPath, args, {
		env: { ...process.env, OPENCUA_STATE_DIR: privateDir, OPENCUA_NOTIFICATIONS: "off" },
		cwd: privateDir,
		windowsHide: true,
		stdio: ["ignore", "pipe", "inherit"],
		timeout: 8000,
	});
	let text = "";
	proc.stdout.setEncoding("utf8").on("data", (chunk) => {
		text += chunk;
	});
	const [code] = await once(proc, "close");
	assert.equal(code, 0, command);
	return JSON.parse(text);
}

const child = spawn(
	"powershell.exe",
	["-NoProfile", "-NonInteractive", "-STA", "-EncodedCommand", Buffer.from(fixture, "utf16le").toString("base64")],
	{ windowsHide: true, stdio: ["pipe", "pipe", "inherit"] },
);
const closed = once(child, "close");
const deadline = setTimeout(() => child.kill(), 40_000);
const lines = createInterface({ input: child.stdout });
const driver = new PowerShellWindowsDriver();
const computer = new WindowsHostComputer({ driver, delivery: "background", cursorOverlayOptions: { enabled: false } });
const server = createWindowsMcpServer(computer, driver);
let events;
let detailsId;
let seamX;
const seamClicks = [];
let quickHandoff = false;
let ocrReads = 0;
let ocrPoint;
try {
	const copy = "$g.CopyFromScreen([int]$region.x, [int]$region.y, 0, 0, $bmp.Size)";
	let worker = WINDOWS_WORKER_SCRIPT.replace(copy, "[ScreenProbe]::SyntheticFrame($g)");
	assert.notEqual(worker, WINDOWS_WORKER_SCRIPT);
	assert.ok(!worker.includes("CopyFromScreen"), "desktop pixel reads must be absent from the fixture");
	if (stop) {
		// Pause the first secondary action after element lookup, without changing its mutation guards.
		const marker = "$ip = $null; $tp = $null; $sp = $null; $sip = $null";
		assert.equal(worker.split(marker).length, 2);
		worker = worker.replace(
			marker,
			`if (!$script:lookupChecked) {
          $script:lookupChecked = $true
          [Console]::Out.WriteLine('LOOKUP_READY')
          if ([Console]::In.ReadLine() -ne 'stopped') { throw 'Missing takeover signal' }
        }
        ${marker}`,
		);
	}
	child.stdin.write(`${Buffer.from(worker).toString("base64")}\n`);
	const [first] = await Promise.race([once(lines, "line"), closed.then(() => [])]);
	assert.ok(first && child.pid, "private desktop startup failed");
	const ids = first.split(",").map(Number);
	assert.ok(ids.length === 2 && ids.every((id) => Number.isSafeInteger(id) && id > 0) && ids[0] !== ids[1]);
	lines.on("line", (line) => {
		if (line.startsWith("EVENTS ")) events = line;
		else if (checkNewWindows && line.startsWith("DETAILS ")) detailsId = Number(line.slice(8));
		else if (line === "TAKEOVER" && stop) stop.stop("private desktop takeover", "cli");
		else if (line === "QUICK_HANDOFF" && stop) {
			stop.stop("short takeover", "cli");
			quickHandoff = stop.resume();
		} else if (line === "LOOKUP_READY" && stop) {
			stop.stop("takeover after lookup", "cli");
			child.stdin.write("stopped\n");
		} else driver.receive(`${line}\n`);
	});
	// Replace only the process pipe: the target binding, queue and JSON are the production driver's.
	const stdin = {
		write(line) {
			const { method, params } = JSON.parse(line);
			if (stop && method === "heldPress") {
				assert.equal(params.pid, child.pid);
				assert.equal(params.windowId, ids[1]);
				assert.equal(params.delivery, "background");
				assert.equal(params.key.vk, 119);
				if (params.path[0].x === 310) {
					// Simulate time consumed in transit. The 900 ms hold must not start with 400 ms left.
					const request = JSON.parse(line);
					request.control.deadline = Date.now() + 400;
					return child.stdin.write(`${JSON.stringify(request)}\n`);
				}
				return child.stdin.write(line);
			}
			if (checkDisplayGuard && method === "screenshot") {
				assert.equal(params.pid, undefined);
				assert.equal(params.windowId, undefined);
				assert.equal(params.displayStack.length, 12);
				assert.deepEqual([params.displayStack[0], params.displayStack[6]], [ids[1], ids[0]]);
				return child.stdin.write(line);
			}
			if (checkOcr && method === "recognizeWindowText") {
				assert.equal(params.pid, child.pid);
				assert.equal(params.windowId, ids[1]);
				assert.deepEqual(params.region, { x: 230, y: 80, width: 300, height: 200 });
				ocrReads++;
				return child.stdin.write(line);
			}
			const mutations = ["setWindowFrame", "click", "scroll", "performAction"];
			if (seamX === 270) mutations.push("move");
			const queries = ["desktopSession", "listDisplays", "listWindows", "getAppState", "screenHit"];
			assert.ok(queries.includes(method) || mutations.includes(method), method);
			if (method === "getAppState" || mutations.includes(method)) {
				assert.equal(params.pid, child.pid);
				assert.ok(
					ids.includes(params.windowId) ||
						(method === "getAppState" && detailsId && params.windowId === detailsId),
				);
				if (method === "getAppState") assert.equal(params.includeScreenshot, false);
				else if (method === "performAction") {
					assert.equal(params.windowId, ids[1]);
					assert.equal(params.action, "AXPress");
				} else if (method === "setWindowFrame") {
					assert.equal(params.windowId, ids[1]);
					assert.deepEqual(params.bounds, { x: 85, y: 80, width: 300, height: 200 });
				} else {
					assert.equal(params.delivery, "background");
					if (seamX !== undefined && (method === "click" || method === "move")) {
						assert.equal(params.windowId, ids[1]);
						assert.deepEqual(params.position, { x: 230 + seamX, y: 110 });
						if (method === "click") seamClicks.push(seamX);
					} else if (checkOcr && method === "click" && !params.screenFrame) {
						assert.equal(params.windowId, ids[1]);
						assert.equal(ocrReads, checkKorean ? 4 : 3);
						assert.equal(ocrPoint, undefined);
						assert.deepEqual(params.ocrWindow.bounds, { x: 230, y: 80, width: 300, height: 200 });
						assert.equal(params.ocrWindow.title, "OpenCUA front mark 2");
						const x = params.position.x - 230;
						const y = params.position.y - 80;
						assert.ok(x > 160 && x < 240 && y > 45 && y < 90, `unexpected word centre ${x},${y}`);
						ocrPoint = `${x},${y}`;
					} else assert.ok(params.screenFrame);
				}
			}
			return child.stdin.write(line);
		},
	};
	Object.defineProperty(driver, "ensureWorker", { value: () => ({ stdin, kill: () => child.kill() }) });
	let serial = 0;
	let receive;
	const transport = {
		async start() {},
		async close() {},
		async send(reply) {
			if (reply.id === serial) receive(reply);
		},
	};
	await server.connect(transport);
	const call = async (name, args, fail = false) => {
		const response = new Promise((resolve) => {
			receive = resolve;
		});
		transport.onmessage({ jsonrpc: "2.0", id: ++serial, method: "tools/call", params: { name, arguments: args } });
		const reply = await Promise.race([response, closed.then(() => null)]);
		assert.ok(reply?.result, JSON.stringify(reply?.error));
		const text = reply.result.content[0].text;
		assert.equal(!!reply.result.isError, fail, `${name}: ${text}`);
		if (args.include_screenshot) {
			const images = reply.result.content.filter((item) => item.type === "image");
			assert.equal(images.length, fail ? 0 : 1);
		}
		return fail ? text : JSON.parse(text);
	};
	const { desktop } = await call("get_capabilities", {});
	assert.equal(desktop.status, "interactive");
	assert.ok(Number.isSafeInteger(desktop.session_id) && desktop.session_id > 0);
	const main = (await call("list_displays", {})).displays.find((d) => d.isMain);
	const app = `screen:${main.id}`;
	if (stop) {
		const { createOpenCUA } = await import("../packages/sdk/dist/index.js");
		const sdk = createOpenCUA({ computer });
		assert.equal(sdk.isStopped(), false);
		const drag = (x) => {
			const path = [
				{ x, y: 110 },
				{ x: 350, y: 110 },
			];
			return runInInputScope({ target: { pid: child.pid, windowId: ids[1] } }, () =>
				driver.heldPress(child.pid, { vk: 119, extended: false, holdMs: 900 }, path, "left", 800),
			);
		};
		const held = drag(290);
		const queued = runInInputScope({ target: { pid: child.pid, windowId: ids[0] } }, () =>
			driver.setWindowFrame(child.pid, ids[0], { x: 80, y: 80, width: 300, height: 200 }),
		);
		const results = await Promise.allSettled([held, queued]);
		assert.ok(stop.status().stopped, "no takeover signal from the target window");
		for (const result of results) {
			assert.equal(result.status, "rejected", `delivered after takeover: ${JSON.stringify(result)}`);
			assert.match(result.reason.message, /user stopped/i);
		}
		assert.equal(sdk.isStopped(), true);
		assert.equal((await call("get_capabilities", {})).stopSwitch.stopped, true);
		assert.equal((await driver.listWindows()).length, 2);
		if (checkControlCli) {
			assert.deepEqual(await controlCli("stop-status"), stop.status());
			assert.equal((await controlCli("resume")).wasStopped, true);
		} else assert.equal(stop.resume(), true);
		assert.equal(sdk.isStopped(), false);
		assert.equal((await call("get_capabilities", {})).stopSwitch.stopped, false);
		const old = await call("get_app_state", { app });
		if (checkControlCli) {
			assert.equal((await controlCli("stop")).stopped, true);
			assert.equal(sdk.isStopped(), true);
			assert.equal((await controlCli("resume")).wasStopped, true);
		} else {
			stop.stop("second takeover", "cli");
			stop.resume();
		}
		const stale = await call("click", { app, observation_token: old.observation_token, x: 260, y: 110 }, true);
		assert.match(stale, /Observe this screen again/i);
		await assert.rejects(drag(300), /user stopped|control changed/i);
		assert.equal(quickHandoff, true);
		await assert.rejects(drag(310), /insufficient worker time/i);
		await runInInputScope({ target: { pid: child.pid, windowId: ids[1] } }, async () => {
			const state = await driver.getAppState(child.pid, { includeScreenshot: false });
			const button = state.elements.find((item) => item.label === "Mark" && item.actions.includes("AXPress"));
			assert.ok(button);
			await assert.rejects(driver.performAction(child.pid, button.id, "AXPress"), /user stopped/i);
			assert.equal(stop.resume(), true);
		});
		await sdk.close();
	}
	if (checkDisplayGuard) {
		const request = { app, include_screenshot: true };
		for (let cycle = 0; cycle < 3; cycle++) {
			const before = await call("get_app_state", request);
			const refused = await call("get_app_state", request, true);
			assert.match(refused, /Window changed during display capture/);
			const after = await call("get_app_state", request);
			assert.deepEqual(before.windows, after.windows);
			assert.notEqual(before.observation_token, after.observation_token);
		}
		process.stdout.write("PRIVATE_DISPLAY_GUARD_OK synthetic-pixels transient-blocked=3 recovered=3\n");
	}
	if (checkSeam) {
		// Substitute only display inventory. The HWND, UIA observation, coordinate conversion and events are real.
		const inventory = driver.listDisplays;
		const move = driver.move;
		const left = { id: 1, x: 0, y: 0, width: 450, height: 720, isMain: true, scaleFactor: 1 };
		const right = { ...left, id: 2, x: 450, isMain: false, scaleFactor: 1.5 };
		driver.listDisplays = async () => [left, right];
		const { createOpenCUA } = await import("../packages/sdk/dist/index.js");
		const sdk = createOpenCUA({ computer });
		try {
			const target = { app: String(child.pid), window_id: ids[1] };
			const before = await call("get_app_state", target);
			assert.equal(before.display.id, left.id);
			seamX = 250;
			const point = { app: target.app, x: seamX, y: 30 };
			right.scaleFactor = 2;
			const refused = await call("click", { ...point, observation_token: before.observation_token }, true);
			assert.match(refused, /window-bounds-changed/);
			assert.deepEqual(seamClicks, []);
			const fresh = await call("get_app_state", target);
			await call("click", { ...point, observation_token: fresh.observation_token });
			const session = await sdk.app(child.pid, { windowId: ids[1] });
			await session.observe({ includeScreenshot: false });
			seamX = 260;
			right.scaleFactor = 1.5;
			await assert.rejects(session.click({ x: seamX, y: 30 }), /window-bounds-changed/);
			assert.deepEqual(seamClicks, [250]);
			await session.observe({ includeScreenshot: false });
			await session.click({ x: seamX, y: 30 });
			assert.deepEqual(seamClicks, [250, 260]);
			seamX = 270;
			const hover = await call("get_app_state", target);
			driver.move = async (...args) => {
				await move.apply(driver, args);
				right.scaleFactor = 1.25;
			};
			const afterHover = await call(
				"click",
				{ ...point, x: seamX, hover_first: true, observation_token: hover.observation_token },
				true,
			);
			assert.match(afterHover, /Hover sent, click withheld: window-bounds-changed/);
			assert.deepEqual(seamClicks, [250, 260]);
		} finally {
			seamX = undefined;
			driver.listDisplays = inventory;
			driver.move = move;
			await sdk.close();
		}
	}
	const search = await call("find_elements", { app, query: { label: "OpenCUA front" } });
	assert.equal(search.matches[0].window_id, ids[1]);
	const click = { app, observation_token: search.observation_token, x: 260, y: 110 };
	const result = await call("click", click);
	assert.equal(result.window_id, ids[1]);
	assert.equal(result.pid, child.pid);
	assert.notEqual(result.observation_token, search.observation_token);
	await call("click", click, true);
	const display = await call("get_app_state", { app });
	const scroll = await call("scroll", {
		app,
		observation_token: display.observation_token,
		x: 110,
		y: 130,
		direction: "down",
	});
	assert.equal(scroll.window_id, ids[0]);
	const front = { app: String(child.pid), window_id: ids[1] };
	const missing = await call("click_target", { ...front, query: { label: "Missing" }, timeout_ms: 0 });
	assert.equal(missing.found, false);
	assert.equal(missing.actionDispatched, false);
	assert.ok(missing.observation_token);
	for (const label of ["Locked", "Option"]) {
		const control = missing.elements.find((el) => el.label === label);
		assert.ok(control && !(control.role === "button" && control.actions.includes("AXPress")), label);
	}
	const mark = await call("click_target", {
		...front,
		query: { role: "button", label: "Mark" },
		press: "accessibility",
		expect: { window_title: "mark 1", timeout_ms: 2000 },
	});
	assert.equal(mark.found, true, `button missing: ${JSON.stringify(mark.elements)}`);
	assert.equal(mark.actionDispatched, true);
	assert.equal(mark.target.label, "Mark");
	assert.equal(mark.verified, true);
	if (checkNewWindows) {
		assert.ok(Number.isSafeInteger(detailsId) && detailsId > 0 && !ids.includes(detailsId));
		assert.equal(mark.window_id, ids[1]);
		assert.deepEqual(mark.new_windows, [
			{ window_id: detailsId, title: "OpenCUA details", app: mark.app, owner_window_id: ids[1] },
		]);
		const details = await call("get_app_state", { app: front.app, window_id: detailsId });
		assert.equal(details.window_title, "OpenCUA details");
		assert.notEqual(details.observation_token, mark.observation_token);
	}
	const button = mark.elements.find((el) => el.label === "Mark" && el.actions.includes("AXPress"));
	assert.ok(button);
	const again = { app: front.app, observation_token: mark.observation_token, element_index: String(button.id) };
	const second = await call("perform_secondary_action", { ...again, action: "AXPress" });
	if (checkNewWindows) {
		assert.equal(second.window_id, ids[1]);
		assert.equal(second.new_windows, undefined);
	}
	await call("perform_secondary_action", { ...again, action: "AXPress" }, true);
	const verified = await call("verify_state", {
		...front,
		observation_token: second.observation_token,
		window_title: "mark 2",
		timeout_ms: 2000,
	});
	if (checkOcr) {
		assert.ok(!JSON.stringify(verified.elements).includes("ORANGE"), "fixture text leaked into UIA");
		assert.ok(!JSON.stringify(verified.elements).includes("저장"));
		let token = verified.observation_token;
		if (checkAuto) {
			const partial = await call("get_app_state", { ...front, max_elements: 1 });
			assert.equal(partial.elements.length, 1);
			assert.equal(partial.elementsTruncated, true);
			const limited = JSON.parse(
				await call(
					"run_steps",
					{
						app: front.app,
						observation_token: partial.observation_token,
						steps: [{ type: "reveal", target: { text: "ORANGE" } }],
					},
					true,
				),
			);
			assert.equal(limited.steps[0].found.partial_read, "truncated");
			assert.equal(ocrReads, 0);
			const full = await call("get_app_state", { ...front, max_elements: verified.elements.length });
			assert.equal(full.elements.length, verified.elements.length);
			assert.ok(!full.elementsTruncated);
			const native = await call("run_steps", {
				app: front.app,
				observation_token: full.observation_token,
				steps: [{ type: "reveal", target: { label: "Mark" } }],
			});
			assert.equal(native.steps[0].found.found_by, "accessibility");
			assert.equal(native.steps[0].found.vision, "not-needed");
			const disabled = JSON.parse(
				await call(
					"run_steps",
					{
						app: front.app,
						observation_token: native.observation_token,
						steps: [{ type: "reveal", target: { text: "ORANGE" }, find: { vision: "off" } }],
					},
					true,
				),
			);
			assert.equal(disabled.steps[0].found.vision, "off");
			assert.equal(ocrReads, 0);
			token = disabled.observation_token;
		}
		const vision = checkAuto ? "auto" : "only";
		const korean = { type: "reveal", target: { text: "저장" }, ...(checkAuto ? {} : { find: { vision } }) };
		const search = { target: { text: "ORANGE" }, find: { vision, max_pages: 1 } };
		const result = await call("run_steps", {
			app: front.app,
			observation_token: token,
			steps: [...(checkKorean ? [korean] : []), { type: "reveal", ...search }, { type: "click", ...search }],
		});
		assert.equal(result.steps.length, checkKorean ? 3 : 2);
		for (const [index, step] of result.steps.entries()) {
			assert.equal(step.found.found_by, "vision");
			assert.equal(step.found.vision, "used");
			if (checkKorean && index === 0) assert.ok(step.found.matched_text.includes("저장"));
			else assert.equal(step.found.matched_text.toUpperCase(), "ORANGE");
			assert.equal(step.found.pages_scrolled, 0);
		}
		assert.equal(ocrReads, checkKorean ? 4 : 3);
		assert.ok(ocrPoint);
	}
	// Change the actual stacking at this point after the genuine hit test, not the recorded answer.
	const hit = driver.screenHit.bind(driver);
	driver.screenHit = async (point) => {
		const original = await hit(point);
		assert.equal(original?.windowId, ids[0]);
		await driver.setWindowFrame(child.pid, ids[1], { x: 85, y: 80, width: 300, height: 200 });
		const overlay = (await driver.listWindows({ includeUntitled: true })).find((w) => w.id === ids[1]);
		assert.equal(overlay?.title, "", "capture guard missed an untitled cover");
		assert.equal(await hit(point), undefined, "disabled cover must not expose the rear window");
		return original;
	};
	const fresh = await call("get_app_state", { app });
	const blocked = await call("click", { app, observation_token: fresh.observation_token, x: 110, y: 130 }, true);
	assert.match(blocked, /Screen point changed before dispatch/);
	child.stdin.end();
	const [code] = await closed;
	assert.equal(code, 0);
	const release = stop ? "KD60,30;U60,30;kKD70,30;U70,30;k" : "";
	const seam = checkSeam ? "D250,30;U250,30;D260,30;U260,30;H270,30;" : "";
	const ocr = checkOcr ? `D${ocrPoint};U${ocrPoint};` : "";
	assert.equal(events, `EVENTS W110,130;|${release}${seam}D30,30;U30,30;PP${ocr}`);
	if (checkNewWindows)
		process.stdout.write(
			`PRIVATE_NEW_WINDOWS_OK child=${detailsId} owner=${ids[1]} separate-token parent-reused duplicate=none focus=none\n`,
		);
	if (checkSeam)
		process.stdout.write(
			"PRIVATE_SEAM_OK simulated-displays real-HWND stale=2-unsent fresh=250,260 hover-only=270 sibling=none\n",
		);
	if (stop)
		process.stdout.write(
			`PRIVATE_TAKEOVER_OK released-at-start=2 queued=unsent stale=refused late-hold=refused lookup=blocked SDK+MCP resumed cli=${checkControlCli}\n`,
		);
	if (checkOcr) process.stdout.write(`PRIVATE_OCR_OK reads=${ocrReads} client=${ocrPoint} sibling=excluded\n`);
	if (checkKorean) process.stdout.write("PRIVATE_OCR_KOREAN_OK\n");
	if (checkAuto)
		process.stdout.write(
			"PRIVATE_OCR_AUTO_OK limited=0-reads exact-cap=full uia=0-reads off=0-reads fallback=vision\n",
		);
	process.stdout.write(`PRIVATE_SCREEN_OK ${events} token-spent disabled-untitled-cover-refused push-button-only\n`);
} finally {
	if (!child.stdin.writableEnded) child.stdin.end();
	await closed;
	clearTimeout(deadline);
	lines.close();
	await server.close();
	await computer.close();
}

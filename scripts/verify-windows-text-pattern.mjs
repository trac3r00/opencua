// A WPF TextBox has a UIA TextPattern, not a Win32 EDIT child. Keep the entire
// fixture on a separate desktop with no switch rights, not merely offscreen.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { createInterface } from "node:readline";

if (process.platform !== "win32") throw new Error("Run this check on Windows");
const { WINDOWS_WORKER_SCRIPT } = await import("../packages/core/dist/windows.js");
const paging = process.argv.includes("--check-paging");

const fixture = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationFramework, PresentationCore, WindowsBase
$refs = @([Windows.Window].Assembly.Location, [Windows.Media.Visual].Assembly.Location,
          [Windows.Threading.Dispatcher].Assembly.Location, [PowerShell].Assembly.Location, 'System.Xaml')
Add-Type -ReferencedAssemblies $refs -TypeDefinition @'
using System;
using System.Management.Automation;
using System.Management.Automation.Runspaces;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Interop;
using System.Windows.Threading;

public static class TextProbe {
  [DllImport("user32", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern IntPtr CreateDesktop(string name, IntPtr device, IntPtr mode, uint flags, uint access, IntPtr security);
  [DllImport("user32", SetLastError=true)] static extern bool SetThreadDesktop(IntPtr desktop);
  [DllImport("user32", SetLastError=true)] static extern bool CloseDesktop(IntPtr desktop);
  [DllImport("user32")] static extern bool ShowWindow(IntPtr hwnd, int command);
  [DllImport("user32")] static extern IntPtr GetForegroundWindow();
  [StructLayout(LayoutKind.Sequential)] struct CursorPoint { public int X, Y; }
  [DllImport("user32")] static extern bool GetCursorPos(out CursorPoint point);
  static void Run(IntPtr desk, string worker) {
    var p = new HwndSourceParameters("OpenCUA TextPattern", 1000, 100);
    p.SetPosition(80, 80);
    p.WindowStyle = unchecked((int)0x80000000); // WS_POPUP
    p.ExtendedWindowStyle = 0x08000080; // WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW
    using (var source = new HwndSource(p)) {
      var field = new TextBox { Text = "A / \U0001F331A? / \U0001F331A!" };
      bool focused = false;
      var history = new System.Collections.Generic.List<string>();
      field.SelectionChanged += delegate { history.Add(field.SelectionStart + ":" + field.SelectionLength); };
      field.GotKeyboardFocus += delegate { focused = true; };
      var rows = new StackPanel();
      for (int i = 0; i < 6; i++) {
        var row = new Button { Content = "Entry " + i, Height = 100, Focusable = false };
        row.Click += delegate { history.Add("PRESSED"); };
        rows.Children.Add(row);
      }
      var list = new ScrollViewer { Content = rows, Width = 200, Height = 100, Focusable = false };
      System.Windows.Automation.AutomationProperties.SetName(list, "Results");
      var offsets = new System.Collections.Generic.List<int>();
      list.ScrollChanged += delegate { offsets.Add((int)list.VerticalOffset); };
      var columns = new StackPanel { Orientation = Orientation.Horizontal };
      for (int i = 0; i < 5; i++) {
        var col = new Button { Content = "Column " + i, Width = 200, Focusable = false };
        col.Click += delegate { history.Add("PRESSED"); };
        columns.Children.Add(col);
      }
      var strip = new ScrollViewer {
        Content = columns, Width = 200, Height = 100, Focusable = false,
        HorizontalScrollBarVisibility = ScrollBarVisibility.Auto,
        VerticalScrollBarVisibility = ScrollBarVisibility.Disabled
      };
      System.Windows.Automation.AutomationProperties.SetName(strip, "Columns");
      var horizontal = new System.Collections.Generic.List<int>();
      strip.ScrollChanged += delegate { horizontal.Add((int)strip.HorizontalOffset); };
      var jump = new ListBox { Width = 200, Height = 100, Focusable = false };
      System.Windows.Automation.AutomationProperties.SetName(jump, "Jump list");
      VirtualizingPanel.SetIsVirtualizing(jump, false);
      ScrollViewer.SetCanContentScroll(jump, false);
      for (int i = 0; i < 12; i++)
        jump.Items.Add(new ListBoxItem { Content = "Jump " + i, Height = 36, Focusable = false });
      var jumps = new System.Collections.Generic.List<int>();
      jump.AddHandler(ScrollViewer.ScrollChangedEvent, new ScrollChangedEventHandler(delegate(object sender, ScrollChangedEventArgs e) {
        if (e.VerticalChange != 0) jumps.Add((int)e.VerticalOffset);
      }));
      jump.SelectionChanged += delegate { history.Add("SELECTED"); };
      var root = new StackPanel { Orientation = Orientation.Horizontal };
      field.Width = 180;
      root.Children.Add(field);
      root.Children.Add(list);
      root.Children.Add(strip);
      root.Children.Add(jump);
      var levels = new System.Collections.Generic.List<string>();
      var controls = new StackPanel { Width = 180 };
      var level = new Slider { Minimum = 0, Maximum = 1.25, SmallChange = 0.5, Value = 1 };
      System.Windows.Automation.AutomationProperties.SetName(level, "Level");
      level.ValueChanged += delegate { levels.Add(level.Value.ToString(System.Globalization.CultureInfo.InvariantCulture)); };
      var locked = new Slider { IsEnabled = false, Value = 3 };
      System.Windows.Automation.AutomationProperties.SetName(locked, "Locked");
      locked.ValueChanged += delegate { levels.Add("LOCKED"); };
      var fixedStep = new Slider { SmallChange = 0, Value = 2 };
      System.Windows.Automation.AutomationProperties.SetName(fixedStep, "No step");
      fixedStep.ValueChanged += delegate { levels.Add("NO_STEP"); };
      controls.Children.Add(level);
      controls.Children.Add(locked);
      controls.Children.Add(fixedStep);
      root.Children.Add(controls);
      root.GotKeyboardFocus += delegate { focused = true; };
      source.RootVisual = root;
      ShowWindow(source.Handle, 4); // SW_SHOWNOACTIVATE
      var dispatcher = field.Dispatcher;
      // HWNDs cannot be validated across desktop objects. Run the unmodified
      // worker on its own STA on the same private desktop as the provider.
      Exception error = null;
      var client = new Thread(delegate() {
        try {
          if (!SetThreadDesktop(desk)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
          using (var rs = RunspaceFactory.CreateRunspace())
          using (var ps = PowerShell.Create()) {
            rs.ThreadOptions = PSThreadOptions.UseCurrentThread;
            rs.Open();
            ps.Runspace = rs;
            ps.AddScript(worker).Invoke();
            if (ps.Streams.Error.Count > 0) throw new InvalidOperationException(ps.Streams.Error[0].ToString());
          }
        } catch (Exception ex) { error = ex; }
        finally { dispatcher.BeginInvokeShutdown(DispatcherPriority.Send); }
      });
      client.SetApartmentState(ApartmentState.STA);
      dispatcher.BeginInvoke(DispatcherPriority.ApplicationIdle, new Action(delegate {
        history.Clear();
        offsets.Clear();
        horizontal.Clear();
        jumps.Clear();
        Console.WriteLine(source.Handle.ToInt64());
        client.Start();
      }));
      Dispatcher.Run();
      client.Join();
      if (error != null) throw error;
      Console.WriteLine(String.Join(",", history) + ":" + focused);
      Console.WriteLine("OFFSETS " + String.Join(",", offsets));
      Console.WriteLine("COLUMNS " + String.Join(",", horizontal));
      Console.WriteLine("JUMP " + String.Join(",", jumps) + " selected=" + jump.SelectedIndex);
      Console.WriteLine("LEVELS " + String.Join(",", levels));
    }
  }
  public static void Check(string worker) {
    var foreground = GetForegroundWindow();
    CursorPoint before, after;
    if (!GetCursorPos(out before)) throw new Exception("No interactive pointer sample");
    IntPtr desk = CreateDesktop("OpenCUA-" + Guid.NewGuid().ToString("N"), IntPtr.Zero, IntPtr.Zero, 0, 0xc7, IntPtr.Zero);
    if (desk == IntPtr.Zero) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
    Exception failure = null;
    try {
      var thread = new Thread(delegate() {
        try {
          if (!SetThreadDesktop(desk)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
          Run(desk, worker);
        } catch (Exception ex) { failure = ex; }
      });
      thread.SetApartmentState(ApartmentState.STA);
      thread.Start();
      thread.Join();
    } finally {
      if (!CloseDesktop(desk)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
    }
    if (failure != null) throw failure;
    if (GetForegroundWindow() != foreground || !GetCursorPos(out after) || !before.Equals(after))
      throw new Exception("Interactive desktop changed");
  }
}
'@
[TextProbe]::Check([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::ReadLine())))`;
const args = [
	"-NoProfile",
	"-NonInteractive",
	"-STA",
	"-EncodedCommand",
	Buffer.from(fixture, "utf16le").toString("base64"),
];
const child = spawn("powershell.exe", args, { windowsHide: true, stdio: ["pipe", "pipe", "inherit"] });
const lines = createInterface({ input: child.stdout });
const closed = once(child, "close");
const deadline = setTimeout(() => child.kill(), 30_000);
const iterator = lines[Symbol.asyncIterator]();
const read = async () => (await iterator.next()).value;

async function checkPaging(windowId) {
	const local = "../packages/mcp/node_modules/@opencua/core/dist/windows.js";
	const { PowerShellWindowsDriver, WindowsHostComputer } = await import(
		existsSync(new URL(local, import.meta.url)) ? local : "@opencua/core/windows"
	);
	const { createWindowsMcpServer } = await import("../packages/mcp/dist/windows-mcp-server.bundle.js");
	const driver = new PowerShellWindowsDriver();
	const computer = new WindowsHostComputer({
		driver,
		delivery: "background",
		cursorOverlayOptions: { enabled: false },
	});
	const server = createWindowsMcpServer(computer, driver);
	const actions = [];
	const stdin = {
		write(line) {
			const { method, params } = JSON.parse(line);
			assert.ok(["listWindows", "listDisplays", "getAppState", "performAction"].includes(method), method);
			if (method === "getAppState" || method === "performAction") {
				assert.equal(params.pid, child.pid);
				assert.equal(params.windowId, windowId);
				if (method === "getAppState") assert.equal(params.includeScreenshot, false);
				else {
					assert.match(
						params.action,
						/^AX(?:Scroll(?:(Down|Up|Left|Right)ByPage|ToVisible)|Increment|Decrement)$/,
					);
					actions.push(params.action);
				}
			}
			const accepted = child.stdin.write(line);
			void read().then((reply) => driver.receive(`${reply}\n`));
			return accepted;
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
	const call = async (name, args, failed = false) => {
		const pending = new Promise((resolve) => {
			receive = resolve;
		});
		transport.onmessage({ jsonrpc: "2.0", id: ++serial, method: "tools/call", params: { name, arguments: args } });
		const reply = await Promise.race([pending, closed.then(() => null)]);
		assert.ok(reply?.result, JSON.stringify(reply?.error));
		const text = reply.result.content[0].text;
		assert.equal(!!reply.result.isError, failed, `${name}: ${text.slice(0, 650)}`);
		return JSON.parse(text);
	};
	try {
		await server.connect(transport);
		const app = String(child.pid);
		const first = await call("get_app_state", { app, window_id: windowId });
		const area = first.elements.find((el) => el.label === "Results" && el.actions.includes("AXScrollDownByPage"));
		assert.ok(area?.runtimeId, `No UIA scroll area: ${JSON.stringify(first.elements.map((e) => [e.role, e.label]))}`);
		const reveal = (token, label, direction, max_pages, fail = false, within = String(area.id)) =>
			call(
				"run_steps",
				{
					app,
					observation_token: token,
					steps: [
						{
							type: "reveal",
							target: { label },
							find: { scroll_within: within, direction, max_pages, vision: "off" },
						},
					],
				},
				fail,
			);
		const miss = await reveal(first.observation_token, "Absent", "down", 1, true);
		assert.equal(miss.steps[0].found.pages_scrolled, 1);
		assert.match(miss.steps[0].reason, /max_pages/);
		const down = await reveal(miss.observation_token, "Entry 3", "down", 3);
		assert.equal(down.steps[0].found.pages_scrolled, 2);
		assert.equal(down.steps[0].found.found_by, "accessibility");
		const up = await reveal(down.observation_token, "Entry 2", "up", 2);
		assert.equal(up.steps[0].found.pages_scrolled, 1);
		assert.deepEqual(actions, [...Array(3).fill("AXScrollDownByPage"), "AXScrollUpByPage"]);
		const columns = { label: "Columns" };
		const right = await reveal(up.observation_token, "Column 2", "right", 2, false, columns);
		assert.equal(right.steps[0].found.pages_scrolled, 2);
		const left = await reveal(right.observation_token, "Column 1", "left", 1, false, columns);
		assert.equal(left.steps[0].found.pages_scrolled, 1);
		assert.deepEqual(actions.slice(4), ["AXScrollRightByPage", "AXScrollRightByPage", "AXScrollLeftByPage"]);
		const item = left.elements.find((el) => el.label === "Jump 9" && el.actions.includes("AXScrollToVisible"));
		assert.ok(item?.offscreen && item.runtimeId, `Missing offscreen ScrollItem: ${JSON.stringify(item)}`);
		const direct = await reveal(left.observation_token, "Jump 9", "down", 1, false, { label: "Jump list" });
		assert.equal(direct.steps[0].found.scrolled_into_view, true);
		assert.equal(direct.steps[0].found.pages_scrolled, 0);
		assert.deepEqual(actions.slice(7), ["AXScrollToVisible"]);
		const visible = direct.elements.find((el) => el.runtimeId === item.runtimeId);
		assert.ok(visible && !visible.offscreen && visible.frame.height > 0);
		const slider = (state) => state.elements.find((el) => el.role === "slider" && el.label === "Level");
		for (const label of ["Locked", "No step"]) {
			const unavailable = direct.elements.find((el) => el.role === "slider" && el.label === label);
			assert.ok(unavailable && !unavailable.actions.some((a) => ["AXIncrement", "AXDecrement"].includes(a)));
		}
		assert.equal(slider(direct)?.value, "1", `Missing slider value: ${JSON.stringify(slider(direct))}`);
		let current = direct;
		for (const [action, value] of [
			["AXIncrement", "1.25"],
			["AXDecrement", "0.75"],
			["AXDecrement", "0.25"],
			["AXDecrement", "0"],
		]) {
			const level = slider(current);
			assert.ok(level?.actions.includes(action));
			current = await call("perform_secondary_action", {
				app,
				observation_token: current.observation_token,
				element_index: String(level.id),
				action,
			});
			assert.equal(slider(current)?.value, value);
			assert.equal(slider(current).actions.includes("AXIncrement"), value !== "1.25");
			assert.equal(slider(current).actions.includes("AXDecrement"), value !== "0");
		}
		assert.deepEqual(actions.slice(8), ["AXIncrement", "AXDecrement", "AXDecrement", "AXDecrement"]);
	} finally {
		await server.close();
		await computer.close();
	}
}

try {
	child.stdin.write(`${Buffer.from(WINDOWS_WORKER_SCRIPT).toString("base64")}\n`);
	const windowId = Number(await read());
	assert.ok(Number.isSafeInteger(windowId) && windowId > 0 && child.pid);
	let id = 0;
	async function send(method, params, expectedError) {
		child.stdin.write(`${JSON.stringify({ id: ++id, method, params: { pid: child.pid, windowId, ...params } })}\n`);
		const reply = JSON.parse(await read());
		assert.equal(reply.id, id);
		assert.equal(reply.error, expectedError);
		return reply.result;
	}
	const state = await send("getAppState", { includeScreenshot: false });
	assert.equal(state.windowId, windowId);
	const field = state.elements.find((el) => el.value === "A / 🌱A? / 🌱A!");
	assert.ok(field && !field.secure, "WPF text field not exposed");
	const match = { text: "A", prefix: "🌱", suffix: "!" };
	for (const options of [
		{ selection: "text", ...match },
		{ selection: "before", ...match },
		{ selection: "after", ...match },
		{ selection: "text" },
	]) {
		assert.equal(child.exitCode, null);
		const result = await send("selectText", { elementId: field.id, options });
		assert.equal(result?.verified, true);
	}
	if (paging) {
		await checkPaging(windowId);
		// Exercise the native checks even when a caller ignores the advertised actions.
		const latest = await send("getAppState", { includeScreenshot: false });
		for (const label of ["Level", "Locked", "No step"]) {
			const control = latest.elements.find((el) => el.role === "slider" && el.label === label);
			assert.ok(control && !control.actions.includes("AXDecrement"));
			await send(
				"performAction",
				{ elementId: control.id, action: "AXDecrement" },
				"Slider step is no longer available",
			);
		}
	}
	child.stdin.end();
	assert.equal(await read(), "13:1,13:0,14:0,0:15:False");
	const offsets = await read();
	if (paging) {
		assert.equal(offsets, "OFFSETS 100,200,300,200");
		const columns = await read();
		assert.equal(columns, "COLUMNS 200,400,200");
		const jump = await read();
		assert.match(jump, /^JUMP [1-9]\d* selected=-1$/);
		const levels = await read();
		assert.equal(levels, "LEVELS 1.25,0.75,0.25,0");
		process.stdout.write(`PRIVATE_SLIDER_OK ${levels} refused=min,disabled,zero-step focus=false\n`);
		process.stdout.write(`PRIVATE_PAGING_OK ${offsets} ${columns} ${jump} max_pages=1 no-target-input\n`);
	}
} finally {
	if (!child.stdin.writableEnded) child.stdin.end();
	const [code] = await closed;
	clearTimeout(deadline);
	lines.close();
	assert.equal(code, 0, "WPF fixture did not shut down cleanly");
}
process.stdout.write("PRIVATE_DESKTOP_TEXTPATTERN_OK\n");

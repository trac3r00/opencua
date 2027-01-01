// Cold-load the server and compile the actual embedded PowerShell/C# on Windows, even without an interactive desktop.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

if (process.platform !== "win32") throw new Error("Run this check on Windows");

const { PowerShellWindowsDriver, WINDOWS_CURSOR_OVERLAY_SCRIPT } = await import("../packages/core/dist/windows.js");
const { main } = await import("../packages/mcp/dist/windows-mcp-server.bundle.js");
assert.equal(typeof main, "function");

const driver = new PowerShellWindowsDriver();
let displays;
let desktop;
try {
	desktop = await driver.desktopSession();
	displays = await driver.listDisplays();
	assert.ok(displays.length > 0, "no display inventory");
	const windows = await driver.listWindows();
	assert.ok(Array.isArray(windows));
	await assert.rejects(driver.getAppState(process.pid, { windowId: Number.MAX_SAFE_INTEGER }), /window|HWND/i);
} finally {
	await driver.close();
}

// EOF after quit: no cursor or native window is ever requested.
const encoded = Buffer.from(WINDOWS_CURSOR_OVERLAY_SCRIPT, "utf16le").toString("base64");
const result = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-STA", "-EncodedCommand", encoded], {
	encoding: "utf8",
	input: '{"op":"quit"}\n',
	timeout: 20_000,
	windowsHide: true,
});
if (result.error) throw result.error;
assert.equal(result.status, 0, result.stderr);
assert.match(result.stdout, /OVERLAY_READY/);
process.stdout.write("Windows MCP, UIA worker and overlay startup OK\n");

// Exercise the production OnPaint without running the display timer or ever showing a form.
const setupEnd = WINDOWS_CURSOR_OVERLAY_SCRIPT.indexOf("$cursors =");
assert.ok(setupEnd > 0, "overlay helper initialization changed");
const paint =
	WINDOWS_CURSOR_OVERLAY_SCRIPT.slice(0, setupEnd) +
	String.raw`
foreach ($pair in @(@("writer-A","4285f4"), @("writer-B","ea4335"))) {
  [OpenCuaCursor]::SetMode('pointer')
  $form = [OpenCuaCursor]::new($pair[0], $pair[1])
  $bitmap = [Drawing.Bitmap]::new(280, 120)
  try {
    $form.Bounds = [Drawing.Rectangle]::new(0,0,280,120)
    $form.Aim(50, 40, $false, [uint32]$PID, $form.Handle.ToInt64())
    $form.DrawToBitmap($bitmap, [Drawing.Rectangle]::new(0,0,$bitmap.Width,$bitmap.Height))
    if ($form.Visible) { throw "test overlay became visible" }
    $color = [Convert]::ToInt32($pair[1],16)
    if (($bitmap.GetPixel(4,80).ToArgb() -band 0xffffff) -ne $color) { throw "missing matching border" }
    if (($bitmap.GetPixel(53,50).ToArgb() -band 0xffffff) -ne $color) { throw "missing matching arrow" }
    $fill = 0; $glyphs = 0
    for ($y=55; $y -lt 68; $y++) {
      for ($x=70; $x -lt 115; $x++) {
        $pixel = $bitmap.GetPixel($x,$y)
        if (($pixel.ToArgb() -band 0xffffff) -eq $color) { $fill++ }
        if ($pixel.R -gt 220 -and $pixel.G -gt 220 -and $pixel.B -gt 220) { $glyphs++ }
      }
    }
    if ($fill -lt 60 -or $glyphs -lt 8) { throw "missing label background or text" }
    [Console]::WriteLine("PAINT_OK " + $pair[0] + " " + $pair[1])
    foreach ($mode in 'scroll','thinking','pointer') {
      [OpenCuaCursor]::SetMode($mode)
      $form.DrawToBitmap($bitmap, [Drawing.Rectangle]::new(0,0,$bitmap.Width,$bitmap.Height))
      if ($form.Visible) { throw 'cursor appeared on the interactive desktop' }
      $samples = foreach ($p in @(@(53,50),@(50,33),@(50,47),@(50,40),@(60,40),@(70,40))) {
        [int](($bitmap.GetPixel($p[0],$p[1]).ToArgb() -band 0xffffff) -eq $color)
      }
      $expected = @{ pointer='100000'; scroll='011000'; thinking='000111' }
      if (($samples -join '') -ne $expected[$mode]) { throw "$mode cursor pixels: $samples" }
      if (($bitmap.GetPixel(4,80).ToArgb() -band 0xffffff) -ne $color) { throw 'mode lost border' }
      [Console]::WriteLine("MODE_OK " + $pair[0] + " " + $mode)
    }
  } finally {
    $bitmap.Dispose()
    $form.Dispose()
  }
}`;
const rendered = spawnSync(
	"powershell.exe",
	["-NoProfile", "-NonInteractive", "-STA", "-EncodedCommand", Buffer.from(paint, "utf16le").toString("base64")],
	{ encoding: "utf8", timeout: 20_000, windowsHide: true },
);
if (rendered.error) throw rendered.error;
assert.equal(rendered.status, 0, rendered.stderr);
assert.match(rendered.stdout, /PAINT_OK writer-A 4285f4/);
assert.match(rendered.stdout, /PAINT_OK writer-B ea4335/);
for (const label of ["writer-A", "writer-B"]) {
	for (const mode of ["pointer", "scroll", "thinking"])
		assert.ok(rendered.stdout.includes(`MODE_OK ${label} ${mode}`));
}
process.stdout.write(rendered.stdout);

// A service can render bitmaps, but its fallback display is not a monitor in the user's session.
if (!desktop.interactive || desktop.sessionId === 0) {
	process.stderr.write(`PRIVATE_DESKTOP_UNAVAILABLE noninteractive Windows session ${desktop.sessionId}\n`);
	if (process.argv.includes("--require-mixed-dpi"))
		process.stderr.write("MIXED_DPI_UNAVAILABLE reason=noninteractive-session\n");
	process.exit(2);
}

// This is a Win32 desktop object, not another monitor. Only the new STA joins
// it. No switch rights, no input, no enumeration of the interactive desktop.
const cursorSource = /-TypeDefinition @'\r?\n([\s\S]+?)\r?\n'@/.exec(WINDOWS_CURSOR_OVERLAY_SCRIPT)?.[1];
assert.ok(cursorSource, "missing the embedded cursor class");
const clipping = String.raw`
public static class ClipProbe {
  [DllImport("user32", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern IntPtr CreateDesktop(string name, IntPtr device, IntPtr mode, uint flags, uint access, IntPtr security);
  [DllImport("user32", SetLastError=true)] static extern bool SetThreadDesktop(IntPtr desktop);
  [DllImport("user32", SetLastError=true)] static extern bool CloseDesktop(IntPtr desktop);
  [DllImport("user32")] static extern IntPtr GetThreadDesktop(uint id);
  [DllImport("kernel32")] static extern uint GetCurrentThreadId();
  [DllImport("user32")] static extern IntPtr GetForegroundWindow();
  [DllImport("user32")] static extern IntPtr GetActiveWindow();
  [DllImport("user32")] static extern int GetWindowLongW(IntPtr hwnd, int index);
  [DllImport("user32")] static extern IntPtr GetProp(IntPtr hwnd, string name);
  [DllImport("user32")] static extern bool GetLayeredWindowAttributes(IntPtr h, out uint key, out byte alpha, out uint flags);
  [DllImport("user32")] static extern bool ShowWindow(IntPtr hwnd, int command);
  [DllImport("user32")] static extern bool IsIconic(IntPtr hwnd);
  [DllImport("user32")] static extern bool SetProp(IntPtr hwnd, string name, IntPtr value);
  [DllImport("user32")] static extern IntPtr RemoveProp(IntPtr hwnd, string name);
  [DllImport("user32")] static extern uint GetDpiForWindow(IntPtr hwnd);
  [DllImport("user32")] static extern IntPtr MonitorFromWindow(IntPtr hwnd, uint flags);
  [DllImport("user32")] static extern bool GetWindowRect(IntPtr hwnd, out Edges rect);
  struct Edges { public int left, top, right, bottom; }
  [DllImport("user32")] static extern int GetWindowRgn(IntPtr hwnd, IntPtr region);
  [DllImport("gdi32")] static extern IntPtr CreateRectRgn(int l, int t, int r, int b);
  [DllImport("gdi32")] static extern bool PtInRegion(IntPtr region, int x, int y);
  [DllImport("gdi32")] static extern bool DeleteObject(IntPtr obj);

  sealed class TestWindow : Form {
    public bool ActivatedDuringTest;
    readonly bool overlay;
    public TestWindow(Rectangle bounds, bool overlay = false) {
      this.overlay = overlay;
      AutoScaleMode = AutoScaleMode.None;
      FormBorderStyle = FormBorderStyle.None;
      StartPosition = FormStartPosition.Manual;
      ShowInTaskbar = false;
      if (overlay) BackColor = TransparencyKey = Color.Black;
      Bounds = bounds;
      Activated += delegate { ActivatedDuringTest = true; };
    }
    protected override bool ShowWithoutActivation { get { return true; } }
    protected override CreateParams CreateParams {
      get { var cp = base.CreateParams; cp.ExStyle |= 0x08000080; if (overlay) cp.ExStyle |= 0x80028; return cp; }
    }
  }
  static void Require(bool ok, string reason) {
    if (!ok) throw new InvalidOperationException(reason);
  }
  static bool DrawsAt(OpenCuaCursor cursor, int x, int y) {
    IntPtr region = CreateRectRgn(0, 0, 0, 0);
    try {
      Require(GetWindowRgn(cursor.Handle, region) != 0, "No actual HWND region");
      return PtInRegion(region, x, y);
    } finally { DeleteObject(region); }
  }
  static Rectangle Physical(Form form) {
    Edges r;
    Require(GetWindowRect(form.Handle, out r), "Missing physical window bounds");
    return Rectangle.FromLTRB(r.left, r.top, r.right, r.bottom);
  }
  static void VerifyCursor(OpenCuaCursor cursor, TestWindow target, int x, int color) {
    Require(cursor.Visible && Physical(cursor) == Physical(target), "Physical overlay bounds differ");
    Require((GetWindowLongW(cursor.Handle,-20) & 0x080800a8) == 0x080800a8, "Cursor native styles changed");
    Require(GetProp(cursor.Handle,"OpenCUA.CursorOverlay") == target.Handle, "Cursor target identity lost");
    uint key, flags; byte alpha;
    Require(GetLayeredWindowAttributes(cursor.Handle,out key,out alpha,out flags) &&
      (flags & 1) != 0 && key == 0 && ((flags & 2) == 0 || alpha > 0), "Cursor layer is not visible and keyed");
    Require(GetDpiForWindow(cursor.Handle) == GetDpiForWindow(target.Handle), "Cursor DPI differs");
    Require(DrawsAt(cursor,x,40), "Cursor clipped out at destination");
    using (var image = new Bitmap(cursor.Width, cursor.Height)) {
      cursor.DrawToBitmap(image, new Rectangle(Point.Empty, image.Size));
      Require((image.GetPixel(4,80).ToArgb() & 0xffffff) == color, "Moved border lost");
      Require((image.GetPixel(x+3,50).ToArgb() & 0xffffff) == color, "Moved cursor lost its local position");
    }
  }
  static void CheckVisibility(TestWindow target, OpenCuaCursor cursor, OpenCuaCursor sibling, uint pid) {
    var original = Physical(target);
    using (var cover = new TestWindow(original)) {
      var shape = new Region(new Rectangle(0,0,original.Width,original.Height));
      shape.Exclude(new Rectangle(65,15,70,70));
      cover.Region = shape;
      cover.Show();
      Application.DoEvents();
      Require(Physical(cover) == original, "Shaped cover misplaced");
      cursor.Step(); sibling.Step();
      bool hole = cursor.Visible && sibling.Visible && !DrawsAt(cursor,40,40) && DrawsAt(sibling,90,40);
      cover.Region = null;
      const string marker = "OpenCUA.CursorOverlay";
      Require(SetProp(cover.Handle,marker,new IntPtr(1)), "Could not mark test cover");
      cursor.Step(); sibling.Step();
      bool marked = !cursor.Visible && !sibling.Visible;
      RemoveProp(cover.Handle,marker);
      cover.Hide();
      cursor.Step(); sibling.Step();
      VerifyCursor(cursor,target,40,0x4285f4);
      VerifyCursor(sibling,target,90,0xea4335);
      Require(!cover.ActivatedDuringTest, "Shaped cover activated");
      var targetShape = new Region(new Rectangle(0,0,original.Width,original.Height));
      targetShape.Exclude(new Rectangle(65,15,70,70));
      target.Region = targetShape;
      cursor.Step(); sibling.Step();
      Require(DrawsAt(cursor,40,40) && !DrawsAt(sibling,90,40), "Target shape lost");
      target.Region = null;
      ShowWindow(target.Handle,7); // SW_SHOWMINNOACTIVE
      Application.DoEvents();
      Require(IsIconic(target.Handle), "Travel target did not minimize");
      cursor.Step(); sibling.Step();
      Require(!cursor.Visible && !sibling.Visible, "Minimized travel target visible");
      // This update has no live frame to anchor against. The other cursor's old anchor is still good.
      cursor.Aim(original.X+40,original.Y+40,true,pid,target.Handle.ToInt64());
      Require(cursor.Step() && !cursor.Visible, "Unanchored cursor should wait hidden for fresh input");
      ShowWindow(target.Handle,4); // SW_SHOWNOACTIVATE
      Application.DoEvents();
      Require(!IsIconic(target.Handle) && Physical(target) == original, "Nonactivating restore failed");
      cursor.Step(); sibling.Step();
      bool stale = !cursor.Visible;
      VerifyCursor(sibling,target,90,0xea4335);
      Console.WriteLine("CURSOR_VISIBILITY hole={0} markedCover={1} staleHidden={2}",hole,marked,stale);
      Require(hole && marked && stale, "Invalid cursor visibility after shaped cover or restore");
      cursor.Aim(original.X+40,original.Y+40,false,pid,target.Handle.ToInt64());
      cursor.Step(); sibling.Step();
      VerifyCursor(cursor,target,40,0x4285f4);
      VerifyCursor(sibling,target,90,0xea4335);
    }
  }
  static void CheckLayers(TestWindow target, OpenCuaCursor cursor, OpenCuaCursor sibling) {
    const string marker = "OpenCUA.CursorOverlay";
    using (var glass = new TestWindow(Physical(target))) {
      glass.Opacity = 0;
      glass.Show();
      Application.DoEvents();
      Require(glass.Visible && Physical(glass) == Physical(target), "Transparent cover missing");
      cursor.Step(); sibling.Step();
      bool transparent = cursor.Visible && sibling.Visible;
      glass.Opacity = 0.5;
      Application.DoEvents();
      cursor.Step(); sibling.Step();
      bool dimmer = !cursor.Visible && !sibling.Visible;
      glass.Hide();
      Require(!glass.ActivatedDuringTest, "Layered cover activated");
      // This is a distinct Form, not a managed OpenCuaCursor. Only its native attributes identify it.
      using (var peer = new TestWindow(Physical(target),true)) {
        peer.Show();
        Application.DoEvents();
        Require((GetWindowLongW(peer.Handle,-20) & 0x080800a8) == 0x080800a8, "Peer styles missing");
        Require(SetProp(peer.Handle,marker,target.Handle), "Cannot mark peer");
        cursor.Step(); sibling.Step();
        bool same = cursor.Visible && sibling.Visible;
        Require(SetProp(peer.Handle,marker,glass.Handle), "Cannot retarget peer");
        cursor.Step(); sibling.Step();
        bool other = !cursor.Visible && !sibling.Visible;
        RemoveProp(peer.Handle,marker);
        Console.WriteLine("CURSOR_LAYERS transparent={0} dimmer={1} peer={2} other={3}",transparent,dimmer,same,other);
        Require(!peer.ActivatedDuringTest && GetActiveWindow() != peer.Handle, "Peer activated");
        Require(transparent && dimmer && same && other, "Layered visibility mismatch");
      }
    }
    cursor.Step(); sibling.Step();
    VerifyCursor(cursor,target,40,0x4285f4);
    VerifyCursor(sibling,target,90,0xea4335);
  }
  static void Travel() {
    uint pid = (uint)System.Diagnostics.Process.GetCurrentProcess().Id;
    var screens = Screen.AllScreens;
    Require(screens.Length > 0, "No monitors on the private desktop");
    var initial = screens[0].Bounds;
    using (var target = new TestWindow(new Rectangle(initial.X+10,initial.Y+10,320,180)))
    using (var cursor = new OpenCuaCursor("travel-A","4285f4"))
    using (var sibling = new OpenCuaCursor("travel-B","ea4335")) {
      int activationCount = 0, focusCount = 0;
      cursor.Activated += delegate { activationCount++; };
      sibling.Activated += delegate { activationCount++; };
      cursor.GotFocus += delegate { focusCount++; };
      sibling.GotFocus += delegate { focusCount++; };
      target.Show();
      Application.DoEvents();
      var start = Physical(target);
      long hwnd = target.Handle.ToInt64();
      cursor.Aim(start.X+40,start.Y+40,false,pid,hwnd);
      sibling.Aim(start.X+90,start.Y+40,false,pid,hwnd);
      cursor.Step(); sibling.Step();
      Application.DoEvents();
      Console.WriteLine("CURSOR_ACTIVATIONS first={0}", activationCount + focusCount);
      VerifyCursor(cursor,target,40,0x4285f4);
      VerifyCursor(sibling,target,90,0xea4335);
      foreach (var screen in screens) {
        var b = screen.Bounds;
        Require(b.Width >= 480 && b.Height >= 260, "Monitor too small for DPI probe");
        var destination = new Rectangle(b.X+150,b.Y+70,320,180);
        target.Bounds = destination;
        Application.DoEvents();
        Require(target.Handle.ToInt64() == hwnd && b.Contains(Physical(target)), "Target failed to cross monitor");
        Require(MonitorFromWindow(target.Handle,0) != IntPtr.Zero, "Window has no physical monitor");
        // No fresh Aim: both cursors must follow the same HWND without another input event.
        cursor.Step(); sibling.Step();
        Application.DoEvents();
        VerifyCursor(cursor,target,40,0x4285f4);
        VerifyCursor(sibling,target,90,0xea4335);
        CheckVisibility(target,cursor,sibling,pid);
        CheckLayers(target,cursor,sibling);
        uint dpi = GetDpiForWindow(target.Handle);
        Require(dpi > 0, "Window DPI unavailable");
        Console.WriteLine("MONITOR_OK {0} {1} {2} {3} {4}", b.X, b.Y, b.Width, b.Height, dpi);
      }
      Require(!target.ActivatedDuringTest, "Travelling fixture activated");
      Console.WriteLine("CURSOR_FOCUS activated={0} focused={1}",activationCount,focusCount);
      Require(activationCount == 0 && focusCount == 0, "Cursor activated or took focus");
    }
  }
  static void Exercise() {
    OpenCuaCursor.UsePhysicalPixels();
    Travel();
    uint pid = (uint)System.Diagnostics.Process.GetCurrentProcess().Id;
    using (var target = new TestWindow(new Rectangle(80,80,400,220)))
    using (var cover = new TestWindow(new Rectangle(280,80,200,220)))
    using (var cursor = new OpenCuaCursor("worker-A","4285f4"))
    using (var sibling = new OpenCuaCursor("worker-B","ea4335")) {
      target.Show();
      cover.Show();
      Application.DoEvents();
      long hwnd = target.Handle.ToInt64();
      cursor.Aim(120,120,false,pid,hwnd);
      sibling.Aim(170,120,false,pid,hwnd);
      cursor.Step(); sibling.Step(); cursor.Step();
      Require(cursor.Visible && sibling.Visible, "Expected two independent overlays");
      Require(cursor.Bounds == target.Bounds, "Cursor not aligned with target");
      Require(DrawsAt(cursor,40,40) && DrawsAt(sibling,90,40), "Visible half lost");
      Require(!DrawsAt(cursor,300,40) && !DrawsAt(sibling,300,40), "Overlap is not clipped");
      cover.Bounds = target.Bounds;
      cursor.Step();
      Require(!cursor.Visible, "Fully covered target retained an overlay");
      cover.Hide();
      cursor.Step();
      Require(cursor.Visible && DrawsAt(cursor,300,40), "Uncovered target did not recover");
      ShowWindow(target.Handle,7); // SW_SHOWMINNOACTIVE
      Require(IsIconic(target.Handle), "Fixture did not minimize");
      cursor.Step(); sibling.Step();
      Require(!cursor.Visible && !sibling.Visible, "Minimized target retained an overlay");
      Require(!target.ActivatedDuringTest && !cover.ActivatedDuringTest, "Fixture activated");
    }
  }
  public static void Check() {
    IntPtr initial = GetForegroundWindow();
    Point pointer = Cursor.Position;
    // READOBJECTS | CREATEWINDOW | CREATEMENU | ENUMERATE | WRITEOBJECTS
    IntPtr desk = CreateDesktop("OpenCUA-" + Guid.NewGuid().ToString("N"), IntPtr.Zero, IntPtr.Zero,0,0xc7,IntPtr.Zero);
    if (desk == IntPtr.Zero) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
    Exception failure = null;
    try {
      var thread = new System.Threading.Thread(delegate() {
        try {
          if (!SetThreadDesktop(desk)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
          Require(GetThreadDesktop(GetCurrentThreadId()) == desk, "STA not on private desktop");
          Exercise();
        } catch (Exception ex) { failure = ex; }
      });
      thread.SetApartmentState(System.Threading.ApartmentState.STA);
      thread.Start();
      thread.Join();
    } finally {
      if (!CloseDesktop(desk)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
    }
    if (failure != null) throw failure;
    Require(initial == GetForegroundWindow() && pointer == Cursor.Position, "Interactive desktop changed");
  }
}`;
const isolation = spawnSync(
	"powershell.exe",
	[
		"-NoProfile",
		"-NonInteractive",
		"-STA",
		"-Command",
		[
			"$ErrorActionPreference='Stop'",
			"Add-Type -AssemblyName System.Windows.Forms, System.Drawing",
			"Add-Type -ReferencedAssemblies System.Windows.Forms, System.Drawing -TypeDefinition ([Console]::In.ReadToEnd())",
			"[ClipProbe]::Check()",
			"[Console]::WriteLine('PRIVATE_DESKTOP_CLIP_OK')",
		].join("; "),
	],
	{ input: `${cursorSource}\n${clipping}`, encoding: "utf8", timeout: 20_000, windowsHide: true },
);
if (isolation.error) throw isolation.error;
assert.equal(isolation.status, 0, `${isolation.stdout}\n${isolation.stderr}`);
assert.match(isolation.stdout, /PRIVATE_DESKTOP_CLIP_OK/);
assert.match(isolation.stdout, /^CURSOR_FOCUS activated=0 focused=0\r?$/m);
process.stdout.write(isolation.stdout);
const monitors = [...isolation.stdout.matchAll(/^MONITOR_OK (-?\d+) (-?\d+) (\d+) (\d+) (\d+)\r?$/gm)];
assert.equal(monitors.length, displays.length, "driver/fixture display counts differ");
assert.equal(
	[...isolation.stdout.matchAll(/^CURSOR_VISIBILITY hole=True markedCover=True staleHidden=True\r?$/gm)].length,
	monitors.length,
	"missing per-monitor cover and restore check",
);
assert.equal(
	[...isolation.stdout.matchAll(/^CURSOR_LAYERS transparent=True dimmer=True peer=True other=True\r?$/gm)].length,
	monitors.length,
	"missing per-monitor layer check",
);
const dpis = new Set();
const matched = new Set();
for (const row of monitors) {
	const [, x, y, width, height, dpi] = row.map(Number);
	const display = displays.find((d) => d.x === x && d.y === y && d.width === width && d.height === height);
	assert.ok(display && !matched.has(display.id), "missing or duplicate physical display");
	assert.ok(Math.abs(display.scaleFactor - dpi / 96) <= 0.0051, "driver and HWND DPI differ");
	matched.add(display.id);
	dpis.add(dpi);
}
if (dpis.size >= 2) process.stdout.write(`MIXED_DPI_OK dpi=${[...dpis].join(",")}\n`);
else {
	process.stdout.write(`MIXED_DPI_UNAVAILABLE displays=${monitors.length} dpi=${[...dpis].join(",")}\n`);
	if (process.argv.includes("--require-mixed-dpi")) process.exitCode = 2;
}

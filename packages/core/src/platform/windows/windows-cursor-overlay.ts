// allow: SIZE_OK — the standalone Windows helper is embedded in its transport, not shipped as another asset.
import { type ChildProcessByStdio, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import type { Point } from "../../types/index.js";
import { cursorColor } from "../cursor-colors.js";

export type WindowsCursorMode = "pointer" | "scroll" | "thinking";

export interface WindowsCursorOverlayOptions {
	readonly shell?: string;
	readonly enabled?: boolean;
	readonly mode?: WindowsCursorMode;
}

// Only the StreamReader's asynchronous pipe read leaves the STA. PowerShell script blocks
// must run on the thread with the runspace, including JSON decoding and WinForms callbacks.
// Set WS_EX_TOPMOST only through CreateParams. WinForms' TopMost setter activates the
// overlay during creation even with ShowWithoutActivation, as the private desktop probe checks.
// The marker ties another helper's black-keyed layer to the same target for drawing
// only. It never authorizes input. Unknown per-pixel alpha is treated as covering.
export const WINDOWS_CURSOR_OVERLAY_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type -ReferencedAssemblies System.Windows.Forms, System.Drawing -TypeDefinition @'
using System;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Runtime.InteropServices;
using System.Windows.Forms;

public sealed class OpenCuaCursor : Form {
  const int WS_EX_LAYERED = 0x80000, WS_EX_TRANSPARENT = 0x20, WS_EX_TOPMOST = 8;
  const int WS_EX_TOOLWINDOW = 0x80, WS_EX_NOACTIVATE = 0x08000000;
  const int Styles = WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_TOPMOST | WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE;
  const int DWMWA_EXTENDED_FRAME_BOUNDS = 9, DWMWA_CLOAKED = 14;
  const string Marker = "OpenCUA.CursorOverlay";
  struct RECT { public int left, top, right, bottom; }
  delegate bool Visitor(IntPtr h, IntPtr data);
  [DllImport("user32")] static extern bool EnumWindows(Visitor visitor, IntPtr data);
  [DllImport("user32")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32")] static extern bool IsIconic(IntPtr h);
  [DllImport("user32")] static extern bool GetWindowRect(IntPtr h, out RECT frame);
  [DllImport("user32")] static extern int GetWindowRgn(IntPtr h, IntPtr region);
  [DllImport("gdi32")] static extern IntPtr CreateRectRgn(int left, int top, int right, int bottom);
  [DllImport("gdi32")] static extern bool DeleteObject(IntPtr handle);
  [DllImport("user32")] static extern bool SetProp(IntPtr h, string name, IntPtr value);
  [DllImport("user32")] static extern IntPtr GetProp(IntPtr h, string name);
  [DllImport("user32")] static extern int GetWindowLongW(IntPtr h, int index);
  [DllImport("user32")] static extern bool GetLayeredWindowAttributes(IntPtr h, out uint key, out byte alpha, out uint flags);
  [DllImport("user32")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
  [DllImport("user32")] static extern bool SetProcessDPIAware();
  [DllImport("dwmapi")] static extern int DwmGetWindowAttribute(IntPtr h, int attr, out RECT frame, int size);
  [DllImport("dwmapi")] static extern int DwmGetWindowAttribute(IntPtr h, int attr, out int value, int size);

  public static void UsePhysicalPixels() {
    try {
      if (SetThreadDpiAwarenessContext(new IntPtr(-4)) != IntPtr.Zero ||
          SetThreadDpiAwarenessContext(new IntPtr(-3)) != IntPtr.Zero) return;
    } catch (EntryPointNotFoundException) {}
    SetProcessDPIAware();
  }
  static Rectangle Frame(IntPtr h) {
    int cloaked;
    RECT r;
    if (!IsWindowVisible(h) || IsIconic(h) ||
        (DwmGetWindowAttribute(h, DWMWA_CLOAKED, out cloaked, 4) == 0 && cloaked != 0) ||
        (DwmGetWindowAttribute(h, DWMWA_EXTENDED_FRAME_BOUNDS, out r, 16) != 0 && !GetWindowRect(h, out r)))
      return Rectangle.Empty;
    return Rectangle.FromLTRB(r.left, r.top, r.right, r.bottom);
  }
  readonly string label;
  readonly Color fill;
  IntPtr target;
  uint owner;
  PointF point, goal;
  int pulse, lastMove;
  bool changed, anchored;

  public static string Mode { get; private set; }
  public static void SetMode(string mode) {
    if (mode != "pointer" && mode != "scroll" && mode != "thinking")
      throw new ArgumentException("Unknown cursor mode");
    Mode = mode;
  }

  public OpenCuaCursor(string name, string color) {
    label = name;
    fill = Color.FromArgb(255, Color.FromArgb(Convert.ToInt32(color, 16)));
    AutoScaleMode = AutoScaleMode.None;
    FormBorderStyle = FormBorderStyle.None;
    StartPosition = FormStartPosition.Manual;
    ShowInTaskbar = false;
    BackColor = TransparencyKey = Color.Black;
    DoubleBuffered = true;
  }
  protected override bool ShowWithoutActivation { get { return true; } }
  protected override CreateParams CreateParams {
    get {
      var cp = base.CreateParams;
      cp.ExStyle |= Styles;
      return cp;
    }
  }
  protected override void OnHandleCreated(EventArgs e) {
    base.OnHandleCreated(e);
    TagTarget();
  }
  void TagTarget() { SetProp(Handle, Marker, target == IntPtr.Zero ? new IntPtr(1) : target); }
  public void Aim(float x, float y, bool press, uint pid, long hwnd) {
    var next = new IntPtr(hwnd);
    // Physical offset travels with the visible DWM frame.
    var frame = next == IntPtr.Zero ? Rectangle.Empty : Frame(next);
    // A new point has no usable origin while minimized.
    anchored = next == IntPtr.Zero || (frame.Width > 0 && frame.Height > 0);
    if (!anchored) Hide();
    goal = new PointF(x - frame.Left, y - frame.Top);
    if (!Visible || target != next || owner != pid) { point = goal; pulse = 0; }
    target = next;
    if (IsHandleCreated) TagTarget();
    owner = pid;
    if (press) pulse = 10;
    lastMove = Environment.TickCount;
    changed = true;
  }
  bool Transparent(IntPtr h) {
    uint key, flags; byte alpha;
    if (!GetLayeredWindowAttributes(h,out key,out alpha,out flags)) return false;
    if ((flags & 2) != 0 && alpha == 0) return true;
    return (flags & 1) != 0 && key == 0 && GetProp(h,Marker) == target &&
      (GetWindowLongW(h,-20) & Styles) == Styles;
  }
  static void IntersectWindowShape(Region visible, IntPtr h) {
    var region = CreateRectRgn(0, 0, 0, 0);
    try {
      // Explicit window regions are relative to the outer rect, not DWM's visible frame.
      RECT outer;
      if (GetWindowRgn(h, region) != 0 && GetWindowRect(h, out outer)) {
        using (var shape = Region.FromHrgn(region)) {
          shape.Translate(outer.left, outer.top);
          visible.Intersect(shape);
        }
      }
    } finally { DeleteObject(region); }
  }
  bool ClipToTarget() {
    uint pid;
    if (GetWindowThreadProcessId(target, out pid) == 0 || pid != owner) return false;
    var frame = Frame(target);
    if (frame.Width <= 0 || frame.Height <= 0) return false;
    var visible = new Region();
    visible.MakeEmpty();
    foreach (var screen in Screen.AllScreens)
      if (frame.IntersectsWith(screen.Bounds)) visible.Union(Rectangle.Intersect(frame, screen.Bounds));
    IntersectWindowShape(visible, target);
    bool found = false;
    // Only windows ahead of the target in Z order can cover it.
    EnumWindows(delegate(IntPtr h, IntPtr data) {
      if (h == target) { found = true; return false; }
      if (!(Control.FromHandle(h) is OpenCuaCursor)) {
        var cover = Frame(h);
        if (cover.IntersectsWith(frame) && !Transparent(h)) {
          using (var occupied = new Region(Rectangle.Intersect(frame, cover))) {
            IntersectWindowShape(occupied, h);
            visible.Exclude(occupied);
          }
        }
      }
      return true;
    }, IntPtr.Zero);
    visible.Translate(-frame.Left, -frame.Top);
    using (var g = CreateGraphics()) {
      if (!found || visible.IsEmpty(g) || Frame(target) != frame ||
          GetWindowThreadProcessId(target,out pid) == 0 || pid != owner) { visible.Dispose(); return false; }
      if (Region != null && Region.Equals(visible, g)) visible.Dispose();
      else { Region = visible; changed = true; }
    }
    if (Bounds != frame) {
      Bounds = frame;
      // A DPI transition can apply a suggested rectangle during the first move.
      if (Bounds != frame) Bounds = frame;
      if (Bounds != frame) return false;
      changed = true;
    }
    return true;
  }
  public bool Step() {
    if (unchecked((uint)(Environment.TickCount - lastMove)) >= 4000) return false;
    if (!anchored) return true;
    if (target != IntPtr.Zero) {
      if (!ClipToTarget()) { Hide(); return true; }
    } else {
      if (Region != null) Region = null;
      if (Bounds != SystemInformation.VirtualScreen) Bounds = SystemInformation.VirtualScreen;
    }
    if (point != goal) {
      float dx = goal.X - point.X, dy = goal.Y - point.Y;
      point = Math.Abs(dx) + Math.Abs(dy) < 1 ? goal : new PointF(point.X + dx * .45f, point.Y + dy * .45f);
      changed = true;
    }
    if (pulse > 0) { pulse--; changed = true; }
    if (!Visible) Show();
    if (changed) { Invalidate(); changed = false; }
    return true;
  }
  protected override void OnPaint(PaintEventArgs e) {
    var g = e.Graphics;
    float x = point.X, y = point.Y;
    if (target == IntPtr.Zero) { x -= Left; y -= Top; }
    g.SmoothingMode = SmoothingMode.AntiAlias;
    using (var brush = new SolidBrush(fill))
    using (var pen = new Pen(fill, 3))
    using (var outline = new Pen(Color.White, 2))
    using (var font = new Font("Segoe UI", 9, FontStyle.Bold)) {
      if (target != IntPtr.Zero && Width > 8 && Height > 8)
        g.DrawRectangle(pen, 4, 4, Width - 8, Height - 8);
      if (Region != null && !Region.IsVisible(x, y)) return;
      if (pulse > 0) {
        float r = 10 + (10 - pulse) * 2.5f;
        g.DrawEllipse(pen, x - r, y - r, 2*r, 2*r);
      }
      if (Mode == "thinking") {
        for (int i = 0; i < 3; i++) {
          g.FillEllipse(brush, x-4+i*10, y-4, 8, 8);
          g.DrawEllipse(outline, x-4+i*10, y-4, 8, 8);
        }
      } else if (Mode == "scroll") {
        foreach (int d in new int[] {-1,1}) {
          PointF[] triangle = { new PointF(x,y+13*d), new PointF(x-8,y+2*d), new PointF(x+8,y+2*d) };
          g.FillPolygon(brush, triangle);
          g.DrawPolygon(outline, triangle);
        }
      } else {
        PointF[] arrow = { new PointF(x,y), new PointF(x,y+20), new PointF(x+6,y+14), new PointF(x+15,y+14) };
        g.FillPolygon(brush, arrow);
        g.DrawPolygon(outline, arrow);
      }
      var size = g.MeasureString(label, font);
      float lx = x + 15 + size.Width + 10 <= Width ? x + 15 : Math.Max(0, x - size.Width - 13);
      float ly = Math.Max(0, Math.Min(y + 12, Height - size.Height - 6));
      g.FillRectangle(brush, lx, ly, size.Width + 10, size.Height + 4);
      g.DrawRectangle(outline, lx, ly, size.Width + 10, size.Height + 4);
      g.DrawString(label, font, Brushes.White, lx + 5, ly + 2);
    }
  }
}
'@
[OpenCuaCursor]::UsePhysicalPixels()
$cursors = [Collections.Hashtable]::new([StringComparer]::Ordinal)
$reader = [IO.StreamReader]::new([Console]::OpenStandardInput(), [Text.Encoding]::UTF8)
$pipe = @{ next = $reader.ReadLineAsync(); remaining = -1 }
$timer = [Windows.Forms.Timer]::new()
$timer.Interval = 16
$timer.Add_Tick({
  if ($pipe.remaining -eq 0) { [Windows.Forms.Application]::ExitThread(); return }
  for ($i = 0; $i -lt 64 -and $pipe.remaining -lt 0 -and $pipe.next.IsCompleted; $i++) {
    $line = $pipe.next.GetAwaiter().GetResult()
    if ($null -eq $line) { [Windows.Forms.Application]::ExitThread(); return }
    $cmd = ConvertFrom-Json -InputObject $line
    if ($cmd.op -eq 'quit') { [Windows.Forms.Application]::ExitThread(); return }
    if ($cmd.op -eq 'finish') { $pipe.remaining = 12; break }
    $pipe.next = $reader.ReadLineAsync()
    $key = [string]$cmd.label
    if ($cmd.op -eq 'move') {
      if (!$cursors.ContainsKey($key)) { $cursors[$key] = [OpenCuaCursor]::new($key, $cmd.color) }
      $cursors[$key].Aim($cmd.x, $cmd.y, $cmd.press, [uint32]$cmd.pid, [long]$cmd.windowId)
    } elseif ($cmd.op -eq 'hide') {
      foreach ($k in @($cursors.Keys)) {
        if (!$key -or $k -ceq $key) { $cursors[$k].Dispose(); $cursors.Remove($k) }
      }
    }
  }
  foreach ($k in @($cursors.Keys)) {
    if (!$cursors[$k].Step()) { $cursors[$k].Dispose(); $cursors.Remove($k) }
  }
  if ($pipe.remaining -gt 0) { $pipe.remaining-- }
})
try {
  $mode = $env:OPENCUA_WINDOWS_OVERLAY_MODE
  if ($mode) { [OpenCuaCursor]::SetMode($mode) }
  $timer.Start()
  if ($mode) { [Console]::Out.WriteLine('OVERLAY_READY ' + [OpenCuaCursor]::Mode) }
  else { [Console]::Out.WriteLine('OVERLAY_READY') }
  [Windows.Forms.Application]::Run()
} finally {
  $timer.Dispose()
  foreach ($cursor in $cursors.Values) { $cursor.Dispose() }
  $reader.Dispose()
}`;

export function cursorOverlayEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	const value = env["OPENCUA_CURSOR"]?.trim().toLowerCase();
	return value !== "off" && value !== "0" && value !== "false";
}

type OverlayProcess = ChildProcessByStdio<Writable, Readable, null>;
type OverlayTarget = { readonly pid: number; readonly windowId: number };

interface Session {
	readonly child: OverlayProcess;
	readonly ready: Promise<void>;
	readonly pending: Map<string, string>;
	readonly stop: () => void;
	starting: boolean;
}

export class WindowsCursorOverlay {
	private readonly shell: string;
	private readonly enabled: boolean;
	private readonly mode: WindowsCursorMode | undefined;
	private session: Session | undefined;
	private attempted = false;
	private closed = false;

	constructor(options: WindowsCursorOverlayOptions = {}) {
		this.shell = options.shell ?? "powershell.exe";
		this.enabled = options.enabled ?? cursorOverlayEnabled();
		this.mode = options.mode;
	}

	async confirmMode(): Promise<boolean> {
		if (!this.enabled || this.closed || !this.mode) return false;
		const session = this.session ?? this.start();
		if (!session) return false;
		await session.ready;
		return this.session === session && !session.starting;
	}

	isEnabled(): boolean {
		return this.enabled;
	}

	processId(): number | undefined {
		return this.session?.child.pid;
	}

	status() {
		if (!this.enabled || this.closed) return "disabled";
		if (!this.session) return this.attempted ? "unavailable" : "idle";
		return this.session.starting ? "starting" : "ready";
	}

	async showAt(position: Point, press: boolean, label = "OpenCUA", target?: OverlayTarget): Promise<void> {
		if (!this.enabled || this.closed) return;
		const key = label || "OpenCUA";
		if (
			!Number.isFinite(position.x) ||
			!Number.isFinite(position.y) ||
			(target &&
				(!Number.isSafeInteger(target.pid) ||
					target.pid <= 0 ||
					target.pid > 0xffffffff ||
					!Number.isSafeInteger(target.windowId) ||
					target.windowId === 0))
		) {
			return this.hide(key);
		}
		let color: string;
		try {
			color = cursorColor(key === "OpenCUA" ? undefined : key);
		} catch {
			return this.hide(key);
		}
		const session = this.session ?? this.start();
		if (!session) return;
		const line = `${JSON.stringify({
			op: "move",
			x: position.x,
			y: position.y,
			press,
			label: key,
			color,
			pid: target?.pid,
			windowId: target?.windowId,
		})}\n`;
		if (session.starting) session.pending.set(key, line);
		else session.child.stdin.write(line);
		return session.ready;
	}

	async hide(label = ""): Promise<void> {
		const session = this.session;
		if (!session) return;
		if (!session.starting) session.child.stdin.write(`${JSON.stringify({ op: "hide", label })}\n`);
		else if (label) session.pending.delete(label);
		else session.pending.clear();
	}

	async close(options?: { readonly finish: boolean }): Promise<void> {
		this.closed = true;
		const session = this.session;
		if (!session) return;
		// A one-shot CLI process can finish its entire input operation before PowerShell starts.
		if (options?.finish && session.pending.size) await session.ready;
		if (this.session !== session) return;
		this.session = undefined;
		const { child } = session;
		await new Promise<void>((resolve) => {
			const timer = setTimeout(() => {
				session.stop();
				resolve();
			}, 1_000);
			child.once("exit", () => {
				clearTimeout(timer);
				resolve();
			});
			if (session.starting) session.stop();
			else child.stdin.end(options?.finish ? '{"op":"finish"}\n' : '{"op":"quit"}\n');
		});
	}

	private start(): Session | undefined {
		this.attempted = true;
		let child: OverlayProcess;
		try {
			const script = Buffer.from(WINDOWS_CURSOR_OVERLAY_SCRIPT, "utf16le").toString("base64");
			child = spawn(this.shell, ["-NoProfile", "-NonInteractive", "-STA", "-EncodedCommand", script], {
				stdio: ["pipe", "pipe", "ignore"],
				windowsHide: true,
				env: { ...process.env, OPENCUA_WINDOWS_OVERLAY_MODE: this.mode ?? "" },
			});
		} catch {
			return undefined;
		}
		const lines = createInterface({ input: child.stdout });
		let finish: () => void;
		const ready = new Promise<void>((resolve) => {
			finish = resolve;
		});
		const detach = () => {
			clearTimeout(timer);
			lines.close();
			if (this.session === session) this.session = undefined;
			session.pending.clear();
			finish();
		};
		const stop = () => {
			detach();
			child.kill();
		};
		const timer = setTimeout(stop, 5_000);
		const session: Session = { child, ready, pending: new Map(), starting: true, stop };
		this.session = session;
		child.once("error", detach);
		child.once("exit", detach);
		child.stdin.on("error", stop);
		lines.on("error", stop);
		lines.on("line", (line) => {
			if (this.session !== session || !session.starting || !line.startsWith("OVERLAY_READY")) return;
			if (line !== (this.mode ? `OVERLAY_READY ${this.mode}` : "OVERLAY_READY")) return stop();
			clearTimeout(timer);
			session.starting = false;
			for (const move of session.pending.values()) child.stdin.write(move);
			session.pending.clear();
			finish();
		});
		return session;
	}
}

// allow: SIZE_OK — the standalone PowerShell/Win32 worker ships embedded in its RPC transport.
import { AsyncLocalStorage } from "node:async_hooks";
import { type ChildProcessByStdio, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve as resolvePath } from "node:path";
import type { Readable, Writable } from "node:stream";
import type { AXTreeElement, AppInfo, DisplayInventoryEntry } from "../../accessibility/types.js";
import { InputInterrupted, assertInputMayContinue, currentInputScope } from "../../computer/input-scope.js";
import type { ElementHit, ScreenshotResult } from "../../computer/interface.js";
import type {
	AppStateOptions,
	DragOptions,
	InputDelivery,
	Point,
	PointerOptions,
	Rect,
	ScreenshotOptions,
	ScrollOptions,
	SelectTextOptions,
} from "../../types/index.js";
import type { WindowInfo } from "../../window/interface.js";
import type { ClipboardReadResult, ClipboardWriteInput, ClipboardWriteResult } from "../macos-ffi/pasteboard.js";
import type { InvokeMenuOptions, InvokeMenuResult } from "../macos-menu.js";
import { describeUserStop } from "../stop-switch.js";
import { WINDOWS_DESKTOPS } from "./windows-desktops.js";
import { WINDOWS_DISPLAY_CAPTURE } from "./windows-display-capture.js";
import { type WindowsChordSpec, resolveWindowsModifierVk } from "./windows-keycodes.js";
import { WINDOWS_LAUNCH } from "./windows-launch.js";
import { WINDOWS_LEGACY_EDIT } from "./windows-legacy-edit.js";
import { WINDOWS_NATIVE_MENU } from "./windows-native-menu.js";
import { WINDOWS_OCR, type WindowsTextRead } from "./windows-ocr.js";
import { WindowsStopSwitch } from "./windows-stop.js";
import { WindowsSurfaces } from "./windows-surfaces.js";

export interface WindowsAppStateRaw {
	readonly appName: string;
	readonly bundleId: string;
	readonly pid: number;
	readonly windowId?: number;
	readonly windowTitle?: string;
	readonly windowBounds?: Rect;
	readonly elements: AXTreeElement[];
	readonly elementsTruncated?: boolean;
	readonly screenshot?: ScreenshotResult;
}

interface WindowsClickOptions extends PointerOptions {
	readonly ocrWindow?: { readonly bounds: Rect; readonly title: string };
}

interface WindowsScreenshotOptions extends ScreenshotOptions {
	readonly pid?: number;
	readonly windowId?: number;
	readonly displayStack?: number[];
}

type WindowsMenuOptions = InvokeMenuOptions & { readonly menuOnly?: boolean };

export interface WindowsWindowInfo extends WindowInfo {
	readonly space?: "current" | "other";
	readonly desktopId?: string;
	readonly cursorOverlay?: boolean;
	readonly ownerWindowId?: number;
}

type WindowsListOptions = { includeSpaces?: boolean; includeUntitled?: boolean; includeOwners?: boolean };

export interface WindowsDisplayInfo extends DisplayInventoryEntry {
	readonly workArea?: Rect;
}

export interface WindowsLaunch {
	readonly pid: number;
	quit(windowId: number): Promise<boolean>;
}

/** The setter returned successfully, but its immediate native readback failed. */
export class WindowsValueReadbackError extends Error {}

export interface WindowsHeldKey {
	readonly vk: number;
	readonly extended: boolean;
	readonly holdMs: number;
}

export function canHoldThroughPress(key: WindowsHeldKey, duration: number): boolean {
	return (
		Number.isInteger(key.vk) &&
		key.vk > 0 &&
		key.vk < 256 &&
		![16, 17, 18, 91, 92].includes(key.vk) &&
		Number.isInteger(key.holdMs) &&
		key.holdMs > 0 &&
		key.holdMs <= 1000 &&
		Number.isInteger(duration) &&
		duration >= 0 &&
		duration <= key.holdMs
	);
}

export interface WindowsDriver {
	readonly surfaces?: WindowsSurfaces;
	listApps(): Promise<AppInfo[]>;
	listWindows(options?: WindowsListOptions): Promise<WindowsWindowInfo[]>;
	/** Kernel creation time of the process at `pid`, or undefined when that process cannot be opened. */
	processStart?(pid: number): Promise<string | undefined>;
	listDisplays?(): Promise<WindowsDisplayInfo[]>;
	desktopSession?(): Promise<{ sessionId: number; interactive: boolean }>;
	activeWindow(): Promise<WindowInfo | null>;
	activateWindow(target: string): Promise<void>;
	setWindowFrame?(pid: number, windowId: number, bounds: Rect, onPlaced?: (actual: Rect) => void): Promise<void>;
	getScreenSize(): Promise<{ width: number; height: number; scaleFactor?: number }>;
	getCursorPosition(): Promise<Point>;
	screenHit?(point: Point, cursorPid?: number): Promise<{ pid: number; windowId: number } | undefined>;
	withScreenPoint?<T>(
		window: WindowInfo,
		point: Point,
		action: () => Promise<T>,
		cursorPid?: () => number | undefined,
	): Promise<T>;
	prepareWindowCapture?(signal?: AbortSignal): Promise<(signal?: AbortSignal) => Promise<ScreenshotResult>>;
	screenshot(options?: WindowsScreenshotOptions): Promise<ScreenshotResult>;
	getAppState(pid: number, options?: AppStateOptions): Promise<WindowsAppStateRaw>;
	recognizeWindowText?(pid: number, region: Rect, bounds: Rect): Promise<WindowsTextRead>;
	move(position: Point, delivery: InputDelivery, pid?: number): Promise<void>;
	click(
		position: Point,
		button: "left" | "right" | "middle",
		clickCount: number,
		delivery: InputDelivery,
		pid?: number,
		options?: WindowsClickOptions,
	): Promise<void>;
	type(text: string, delivery: InputDelivery, pid?: number): Promise<void>;
	key(chord: WindowsChordSpec, delivery: InputDelivery, pid?: number, holdMs?: number): Promise<void>;
	heldPress?(
		pid: number,
		key: WindowsHeldKey,
		path: readonly Point[],
		button: "left" | "right" | "middle",
		duration: number,
	): Promise<number>;
	scroll(
		options: ScrollOptions,
		delivery: InputDelivery,
		pid?: number,
		reportPoint?: (point: Point) => void,
	): Promise<void>;
	zoom?(pid: number, scale: number, position?: Point): Promise<void>;
	drag(options: DragOptions, delivery: InputDelivery, pid?: number): Promise<void>;
	setValue(pid: number, elementId: number, value: string): Promise<void>;
	selectText(
		pid: number,
		elementId: number,
		options: SelectTextOptions,
	): Promise<{ readonly verified: boolean } | undefined>;
	performAction(pid: number, elementId: number, action: string): Promise<void>;
	pressAtPosition(pid: number, position: Point): Promise<boolean>;
	elementFrame(pid: number, elementId: number): Promise<Rect | undefined>;
	elementHitAt(pid: number, elementId: number, point: Point): Promise<ElementHit>;
	scrollElementIntoView(pid: number, elementId: number): Promise<Rect | undefined>;
	typeIntoFocused(pid: number, text: string): Promise<boolean>;
	readClipboard(): Promise<ClipboardReadResult>;
	writeClipboard(input: ClipboardWriteInput): Promise<ClipboardWriteResult>;
	clearClipboard?(): Promise<void>;
	openApplication(
		target: string,
		file?: string,
		background?: boolean,
		started?: (launch: WindowsLaunch) => void,
	): Promise<void>;
	invokeMenu(pid: number, path: readonly string[], options?: WindowsMenuOptions): Promise<InvokeMenuResult>;
	close(): Promise<void>;
}

export interface PowerShellWorkerOptions {
	readonly shell?: string;
	readonly timeoutMs?: number;
	readonly surfaces?: WindowsSurfaces;
	readonly urlBlocklist?: readonly string[];
}

type WorkerProcess = ChildProcessByStdio<Writable, Readable, null>;

interface PendingCall {
	readonly method: string;
	readonly resolve: (value: unknown) => void;
	readonly reject: (error: Error) => void;
	readonly timer: ReturnType<typeof setTimeout>;
}

interface WorkerResponse {
	readonly id?: number;
	readonly result?: unknown;
	readonly error?: string;
}

const DEFAULT_WORKER_TIMEOUT_MS = 30_000;
const WORKER_CLOSE_GRACE_MS = 1_500;
const RELEASE_GRACE_MS = 250;

interface ControlTicket {
	readonly path: string;
	readonly generation: string;
	readonly deadline: number;
}

function holdDuration(method: string, params: Record<string, unknown>): number {
	if (method === "heldPress") return (params["key"] as WindowsHeldKey).holdMs;
	if (method === "key") return Number(params["holdMs"] ?? 0);
	if (method === "drag") return (params["options"] as DragOptions).duration ?? 0;
	return 0;
}

// New worker operations require control unless they are explicitly read-only.
const READ_ONLY_REQUESTS = new Set([
	"listApps",
	"listWindows",
	"processStart",
	"listDisplays",
	"desktopSession",
	"activeWindow",
	"getScreenSize",
	"getCursorPosition",
	"screenHit",
	"screenshot",
	"getAppState",
	"recognizeWindowText",
	"elementFrame",
	"elementHitAt",
	"readClipboard",
]);

// C# 5 (Windows PowerShell's Add-Type). PostMessage queues messages, not global input:
// pin each sequence to one recipient and recheck ownership even for releases.
const WINDOW_MESSAGES = `  [DllImport("user32.dll")] static extern bool ScreenToClient(IntPtr window, ref POINT pt);
  [DllImport("user32.dll")] static extern bool ClientToScreen(IntPtr window, ref POINT pt);
  [DllImport("user32.dll")] static extern bool GetClientRect(IntPtr window, out RECT rect);
  [DllImport("user32.dll")] static extern IntPtr ChildWindowFromPointEx(IntPtr window, POINT pt, uint flags);
  [DllImport("user32.dll")] static extern IntPtr RealChildWindowFromPoint(IntPtr window, POINT pt);
  [DllImport("user32.dll")] static extern bool IsWindowEnabled(IntPtr window);
  [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint thread, ref GUI info);
  [DllImport("user32.dll")] static extern uint MapVirtualKey(uint code, uint type);
  [StructLayout(LayoutKind.Sequential)] struct GUI {
    public int size, flags;
    public IntPtr active, focus, capture, menuOwner, moveSize, caret;
    public RECT caretRect;
  }
  public static POINT Point(int x, int y) { return new POINT { X = x, Y = y }; }
  public POINT Center() {
    RECT r;
    if (!GetClientRect(Root, out r)) throw new InvalidOperationException("Cannot read client bounds");
    POINT center = Point(r.Right / 2, r.Bottom / 2);
    if (!ClientToScreen(Root, ref center)) throw new InvalidOperationException("ClientToScreen failed");
    return center;
  }
  static int Pack(POINT pt) {
    if (pt.X != (short)pt.X || pt.Y != (short)pt.Y) throw new ArgumentOutOfRangeException("message coordinates");
    return (pt.Y << 16) | (pt.X & 65535);
  }
  POINT Client(IntPtr window, POINT screen) {
    Check(window);
    if (!ScreenToClient(window, ref screen)) throw new InvalidOperationException("ScreenToClient failed");
    return screen;
  }
  IntPtr PointerWindow(POINT screen) {
    IntPtr window = Root;
    for (int depth = 0; depth < 64; ++depth) {
      POINT local = Client(window, screen);
      RECT r;
      if (!IsWindowEnabled(window) || !GetClientRect(window, out r) ||
          local.X < 0 || local.X >= r.Right || local.Y < 0 || local.Y >= r.Bottom)
        throw new InvalidOperationException("Point outside enabled target client area");
      IntPtr child = ChildWindowFromPointEx(window, local, 1 | 4); // skip invisible and transparent
      // Layered, off-display forms can return NULL even for a valid in-client
      // point. Ask the same parent, never the desktop, and validate the result.
      if (child == IntPtr.Zero) child = RealChildWindowFromPoint(window, local);
      if (child == window) return window;
      if (child == IntPtr.Zero) throw new InvalidOperationException("Cannot resolve child window");
      Check(child);
      if (!IsWindowVisible(child)) throw new InvalidOperationException("Hidden child window");
      window = child;
    }
    throw new InvalidOperationException("Invalid child window hierarchy");
  }
  IntPtr KeyboardWindow() {
    Check(Root);
    uint owner;
    uint thread = GetWindowThreadProcessId(Root, out owner);
    var info = new GUI { size = Marshal.SizeOf(typeof(GUI)) };
    if (thread == 0 || owner != Pid || !GetGUIThreadInfo(thread, ref info))
      throw new InvalidOperationException("Cannot resolve target keyboard focus");
    IntPtr window = info.focus == IntPtr.Zero ? Root : info.focus;
    Check(window);
    if (!IsWindowEnabled(window)) throw new InvalidOperationException("Disabled keyboard target");
    return window;
  }
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern uint GetFileAttributes(string path);
  static bool Present(string path) {
    if (GetFileAttributes(path) != UInt32.MaxValue) return true;
    int error = Marshal.GetLastWin32Error();
    if (error == 2 || error == 3) return false; // file or parent directory not found
    throw new System.ComponentModel.Win32Exception(error, "Cannot verify computer-use stop switch");
  }
  public sealed class ControlTicket {
    readonly string stop, generation;
    readonly long deadline;
    public ControlTicket(string path, string expected, long end) {
      stop = path; generation = expected; deadline = end;
    }
    public void Require(int holdMs) {
      if (Present(stop)) throw new InvalidOperationException("The user stopped computer use. Do not retry; wait for resume.");
      string path = stop + ".generation", current = "";
      if (Present(path)) {
        using (var stream = new System.IO.FileStream(path, System.IO.FileMode.Open, System.IO.FileAccess.Read,
            System.IO.FileShare.ReadWrite | System.IO.FileShare.Delete))
        using (var reader = new System.IO.StreamReader(stream)) current = reader.ReadToEnd();
      }
      if (current != generation) throw new InvalidOperationException("Control changed; observe again");
      if (DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + holdMs >= deadline)
        throw new TimeoutException("Insufficient worker time for input and release");
    }
    public void WaitHeld(int milliseconds) {
      var clock = System.Diagnostics.Stopwatch.StartNew();
      for (;;) {
        Require(0);
        int remaining = milliseconds - (int)clock.ElapsedMilliseconds;
        if (remaining <= 0) return;
        System.Threading.Thread.Sleep(Math.Min(remaining, 20));
      }
    }
  }
  public ControlTicket Control;
  public void CheckControl() { if (Control != null) Control.Require(0); }
  void WaitHeld(int milliseconds) {
    if (Control != null) Control.WaitHeld(milliseconds);
    else System.Threading.Thread.Sleep(milliseconds);
  }
  void Post(IntPtr window, uint message, int wParam, int lParam, bool release = false) {
    Check(window);
    if (!release) CheckControl();
    if (!PostMessage(window, message, new IntPtr(wParam), new IntPtr(lParam)))
      throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error(), "PostMessage failed");
  }
  public void Text(string text) {
    IntPtr window = KeyboardWindow();
    foreach (char unit in text) Post(window, 0x0102, unit, 1);
  }
  void KeyEvent(IntPtr window, int vk, bool extended, bool alt, bool up) {
    int bits = 1 | ((int)(MapVirtualKey((uint)vk, 0) & 255) << 16);
    if (extended) bits |= 1 << 24;
    if (alt) bits |= 1 << 29;
    if (up) bits |= unchecked((int)0xc0000000);
    Post(window, (alt || vk == 18 ? 0x0104u : 0x0100u) + (up ? 1u : 0u), vk, bits, up);
  }
  void Modified(IntPtr window, int[] mods, int index, bool alt, Action<bool> send) {
    if (mods == null || index == mods.Length) { send(alt); return; }
    int vk = mods[index];
    KeyEvent(window, vk, vk == 91, alt, false);
    try { Modified(window, mods, index + 1, alt || vk == 18, send); }
    finally { KeyEvent(window, vk, vk == 91, alt || vk == 18, true); }
  }
  public void Key(int vk, bool extended, int[] mods, int holdMs) {
    IntPtr window = KeyboardWindow();
    if (Control != null) Control.Require(holdMs);
    Modified(window, mods, 0, false, alt => {
      KeyEvent(window, vk, extended, alt, false);
      try { if (holdMs > 0) WaitHeld(holdMs); }
      finally { KeyEvent(window, vk, extended, alt, true); }
    });
  }
  static int MouseFlags(int[] mods) {
    if (mods == null) return 0;
    return (Array.IndexOf(mods, 16) >= 0 ? 4 : 0) | (Array.IndexOf(mods, 17) >= 0 ? 8 : 0);
  }
  public void Move(POINT point) {
    IntPtr window = PointerWindow(point);
    Post(window, 0x0200, 0, Pack(Client(window, point)));
  }
  public void Wheel(POINT point, bool horizontal, int delta, int[] mods) {
    if (delta == 0 || delta != (short)delta) throw new ArgumentOutOfRangeException("wheel delta");
    IntPtr window = PointerWindow(point);
    Modified(window, mods, 0, false, alt =>
      Post(window, horizontal ? 0x020eu : 0x020au, (delta << 16) | MouseFlags(mods), Pack(point)));
  }
  IntPtr PressTarget(POINT[] path) {
    IntPtr window = PointerWindow(path[0]);
    // A drag stays captured by its starting child, even when crossing sibling controls.
    foreach (POINT point in path) { PointerWindow(point); Pack(Client(window, point)); }
    return window;
  }
  public void Press(POINT[] path, string button, int count, int[] mods, int duration) {
    PressAt(PressTarget(path), path, button, count, mods, duration);
  }
  public double HeldPress(int vk, bool extended, int holdMs, POINT[] path, string button, int duration) {
    IntPtr keyboard = KeyboardWindow(), pointer = PressTarget(path);
    uint owner;
    uint thread = GetWindowThreadProcessId(keyboard, out owner);
    if (thread == 0 || thread != GetWindowThreadProcessId(pointer, out owner))
      throw new InvalidOperationException("Held input needs a shared target message queue");
    // Pin both recipients before posting. Do not re-resolve keyboard focus for the release.
    if (Control != null) Control.Require(holdMs);
    KeyEvent(keyboard, vk, extended, false, false);
    try {
      var clock = System.Diagnostics.Stopwatch.StartNew();
      PressAt(pointer, path, button, 1, null, duration);
      double overlap = clock.Elapsed.TotalMilliseconds;
      int remaining = holdMs - (int)clock.ElapsedMilliseconds;
      if (remaining > 0) WaitHeld(remaining);
      return overlap;
    } finally { KeyEvent(keyboard, vk, extended, false, true); }
  }
  void PressAt(IntPtr window, POINT[] path, string button, int count, int[] mods, int duration) {
    if (Control != null) Control.Require(duration);
    uint down = button == "right" ? 0x0204u : button == "middle" ? 0x0207u : 0x0201u;
    int flags = MouseFlags(mods);
    int held = flags | (button == "right" ? 2 : button == "middle" ? 16 : 1);
    Modified(window, mods, 0, false, alt => {
      for (int click = 0; click < count; ++click) {
        int last = Pack(Client(window, path[0]));
        Post(window, click == 1 ? down + 2u : down, held, last);
        try {
          for (int i = 1; i < path.Length; ++i) {
            if (duration > 0) WaitHeld(duration / (path.Length - 1));
            int next = Pack(Client(window, path[i]));
            Post(window, 0x0200, held, next);
            last = next;
          }
        } finally { Post(window, down + 1u, flags, last, true); }
      }
    });
  }`;

export const WINDOWS_WORKER_SCRIPT = [
	"$ErrorActionPreference = 'Stop'",
	"[Console]::InputEncoding = [System.Text.Encoding]::UTF8",
	"[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
	"Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes, WindowsBase, System.Windows.Forms, System.Drawing",
	"Add-Type -ReferencedAssemblies Accessibility -TypeDefinition @'",
	"using System;",
	"using System.Collections.Generic;",
	"using System.Runtime.InteropServices;",
	"using System.Text;",
	"public sealed class OpenCuaWin32 {",
	"  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);",
	"  [StructLayout(LayoutKind.Sequential)] public struct RECT { public int Left, Top, Right, Bottom; }",
	"  [StructLayout(LayoutKind.Sequential)] public struct POINT { public int X, Y; }",
	'  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc cb, IntPtr lParam);',
	'  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);',
	'  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder sb, int maxCount);',
	'  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowTextLength(IntPtr hWnd);',
	'  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);',
	'  [DllImport("kernel32")] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);',
	'  [DllImport("kernel32")] static extern bool CloseHandle(IntPtr handle);',
	'  [DllImport("kernel32")] static extern bool GetProcessTimes(IntPtr process, out long created, out long exited, out long kernel, out long user);',
	"  public static string ProcessStart(uint pid) {",
	"    IntPtr process = OpenProcess(0x1000, false, pid);",
	'    if (process == IntPtr.Zero) return "";',
	"    try {",
	"      long created, exited, kernel, user;",
	'      if (!GetProcessTimes(process, out created, out exited, out kernel, out user) || created == 0) return "";',
	"      return created.ToString(System.Globalization.CultureInfo.InvariantCulture);",
	"    } finally { CloseHandle(process); }",
	"  }",
	'  [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);',
	'  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();',
	'  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);',
	'  [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT pt);',
	'  [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);',
	'  [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool PostMessage(IntPtr hWnd, uint msg, IntPtr wParam, IntPtr lParam);',
	'  [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hWnd, IntPtr hdcBlt, uint flags);',
	'  [DllImport("user32.dll")] public static extern void mouse_event(uint flags, int dx, int dy, int data, UIntPtr extra);',
	'  [DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint flags, UIntPtr extra);',
	"  public static List<IntPtr> GetTopLevelWindows(bool includeUntitled = false) {",
	"    var list = new List<IntPtr>();",
	"    if (!EnumWindows((h, l) => { if (IsWindowVisible(h) && (includeUntitled || GetWindowTextLength(h) > 0)) list.Add(h); return true; }, IntPtr.Zero))",
	'      throw new InvalidOperationException("Cannot enumerate windows");',
	"    return list;",
	"  }",
	`  [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr window, uint flags);
  [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr window, uint command);
  public static long DirectOwnerWindowId(IntPtr window, uint pid) {
    const uint GW_OWNER = 4;
    IntPtr owner = GetWindow(window, GW_OWNER);
    uint ownerPid;
    if (owner.ToInt64() <= 0 || owner == window ||
        GetWindowThreadProcessId(owner, out ownerPid) == 0 || ownerPid != pid) return 0;
    return owner.ToInt64();
  }
  [DllImport("user32.dll")] static extern IntPtr WindowFromPoint(POINT pt);
  [DllImport("user32.dll")] static extern IntPtr GetShellWindow();
  [DllImport("user32.dll")] static extern bool IsIconic(IntPtr hwnd);
  [DllImport("user32.dll", CharSet=CharSet.Unicode)] static extern IntPtr GetProp(IntPtr hwnd, string name);
  public static bool CursorOverlay(IntPtr h) { return GetProp(h, "OpenCUA.CursorOverlay") != IntPtr.Zero; }
  public static IntPtr ScreenHit(POINT pt, uint cursorPid) {
    IntPtr hit = WindowFromPoint(pt);
    if (hit == IntPtr.Zero) return IntPtr.Zero;
    IntPtr root = GetAncestor(hit, 2);
    if (root == IntPtr.Zero || root == GetShellWindow() || !IsWindowVisible(root) || IsIconic(root) ||
        !IsWindowEnabled(root) || GetWindowTextLength(root) == 0 || Owner(root) != Owner(hit)) return IntPtr.Zero;
    var name = new StringBuilder(256);
    if (GetClassName(root, name, name.Capacity) == 0) return IntPtr.Zero;
    switch (name.ToString()) {
      case "Progman": case "WorkerW": case "Shell_TrayWnd": case "Shell_SecondaryTrayWnd":
      case "#32768": case "tooltips_class32": return IntPtr.Zero;
    }
    // WindowFromPoint skips disabled windows. An untitled or disabled cover still obscures pixels.
    bool reached = false;
    EnumWindows(delegate(IntPtr h, IntPtr unused) {
      if (h == root) { reached = true; return false; }
      if (!IsWindowVisible(h) || IsIconic(h)) return true;
      uint owner;
      if (cursorPid != 0 && GetWindowThreadProcessId(h, out owner) != 0 && owner == cursorPid && CursorOverlay(h))
        return true;
      RECT r;
      if (!GetWindowRect(h, out r)) return false;
      return pt.X < r.Left || pt.X >= r.Right || pt.Y < r.Top || pt.Y >= r.Bottom;
    }, IntPtr.Zero);
    return reached ? root : IntPtr.Zero;
  }
  public void RequireScreenHit(POINT point, int x, int y, int width, int height, string title, uint cursorPid) {
    RECT r = Bounds();
    if (r.Left != x || r.Top != y || r.Right-x != width || r.Bottom-y != height ||
        Title() != title || ScreenHit(point, cursorPid) != Root)
      throw new InvalidOperationException("Screen point changed before dispatch; observe the display again");
  }
  [DllImport("user32.dll")] static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
  [DllImport("user32.dll")] static extern IntPtr MonitorFromPoint(POINT point, uint flags);
  [DllImport("shcore.dll")] static extern int GetDpiForMonitor(IntPtr monitor, int type, out uint x, out uint y);
  public static double MonitorScale(int x, int y, int width, int height) {
    try {
      IntPtr monitor = MonitorFromPoint(Point(x + width / 2, y + height / 2), 0);
      uint dpiX, dpiY;
      if (monitor != IntPtr.Zero && GetDpiForMonitor(monitor, 0, out dpiX, out dpiY) == 0 && dpiX > 0)
        return Math.Round(dpiX / 96.0, 2);
    } catch (DllNotFoundException) { return 1.0; }
      catch (EntryPointNotFoundException) { return 1.0; }
    return 1.0;
  }
  [DllImport("user32.dll", SetLastError=true)] static extern bool SetWindowPos(
    IntPtr window, IntPtr after, int x, int y, int width, int height, uint flags);
  public RECT SetFrame(int x, int y, int width, int height) {
    if (width <= 0 || height <= 0) throw new ArgumentOutOfRangeException("window size");
    const uint SWP_NOZORDER = 4, SWP_NOACTIVATE = 16, SWP_NOOWNERZORDER = 512;
    Check(Root);
    CheckControl();
    if (!SetWindowPos(Root, IntPtr.Zero, x, y, width, height, SWP_NOZORDER | SWP_NOACTIVATE | SWP_NOOWNERZORDER))
      throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error(), "SetWindowPos failed");
    return Bounds();
  }
  public static bool UsePhysicalPixels() {
    try {
      return SetThreadDpiAwarenessContext(new IntPtr(-4)) != IntPtr.Zero ||
             SetThreadDpiAwarenessContext(new IntPtr(-3)) != IntPtr.Zero;
    } catch (EntryPointNotFoundException) { return false; }
  }
  public static uint Owner(IntPtr window) {
    uint owner;
    if (GetWindowThreadProcessId(window, out owner) == 0 || owner == 0)
      throw new InvalidOperationException("Window no longer exists");
    return owner;
  }
  public readonly IntPtr Root;
  public readonly uint Pid;
  public OpenCuaWin32(uint pid, long windowId) {
    if (windowId != 0) {
      Root = new IntPtr(windowId);
    } else {
      foreach (IntPtr candidate in GetTopLevelWindows()) {
        uint owner;
        if (GetWindowThreadProcessId(candidate, out owner) != 0 && owner == pid) {
          Root = candidate;
          break;
        }
      }
    }
    if (Root == IntPtr.Zero) throw new InvalidOperationException("No visible window for target pid");
    Pid = pid == 0 ? Owner(Root) : pid;
    Check(Root);
  }
  public void Check(IntPtr window) {
    if (!IsWindowVisible(Root) || GetAncestor(window, 2) != Root || Owner(Root) != Pid || Owner(window) != Pid)
      throw new InvalidOperationException("Window missing or outside the target pid and HWND");
  }
  public RECT Bounds() {
    Check(Root);
    RECT rect;
    if (!GetWindowRect(Root, out rect) || rect.Right <= rect.Left || rect.Bottom <= rect.Top)
      throw new InvalidOperationException("Cannot read target window bounds");
    return rect;
  }
  public string Title() {
    Check(Root);
    var title = new StringBuilder(GetWindowTextLength(Root) + 1);
    GetWindowText(Root, title, title.Capacity);
    return title.ToString();
  }`,
	WINDOW_MESSAGES,
	WINDOWS_DESKTOPS,
	WINDOWS_DISPLAY_CAPTURE,
	WINDOWS_LAUNCH,
	WINDOWS_LEGACY_EDIT,
	WINDOWS_NATIVE_MENU,
	"}",
	"'@",
	`function Screen-Point($point) {
  if ($null -eq $point.x -or $null -eq $point.y) { throw 'Missing screen coordinates' }
  return [OpenCuaWin32]::Point([int]$point.x, [int]$point.y)
}
function Move-Cursor($point) {
  $ticket.Require(0)
  if (![OpenCuaWin32]::SetCursorPos([int]$point.x, [int]$point.y)) { throw 'SetCursorPos failed' }
}
$script:elementsByWindow = @{}
$script:menusByWindow = @{}
function Test-TargetElement($target, $el) {
  if ($null -eq $el -or $el.Current.ProcessId -ne $target.Pid) { return $false }
  $target.Check($target.Root)
  $root = [System.Windows.Automation.AutomationElement]::FromHandle($target.Root)
  $walker = [System.Windows.Automation.TreeWalker]::RawViewWalker
  for ($depth = 0; $null -ne $el -and $depth -lt 256; $depth++) {
    if ([System.Windows.Automation.Automation]::Compare($root, $el)) { return $true }
    if ($el.Current.ProcessId -ne $target.Pid) { return $false }
    $el = $walker.GetParent($el)
  }
  return $false
}
function Assert-TargetElement($target, $el) {
  if (!(Test-TargetElement $target $el)) { throw 'Element missing or outside the target window' }
  $target.CheckControl()
}
function Test-ProtectedEdit($target, $el) {
  if ($el.Current.IsPassword) { return $true }
  $handle = $el.Current.NativeWindowHandle
  if ($handle -and [OpenCuaWin32]::IsLegacyEdit($el.Current.ClassName)) {
    return $target.IsPasswordEdit($handle)
  }
  return $false
}
function Window-Key($target) { return "$($target.Pid):$($target.Root.ToInt64())" }
function Get-ObservedElement($target, $elementId) {
  $map = $script:elementsByWindow[(Window-Key $target)]
  if ($null -eq $map -or $null -eq $elementId) { throw 'No observation for target window' }
  $el = $map[[int]$elementId]
  Assert-TargetElement $target $el
  return $el
}
function Get-Slider($el) {
  $range = $null
  if ($el.Current.ControlType -ne [System.Windows.Automation.ControlType]::Slider -or
      $el.Current.IsPassword -or
      !$el.TryGetCurrentPattern([System.Windows.Automation.RangeValuePattern]::Pattern, [ref]$range)) { return }
  $info = $range.Current
  $value = $info.Value
  if ([double]::IsNaN($value) -or [double]::IsInfinity($value)) { return }
  $slider = @{ Pattern = $range; Value = $value; Steps = @{} }
  $step = $info.SmallChange
  $min = $info.Minimum; $max = $info.Maximum
  if ($el.Current.IsEnabled -and !$el.Current.IsOffscreen -and !$info.IsReadOnly -and
      $step -gt 0 -and ![double]::IsInfinity($step) -and ![double]::IsNaN($step) -and
      ![double]::IsInfinity($min) -and ![double]::IsInfinity($max) -and
      $min -le $value -and $value -le $max) {
    $up = [Math]::Min($max, $value + $step)
    $down = [Math]::Max($min, $value - $step)
    if ($up -gt $value) { $slider.Steps.AXIncrement = $up }
    if ($down -lt $value) { $slider.Steps.AXDecrement = $down }
  }
  return $slider
}`,
	"function Map-Role($ct) {",
	"  $name = $ct.ProgrammaticName -replace '^ControlType\\.', ''",
	"  switch ($name) {",
	"    'Button' { return 'button' }",
	"    'Edit' { return 'text field' }",
	"    'Document' { return 'text area' }",
	"    'CheckBox' { return 'checkbox' }",
	"    'RadioButton' { return 'radio button' }",
	"    'ComboBox' { return 'combo box' }",
	"    'Hyperlink' { return 'link' }",
	"    'Text' { return 'static text' }",
	"    'MenuItem' { return 'menu item' }",
	"    'MenuBar' { return 'menu bar' }",
	"    'ListItem' { return 'row' }",
	"    'List' { return 'list' }",
	"    'TabItem' { return 'tab' }",
	"    'Window' { return 'window' }",
	"    default { return $name.ToLowerInvariant() }",
	"  }",
	"}",
	WINDOWS_OCR,
	`function Get-DesktopSession {
  $worker = [System.Diagnostics.Process]::GetCurrentProcess()
  try { $sessionId = $worker.SessionId } finally { $worker.Dispose() }
  return @{ sessionId = $sessionId; interactive = ($sessionId -gt 0 -and [Environment]::UserInteractive) }
}`,
	`function Capture-Bitmap($target, $region, $format, $ocrBounds = $null, $displayStack = $null) {
  if ($null -ne $target) {
    $r = $target.Bounds()
    $w = $r.Right - $r.Left; $height = $r.Bottom - $r.Top
    if ($ocrBounds -and ($r.Left -ne $ocrBounds.x -or $r.Top -ne $ocrBounds.y -or
        $w -ne $ocrBounds.width -or $height -ne $ocrBounds.height)) { throw 'OCR window moved' }
  } elseif (-not (Get-DesktopSession).interactive) {
    throw 'Screen capture is unavailable in a noninteractive Windows session'
  } elseif ($null -ne $region) {
    $w = [int]$region.width; $height = [int]$region.height
  } else { throw 'A target window or explicit display region is required' }
  $bmp = [System.Drawing.Bitmap]::new($w, $height)
  try {
    $g = [System.Drawing.Graphics]::FromImage($bmp)
    try {
      if ($null -ne $target) {
        $hdc = $g.GetHdc()
        try {
          $target.Check($target.Root)
          if (![OpenCuaWin32]::PrintWindow($target.Root, $hdc, 2)) { throw 'PrintWindow failed' }
          $target.Check($target.Root)
        } finally { $g.ReleaseHdc($hdc) }
      } else {
        $watch = $null
        try {
          if ($null -ne $displayStack) {
            # Initialize the STA's message pump before watching for desktop changes.
            [System.Windows.Forms.Application]::DoEvents()
            $watch = [OpenCuaWin32+CaptureWatch]::new()
            $watch.Check($region.x,$region.y,$w,$height,[long[]]$displayStack)
          }
          $g.CopyFromScreen([int]$region.x, [int]$region.y, 0, 0, $bmp.Size)
          if ($watch) {
            [System.Windows.Forms.Application]::DoEvents()
            $watch.Check($region.x,$region.y,$w,$height,[long[]]$displayStack)
          }
        } finally { if ($watch) { $watch.Dispose() } }
      }
    } finally { $g.Dispose() }
    if ($ocrBounds) {
      try { $text = Read-WindowText $bmp $r $region }
      catch [System.UnauthorizedAccessException] { throw }
      catch { $text = @{ unavailable = 'recognition-failed' } }
      $now = $target.Bounds()
      if (!$r.Equals($now)) { throw 'OCR window moved during recognition' }
      return $text
    }
    $ms = [System.IO.MemoryStream]::new()
    try {
      $imgFmt = if ($format -eq 'jpeg') { [System.Drawing.Imaging.ImageFormat]::Jpeg } else { [System.Drawing.Imaging.ImageFormat]::Png }
      $bmp.Save($ms, $imgFmt)
      return @{ dataBase64 = [Convert]::ToBase64String($ms.ToArray()); mimeType = $(if ($format -eq 'jpeg') { 'image/jpeg' } else { 'image/png' }); width = $bmp.Width; height = $bmp.Height }
    } finally { $ms.Dispose() }
  } finally { $bmp.Dispose() }
}`,
	"while (($line = [Console]::In.ReadLine()) -ne $null) {",
	"  if ([string]::IsNullOrWhiteSpace($line)) { continue }",
	"  $req = $line | ConvertFrom-Json",
	"  $id = $req.id",
	"  try {",
	"    $m = $req.method; $p = $req.params; $out = $null",
	`    $target = $null; $ticket = $null
    if (![OpenCuaWin32]::UsePhysicalPixels() -and $m -notin 'getScreenSize','listDisplays','desktopSession','processStart') {
      throw 'Cannot enable per-monitor DPI awareness'
    }
    if ($m -ne 'processStart' -and ($null -ne $p.pid -or $null -ne $p.windowId)) {
      if ($null -ne $p.windowId -and $p.windowId -le 0) { throw 'Invalid windowId' }
      if ($null -eq $p.pid -and $m -ne 'screenshot') { throw 'Missing target pid' }
      $target = [OpenCuaWin32]::new([uint32]$p.pid, [long]$p.windowId)
    } elseif ($p.delivery -eq 'background') { throw 'Missing background target pid' }`,
	`    if ($req.control) {
      $ticket = [OpenCuaWin32+ControlTicket]::new($req.control.path, $req.control.generation, $req.control.deadline)
      $ticket.Require(0)
      if ($target) { $target.Control = $ticket }
    }`,
	"    switch ($m) {",
	"      'desktopSession' { $out = Get-DesktopSession }",
	`      'screenHit' {
        $root = [OpenCuaWin32]::ScreenHit((Screen-Point $p.position), [uint32]$p.cursorPid)
        if ($root -ne [IntPtr]::Zero) {
          $ownerId = [uint32]0
          [void][OpenCuaWin32]::GetWindowThreadProcessId($root, [ref]$ownerId)
          $out = @{ pid=$ownerId; windowId=$root.ToInt64() }
        }
      }`,
	"      'listApps' {",
	"        $fg = [OpenCuaWin32]::GetForegroundWindow()",
	"        $fgPid = [uint32]0; if ($fg -ne [IntPtr]::Zero) { [void][OpenCuaWin32]::GetWindowThreadProcessId($fg, [ref]$fgPid) }",
	"        $seen = @{}; $apps = @()",
	"        foreach ($proc in (Get-Process | Where-Object { $_.MainWindowHandle -ne 0 })) {",
	"          if ($seen.ContainsKey($proc.Id)) { continue }; $seen[$proc.Id] = $true",
	"          $path = $null; try { $path = $proc.MainModule.FileName } catch {}",
	"          $apps += @{ name = $proc.ProcessName; bundleId = $proc.ProcessName; pid = $proc.Id; isRunning = $true; isFrontmost = ($proc.Id -eq [int]$fgPid); path = $path }",
	"        }",
	"        $out = $apps",
	"      }",
	"      'processStart' {",
	"        $out = [OpenCuaWin32]::ProcessStart([uint32]$p.pid)",
	"      }",
	"      'listWindows' {",
	"        $wins = @()",
	"        $desktops = if ($p.includeSpaces) { [OpenCuaWin32+Desktops]::new() } else { $null }",
	"        try {",
	"        foreach ($h in [OpenCuaWin32]::GetTopLevelWindows([bool]$p.includeUntitled)) {",
	"          $len = [OpenCuaWin32]::GetWindowTextLength($h)",
	"          $sb = New-Object System.Text.StringBuilder($len + 1)",
	"          [void][OpenCuaWin32]::GetWindowText($h, $sb, $sb.Capacity)",
	"          $wpid = [uint32]0; [void][OpenCuaWin32]::GetWindowThreadProcessId($h, [ref]$wpid)",
	"          $r = New-Object OpenCuaWin32+RECT",
	"          if (![OpenCuaWin32]::GetWindowRect($h, [ref]$r) -or !$wpid) {",
	"            if ($p.includeUntitled) { throw 'Window geometry or ownership unavailable' }",
	"            continue",
	"          }",
	"          $pname = ''; try { $pname = (Get-Process -Id $wpid).ProcessName } catch {}",
	"          $window = @{ id = $h.ToInt64(); title = $sb.ToString(); bundleId = $pname; processId = [int]$wpid; bounds = @{ x = $r.Left; y = $r.Top; width = [Math]::Max(0, $r.Right - $r.Left); height = [Math]::Max(0, $r.Bottom - $r.Top) } }",
	"          if ($desktops) { $desktops.Describe($h, $wpid, $window) }",
	"          if ($p.includeUntitled -and [OpenCuaWin32]::CursorOverlay($h)) { $window.cursorOverlay = $true }",
	"          if ($p.includeOwners) {",
	"            $ownerWindowId = [OpenCuaWin32]::DirectOwnerWindowId($h, $wpid)",
	"            if ($ownerWindowId -gt 0) { $window.ownerWindowId = $ownerWindowId }",
	"          }",
	"          $wins += $window",
	"        }",
	"        } finally { if ($desktops) { $desktops.Dispose() } }",
	"        $out = $wins",
	"      }",
	"      'activeWindow' {",
	"        $h = [OpenCuaWin32]::GetForegroundWindow()",
	"        if ($h -eq [IntPtr]::Zero) { $out = $null } else {",
	"          $len = [OpenCuaWin32]::GetWindowTextLength($h)",
	"          $sb = New-Object System.Text.StringBuilder($len + 1)",
	"          [void][OpenCuaWin32]::GetWindowText($h, $sb, $sb.Capacity)",
	"          $wpid = [uint32]0; [void][OpenCuaWin32]::GetWindowThreadProcessId($h, [ref]$wpid)",
	"          $r = New-Object OpenCuaWin32+RECT; [void][OpenCuaWin32]::GetWindowRect($h, [ref]$r)",
	"          $pname = ''; try { $pname = (Get-Process -Id $wpid).ProcessName } catch {}",
	"          $out = @{ id = $h.ToInt64(); title = $sb.ToString(); bundleId = $pname; processId = [int]$wpid; bounds = @{ x = $r.Left; y = $r.Top; width = [Math]::Max(0, $r.Right - $r.Left); height = [Math]::Max(0, $r.Bottom - $r.Top) } }",
	"        }",
	"      }",
	"      'activateWindow' {",
	"        $t = [string]$p.target",
	'        $proc = Get-Process | Where-Object { $_.MainWindowHandle -ne 0 -and ($_.ProcessName -ieq $t -or $_.MainWindowTitle -like "*$t*") } | Select-Object -First 1',
	'        if ($null -eq $proc) { throw "Window not found: $t" }',
	"        if (![OpenCuaWin32]::SetForegroundWindow($proc.MainWindowHandle)) { throw 'Window activation failed' }",
	"        $out = @{ ok = $true }",
	"      }",
	"      'setWindowFrame' {",
	"        $b = $p.bounds",
	"        $r = $target.SetFrame([int]$b.x, [int]$b.y, [int]$b.width, [int]$b.height)",
	"        $actual = @{ x=$r.Left; y=$r.Top; width=($r.Right-$r.Left); height=($r.Bottom-$r.Top) }",
	"        $ok = $actual.x -eq [int]$b.x -and $actual.y -eq [int]$b.y -and $actual.width -eq [int]$b.width -and $actual.height -eq [int]$b.height",
	"        $out = @{ bounds=$actual; accepted=$ok }",
	"      }",
	"      'getScreenSize' {",
	"        $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds",
	"        $scale = [OpenCuaWin32]::MonitorScale($b.X, $b.Y, $b.Width, $b.Height)",
	"        $out = @{ width = $b.Width; height = $b.Height; scaleFactor = $scale }",
	"      }",
	"      'listDisplays' {",
	"        $displays = @(); $idx = 1",
	"        foreach ($scr in [System.Windows.Forms.Screen]::AllScreens) {",
	"          $b = $scr.Bounds",
	"          $scale = [OpenCuaWin32]::MonitorScale($b.X, $b.Y, $b.Width, $b.Height)",
	"          $a = $scr.WorkingArea",
	"          $work = @{ x = $a.X; y = $a.Y; width = $a.Width; height = $a.Height }",
	"          $displays += @{ id = $idx; isMain = [bool]$scr.Primary; x = $b.X; y = $b.Y; width = $b.Width; height = $b.Height; scaleFactor = $scale; workArea = $work }",
	"          $idx++",
	"        }",
	"        $out = @($displays)",
	"      }",
	"      'getCursorPosition' {",
	"        $pt = New-Object OpenCuaWin32+POINT; [void][OpenCuaWin32]::GetCursorPos([ref]$pt)",
	"        $out = @{ x = $pt.X; y = $pt.Y }",
	"      }",
	`      'recognizeWindowText' {
        if (!$target -or !$p.windowId -or !$p.bounds -or !$p.region) { throw 'Window OCR requires a bound HWND' }
        $out = Capture-Bitmap $target $p.region 'png' $p.bounds
      }`,
	"      'screenshot' {",
	"        if ($target -and $null -ne $p.displayStack) { throw 'Display capture cannot target an app' }",
	"        $out = Capture-Bitmap $target $p.region $p.format $null $p.displayStack",
	"      }",
	"      'getAppState' {",
	"        $targetPid = [int]$p.pid",
	"        $proc = Get-Process -Id $targetPid",
	"        $h = $target.Root",
	"        $root = if (!$p.appOnly -and $p.includeAccessibilityTree -ne $false) { [System.Windows.Automation.AutomationElement]::FromHandle($h) } else { $null }",
	"        $els = @(); $map = @{}; $truncated = $false; $cap = if ($p.maxElements) { [int]$p.maxElements } else { 400 }",
	"        if ($root -ne $null -and $p.includeAccessibilityTree -ne $false) {",
	"          Assert-TargetElement $target $root",
	"          if ($null -ne $p.subtreeOf) { $root = Get-ObservedElement $target $p.subtreeOf }",
	"          $queue = New-Object System.Collections.Queue",
	"          $queue.Enqueue(@{ element = $root; parent = $null })",
	"          $nextId = 0",
	"          while ($queue.Count -gt 0 -and $nextId -lt $cap) {",
	"            $node = $queue.Dequeue(); $el = $node.element",
	"            if ($el.Current.ProcessId -ne $target.Pid) { continue }",
	"            $curId = $nextId; $nextId++; $map[$curId] = $el",
	"            $rect = $el.Current.BoundingRectangle",
	"            $x = if ([double]::IsInfinity($rect.X) -or [double]::IsNaN($rect.X)) { 0 } else { [int]$rect.X }",
	"            $y = if ([double]::IsInfinity($rect.Y) -or [double]::IsNaN($rect.Y)) { 0 } else { [int]$rect.Y }",
	"            $w = if ([double]::IsInfinity($rect.Width) -or [double]::IsNaN($rect.Width)) { 0 } else { [int]$rect.Width }",
	"            $hgt = if ([double]::IsInfinity($rect.Height) -or [double]::IsNaN($rect.Height)) { 0 } else { [int]$rect.Height }",
	`            $secure = Test-ProtectedEdit $target $el
            $role = Map-Role $el.Current.ControlType
            $val = $null; $label = $null; $writable = $false
            if (!$secure) {
              $vp = $null
              $hasValue = $el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp)
              if (!$hasValue -and $role -eq 'pane' -and [OpenCuaWin32]::IsLegacyEdit($el.Current.ClassName)) {
                Assert-TargetElement $target $el
                $edit = $target.ReadEdit($el.Current.NativeWindowHandle)
                $secure = $edit.Protected
                $writable = $edit.Writable
                $role = 'text field'; $label = $edit.Label; $val = $edit.Value
              } else {
                if (![string]::IsNullOrEmpty($el.Current.Name)) { $label = $el.Current.Name }
                if ($hasValue) {
                  $writable = $el.Current.IsEnabled -and !$vp.Current.IsReadOnly
                  try { $val = $vp.Current.Value } catch [System.InvalidOperationException] { $val = $null }
                }
              }
            }`,
	"            $acts = @(); $hasScroll = $false",
	`            if (!$secure -and $role -eq 'slider') {
              $slider = Get-Slider $el
              if ($slider) {
                $val = $slider.Value.ToString('R', [Globalization.CultureInfo]::InvariantCulture)
                $acts += @($slider.Steps.Keys | Sort-Object)
              }
            }`,
	`            if (!$secure -and $role -eq 'pane' -and $el.Current.NativeWindowHandle -and
                [OpenCuaWin32]::IsLegacyButton($el.Current.ClassName) -and
                $target.PushButton($el.Current.NativeWindowHandle, $false)) {
              $role = 'button'; $acts += 'AXPress'
            }`,
	"            foreach ($pat in $el.GetSupportedPatterns()) {",
	"              if ($pat.Id -eq [System.Windows.Automation.InvokePattern]::Pattern.Id -or $pat.Id -eq [System.Windows.Automation.TogglePattern]::Pattern.Id -or $pat.Id -eq [System.Windows.Automation.SelectionItemPattern]::Pattern.Id) { $acts += 'AXPress' }",
	"              if ($pat.Id -eq [System.Windows.Automation.ScrollItemPattern]::Pattern.Id) { $acts += 'AXScrollToVisible' }",
	"              if ($pat.Id -eq [System.Windows.Automation.ScrollPattern]::Pattern.Id) { $hasScroll = $true }",
	"            }",
	"            $row = @{ id = $curId; role = $role; label = $label; value = $val; frame = @{ x = $x; y = $y; width = $w; height = $hgt }; actions = @($acts | Select-Object -Unique); children = @() }",
	"            $els += $row",
	"            if ($null -ne $node.parent) { $node.parent.children += $curId }",
	"            if ($secure) { $row.secure = $true; continue }",
	"            $row.writable = $writable",
	`            if ($el.Current.IsOffscreen) { $row.offscreen = $true }
            $scroll = $null
            if ($hasScroll -and $el.Current.IsEnabled -and $el.TryGetCurrentPattern([System.Windows.Automation.ScrollPattern]::Pattern, [ref]$scroll)) {
              $info = $scroll.Current
              if ($info.VerticallyScrollable) {
                $row.actions += @('AXScrollUpByPage','AXScrollDownByPage')
                $row.verticalPercent = $info.VerticalScrollPercent
              }
              if ($info.HorizontallyScrollable) {
                $row.actions += @('AXScrollLeftByPage','AXScrollRightByPage')
                $row.horizontalPercent = $info.HorizontalScrollPercent
              }
            }
            if ($hasValue -or $role -eq 'text field' -or $hasScroll -or $acts -contains 'AXScrollToVisible') {
              $row.runtimeId = $el.GetRuntimeId() -join '.'
              if (!$row.runtimeId) { $row.writable = $false }
            }`,
	"            $walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker",
	"            $child = $walker.GetFirstChild($el)",
	"            while ($child -ne $null -and ($nextId + $queue.Count) -lt $cap) { $queue.Enqueue(@{ element = $child; parent = $row }); $child = $walker.GetNextSibling($child) }",
	"            if ($null -ne $child) { $truncated = $true }",
	"          }",
	"        }",
	"        $r = $target.Bounds(); $wb = @{ x = $r.Left; y = $r.Top; width = $r.Right - $r.Left; height = $r.Bottom - $r.Top }",
	`        $key = Window-Key $target
        if (!$p.probe) { $script:menusByWindow.Remove($key) }
        if ($p.appOnly -or ($p.includeMenuBar -and $null -eq $p.subtreeOf -and $p.includeAccessibilityTree -ne $false)) {
          $menu = $target.ReadMenu($cap)
          if ($p.appOnly -and !$menu.Count) { throw 'No native application menu for this HWND' }
          if ($p.appOnly -and !$p.probe) { $script:menusByWindow[$key] = $menu }
          if ($menu.Count -and ($p.appOnly -or !($els | Where-Object role -eq 'menu bar'))) {
            $base = $els.Count
            foreach ($item in $menu) {
              if ($els.Count -ge $cap) { $truncated = $true; break }
              $children = @($item.children | ForEach-Object { if ($_ + $base -lt $cap) { $_ + $base } })
              $els += @{ id=($base + $item.id); role=$item.role; label=$item.label; value=$null; frame=$item.frame; children=$children; actions=$item.actions }
            }
          }
        }
        $shot = if (!$p.appOnly -and $p.includeScreenshot -ne $false) { Capture-Bitmap $target $null 'png' } else { $null }
        $title = if (!$p.appOnly) { $target.Title() } else { $null }
        $out = @{ appName = $proc.ProcessName; bundleId = $proc.ProcessName; pid = $targetPid; windowId = $h.ToInt64(); windowTitle = $title; windowBounds = $wb; elements = $els; screenshot = $shot }`,
	"        if ($truncated) { $out.elementsTruncated = $true }",
	"        if (!$p.probe) { $script:elementsByWindow[(Window-Key $target)] = $map }",
	"      }",
	`      'heldPress' {
        if ($p.delivery -ne 'background' -or !$p.windowId) { throw 'Held input requires a bound window' }
        $path = foreach ($pt in $p.path) { Screen-Point $pt }
        $out = $target.HeldPress([int]$p.key.vk, [bool]$p.key.extended, [int]$p.key.holdMs,
          [OpenCuaWin32+POINT[]]@($path), [string]$p.button, [int]$p.duration)
      }
      { $_ -in 'move','click','type','key','scroll','drag' } {
        $globalInput = ($p.delivery -eq 'attended' -and $null -eq $target)
        if (!$globalInput -and $null -eq $target) { throw 'Window target required' }
        if ($p.ocrWindow) {
          if ($m -ne 'click' -or $p.delivery -ne 'background' -or !$p.windowId) { throw 'OCR click requires a bound window' }
          $r = $target.Bounds(); $b = $p.ocrWindow.bounds
          if ($r.Left -ne $b.x -or $r.Top -ne $b.y -or $r.Right - $r.Left -ne $b.width -or
              $r.Bottom - $r.Top -ne $b.height -or $target.Title() -cne $p.ocrWindow.title) {
            throw 'OCR window changed before dispatch'
          }
        }
        if ($p.screenFrame) {
          if ($p.delivery -ne 'background' -or !$p.windowId) { throw 'Screen action requires a bound window' }
          $point = if ($m -eq 'scroll') { Screen-Point $p.options.position } else { Screen-Point $p.position }
          $b = $p.screenFrame
          $target.RequireScreenHit($point, [int]$b.x, [int]$b.y, [int]$b.width, [int]$b.height, [string]$p.screenTitle, [uint32]$p.cursorPid)
        }
        $mods = [int[]]$p.modifiers
        if ($m -eq 'key') { $mods = [int[]]$p.chord.modifiers }
        $pressed = 0
        try {
          if ($globalInput) {
            foreach ($vk in $mods) {
              $ticket.Require([int]$p.holdMs)
              [OpenCuaWin32]::keybd_event($vk, 0, 0, [UIntPtr]::Zero)
              $pressed++
            }
          }
          switch ($m) {
            'move' {
              if ($globalInput) { Move-Cursor $p.position }
              else { $target.Move((Screen-Point $p.position)) }
            }
            { $_ -in 'click','drag' } {
              if ($m -eq 'click') {
                $path = @((Screen-Point $p.position)); $button = $p.button; $count = [int]$p.clickCount
              } else {
                $path = @((Screen-Point $p.options.from))
                foreach ($pt in $p.options.waypoints) { $path += Screen-Point $pt }
                $path += Screen-Point $p.options.to
                $button = $p.options.button; $count = 1
              }
              if ($count -lt 1) { throw 'Invalid click count' }
              if ($globalInput) {
                $down = if ($button -eq 'right') { 8 } elseif ($button -eq 'middle') { 32 } else { 2 }
                Move-Cursor $path[0]
                for ($i = 0; $i -lt $count; $i++) {
                  $ticket.Require(0)
                  [OpenCuaWin32]::mouse_event($down, 0, 0, 0, [UIntPtr]::Zero)
                  try { for ($j = 1; $j -lt $path.Count; $j++) { Move-Cursor $path[$j] } }
                  finally { [OpenCuaWin32]::mouse_event(2 * $down, 0, 0, 0, [UIntPtr]::Zero) }
                }
              } else { $target.Press([OpenCuaWin32+POINT[]]$path, [string]$button, $count, $mods, [int]$p.options.duration) }
            }
            'type' {
              if ($globalInput) { $ticket.Require(0); [System.Windows.Forms.SendKeys]::SendWait([string]$p.sendKeys) }
              else { $target.Text([string]$p.text) }
            }
            'key' {
              $vk = [byte]$p.chord.key.vk; $extended = [bool]$p.chord.key.extended
              if ($globalInput) {
                $ticket.Require([int]$p.holdMs)
                [OpenCuaWin32]::keybd_event($vk, 0, [int]$extended, [UIntPtr]::Zero)
                try { if ($p.holdMs -gt 0) { $ticket.WaitHeld([int]$p.holdMs) } }
                finally { [OpenCuaWin32]::keybd_event($vk, 0, (2 + [int]$extended), [UIntPtr]::Zero) }
              } else { $target.Key($vk, $extended, $mods, [int]$p.holdMs) }
            }
            'scroll' {
              $delta = 120 * [int]$p.options.amount
              $horizontal = $p.options.direction -in 'left','right'
              if ($p.options.direction -in 'down','left') { $delta = -$delta }
              if ($globalInput) {
                if ($p.options.position) { Move-Cursor $p.options.position }
                $flag = if ($horizontal) { 0x1000 } else { 0x0800 }
                $ticket.Require(0)
                [OpenCuaWin32]::mouse_event($flag, 0, 0, $delta, [UIntPtr]::Zero)
              } else {
                $pt = if ($p.options.position) { Screen-Point $p.options.position } else { $target.Center() }
                $target.Wheel($pt, $horizontal, $delta, $mods)
                $out = @{ ok = $true; x = $pt.X; y = $pt.Y }
              }
            }
          }
        } finally {
          while ($pressed -gt 0) {
            $pressed--
            [OpenCuaWin32]::keybd_event($mods[$pressed], 0, 2, [UIntPtr]::Zero)
          }
        }
        if ($null -eq $out) { $out = @{ ok = $true } }
      }`,
	"      'setValue' {",
	"        $el = Get-ObservedElement $target $p.elementId",
	`        $vp = $null
        $retained = $true
        if (!$el.Current.IsEnabled -or (Test-ProtectedEdit $target $el)) { throw 'Protected or disabled field' }
        if ($el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp)) {
          if ($vp.Current.IsReadOnly) { throw 'Read-only field' }
          Assert-TargetElement $target $el
          $vp.SetValue([string]$p.value)
        } elseif (!$el.Current.IsPassword -and (Map-Role $el.Current.ControlType) -eq 'pane' -and
            [OpenCuaWin32]::IsLegacyEdit($el.Current.ClassName)) {
          Assert-TargetElement $target $el
          $retained = $target.WriteEdit($el.Current.NativeWindowHandle, [string]$p.value)
        } else { throw 'Element does not support ValuePattern' }`,
	"        $out = @{ ok = $retained; dispatched = $true }",
	"      }",
	"      'performAction' {",
	"        $el = Get-ObservedElement $target $p.elementId",
	"        $ip = $null; $tp = $null; $sp = $null; $sip = $null",
	"        if ($p.action -eq 'AXScrollToVisible' -and $el.TryGetCurrentPattern([System.Windows.Automation.ScrollItemPattern]::Pattern, [ref]$sip)) { Assert-TargetElement $target $el; $sip.ScrollIntoView() }",
	`        elseif ($p.action -in 'AXIncrement','AXDecrement') {
          $slider = Get-Slider $el
          if (!$slider -or !$slider.Steps.ContainsKey($p.action)) { throw 'Slider step is no longer available' }
          Assert-TargetElement $target $el
          $slider.Pattern.SetValue($slider.Steps[$p.action])
        }`,
	`        elseif ($p.action -in 'AXScrollUpByPage','AXScrollDownByPage','AXScrollLeftByPage','AXScrollRightByPage') {
          $scroll = $null
          if (!$el.Current.IsEnabled -or $el.Current.IsOffscreen -or
              !$el.TryGetCurrentPattern([System.Windows.Automation.ScrollPattern]::Pattern, [ref]$scroll)) {
            throw 'No visible, enabled UIA scroll area'
          }
          $vertical = $p.action -in 'AXScrollUpByPage','AXScrollDownByPage'
          $amount = if ($p.action -in 'AXScrollUpByPage','AXScrollLeftByPage') {
            [System.Windows.Automation.ScrollAmount]::LargeDecrement
          } else { [System.Windows.Automation.ScrollAmount]::LargeIncrement }
          $none = [System.Windows.Automation.ScrollAmount]::NoAmount
          Assert-TargetElement $target $el
          if ($vertical) { $scroll.Scroll($none, $amount) } else { $scroll.Scroll($amount, $none) }
        }`,
	'        elseif ($p.action -ne "AXPress") { throw "Unsupported action $($p.action)" }',
	"        elseif ($el.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$ip)) { Assert-TargetElement $target $el; $ip.Invoke() }",
	"        elseif ($el.TryGetCurrentPattern([System.Windows.Automation.TogglePattern]::Pattern, [ref]$tp)) { Assert-TargetElement $target $el; $tp.Toggle() }",
	"        elseif ($el.TryGetCurrentPattern([System.Windows.Automation.SelectionItemPattern]::Pattern, [ref]$sp)) { Assert-TargetElement $target $el; $sp.Select() }",
	`        elseif (!$el.Current.IsPassword -and (Map-Role $el.Current.ControlType) -eq 'pane' -and
            [OpenCuaWin32]::IsLegacyButton($el.Current.ClassName)) {
          Assert-TargetElement $target $el
          if (!$target.PushButton($el.Current.NativeWindowHandle, $true)) { throw 'No enabled push button' }
        }`,
	'        else { throw "Element does not support action $($p.action)" }',
	"        $out = @{ ok = $true }",
	"      }",
	"      'pressAtPosition' {",
	"        $el = [System.Windows.Automation.AutomationElement]::FromPoint([System.Windows.Point]::new($p.position.x, $p.position.y))",
	"        $ip = $null",
	"        if ((Test-TargetElement $target $el) -and $el.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$ip)) { Assert-TargetElement $target $el; $ip.Invoke(); $out = $true } else { $out = $false }",
	"      }",
	"      'elementFrame' {",
	"        $el = Get-ObservedElement $target $p.elementId",
	"        $r = $el.Current.BoundingRectangle; $out = @{ x = [int]$r.X; y = [int]$r.Y; width = [int]$r.Width; height = [int]$r.Height }",
	"      }",
	"      'elementHitAt' {",
	`        $el = Get-ObservedElement $target $p.elementId
        $at = [System.Windows.Automation.AutomationElement]::FromPoint([System.Windows.Point]::new($p.point.x, $p.point.y))
        if ($null -eq $at) { $out = @{ hit = 'unknown' } }
        elseif (!(Test-TargetElement $target $at)) { $out = @{ hit = 'covered'; role = 'window' } }
        elseif ([System.Windows.Automation.Automation]::Compare($at, $el)) { $out = @{ hit = 'target' } }
        else {
          $out = @{ hit = 'covered'; role = (Map-Role $at.Current.ControlType) }
          if (!(Test-ProtectedEdit $target $at)) { $out.label = $at.Current.Name }
        }`,
	"      }",
	"      'selectText' {",
	`        $el = Get-ObservedElement $target $p.elementId
        $tp = $null
        $text = [string]$p.options.text
        $prefix = [string]$p.options.prefix
        $suffix = [string]$p.options.suffix
        if ((Test-ProtectedEdit $target $el) -or !$el.Current.IsEnabled) { break }
        if ([OpenCuaWin32]::IsLegacyEdit($el.Current.ClassName) -and $el.Current.NativeWindowHandle) {
          Assert-TargetElement $target $el
          $ok = $target.SelectEdit($el.Current.NativeWindowHandle, $text, $prefix, $suffix, $p.options.selection)
          $out = @{ verified = $ok }
        } elseif ($el.TryGetCurrentPattern([System.Windows.Automation.TextPattern]::Pattern, [ref]$tp) -and
            $tp.SupportedTextSelection -ne [System.Windows.Automation.SupportedTextSelection]::None) {
          $start = [System.Windows.Automation.Text.TextPatternRangeEndpoint]::Start
          $end = [System.Windows.Automation.Text.TextPatternRangeEndpoint]::End
          $range = $tp.DocumentRange
          $out = @{ verified = $false }
          if ($text.Length) {
            $needle = $prefix + $text + $suffix
            $range = $range.FindText($needle, $false, $false)
            if ($null -eq $range -or !$needle.Equals($range.GetText(-1))) { break }
            # UIA character units are not UTF-16 offsets. Trim by matched endpoints instead.
            if ($prefix.Length) {
              $left = $range.FindText($prefix, $false, $false)
              if ($null -eq $left) { break }
              $range.MoveEndpointByRange($start, $left, $end)
            }
            if ($suffix.Length) {
              $right = $range.FindText($suffix, $true, $false)
              if ($null -eq $right) { break }
              $range.MoveEndpointByRange($end, $right, $start)
            }
            if (!$text.Equals($range.GetText(-1))) { break }
          }
          switch ($p.options.selection) {
            'before' { $range.MoveEndpointByRange($end, $range, $start) }
            'after' { $range.MoveEndpointByRange($start, $range, $end) }
            'text' {}
            default { throw 'Invalid text selection' }
          }
          Assert-TargetElement $target $el
          if ((Test-ProtectedEdit $target $el) -or !$el.Current.IsEnabled) { throw 'Element became protected or disabled' }
          $target.CheckControl()
          $range.Select()
          $selection = $tp.GetSelection()
          if ($selection.Length -ne 1 -or !$range.Compare($selection[0])) { throw 'Selection not retained' }
          $out.verified = $true
        }`,
	"      }",
	"      'scrollElementIntoView' {",
	"        $el = Get-ObservedElement $target $p.elementId",
	"        $sip = $null",
	"        if ($el.TryGetCurrentPattern([System.Windows.Automation.ScrollItemPattern]::Pattern, [ref]$sip)) { Assert-TargetElement $target $el; $sip.ScrollIntoView(); $r = $el.Current.BoundingRectangle; $out = @{ x = [int]$r.X; y = [int]$r.Y; width = [int]$r.Width; height = [int]$r.Height } } else { $out = $null }",
	"      }",
	"      'typeIntoFocused' {",
	"        $el = [System.Windows.Automation.AutomationElement]::FocusedElement",
	"        $vp = $null",
	`        $out = $false
        if ((Test-TargetElement $target $el) -and !(Test-ProtectedEdit $target $el) -and
            $el.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern, [ref]$vp) -and !$vp.Current.IsReadOnly) {
          $value = [string]$vp.Current.Value + [string]$p.text
          Assert-TargetElement $target $el
          if ($el.Current.HasKeyboardFocus) { $target.CheckControl(); $vp.SetValue($value); $out = $true }
        }`,
	"      }",
	"      'clearClipboard' {",
	"        [System.Windows.Forms.Clipboard]::Clear()",
	"        $out = @{ ok = $true }",
	"      }",
	"      'readClipboard' {",
	"        $types = @(); $txt = $null; $files = @()",
	"        if ([System.Windows.Forms.Clipboard]::ContainsText()) { $types += 'text/plain'; $txt = [System.Windows.Forms.Clipboard]::GetText() }",
	"        if ([System.Windows.Forms.Clipboard]::ContainsFileDropList()) { $types += 'text/uri-list'; foreach ($f in [System.Windows.Forms.Clipboard]::GetFileDropList()) { $files += [string]$f } }",
	"        if ([System.Windows.Forms.Clipboard]::ContainsImage()) { $types += 'image/png' }",
	"        $out = @{ types = $types; text = $txt; paths = $files }",
	"      }",
	"      'writeClipboard' {",
	"        if ($p.input.type -eq 'text') { [System.Windows.Forms.Clipboard]::SetText([string]$p.input.text); $out = @{ overwritten = $true; writtenType = 'text'; types = @('text/plain') } }",
	"        elseif ($p.input.type -eq 'file-url') { $col = New-Object System.Collections.Specialized.StringCollection; foreach ($fp in $p.input.paths) { [void]$col.Add([string]$fp) }; [System.Windows.Forms.Clipboard]::SetFileDropList($col); $out = @{ overwritten = $true; writtenType = 'file-url'; types = @('text/uri-list') } }",
	"        elseif ($p.input.type -eq 'image') { $img = [System.Drawing.Image]::FromFile([string]$p.input.path); [System.Windows.Forms.Clipboard]::SetImage($img); $img.Dispose(); $out = @{ overwritten = $true; writtenType = 'image'; types = @('image/png') } }",
	'        else { throw "Unsupported clipboard input type: $($p.input.type)" }',
	"      }",
	"      'openApplication' {",
	"        if ($p.track) { $out = [OpenCuaWin32]::Launch([string]$p.target); break }",
	"        $psi = New-Object System.Diagnostics.ProcessStartInfo",
	"        $psi.FileName = [string]$p.target",
	"        if ($p.file) { $psi.Arguments = '\"' + ([string]$p.file).Replace('\"', '\\\"') + '\"' }",
	"        $psi.UseShellExecute = $true",
	"        if ($p.background) { $psi.WindowStyle = [System.Diagnostics.ProcessWindowStyle]::Minimized }",
	"        [void][System.Diagnostics.Process]::Start($psi)",
	"        $out = @{ ok = $true }",
	"      }",
	"      'quitLaunched' { $out = $target.QuitLaunched([string]$p.created) }",
	"      'invokeMenu' {",
	`        if (!$p.path.Count) { throw 'Empty menu path' }
        if ($p.options.menuOnly) {
          $observed = $script:menusByWindow[(Window-Key $target)]
          $choice = if ($null -eq $p.options.index) { -1 } else { [int]$p.options.index }
          $target.InvokeObservedMenu($observed, [string[]]$p.path, $choice)
          $out = @{ resolvedPath = @($p.path); action = 'WM_COMMAND' }
          break
        }
        $cur = [System.Windows.Automation.AutomationElement]::FromHandle($target.Root)
        $menuType = [System.Windows.Automation.PropertyCondition]::new(
          [System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::MenuItem)
        $resolved = @()
        foreach ($seg in $p.path) {
          $leaf = ($resolved.Count + 1 -eq $p.path.Count)
          $index = if ($leaf) { [int]$p.options.index } else { 0 }
          $name = [System.Windows.Automation.PropertyCondition]::new([System.Windows.Automation.AutomationElement]::NameProperty, [string]$seg)
          $cond = [System.Windows.Automation.AndCondition]::new($menuType, $name)
          $items = $cur.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
          if ($index -lt 0 -or $index -ge $items.Count) { throw "Menu item not found: $seg" }
          $item = $items[$index]
          Assert-TargetElement $target $item
          if (!$item.Current.IsEnabled) { throw "Disabled menu item: $seg" }
          $resolved += $item.Current.Name
          $pattern = $null
          if ($leaf -and $item.TryGetCurrentPattern([System.Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) {
            Assert-TargetElement $target $item
            $pattern.Invoke()
          } elseif (!$leaf -and $item.TryGetCurrentPattern([System.Windows.Automation.ExpandCollapsePattern]::Pattern, [ref]$pattern)) {
            Assert-TargetElement $target $item
            $pattern.Expand()
          } else { throw "Menu item does not support the requested operation: $seg" }
          $cur = $item
        }`,
	"        $out = @{ resolvedPath = $resolved; action = 'AXPress' }",
	"      }",
	'      default { throw "Unknown method: $m" }',
	"    }",
	"    [Console]::Out.WriteLine((@{ id = $id; result = $out } | ConvertTo-Json -Depth 10 -Compress))",
	"  } catch {",
	"    [Console]::Out.WriteLine((@{ id = $id; error = $_.Exception.Message } | ConvertTo-Json -Depth 4 -Compress))",
	"  }",
	"}",
].join("\n");

export function buildWindowsWorkerArgs(scriptPath: string): readonly string[] {
	return ["-NoProfile", "-NonInteractive", "-STA", "-ExecutionPolicy", "Bypass", "-File", scriptPath];
}

interface RawScreenshotPayload {
	readonly dataBase64: string;
	readonly mimeType: "image/png" | "image/jpeg";
	readonly width: number;
	readonly height: number;
}

function decodeScreenshot(payload: RawScreenshotPayload): ScreenshotResult {
	return {
		data: Buffer.from(payload.dataBase64, "base64"),
		mimeType: payload.mimeType,
		width: payload.width,
		height: payload.height,
	};
}

function toArray<T>(value: T | readonly T[] | null | undefined): T[] {
	if (value === null || value === undefined) return [];
	return Array.isArray(value) ? [...value] : [value as T];
}

function normalizeElement(el: AXTreeElement): AXTreeElement {
	return {
		...el,
		actions: toArray(el.actions as string | readonly string[] | null | undefined),
		children: toArray(el.children as number | readonly number[] | null | undefined),
	};
}

function pointerModifiers(options?: PointerOptions): number[] {
	return [...new Set(options?.modifiers?.map(resolveWindowsModifierVk))];
}

export class PowerShellWindowsDriver implements WindowsDriver {
	readonly surfaces: WindowsSurfaces;
	private readonly stop = new WindowsStopSwitch();
	private readonly screenPoint = new AsyncLocalStorage<{
		window: WindowInfo;
		point: Point;
		cursorPid: (() => number | undefined) | undefined;
	}>();
	private visionWorker: PowerShellWindowsDriver | undefined;
	private readonly shell: string;
	private readonly timeoutMs: number;
	private child: WorkerProcess | undefined;
	private scriptPath: string | undefined;
	private nextId = 1;
	private buffer = "";
	private readonly pending = new Map<number, PendingCall>();
	private exited: string | undefined;
	private exitPromise: Promise<void> | undefined;
	private tail: Promise<void> = Promise.resolve();
	private generation = 0;

	constructor(options: PowerShellWorkerOptions = {}) {
		if (options.surfaces && options.urlBlocklist?.length)
			throw new Error("Set urlBlocklist on the supplied WindowsSurfaces instance");
		this.surfaces = options.surfaces ?? new WindowsSurfaces(undefined, options.urlBlocklist);
		this.shell = options.shell ?? "powershell.exe";
		this.timeoutMs = options.timeoutMs ?? DEFAULT_WORKER_TIMEOUT_MS;
	}

	async listApps(): Promise<AppInfo[]> {
		const rows = (await this.call("listApps", {})) as AppInfo | AppInfo[] | null;
		return toArray(rows);
	}

	async listWindows(options?: WindowsListOptions): Promise<WindowsWindowInfo[]> {
		const rows = (await this.call("listWindows", options ?? {})) as WindowsWindowInfo | WindowsWindowInfo[] | null;
		return toArray(rows);
	}

	async processStart(pid: number): Promise<string | undefined> {
		const started = await this.call("processStart", { pid });
		return typeof started === "string" && started.length > 0 ? started : undefined;
	}

	async listDisplays(): Promise<WindowsDisplayInfo[]> {
		const rows = (await this.call("listDisplays", {})) as WindowsDisplayInfo | WindowsDisplayInfo[] | null;
		return toArray(rows);
	}

	async desktopSession(): Promise<{ sessionId: number; interactive: boolean }> {
		const result = await this.call("desktopSession", {});
		if (
			!result ||
			typeof result !== "object" ||
			!("sessionId" in result) ||
			typeof result.sessionId !== "number" ||
			!Number.isSafeInteger(result.sessionId) ||
			result.sessionId < 0 ||
			!("interactive" in result) ||
			typeof result.interactive !== "boolean"
		) {
			throw new Error("Invalid Windows desktop session response");
		}
		const { sessionId, interactive } = result;
		return { sessionId, interactive: sessionId > 0 && interactive };
	}

	async activeWindow(): Promise<WindowInfo | null> {
		const win = (await this.call("activeWindow", {})) as WindowInfo | null;
		return win ?? null;
	}

	async activateWindow(target: string): Promise<void> {
		await this.call("activateWindow", { target });
	}

	async setWindowFrame(pid: number, windowId: number, bounds: Rect, onPlaced?: (actual: Rect) => void): Promise<void> {
		if (![bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite)) {
			throw new Error("Windows frame coordinates must be finite");
		}
		const result = (await this.call("setWindowFrame", { pid, windowId, bounds })) as {
			bounds: Rect;
			accepted: boolean;
		};
		// Windows can change the frame without accepting the exact request. Preserve the receipt before failing.
		onPlaced?.(result.bounds);
		if (!result.accepted) throw new Error("Window did not accept the requested bounds");
	}

	async getScreenSize(): Promise<{ width: number; height: number; scaleFactor?: number }> {
		return (await this.call("getScreenSize", {})) as { width: number; height: number; scaleFactor?: number };
	}

	async getCursorPosition(): Promise<Point> {
		return (await this.call("getCursorPosition", {})) as Point;
	}

	async screenHit(point: Point, cursorPid?: number): Promise<{ pid: number; windowId: number } | undefined> {
		const hit = await this.call("screenHit", { position: point, cursorPid });
		if (!hit || typeof hit !== "object" || !("pid" in hit) || !("windowId" in hit)) return;
		const { pid, windowId } = hit;
		if (typeof pid === "number" && typeof windowId === "number" && pid > 0 && windowId > 0) return { pid, windowId };
		return undefined;
	}

	withScreenPoint<T>(
		window: WindowInfo,
		point: Point,
		action: () => Promise<T>,
		cursorPid?: () => number | undefined,
	): Promise<T> {
		return this.screenPoint.run({ window, point, cursorPid }, action);
	}

	/** Warm a separate STA before input so a key hold cannot queue its own screenshot behind the release. */
	async prepareWindowCapture(signal?: AbortSignal): Promise<(signal?: AbortSignal) => Promise<ScreenshotResult>> {
		signal?.throwIfAborted();
		const { pid, windowId } = currentInputScope()?.target ?? {};
		if (!pid || !windowId || this.surfaces.inputFor(pid, windowId))
			throw new Error("Concurrent capture requires a bound native window");
		const generation = this.generation;
		this.visionWorker ??= new PowerShellWindowsDriver({ shell: this.shell, timeoutMs: this.timeoutMs });
		const reader = this.visionWorker;
		await reader.call("getScreenSize", {}, signal);
		const check = () => {
			const scope = currentInputScope();
			assertInputMayContinue(scope);
			if (
				this.generation !== generation ||
				this.visionWorker !== reader ||
				scope?.target?.pid !== pid ||
				scope.target.windowId !== windowId ||
				this.surfaces.inputFor(pid, windowId)
			)
				throw new Error("Vision window changed or was released");
		};
		check();
		return async (cancel?: AbortSignal) => {
			check();
			const raw = await reader.call("screenshot", { pid, windowId, format: "png" }, cancel);
			check();
			return decodeScreenshot(raw as RawScreenshotPayload);
		};
	}

	async screenshot(options?: WindowsScreenshotOptions): Promise<ScreenshotResult> {
		const pid = options?.pid ?? currentInputScope()?.target?.pid;
		const raw = (await this.call("screenshot", { ...options, pid })) as RawScreenshotPayload;
		return decodeScreenshot(raw);
	}

	async getAppState(pid: number, options?: AppStateOptions): Promise<WindowsAppStateRaw> {
		const raw = (await this.call("getAppState", { ...options, pid })) as {
			readonly appName: string;
			readonly bundleId: string;
			readonly pid: number;
			readonly windowId?: number | null;
			readonly windowTitle?: string | null;
			readonly windowBounds?: Rect | null;
			readonly elements?: AXTreeElement[] | null;
			readonly elementsTruncated?: boolean;
			readonly screenshot?: RawScreenshotPayload | null;
		};
		return {
			appName: raw.appName,
			bundleId: raw.bundleId,
			pid: raw.pid,
			...(raw.windowId === null || raw.windowId === undefined ? {} : { windowId: raw.windowId }),
			...(raw.windowTitle === null || raw.windowTitle === undefined ? {} : { windowTitle: raw.windowTitle }),
			...(raw.windowBounds === null || raw.windowBounds === undefined ? {} : { windowBounds: raw.windowBounds }),
			elements: toArray(raw.elements as AXTreeElement | AXTreeElement[] | null | undefined).map(normalizeElement),
			...(raw.elementsTruncated === true ? { elementsTruncated: true } : {}),
			...(raw.screenshot === null || raw.screenshot === undefined
				? {}
				: { screenshot: decodeScreenshot(raw.screenshot) }),
		};
	}

	async recognizeWindowText(pid: number, region: Rect, bounds: Rect): Promise<WindowsTextRead> {
		const target = currentInputScope()?.target;
		if (!target?.windowId || target.pid !== pid) throw new Error("Window OCR requires a bound HWND");
		return (await this.call("recognizeWindowText", { pid, region, bounds })) as WindowsTextRead;
	}

	async move(position: Point, delivery: InputDelivery, pid?: number): Promise<void> {
		await this.call("move", { position, delivery, pid });
	}

	async click(
		position: Point,
		button: "left" | "right" | "middle",
		clickCount: number,
		delivery: InputDelivery,
		pid?: number,
		options?: WindowsClickOptions,
	): Promise<void> {
		await this.call("click", {
			position,
			button,
			clickCount,
			delivery,
			pid,
			modifiers: pointerModifiers(options),
			ocrWindow: options?.ocrWindow,
		});
	}

	async type(text: string, delivery: InputDelivery, pid?: number): Promise<void> {
		if (delivery === "attended" && pid === undefined) {
			// Only unbound SendKeys parses metacharacters. Targeted WM_CHAR takes literal UTF-16.
			await this.call("type", { delivery, sendKeys: text.replace(/[+^%~(){}[\]]/g, "{$&}") });
			return;
		}
		await this.call("type", { text, delivery, pid });
	}

	async key(chord: WindowsChordSpec, delivery: InputDelivery, pid?: number, holdMs?: number): Promise<void> {
		await this.call("key", { chord, delivery, pid, holdMs });
	}

	async heldPress(
		pid: number,
		key: WindowsHeldKey,
		path: readonly Point[],
		button: "left" | "right" | "middle",
		duration: number,
	): Promise<number> {
		const target = currentInputScope()?.target;
		if (!target?.windowId || target.pid !== pid) throw new Error("Held input requires a bound Windows window");
		if (
			!canHoldThroughPress(key, duration) ||
			path.length < 1 ||
			path.length > 102 ||
			path.some((p) => !Number.isFinite(p.x) || !Number.isFinite(p.y))
		) {
			throw new Error("Invalid held key or pointer path");
		}
		const elapsed = await this.call("heldPress", { pid, delivery: "background", key, path, button, duration });
		if (typeof elapsed !== "number" || !Number.isFinite(elapsed) || elapsed < 0)
			throw new Error("Missing native overlap measurement");
		return elapsed;
	}

	async scroll(
		options: ScrollOptions,
		delivery: InputDelivery,
		pid?: number,
		reportPoint?: (point: Point) => void,
	): Promise<void> {
		const result = await this.call("scroll", { options, delivery, pid, modifiers: pointerModifiers(options) });
		if (!reportPoint || !result || typeof result !== "object" || !("x" in result && "y" in result)) return;
		const { x, y } = result;
		if (typeof x === "number" && typeof y === "number") reportPoint({ x, y });
	}

	async zoom(pid: number, scale: number, position?: Point): Promise<void> {
		const target = currentInputScope()?.target;
		if (!target?.windowId || target.pid !== pid) {
			throw new Error("Windows zoom requires a window bound to the target pid");
		}
		if (!Number.isFinite(scale) || scale <= 0 || scale > 10) {
			throw new RangeError("Zoom scale must be finite and in (0, 10]");
		}
		if (scale === 1) return;
		// Four wheel notches per doubling, with the same travel limit in either direction.
		const amount = Math.max(1, Math.round(4 * Math.abs(Math.log2(Math.max(0.1, scale)))));
		await this.scroll(
			{
				direction: scale > 1 ? "up" : "down",
				amount,
				modifiers: ["ctrl"],
				...(position === undefined ? {} : { position }),
			},
			"background",
			pid,
		);
	}

	async drag(options: DragOptions, delivery: InputDelivery, pid?: number): Promise<void> {
		await this.call("drag", { options, delivery, pid, modifiers: pointerModifiers(options) });
	}

	async setValue(pid: number, elementId: number, value: string): Promise<void> {
		const result = await this.call("setValue", { pid, elementId, value });
		if (result && typeof result === "object" && "ok" in result && result.ok === false) {
			if ("dispatched" in result && result.dispatched === true)
				throw new WindowsValueReadbackError("Edit did not retain the requested value");
			throw new Error("Windows field write failed");
		}
	}

	async selectText(
		pid: number,
		elementId: number,
		options: SelectTextOptions,
	): Promise<{ readonly verified: boolean } | undefined> {
		const res = (await this.call("selectText", { pid, elementId, options })) as { readonly verified: boolean } | null;
		return res ?? undefined;
	}

	async performAction(pid: number, elementId: number, action: string): Promise<void> {
		await this.call("performAction", { pid, elementId, action });
	}

	async pressAtPosition(pid: number, position: Point): Promise<boolean> {
		return Boolean(await this.call("pressAtPosition", { pid, position }));
	}

	async elementFrame(pid: number, elementId: number): Promise<Rect | undefined> {
		const rect = (await this.call("elementFrame", { pid, elementId })) as Rect | null;
		return rect ?? undefined;
	}

	async elementHitAt(pid: number, elementId: number, point: Point): Promise<ElementHit> {
		const res = (await this.call("elementHitAt", { pid, elementId, point })) as ElementHit | null;
		return res ?? { hit: "unknown" };
	}

	async scrollElementIntoView(pid: number, elementId: number): Promise<Rect | undefined> {
		const rect = (await this.call("scrollElementIntoView", { pid, elementId })) as Rect | null;
		return rect ?? undefined;
	}

	async typeIntoFocused(pid: number, text: string): Promise<boolean> {
		return Boolean(await this.call("typeIntoFocused", { pid, text }));
	}

	async readClipboard(): Promise<ClipboardReadResult> {
		const raw = (await this.call("readClipboard", {})) as {
			readonly types?: string | readonly string[] | null;
			readonly text?: string | null;
			readonly paths?: string | readonly string[] | null;
		};
		const paths = toArray(raw.paths);
		const fileUrls = paths.map((filePath) => `file:///${filePath.replace(/\\/g, "/")}`);
		return {
			types: toArray(raw.types),
			...(raw.text === null || raw.text === undefined ? {} : { text: raw.text }),
			fileUrls,
			paths,
		};
	}

	async writeClipboard(input: ClipboardWriteInput): Promise<ClipboardWriteResult> {
		return (await this.call("writeClipboard", { input })) as ClipboardWriteResult;
	}

	async clearClipboard(): Promise<void> {
		await this.call("clearClipboard", {});
	}

	async openApplication(
		target: string,
		file?: string,
		background?: boolean,
		started?: (launch: WindowsLaunch) => void,
	): Promise<void> {
		if (!started || !background || file !== undefined) {
			await this.call("openApplication", { target, file, background });
			return;
		}
		const receipt = await this.call("openApplication", { target, track: true });
		if (!receipt || typeof receipt !== "object" || !("pid" in receipt) || !("created" in receipt)) return;
		const { pid, created } = receipt;
		if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0 || typeof created !== "string") return;
		started({
			pid,
			quit: async (windowId) => (await this.call("quitLaunched", { pid, windowId, created })) === true,
		});
	}

	async invokeMenu(pid: number, path: readonly string[], options?: WindowsMenuOptions): Promise<InvokeMenuResult> {
		return (await this.call("invokeMenu", { pid, path, options })) as InvokeMenuResult;
	}

	async close(): Promise<void> {
		this.generation++;
		const reader = this.visionWorker;
		this.visionWorker = undefined;
		try {
			await this.surfaces.dispose();
		} finally {
			await Promise.all([this.closeWorker(), reader?.close()]);
		}
	}

	private async closeWorker(): Promise<void> {
		if (this.child === undefined) {
			return;
		}
		const child = this.child;
		const exitPromise = this.exitPromise;
		this.child = undefined;
		try {
			if (this.exited === undefined) {
				child.stdin.end();
				const timer = setTimeout(() => {
					child.kill();
				}, WORKER_CLOSE_GRACE_MS);
				if (exitPromise !== undefined) {
					await exitPromise;
				}
				clearTimeout(timer);
			}
		} finally {
			this.cleanupScript();
		}
	}

	private cleanupScript(): void {
		if (this.scriptPath !== undefined) {
			const path = this.scriptPath;
			this.scriptPath = undefined;
			try {
				rmSync(path, { force: true });
			} catch {
				// ignore cleanup failure on exit
			}
		}
	}

	private ensureWorker(): WorkerProcess {
		if (this.child !== undefined && this.exited === undefined) {
			return this.child;
		}
		this.cleanupScript();
		this.exited = undefined;
		this.buffer = "";
		const scriptPath = join(tmpdir(), `opencua-win-worker-${process.pid}-${randomUUID()}.ps1`);
		writeFileSync(scriptPath, `\uFEFF${WINDOWS_WORKER_SCRIPT}`, "utf8");
		this.scriptPath = scriptPath;
		const child = spawn(this.shell, [...buildWindowsWorkerArgs(scriptPath)], {
			stdio: ["pipe", "pipe", "ignore"],
			windowsHide: true,
		});
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			if (child === this.child) this.receive(chunk);
		});
		child.stdin.on("error", () => undefined);
		this.exitPromise = new Promise((resolve) => {
			const finish = (reason: string) => {
				if (this.exited === undefined) {
					this.exited = reason;
				}
				for (const [id, pending] of this.pending) {
					clearTimeout(pending.timer);
					this.pending.delete(id);
					pending.reject(new Error(`Windows worker ${this.exited} during ${pending.method}`));
				}
				resolve();
			};
			child.once("exit", (code, signal) => finish(`exited (${signal ?? `code ${code}`})`));
			child.once("error", (error) => finish(`failed to start (${error.message})`));
		});
		this.child = child;
		return child;
	}

	private call(method: string, params: Record<string, unknown>, captureSignal?: AbortSignal): Promise<unknown> {
		// PowerShell processes one line at a time. Keep waiting input on this side of
		// the pipe so a stop or cancellation can still prevent its delivery.
		const generation = this.generation;
		const deadline = Date.now() + this.timeoutMs;
		const control = READ_ONLY_REQUESTS.has(method)
			? undefined
			: { generation: this.requireControl(), path: resolvePath(this.stop.path), deadline };
		let queued = true;
		const result = this.tail.then(() => {
			queued = false;
			captureSignal?.throwIfAborted();
			if (generation !== this.generation) throw new Error("Windows worker interrupted; observe again");
			if (control && control.generation !== this.requireControl())
				throw new InputInterrupted("Control changed while queued; observe again");
			const remaining = deadline - Date.now();
			if (remaining <= 0) throw new Error(`Windows worker timed out before sending ${method}`);
			if (holdDuration(method, params) >= remaining) throw new Error("Insufficient time for input and release");
			return this.send(method, params, remaining, captureSignal, control);
		});
		this.tail = result.then(
			() => undefined,
			() => undefined,
		);
		if (!captureSignal) return result;
		// Cancelling a queued read must not kill another window's active capture.
		return new Promise((resolve, reject) => {
			const cancel = () => {
				if (queued) reject(captureSignal.reason);
			};
			captureSignal.addEventListener("abort", cancel, { once: true });
			if (captureSignal.aborted) cancel();
			result.then(resolve, reject).finally(() => captureSignal.removeEventListener("abort", cancel));
		});
	}

	private requireControl(): string {
		const generation = this.stop.generation();
		const status = this.stop.status();
		if (status.stopped) throw new InputInterrupted(describeUserStop(status));
		return generation;
	}

	private send(
		method: string,
		params: Record<string, unknown>,
		remaining: number,
		captureSignal?: AbortSignal,
		control?: ControlTicket,
	): Promise<unknown> {
		const scope = currentInputScope();
		const pid = params["pid"];
		const target = scope?.target;
		const windowId =
			params["windowId"] ??
			(target?.pid === pid ? target?.windowId : undefined) ??
			(typeof pid === "number" ? this.surfaces.windowId(pid) : undefined);
		if (pid !== undefined || params["delivery"] === "background") {
			if (typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0) {
				throw new Error("Windows target pid must be a positive integer");
			}
		}
		if (
			windowId !== undefined &&
			(typeof windowId !== "number" || !Number.isSafeInteger(windowId) || windowId <= 0)
		) {
			throw new Error("Windows windowId must be a positive integer");
		}
		assertInputMayContinue(scope);
		const input = typeof pid === "number" ? this.surfaces.inputFor(pid, windowId) : undefined;
		const screen = this.screenPoint.getStore();
		if (screen && (method === "move" || method === "click" || method === "scroll")) {
			const point = method === "scroll" ? (params["options"] as ScrollOptions).position : params["position"];
			if (
				input ||
				params["delivery"] !== "background" ||
				screen.window.processId !== pid ||
				screen.window.id !== windowId ||
				!point ||
				typeof point !== "object" ||
				!("x" in point && "y" in point) ||
				point.x !== screen.point.x ||
				point.y !== screen.point.y
			)
				throw new Error("Screen action no longer matches the native window and point");
			params["screenFrame"] = screen.window.bounds;
			params["screenTitle"] = screen.window.title;
			params["cursorPid"] = screen.cursorPid?.();
		}
		if (input) {
			switch (method) {
				case "recognizeWindowText":
					throw new Error("Native OCR is unavailable on owned web surfaces");
				case "heldPress":
					throw new Error("Owned web surfaces cannot receive Win32 held input");
				case "move":
				case "click":
				case "drag":
				case "scroll":
				case "type":
				case "typeIntoFocused":
				case "key":
				case "screenshot":
					return input.dispatch(method, params);
				case "getAppState":
					if (params["appOnly"]) throw new Error("Owned web surfaces do not expose a native application menu");
					// UIA still supplies the HWND and accessible host controls. PrintWindow can return
					// black pixels for a GPU-backed child, so ask this WebView for its own frame.
					return this.nativeRequest(method, { ...params, windowId, includeScreenshot: false }, remaining).then(
						async (state) => {
							if (
								typeof state !== "object" ||
								!state ||
								!("windowId" in state) ||
								state.windowId !== windowId ||
								!("pid" in state) ||
								state.pid !== pid
							)
								throw new Error("Owned surface identity changed");
							if (params["includeScreenshot"] === false) return state;
							assertInputMayContinue(scope);
							return { ...state, screenshot: await input.dispatch("screenshot", { format: "png" }) };
						},
					);
			}
		}
		return this.nativeRequest(method, { ...params, windowId }, remaining, captureSignal, control);
	}

	private nativeRequest(
		method: string,
		params: Record<string, unknown>,
		remaining: number,
		captureSignal?: AbortSignal,
		control?: ControlTicket,
	): Promise<unknown> {
		const worker = this.ensureWorker();
		const exited = this.exitPromise;
		const id = this.nextId++;
		let cancel: (() => void) | undefined;
		// The native deadline stops new events first. Allow its finally blocks to release held input.
		const killAfter = remaining + (control ? RELEASE_GRACE_MS : 0);
		const result = new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				this.generation++;
				worker.kill();
				reject(new Error(`Windows worker timed out on ${method}; delivery unknown, observe again`));
			}, killAfter);
			this.pending.set(id, { method, resolve, reject, timer });
			if (captureSignal) {
				// Only the dedicated read-only STA receives this signal. Ignore late stdout and
				// retain the queue slot until the old process has actually exited.
				cancel = () => {
					if (!this.pending.delete(id)) return;
					clearTimeout(timer);
					worker.kill();
					void Promise.resolve(exited).then(() => reject(captureSignal.reason));
				};
				captureSignal.addEventListener("abort", cancel, { once: true });
			}
			worker.stdin.write(`${JSON.stringify({ id, method, params, control })}\n`);
		});
		if (!cancel || !captureSignal) return result;
		const listener = cancel;
		return result.finally(() => captureSignal.removeEventListener("abort", listener));
	}

	private receive(chunk: string): void {
		this.buffer += chunk;
		for (let newline = this.buffer.indexOf("\n"); newline >= 0; newline = this.buffer.indexOf("\n")) {
			const line = this.buffer.slice(0, newline).trim();
			this.buffer = this.buffer.slice(newline + 1);
			if (line.length === 0) {
				continue;
			}
			let response: WorkerResponse;
			try {
				response = JSON.parse(line) as WorkerResponse;
			} catch {
				continue;
			}
			if (typeof response.id !== "number") {
				continue;
			}
			const pending = this.pending.get(response.id);
			if (pending === undefined) {
				continue;
			}
			this.pending.delete(response.id);
			clearTimeout(pending.timer);
			if (typeof response.error === "string") {
				pending.reject(new Error(response.error));
			} else {
				pending.resolve(response.result);
			}
		}
	}
}

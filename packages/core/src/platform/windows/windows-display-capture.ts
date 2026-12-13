// The caller checks policy on both inventories. This short-lived, out-of-context
// WinEvent listener also notices a window shown and dismissed between them.
// It records only the event kind, never window contents, input or event history.
export const WINDOWS_DISPLAY_CAPTURE = String.raw`
  public sealed class CaptureWatch : IDisposable {
    delegate void EventProc(IntPtr hook, uint kind, IntPtr hwnd, int obj, int child, uint thread, uint time);
    [DllImport("user32")] static extern IntPtr SetWinEventHook(uint first, uint last, IntPtr module,
      EventProc callback, uint pid, uint tid, uint flags);
    [DllImport("user32")] static extern bool UnhookWinEvent(IntPtr hook);
    readonly EventProc callback;
    IntPtr hook;
    uint change;
    public CaptureWatch() {
      callback = OnEvent;
      hook = SetWinEventHook(0x8000,0x8018,IntPtr.Zero,callback,0,0,0);
      if (hook == IntPtr.Zero) throw new InvalidOperationException("Cannot monitor display changes");
    }
    void OnEvent(IntPtr source, uint kind, IntPtr hwnd, int obj, int child, uint thread, uint time) {
      if (hwnd == IntPtr.Zero || obj != 0) return;
      // A Show/Hide notification remains relevant even if the popup has already
      // disappeared by delivery. Hidden window creation and layout alone add no pixels.
      if (kind == 0x8002 || kind == 0x8003 || kind == 0x8017 || kind == 0x8018 ||
          ((kind == 0x8004 || kind == 0x800b) && IsWindowVisible(hwnd)))
        change = kind;
    }
    public void Check(int x, int y, int width, int height, long[] expected) {
      int i = 0;
      foreach (var hwnd in GetTopLevelWindows(true)) {
        RECT r;
        if (!GetWindowRect(hwnd,out r)) throw new InvalidOperationException("Window geometry unavailable");
        if (r.Right <= r.Left || r.Bottom <= r.Top || r.Right <= x || r.Bottom <= y ||
            r.Left >= x + width || r.Top >= y + height) continue;
        if (i + 6 > expected.Length || expected[i] != hwnd.ToInt64() || expected[i+1] != Owner(hwnd) ||
            expected[i+2] != r.Left || expected[i+3] != r.Top ||
            expected[i+4] != r.Right-r.Left || expected[i+5] != r.Bottom-r.Top)
          throw new InvalidOperationException("Window stack changed during display capture");
        i += 6;
      }
      if (i != expected.Length) throw new InvalidOperationException("Window stack changed during display capture");
      if (change != 0) throw new InvalidOperationException("Window changed during display capture: " + change);
    }
    public void Dispose() {
      if (hook != IntPtr.Zero && !UnhookWinEvent(hook)) throw new InvalidOperationException("Display guard cleanup failed");
      hook = IntPtr.Zero;
      GC.KeepAlive(callback);
    }
  }`;

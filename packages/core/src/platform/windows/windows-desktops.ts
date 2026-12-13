// Only the two published IVirtualDesktopManager queries. A desktop is not a
// monitor; the shell may not know a window, or may be absent on a CI worker.
export const WINDOWS_DESKTOPS = `  [ComImport, Guid("AA509086-5CA9-4C25-8F95-589D3C07B48A")]
  class VirtualDesktopManager {}
  [ComImport, Guid("A5CD92FF-29BE-454C-8D04-D82879FB3F1B"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IDesktopQueries {
    [PreserveSig] int IsWindowOnCurrentVirtualDesktop(IntPtr hwnd, [MarshalAs(UnmanagedType.Bool)] out bool current);
    [PreserveSig] int GetWindowDesktopId(IntPtr hwnd, out Guid id);
  }
  public sealed class Desktops : IDisposable {
    IDesktopQueries manager;
    public Desktops() {
      try { manager = new VirtualDesktopManager() as IDesktopQueries; }
      catch (COMException) {}
    }
    public void Describe(IntPtr hwnd, uint pid, System.Collections.IDictionary window) {
      if (manager == null || pid == 0) return;
      uint owner;
      bool current;
      Guid id;
      try {
        if (manager.IsWindowOnCurrentVirtualDesktop(hwnd, out current) != 0) return;
        bool known = manager.GetWindowDesktopId(hwnd, out id) == 0 && id != Guid.Empty;
        if (GetWindowThreadProcessId(hwnd, out owner) == 0 || owner != pid) return;
        window["space"] = current ? "current" : "other";
        if (known) window["desktopId"] = id.ToString("D");
      } catch (COMException) {}
    }
    public void Dispose() {
      if (manager != null) Marshal.ReleaseComObject(manager);
      manager = null;
    }
  }`;

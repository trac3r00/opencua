// Keep the creation time from the handle returned by the shell, not a later lookup by name.
// Decimal strings preserve all 64 bits through PowerShell/JSON.
export const WINDOWS_LAUNCH = `  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  struct ShellLaunch {
    public int size;
    public uint mask;
    public IntPtr owner;
    public string verb, file, parameters, directory;
    public int show;
    public IntPtr instance, item, className, classKey;
    public uint hotKey;
    public IntPtr icon, process;
  }
  [DllImport("shell32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern bool ShellExecuteExW(ref ShellLaunch launch);
  [DllImport("kernel32")] static extern bool CloseHandle(IntPtr handle);
  [DllImport("kernel32")] static extern uint GetProcessId(IntPtr process);
  [DllImport("kernel32")] static extern IntPtr OpenProcess(uint access, bool inherit, uint pid);
  [DllImport("kernel32")] static extern bool GetProcessTimes(IntPtr process, out long created,
    out long exited, out long kernel, out long user);
  [DllImport("kernel32")] static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
  static long Creation(IntPtr process) {
    long created, exited, kernel, user;
    return GetProcessTimes(process, out created, out exited, out kernel, out user) ? created : 0;
  }
  public static object Launch(string file) {
    // NOCLOSEPROCESS | NOASYNC | FLAG_NO_UI, SW_SHOWMINNOACTIVE. No command line or elevation verb.
    var launch = new ShellLaunch { size=Marshal.SizeOf(typeof(ShellLaunch)), mask=0x540, file=file, show=7 };
    long before = DateTime.UtcNow.ToFileTimeUtc();
    if (!ShellExecuteExW(ref launch)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
    if (launch.process == IntPtr.Zero) return null;
    try {
      uint pid = GetProcessId(launch.process);
      long created = Creation(launch.process);
      if (pid == 0 || created < before) return null;
      return new { pid, created=created.ToString(System.Globalization.CultureInfo.InvariantCulture) };
    } finally { CloseHandle(launch.process); }
  }
  public bool QuitLaunched(string stamp) {
    IntPtr process = OpenProcess(0x101000, false, Pid); // SYNCHRONIZE | QUERY_LIMITED_INFORMATION
    if (process == IntPtr.Zero) throw new InvalidOperationException("Cannot verify launch identity");
    try {
      long created = Creation(process);
      if (created == 0 || created.ToString(System.Globalization.CultureInfo.InvariantCulture) != stamp)
        throw new InvalidOperationException("The launched process was replaced");
      bool extra = false;
      EnumWindows((h, data) => {
        uint owner;
        if (h != Root && IsWindowVisible(h) && GetWindowThreadProcessId(h, out owner) != 0 && owner == Pid) extra = true;
        return true;
      }, IntPtr.Zero);
      uint front;
      if (extra || !IsWindowEnabled(Root) || GetWindowThreadProcessId(GetForegroundWindow(), out front) == 0 ||
          front == Pid || WaitForSingleObject(process, 0) != 258)
        throw new InvalidOperationException("App in use, has another window or is no longer running");
      Post(Root, 0x0010, 0, 0); // WM_CLOSE: never force termination or answer save dialogs.
      return WaitForSingleObject(process, 1500) == 0;
    } finally { CloseHandle(process); }
  }`;

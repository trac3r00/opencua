// WinForms EDITs and push buttons can expose only a UIA Pane. Use the MSAA
// client on that same child HWND, never a focused control.
export const WINDOWS_LEGACY_EDIT = `  [DllImport("oleacc.dll")]
  static extern int AccessibleObjectFromWindow(IntPtr hwnd, uint id, ref Guid iid,
    [MarshalAs(UnmanagedType.Interface)] out Accessibility.IAccessible result);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  static extern int GetClassName(IntPtr hwnd, StringBuilder name, int length);
  [DllImport("user32.dll", EntryPoint = "GetWindowLongW")]
  static extern int GetStyle(IntPtr hwnd, int index);
  public sealed class EditSnapshot {
    public bool Protected, Writable;
    public string Label, Value;
  }
  public static bool IsLegacyEdit(string name) {
    return String.Equals(name, "EDIT", StringComparison.OrdinalIgnoreCase) ||
      (name != null && name.StartsWith("WindowsForms10.EDIT.", StringComparison.OrdinalIgnoreCase));
  }
  int EditStyle(IntPtr hwnd) {
    Check(hwnd);
    StringBuilder name = new StringBuilder(256);
    if (hwnd == Root || GetClassName(hwnd, name, name.Capacity) == 0 || !IsLegacyEdit(name.ToString()))
      throw new InvalidOperationException("Expected a native edit child of the observed window");
    int style = GetStyle(hwnd, -16);
    if ((style & 0x40000000) == 0) throw new InvalidOperationException("Invalid edit child style");
    return style;
  }
  Accessibility.IAccessible ClientForRole(IntPtr hwnd, int role) {
    Guid iid = typeof(Accessibility.IAccessible).GUID;
    Accessibility.IAccessible client;
    Marshal.ThrowExceptionForHR(AccessibleObjectFromWindow(hwnd, 0xfffffffc, ref iid, out client));
    return client != null && Convert.ToInt32(client.get_accRole(0)) == role ? client : null;
  }
  Accessibility.IAccessible EditClient(IntPtr hwnd) {
    var client = ClientForRole(hwnd, 42);
    if (client == null) throw new InvalidOperationException("Expected an accessible text control");
    return client;
  }
  public static bool IsLegacyButton(string name) {
    return String.Equals(name, "BUTTON", StringComparison.OrdinalIgnoreCase) ||
      (name != null && name.StartsWith("WindowsForms10.BUTTON.", StringComparison.OrdinalIgnoreCase));
  }
  public bool PushButton(int handle, bool press) {
    IntPtr hwnd = new IntPtr(handle);
    Check(hwnd);
    StringBuilder name = new StringBuilder(256);
    if (hwnd == Root || GetClassName(hwnd, name, name.Capacity) == 0 || !IsLegacyButton(name.ToString()))
      return false;
    // Check boxes, radio buttons and group boxes share this class. Require ROLE_SYSTEM_PUSHBUTTON.
    var client = ClientForRole(hwnd, 43);
    if (client == null || (Convert.ToInt32(client.get_accState(0)) & 0x20018001) != 0) return false;
    Check(hwnd);
    if (!IsWindowVisible(hwnd) || !IsWindowEnabled(hwnd) || !IsWindowEnabled(Root)) return false;
    if (press) { CheckControl(); client.accDoDefaultAction(0); }
    return true;
  }
  public bool IsPasswordEdit(int handle) {
    return (EditStyle(new IntPtr(handle)) & 0x20) != 0;
  }
  bool WritableEdit(IntPtr hwnd, int state) {
    // STATE_SYSTEM_PROTECTED, READONLY, UNAVAILABLE; ES_PASSWORD, ES_READONLY.
    return (state & 0x20000041) == 0 && IsWindowEnabled(hwnd) && IsWindowEnabled(Root) && (EditStyle(hwnd) & 0x820) == 0;
  }
  public EditSnapshot ReadEdit(int handle) {
    IntPtr hwnd = new IntPtr(handle);
    var hidden = new EditSnapshot { Protected = true };
    if ((EditStyle(hwnd) & 0x20) != 0) return hidden; // ES_PASSWORD
    var client = EditClient(hwnd);
    int state = Convert.ToInt32(client.get_accState(0));
    if ((state & 0x20000000) != 0) return hidden;
    var snapshot = new EditSnapshot {
      Label = client.get_accName(0), Value = client.get_accValue(0), Writable = WritableEdit(hwnd, state)
    };
    return (EditStyle(hwnd) & 0x20) == 0 ? snapshot : hidden;
  }
  [DllImport("user32.dll", EntryPoint = "SendMessageTimeoutW")]
  static extern IntPtr SetEditSelection(IntPtr hwnd, uint message, IntPtr start, IntPtr end,
    uint flags, uint timeout, out UIntPtr result);
  [DllImport("user32.dll", EntryPoint = "SendMessageTimeoutW")]
  static extern IntPtr GetEditSelection(IntPtr hwnd, uint message, out int start, out int end,
    uint flags, uint timeout, out UIntPtr result);
  public bool SelectEdit(int handle, string text, string prefix, string suffix, string selection) {
    IntPtr hwnd = new IntPtr(handle);
    var snapshot = ReadEdit(handle);
    if (snapshot.Protected || snapshot.Value == null)
      throw new InvalidOperationException("Cannot select text in a protected or unreadable edit");
    int start = 0, end = snapshot.Value.Length;
    if (text.Length != 0) {
      int match = snapshot.Value.IndexOf(prefix + text + suffix, StringComparison.Ordinal);
      if (match < 0) return false;
      start = match + prefix.Length;
      end = start + text.Length;
    }
    if (selection == "before") end = start;
    else if (selection == "after") start = end;
    else if (selection != "text") throw new ArgumentException("Invalid text selection");
    if (!IsWindowEnabled(Root) || !IsWindowEnabled(hwnd) || ReadEdit(handle).Value != snapshot.Value)
      throw new InvalidOperationException("Edit disabled or changed before selection");
    // EM_SETSEL and EM_GETSEL use UTF-16 offsets. Read both DWORDs, not the truncated packed return.
    UIntPtr result;
    int actualStart, actualEnd;
    CheckControl();
    if (SetEditSelection(hwnd, 0x00B1, new IntPtr(start), new IntPtr(end), 0x22, 1000, out result) == IntPtr.Zero)
      throw new InvalidOperationException("Edit selection delivery could not be confirmed");
    Check(hwnd);
    if (GetEditSelection(hwnd, 0x00B0, out actualStart, out actualEnd, 0x22, 1000, out result) == IntPtr.Zero ||
        actualStart != start || actualEnd != end || ReadEdit(handle).Value != snapshot.Value)
      throw new InvalidOperationException("Edit did not retain the requested selection");
    return true;
  }
  public bool WriteEdit(int handle, string value) {
    IntPtr hwnd = new IntPtr(handle);
    EditStyle(hwnd);
    var client = EditClient(hwnd);
    if (!WritableEdit(hwnd, Convert.ToInt32(client.get_accState(0))))
      throw new InvalidOperationException("Protected, read-only or disabled edit");
    CheckControl();
    client.set_accValue(0, value);
    // A successful setter is a dispatch even when the control normalizes the value
    // or disappears before readback. Never repeat it to discover the outcome.
    try {
      Check(hwnd);
      return String.Equals(client.get_accValue(0), value, StringComparison.Ordinal);
    } catch (Exception) { return false; }
  }`;

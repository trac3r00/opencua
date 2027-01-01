// Embedded in OpenCuaWin32. Read a classic menu without expanding it. Only a
// leaf observed on this exact HWND can supply a WM_COMMAND id, never the client.
export const WINDOWS_NATIVE_MENU = String.raw`
  [DllImport("user32")] static extern IntPtr GetMenu(IntPtr window);
  [DllImport("user32")] static extern IntPtr GetSubMenu(IntPtr menu, int index);
  [DllImport("user32")] static extern int GetMenuItemCount(IntPtr menu);
  [DllImport("user32")] static extern uint GetMenuItemID(IntPtr menu, int index);
  [DllImport("user32")] static extern uint GetMenuState(IntPtr menu, uint index, uint flags);
  [DllImport("user32", CharSet=CharSet.Unicode)] static extern int GetMenuString(
    IntPtr menu, uint index, StringBuilder text, int limit, uint flags);
  [StructLayout(LayoutKind.Sequential)] struct MENUINFO {
    public uint size, mask, style, maxHeight;
    public IntPtr brush;
    public uint context;
    public UIntPtr data;
  }
  [DllImport("user32")] static extern bool GetMenuInfo(IntPtr menu, ref MENUINFO info);
  public sealed class MenuNode {
    public int id;
    public string label;
    public string role;
    public object frame { get { return new { x=0, y=0, width=0, height=0 }; } }
    public List<int> children = new List<int>();
    public string[] actions { get { return command == 0 ? new string[0] : new[] { "AXPress" }; } }
    internal uint command;
    internal IntPtr menu;
    internal int position;
  }
  public List<MenuNode> ReadMenu(int limit) {
    Check(Root);
    var rows = new List<MenuNode>();
    IntPtr bar = GetMenu(Root);
    if (bar == IntPtr.Zero) return rows;
    var parent = new MenuNode { role = "menu bar", menu = bar };
    rows.Add(parent);
    WalkMenu(bar, parent, rows, Math.Min(2048,limit), 1, IsWindowEnabled(Root));
    Check(Root);
    if (bar != GetMenu(Root)) throw new InvalidOperationException("Menu changed during observation");
    return rows;
  }
  static void WalkMenu(IntPtr menu, MenuNode parent, List<MenuNode> rows, int limit, int depth, bool enabled) {
    const uint BY_POSITION=0x400, NOTIFY_BY_POSITION=0x08000000;
    var info = new MENUINFO { size=(uint)Marshal.SizeOf(typeof(MENUINFO)), mask=0x10 };
    int count = GetMenuItemCount(menu);
    if (depth > 16 || count < 0 || count > 2048 || !GetMenuInfo(menu, ref info))
      throw new InvalidOperationException("Cannot enumerate native menu safely");
    for (int i = 0; i < count; i++) {
      uint state = GetMenuState(menu, (uint)i, BY_POSITION);
      if (state == UInt32.MaxValue) throw new InvalidOperationException("Menu item disappeared");
      var text = new StringBuilder(1024);
      int length = GetMenuString(menu, (uint)i, text, text.Capacity, BY_POSITION);
      if (length == 0 || length >= text.Capacity-1) continue;
      string label = text.ToString().Split('\t')[0].Replace("&&","\0").Replace("&","").Replace("\0","&").Trim();
      if (label.Length == 0) continue;
      if (rows.Count >= limit) throw new InvalidOperationException("Native menu exceeds element limit");
      var row = new MenuNode { id=rows.Count, label=label, role="menu item", menu=menu, position=i };
      parent.children.Add(row.id);
      rows.Add(row);
      bool active = enabled && (state & 3) == 0;
      IntPtr sub = GetSubMenu(menu, i);
      if (sub != IntPtr.Zero) WalkMenu(sub,row,rows,limit,depth+1,active);
      else if (active && (info.style & NOTIFY_BY_POSITION) == 0) {
        uint command = GetMenuItemID(menu,i);
        if (command > 0 && command < 65536) row.command = command;
      }
    }
  }
  static MenuNode ResolveMenu(List<MenuNode> rows, string[] path, int index) {
    if (rows == null || rows.Count == 0 || path.Length == 0 || index < -1)
      throw new InvalidOperationException("Missing observed menu");
    var parent = rows[0];
    for (int i = 0; i < path.Length; i++) {
      var matches = parent.children.FindAll(id => rows[id].label == path[i]);
      bool leaf = i == path.Length-1;
      if (leaf && index >= 0 ? index >= matches.Count : matches.Count != 1)
        throw new InvalidOperationException("Missing or ambiguous menu path");
      parent = rows[matches[leaf && index >= 0 ? index : 0]];
    }
    if (parent.command == 0) throw new InvalidOperationException("Disabled or unsupported menu command");
    return parent;
  }
  public void InvokeObservedMenu(List<MenuNode> observed, string[] path, int index) {
    var before = ResolveMenu(observed,path,index);
    var live = ResolveMenu(ReadMenu(2048),path,index);
    if (before.menu != live.menu || before.position != live.position || before.command != live.command)
      throw new InvalidOperationException("Menu command changed; observe again");
    Post(Root, 0x0111, (int)live.command, 0);
  }`;

param([Parameter(Mandatory = $true)][guid]$RunId, [switch]$CheckAudio, [switch]$CheckVisionCancel)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type -ReferencedAssemblies System.Windows.Forms, System.Drawing -TypeDefinition @'
using System;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Threading.Tasks;
using System.Windows.Forms;

public sealed class ProbeWindow : Form {
    [DllImport("user32.dll")]
    public static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);

    [DllImport("user32.dll")]
    public static extern IntPtr GetForegroundWindow();

    [StructLayout(LayoutKind.Sequential)]
    public struct Area { public int Left, Top, Right, Bottom; }
    [DllImport("user32.dll", EntryPoint="SystemParametersInfoW")]
    static extern bool QueryArea(uint action, uint unused, out Area area, uint flags);
    public static Area PrimaryWorkArea() {
        Area result;
        if (!QueryArea(0x0030, 0, out result, 0)) throw new InvalidOperationException("SPI_GETWORKAREA failed");
        return result;
    }

    public sealed class ReplaceableField : TextBox {
        public void ReplaceNativeEdit() { RecreateHandle(); }
    }
    public readonly ReplaceableField Field = new ReplaceableField();
    public readonly TextBox PrivateField = new TextBox();
    public readonly TextBox Details = new TextBox();
    public bool ActivatedDuringCheck;
    public int MoveCount;
    public int WheelCount, WheelX, WheelY, WheelDelta;
    public int MenuCount;
    public int LastX, LastY;
    public string Hands = "";
    volatile bool holdPrint;
    static readonly System.Threading.ManualResetEventSlim releasePrint = new System.Threading.ManualResetEventSlim();
    [StructLayout(LayoutKind.Sequential)]
    struct WindowPos {
        public IntPtr Window, After;
        public int X, Y, Width, Height;
        public uint Flags;
    }

    public ProbeWindow(string title, int index) {
        Text = title;
        ShowInTaskbar = false;
        FormBorderStyle = FormBorderStyle.None;
        StartPosition = FormStartPosition.Manual;
        Opacity = 0;
        Rectangle screen = SystemInformation.VirtualScreen;
        Bounds = new Rectangle(screen.Left - 400, screen.Top + index * 120, 320, 100);
        if (index == 1) {
            FormBorderStyle = FormBorderStyle.FixedToolWindow;
            var mark = new MenuItem("&Mark\tCtrl+M", delegate { MenuCount++; });
            var locked = new MenuItem("Locked", delegate { MenuCount += 100; });
            locked.Enabled = false;
            var first = new MenuItem("Duplicate", delegate { MenuCount += 1000; });
            var second = new MenuItem("Duplicate", delegate { MenuCount += 10; });
            Menu = new MainMenu(new[] { new MenuItem("&Fixture", new[] { mark, locked, first, second }) });
            ClientSize = new Size(320,100);
        }
        Field.AccessibleName = title;
        Field.Text = "\uCD08\uAE30\uAC12 " + index;
        // A decoder can distinguish both stages of the recorded form from its
        // green sibling, independently of the recorder's frame counters.
        BackColor = index == 0 ? Color.Blue : Color.Lime;
        Field.TextChanged += delegate {
            if (index == 0) {
                BackColor = Field.Text == "recording-stage-two" ? Color.Red : Color.Blue;
                Refresh();
            }
        };
        Field.SetBounds(12, 12, 280, 28);
        Controls.Add(Field);
        PrivateField.PasswordChar = '*';
        PrivateField.Text = "fixture-private-marker";
        // Leave the client centre free for the coordinate-less wheel probe.
        PrivateField.SetBounds(12, 40, 120, 22);
        Controls.Add(PrivateField);
        Details.SetBounds(182, 40, 122, 22);
        Details.AccessibleName = "Details " + index;
        Details.Text = "before";
        Details.ReadOnly = index == 1;
        Details.TextChanged += delegate {
            if (index == 0 && Details.Text == "reset-first") Field.Text = "cleared";
            if (index == 0 && Details.Text == "trim-me ") Details.Text = "trim-me";
            if (index == 0 && Details.Text == "replace-first") Field.ReplaceNativeEdit();
        };
        Controls.Add(Details);
        Details.GotFocus += delegate { ActivatedDuringCheck = true; };
        PrivateField.GotFocus += delegate { ActivatedDuringCheck = true; };
        Activated += delegate { ActivatedDuringCheck = true; };
        Field.GotFocus += delegate { ActivatedDuringCheck = true; };
    }

    protected override bool ShowWithoutActivation { get { return true; } }
    protected override CreateParams CreateParams {
        get {
            CreateParams cp = base.CreateParams;
            cp.ExStyle |= 0x08000000 | 0x80; // WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW
            return cp;
        }
    }

    protected override void WndProc(ref Message m) {
        if (holdPrint && (m.Msg == 0x0317 || m.Msg == 0x0318 || m.Msg == 0x000F)) {
            holdPrint = false;
            Console.WriteLine("PRINT_STARTED " + m.Msg.ToString("X4"));
            if (!releasePrint.Wait(8000)) throw new TimeoutException("Vision release timed out");
        }
        // Simulate an application's minimum width without touching the desktop or another window.
        if (m.Msg == 0x0046 && m.LParam != IntPtr.Zero && FormBorderStyle == FormBorderStyle.None) {
            var placement = (WindowPos)Marshal.PtrToStructure(m.LParam, typeof(WindowPos));
            if ((placement.Flags & 1) == 0 && placement.Width == 280) {
                placement.Width = 300;
                Marshal.StructureToPtr(placement, m.LParam, false);
            }
        }
        // Consume only the fixture's F8 and bare-client drag. No default focus or mouse capture.
        if ((m.Msg == 0x0100 || m.Msg == 0x0101) && m.WParam.ToInt32() == 119) {
            Hands += m.Msg == 0x0100 ? "K" : "k";
            BackColor = m.Msg == 0x0100 ? Color.Red : Color.Blue;
            Refresh();
            return;
        }
        if (m.Msg == 0x0201 || m.Msg == 0x0202 || (m.Msg == 0x0200 && (m.WParam.ToInt32() & 1) != 0)) {
            int point = m.LParam.ToInt32();
            Hands += (m.Msg == 0x0201 ? "D" : m.Msg == 0x0202 ? "U" : "M")
                + (short)point + "," + (short)(point >> 16) + ";";
            return;
        }
        if (m.Msg == 0x020A) { // WM_MOUSEWHEEL carries signed screen coordinates.
            WheelCount++;
            WheelX = (short)m.LParam.ToInt64();
            WheelY = (short)(m.LParam.ToInt64() >> 16);
            WheelDelta = (short)(m.WParam.ToInt64() >> 16);
            return;
        }
        if (m.Msg == 0x0200) { // WM_MOUSEMOVE to the bare client area, not the edit control.
            MoveCount++;
            LastX = (short)m.LParam.ToInt64();
            LastY = (short)(m.LParam.ToInt64() >> 16);
            return;
        }
        base.WndProc(ref m);
    }

    // Console.In is synchronous on Windows PowerShell. Keep the UIA message pump free.
    public Task WaitForParent(bool hold) {
        return Task.Run(delegate {
            if (hold) {
                if (Console.ReadLine() != "arm") return;
                holdPrint = true;
                Console.WriteLine("PRINT_ARMED");
                string command = Console.ReadLine();
                releasePrint.Set();
                if (command != "release") return;
            }
            Console.ReadLine();
        });
    }
}
'@

# Match the driver's physical screen points, even on a scaled monitor.
if ([ProbeWindow]::SetThreadDpiAwarenessContext([IntPtr](-4)) -eq [IntPtr]::Zero -and
    [ProbeWindow]::SetThreadDpiAwarenessContext([IntPtr](-3)) -eq [IntPtr]::Zero) {
    throw 'Cannot use per-monitor DPI awareness'
}
[System.Windows.Forms.Application]::SetUnhandledExceptionMode([System.Windows.Forms.UnhandledExceptionMode]::ThrowException)
$forms = @()
$timer = [System.Windows.Forms.Timer]::new()
try {
    $foreground = [ProbeWindow]::GetForegroundWindow()
    $pointer = [System.Windows.Forms.Cursor]::Position
    $script:desktopChanged = $false
    foreach ($index in 0, 1) {
        $form = [ProbeWindow]::new("OpenCUA-$RunId-$index", $index)
        $forms += $form
        $form.Show()
        if ($form.Bounds.IntersectsWith([System.Windows.Forms.SystemInformation]::VirtualScreen)) {
            throw 'Fixture must stay outside the virtual screen'
        }
    }
    if ($CheckAudio) {
        # An inert, hidden child of the fixture tests the process-tree refusal.
        # Never interpret field contents as commands.
        $forms[0].Field.Add_TextChanged({
            if ($forms[0].Field.Text -eq 'audio-child-check' -and !$script:audioChild) {
                $start = [Diagnostics.ProcessStartInfo]::new(
                    (Join-Path $PSHOME 'powershell.exe'), '-NoProfile -NonInteractive -Command "[void][Console]::ReadLine()"')
                $start.UseShellExecute = $false
                $start.CreateNoWindow = $true
                $start.RedirectStandardInput = $true
                $script:audioChild = [Diagnostics.Process]::Start($start)
            }
        })
    }
    $parent = $forms[0].WaitForParent([bool]$CheckVisionCancel)
    $timer.Interval = 50
    $timer.Add_Tick({
        if ([ProbeWindow]::GetForegroundWindow() -ne $foreground -or
            !$pointer.Equals([System.Windows.Forms.Cursor]::Position)) {
            $script:desktopChanged = $true
        }
        if ($parent.IsCompleted) {
            $timer.Stop()
            $results = foreach ($window in $forms) {
                @{
                    value = $window.Field.Text
                    details = $window.Details.Text
                    selectionStart = $window.Field.SelectionStart
                    selectionLength = $window.Field.SelectionLength
                    selectedText = $window.Field.SelectedText
                    privateSelectionLength = $window.PrivateField.SelectionLength
                    protectedIntact = $window.PrivateField.Text -eq 'fixture-private-marker'
                    activated = $window.ActivatedDuringCheck
                    hands = $window.Hands
                    moves = $window.MoveCount
                    wheel = @($window.WheelCount, $window.WheelX, $window.WheelY, $window.WheelDelta)
                    menuCommands = $window.MenuCount
                    x = $window.LastX
                    y = $window.LastY
                }
            }
            $report = @{ windows = @($results); desktopChanged = $script:desktopChanged }
            [Console]::WriteLine((ConvertTo-Json -InputObject $report -Depth 4 -Compress))
            [System.Windows.Forms.Application]::ExitThread()
        }
    })
    $timer.Start()
    $origins = foreach ($window in $forms) {
        $origin = $window.PointToScreen([System.Drawing.Point]::Empty)
        $center = $window.PointToScreen([System.Drawing.Point]::new(
            [Math]::Floor($window.ClientSize.Width / 2), [Math]::Floor($window.ClientSize.Height / 2)))
        @{ x=$origin.X; y=$origin.Y; center=@{ x=$center.X; y=$center.Y } }
    }
    $area = [ProbeWindow]::PrimaryWorkArea()
    $work = @{x=$area.Left; y=$area.Top; width=($area.Right-$area.Left); height=($area.Bottom-$area.Top)}
    $ready = @{ pid = $PID; handles = @($forms | ForEach-Object { $_.Handle.ToInt64() }); origins=@($origins); workArea=$work }
    [Console]::WriteLine((ConvertTo-Json -InputObject $ready -Depth 4 -Compress))
    [System.Windows.Forms.Application]::Run()
} finally {
    $timer.Dispose()
    foreach ($window in $forms) { $window.Dispose() }
    if ($script:audioChild) {
        $script:audioChild.StandardInput.Close()
        if (!$script:audioChild.WaitForExit(1500)) { $script:audioChild.Kill(); $script:audioChild.WaitForExit() }
        $script:audioChild.Dispose()
    }
}

using System;
using System.ComponentModel;
using System.Drawing;
using System.IO;
using System.Runtime.InteropServices;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;

namespace OpenCuaSurface
{
internal sealed partial class Program : Form
{
    private const int WS_EX_NOACTIVATE = 0x08000000;
    private const int WM_MOUSEACTIVATE = 0x0021;
    private const int MA_NOACTIVATEANDEAT = 4;
    private const uint SWP_NOACTIVATE = 0x0010;
    private static readonly IntPtr HWND_BOTTOM = new IntPtr(1);

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool SetWindowPos(IntPtr hwnd, IntPtr after, int x, int y,
        int width, int height, uint flags);

    private readonly string[] launchArgs;
    private Regex[] blocked = new Regex[0];
    private readonly CancellationTokenSource stopping = new CancellationTokenSource();
    private readonly TaskCompletionSource<bool> browserExited =
        new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
#if NETFRAMEWORK
    [DllImport("user32.dll", SetLastError = true)]
    private static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")]
    private static extern uint GetDpiForWindow(IntPtr window);
    private CoreWebView2Environment environment;
    private CoreWebView2Controller controller;
#else
    private CoreWebView2Environment? environment;
    private CoreWebView2Controller? controller;
#endif
    private bool finished;

    [STAThread]
    private static void Main(string[] args)
    {
        Application.SetUnhandledExceptionMode(UnhandledExceptionMode.ThrowException);
#if NETFRAMEWORK
        if (SetThreadDpiAwarenessContext(new IntPtr(-4)) == IntPtr.Zero)
            throw new Win32Exception(Marshal.GetLastWin32Error());
        CoreWebView2Environment.SetLoaderDllFolderPath(
            Path.GetDirectoryName(typeof(CoreWebView2Environment).Assembly.Location));
#else
        Application.SetHighDpiMode(HighDpiMode.PerMonitorV2);
#endif
        Application.EnableVisualStyles();
        using (var surface = new Program(args))
            Application.Run(surface);
    }

    private Program(string[] args)
    {
        launchArgs = args;
        AutoScaleMode = AutoScaleMode.None;
        FormBorderStyle = FormBorderStyle.None;
        StartPosition = FormStartPosition.Manual;
        ShowInTaskbar = false;
        Enabled = false; // Only the page's CDP session receives input, never the desktop.
        Opacity = 0;
    }

    protected override bool ShowWithoutActivation { get { return true; } }

    protected override CreateParams CreateParams
    {
        get
        {
            var style = base.CreateParams;
            style.ExStyle |= WS_EX_NOACTIVATE;
            return style;
        }
    }

    protected override void WndProc(ref Message message)
    {
        if (message.Msg == WM_MOUSEACTIVATE)
        {
            message.Result = MA_NOACTIVATEANDEAT;
            return;
        }
        base.WndProc(ref message);
    }

    private void PlaceBehind(Rectangle requested)
    {
        if (requested.Width < 200 || requested.Width > 7680 || requested.Height < 150 || requested.Height > 4320 ||
            requested.X < -32767 || requested.X > 32767 || requested.Y < -32767 || requested.Y > 32767)
            throw new ArgumentException("Invalid surface frame");
        // Moving to another monitor can apply a WM_DPICHANGED suggested size.
        // Reapply the physical frame once on that monitor, never expose a mismatch.
        for (int attempt = 0; attempt < 2; attempt++)
        {
            if (!SetWindowPos(Handle, HWND_BOTTOM, requested.X, requested.Y, requested.Width, requested.Height, SWP_NOACTIVATE))
                throw new Win32Exception(Marshal.GetLastWin32Error());
            if (Bounds == requested && RectangleToScreen(ClientRectangle) == requested)
                return;
        }
        throw new InvalidOperationException("Surface client and window bounds do not match the requested frame");
    }

    protected override void OnClientSizeChanged(EventArgs e)
    {
        base.OnClientSizeChanged(e);
        if (controller != null)
            controller.Bounds = ClientRectangle;
    }

    protected override void OnLocationChanged(EventArgs e)
    {
        base.OnLocationChanged(e);
        if (controller != null) controller.NotifyParentWindowPositionChanged();
    }

    private object PhysicalBounds()
    {
        Rectangle rect = RectangleToScreen(ClientRectangle);
#if NETFRAMEWORK
        uint dpi = GetDpiForWindow(Handle);
        if (dpi == 0) throw new InvalidOperationException("Missing window DPI");
#else
        int dpi = DeviceDpi;
#endif
        return new { x = rect.X, y = rect.Y, width = rect.Width, height = rect.Height, scale = dpi / 96.0 };
    }

    private bool Allowed(string url)
    {
        Uri uri;
        if (!Uri.TryCreate(url, UriKind.Absolute, out uri))
            return false;
        // Include redirects and frame navigations, not just the initial URL in the pipe request.
        try
        {
            foreach (var pattern in blocked)
                if (pattern.IsMatch(url.Trim()) || pattern.IsMatch(uri.AbsoluteUri)) return false;
        }
        catch (RegexMatchTimeoutException) { return false; }
        if (uri.Scheme == "https" || uri.Scheme == "http")
            return uri.Host.Length != 0 && uri.UserInfo.Length == 0;
        return launchArgs.Length >= 2 && url == launchArgs[1] &&
            url.StartsWith("file:///", StringComparison.Ordinal) && uri.IsFile && !uri.IsUnc &&
            uri.Query.Length == 0 && uri.Fragment.Length == 0 &&
            Path.GetFileName(uri.LocalPath) == "board.html";
    }

    private void RestrictBrowser(CoreWebView2 web)
    {
        var settings = web.Settings;
        settings.AreHostObjectsAllowed = false;
        settings.IsWebMessageEnabled = false;
        settings.AreDevToolsEnabled = false;
        settings.AreBrowserAcceleratorKeysEnabled = false;
        settings.AreDefaultContextMenusEnabled = false;
        settings.AreDefaultScriptDialogsEnabled = false;
        settings.IsBuiltInErrorPageEnabled = false;
        settings.IsPasswordAutosaveEnabled = false;
        settings.IsGeneralAutofillEnabled = false;

        web.NavigationStarting += (_, e) => e.Cancel = !Allowed(e.Uri);
        web.FrameNavigationStarting += (_, e) => e.Cancel = !Allowed(e.Uri);
        web.LaunchingExternalUriScheme += (_, e) => e.Cancel = true;
        web.NewWindowRequested += (_, e) => e.Handled = true;
        web.DownloadStarting += (_, e) => { e.Cancel = true; e.Handled = true; };
        web.PermissionRequested += (_, e) => e.State = CoreWebView2PermissionState.Deny;
        web.BasicAuthenticationRequested += (_, e) => e.Cancel = true;
        web.ClientCertificateRequested += (_, e) => { e.Cancel = true; e.Handled = true; };
        web.ServerCertificateErrorDetected += (_, e) => e.Action = CoreWebView2ServerCertificateErrorAction.Cancel;
        // With default dialogs off, returning without Accept dismisses script dialogs.
        web.ScriptDialogOpening += delegate { };
    }

    private async Task<CoreWebView2> CreateBrowserAsync()
    {
        // Creation isn't cancellable. Keep pumping the STA until we own the controller
        // so that even EOF halfway through creation goes through Close().
        var options = new CoreWebView2EnvironmentOptions { ExclusiveUserDataFolderAccess = true };
        environment = await CoreWebView2Environment.CreateAsync(userDataFolder: launchArgs[0], options: options);
        environment.BrowserProcessExited += delegate { browserExited.TrySetResult(true); };
        stopping.Token.ThrowIfCancellationRequested();
        controller = await environment.CreateCoreWebView2ControllerAsync(Handle);
        stopping.Token.ThrowIfCancellationRequested();
        controller.AllowExternalDrop = false;
        controller.MoveFocusRequested += (_, e) => e.Handled = true;
        controller.BoundsMode = CoreWebView2BoundsMode.UseRawPixels;
        controller.Bounds = ClientRectangle;
        controller.IsVisible = true;
        var web = controller.CoreWebView2;
        RestrictBrowser(web);
        return web;
    }

    private async Task<object> OpenAsync(Parameters parameters)
    {
        blocked = Array.ConvertAll(parameters.blocked, pattern => new Regex(
            @"\A" + Regex.Escape(pattern).Replace(@"\*", ".*") + @"\z",
            RegexOptions.CultureInvariant, TimeSpan.FromMilliseconds(100)));
        string url = parameters.url;
        if (!Allowed(url))
            throw new ArgumentException("Expected http(s) or the packaged board URL");
        if (launchArgs.Length == 0 || string.IsNullOrWhiteSpace(launchArgs[0]))
            throw new ArgumentException("Missing isolated WebView2 user data directory");

        if (String.IsNullOrWhiteSpace(parameters.title))
            throw new ArgumentException("Missing title");
        Text = parameters.title;
        var size = parameters.frame;
        var frame = new Rectangle(size.x, size.y, size.width, size.height);
        PlaceBehind(frame);
        CoreWebView2 web;
        try
        {
            web = await CreateBrowserAsync();
        }
        catch (Exception error)
        {
            stopping.Token.ThrowIfCancellationRequested();
            throw new InvalidOperationException("WebView2 initialization failed: " + error.Message, error);
        }

        await NavigateAsync(web, url);
        stopping.Token.ThrowIfCancellationRequested();
        PlaceBehind(frame);
        Opacity = 1;
        using (var process = System.Diagnostics.Process.GetCurrentProcess())
            return new { pid = process.Id, windowId = Handle.ToInt64(), title = Text };
    }

    private async Task NavigateAsync(CoreWebView2 web, string url)
    {
        if (!Allowed(url)) throw new ArgumentException("Navigation destination refused");
        stopping.Token.ThrowIfCancellationRequested();
        var loaded = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        ulong? navigationId = null;
        EventHandler<CoreWebView2NavigationStartingEventArgs> started = (_, e) =>
        {
            if (!navigationId.HasValue && String.Equals(e.Uri, url, StringComparison.Ordinal))
                navigationId = e.NavigationId;
        };
        EventHandler<CoreWebView2ProcessFailedEventArgs> failed = (_, e) =>
        {
            if (e.ProcessFailedKind == CoreWebView2ProcessFailedKind.BrowserProcessExited ||
                e.ProcessFailedKind == CoreWebView2ProcessFailedKind.RenderProcessExited)
                loaded.TrySetException(new InvalidOperationException("WebView2 exited during navigation"));
        };
        EventHandler<CoreWebView2NavigationCompletedEventArgs> completed = (_, e) =>
        {
            if (e.NavigationId != navigationId)
                return;
            if (e.IsSuccess)
                loaded.TrySetResult(true);
            else
                loaded.TrySetException(new InvalidOperationException("Navigation failed: " + e.WebErrorStatus));
        };
        web.NavigationStarting += started;
        web.NavigationCompleted += completed;
        web.ProcessFailed += failed;
        try
        {
            if (String.Equals(web.Source, url, StringComparison.Ordinal)) web.Reload();
            else web.Navigate(url);
            await WithDeadline(loaded.Task, 18);
        }
        catch (TimeoutException)
        {
            web.Stop();
            throw;
        }
        finally
        {
            web.NavigationStarting -= started;
            web.NavigationCompleted -= completed;
            web.ProcessFailed -= failed;
        }

        stopping.Token.ThrowIfCancellationRequested();
    }

    private async Task<object> DispatchAsync(string method, Parameters parameters)
    {
        if (controller == null)
        {
            if (method != "open")
                throw new InvalidOperationException("Expected open first");
            return await OpenAsync(parameters);
        }
        var web = controller.CoreWebView2;
        switch (method)
        {
            case "navigate":
                await NavigateAsync(web, parameters.url);
                return new { navigated = true, windowId = Handle.ToInt64() };
            case "bounds": return PhysicalBounds();
            case "audio": return new { playing = web.IsDocumentPlayingAudio };
            case "close": return new { closed = true };
            case "cdp":
                switch (parameters.name)
                {
                    case "Input.dispatchMouseEvent":
                    case "Input.dispatchKeyEvent":
                    case "Input.insertText":
                    case "Input.dispatchTouchEvent":
                    case "Page.captureScreenshot":
                        if (parameters.args == null) throw new ArgumentException("Missing CDP arguments");
                        var call = web.CallDevToolsProtocolMethodAsync(parameters.name, Encode(parameters.args));
                        return Decode<object>(await WithDeadline(call, 7));
                    default: throw new ArgumentException("Unsupported CDP method");
                }
            default: throw new ArgumentException("Unsupported surface method");
        }
    }

    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        if (!finished)
        {
            e.Cancel = true;
            stopping.Cancel();
        }
        base.OnFormClosing(e);
    }

    protected override async void OnShown(EventArgs e)
    {
        base.OnShown(e);
        // Application.Run has installed the WinForms synchronization context.
        try
        {
            await ServeAsync();
        }
        catch (IOException) { } // The parent closed stdout.
        catch (Exception)
        {
            if (!stopping.IsCancellationRequested) Environment.ExitCode = 1;
        }
        stopping.Cancel();
        var browser = controller;
        controller = null;
        try
        {
            if (browser != null) browser.Close();
        }
        catch (COMException) { } // The browser process may already have exited.
        if (environment != null)
            await Task.WhenAny(browserExited.Task, Task.Delay(TimeSpan.FromSeconds(3)));
        finished = true;
        Close();
    }
}
}

// Windows 10 build 20348+. The only endpoint here is the virtual process
// loopback endpoint. Never fall back to an endpoint mix or an input device.
export const PROCESS_LOOPBACK = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
try {
Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;

[ComImport, Guid("72A22D78-CDE4-431D-B8CC-843A71199B6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IActivation {
  void GetActivateResult(out int status, [MarshalAs(UnmanagedType.IUnknown)] out object instance);
}
[ComVisible(true), Guid("41D949AB-9862-444A-80F6-C261334DA5EB"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface ICompletion { void ActivateCompleted(IActivation operation); }
// Activation completes on a system MTA thread. The callback shares only its result and a wait handle.
[ComVisible(true), Guid("94EA2B94-E9CC-49E0-C0FF-EE64CA8F5B90"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
public interface IAgileObject {}
[ComImport, Guid("1CB9AD4C-DBFA-4C32-B178-C2F568A703B2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface IAudioClient {
  void Initialize(int mode, uint flags, long duration, long periodicity, ref Wave format, IntPtr session);
  void GetBufferSize();
  void GetStreamLatency();
  void GetCurrentPadding();
  void IsFormatSupported();
  void GetMixFormat();
  void GetDevicePeriod();
  void Start();
  void Stop();
  void Reset();
  void SetEventHandle();
  void GetService(ref Guid iid, [MarshalAs(UnmanagedType.Interface)] out ICapture capture);
}
[ComImport, Guid("C8ADBD64-E71E-48A0-A4DE-185C395CD317"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
interface ICapture {
  void GetBuffer(out IntPtr data, out uint frames, out uint flags, out ulong position, out ulong qpc);
  void ReleaseBuffer(uint frames);
  void GetNextPacketSize(out uint frames);
}
[StructLayout(LayoutKind.Sequential, Pack=2)]
struct Wave {
  public ushort tag, channels;
  public uint rate, bytes;
  public ushort align, bits, extra;
}
[StructLayout(LayoutKind.Explicit)]
struct Variant {
  [FieldOffset(0)] public ushort type;
  [FieldOffset(8)] public uint size;
  [FieldOffset(16)] public IntPtr data;
}

[ComVisible(true), ClassInterface(ClassInterfaceType.None)]
public sealed class AppAudio : ICompletion, IAgileObject {
  public static string Phase = "target validation";
  [DllImport("Mmdevapi.dll", ExactSpelling=true, CharSet=CharSet.Unicode)]
  static extern int ActivateAudioInterfaceAsync(string device, ref Guid iid, ref Variant parameters,
    ICompletion callback, out IActivation operation);
  [DllImport("user32")] static extern uint GetWindowThreadProcessId(IntPtr window, out uint pid);
  [DllImport("user32")] static extern IntPtr GetAncestor(IntPtr window, uint flags);
  [DllImport("kernel32")] static extern IntPtr CreateToolhelp32Snapshot(uint flags, uint pid);
  [DllImport("kernel32", SetLastError=true)] static extern bool Process32FirstW(IntPtr snapshot, IntPtr row);
  [DllImport("kernel32", SetLastError=true)] static extern bool Process32NextW(IntPtr snapshot, IntPtr row);
  [DllImport("kernel32")] static extern bool CloseHandle(IntPtr handle);
  readonly ManualResetEvent activated = new ManualResetEvent(false);
  IAudioClient client;
  Exception failure;
  public void ActivateCompleted(IActivation operation) {
    try {
      int status; object instance;
      operation.GetActivateResult(out status, out instance);
      Marshal.ThrowExceptionForHR(status);
      client = (IAudioClient)instance;
    } catch (Exception e) { failure = e; }
    finally { activated.Set(); }
  }
  void Activate(int pid) {
    // AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK, PID, INCLUDE_TARGET_PROCESS_TREE.
    IntPtr blob = Marshal.AllocCoTaskMem(12);
    try {
      Marshal.Copy(new int[] { 1, pid, 0 }, 0, blob, 3);
      var variant = new Variant { type=65, size=12, data=blob }; // VT_BLOB
      Guid iid = typeof(IAudioClient).GUID;
      IActivation operation;
      Phase = "process loopback activation";
      Marshal.ThrowExceptionForHR(ActivateAudioInterfaceAsync(@"VAD\Process_Loopback", ref iid,
        ref variant, this, out operation));
      Phase = "activation completion";
      if (!activated.WaitOne(5000)) throw new TimeoutException("WASAPI activation timed out");
      GC.KeepAlive(operation);
      if (failure != null) throw failure;
    } finally { Marshal.FreeCoTaskMem(blob); }
  }
  // Process loopback includes descendants. Restrict this recorder to a single
  // process, rejecting the whole recording when a child appears.
  static void Check(Process process, IntPtr window) {
    uint pid;
    if (process.HasExited || GetAncestor(window, 2) != window ||
        GetWindowThreadProcessId(window, out pid) == 0 || pid != process.Id)
      throw new InvalidOperationException("Audio target changed");
    IntPtr snapshot = CreateToolhelp32Snapshot(2, 0);
    if (snapshot == new IntPtr(-1)) throw new InvalidOperationException("Audio process check failed");
    IntPtr row = Marshal.AllocHGlobal(568); // x64 PROCESSENTRY32W
    try {
      Marshal.WriteInt32(row, 568);
      if (!Process32FirstW(snapshot, row)) throw new InvalidOperationException("Audio process list unavailable");
      do {
        if (Marshal.ReadInt32(row, 32) == process.Id)
          throw new InvalidOperationException("Audio requires a single-process app without children");
      } while (Process32NextW(snapshot, row));
      if (Marshal.GetLastWin32Error() != 18) throw new InvalidOperationException("Incomplete process list");
    } finally { Marshal.FreeHGlobal(row); CloseHandle(snapshot); }
  }
  public void Record(int pid, long hwnd, string path, int seconds) {
    if (IntPtr.Size != 8 || pid <= 0 || hwnd <= 0 || seconds < 1 || seconds > 600)
      throw new ArgumentException("Invalid target or unsupported architecture");
    IntPtr window = new IntPtr(hwnd);
    using (var process = Process.GetProcessById(pid))
    using (var file = new FileStream(path, FileMode.CreateNew, FileAccess.Write, FileShare.None)) {
      Check(process, window);
      Activate(pid);
      // Request IEEE float. The system's integer converter dithers even digital silence.
      var format = new Wave { tag=3, channels=2, rate=48000, bytes=384000, align=8, bits=32 };
      Phase = "48 kHz client initialization";
      client.Initialize(0, 0x80020000, 2000000, 0, ref format, IntPtr.Zero);
      Guid service = typeof(ICapture).GUID;
      ICapture capture;
      Phase = "capture service";
      client.GetService(ref service, out capture);
      Phase = "target revalidation";
      Console.WriteLine("AUDIO_PREPARED");
      if (Console.ReadLine() != "begin") throw new OperationCanceledException("Audio cancelled before start");
      var stop = Task.Run(() => Console.ReadLine());
      var buffer = new byte[192000];
      var samples = new float[buffer.Length / 2];
      Check(process, window);
      double origin = Stopwatch.GetTimestamp() * 10000000.0 / Stopwatch.Frequency;
      var clock = Stopwatch.StartNew();
      Phase = "client start";
      client.Start();
      try {
        Phase = "packet capture";
        Console.WriteLine("AUDIO_READY");
        long checkAt = 100;
        while (true) {
          bool ending = stop.Wait(5);
          if (clock.Elapsed.TotalSeconds > seconds + 3) throw new TimeoutException("Audio deadline exceeded");
          if (clock.ElapsedMilliseconds >= checkAt) {
            Check(process, window);
            checkAt = clock.ElapsedMilliseconds + 100;
          }
          uint frames;
          while (true) {
            capture.GetNextPacketSize(out frames);
            if (frames == 0) break;
            IntPtr data; uint flags; ulong position, qpc;
            capture.GetBuffer(out data, out frames, out flags, out position, out qpc);
            try {
              int bytes = checked((int)frames * 4);
              if (bytes > buffer.Length) throw new InvalidDataException("Invalid audio packet");
              if ((flags & 2) != 0) Array.Clear(buffer, 0, bytes);
              else {
                Marshal.Copy(data, samples, 0, bytes / 2);
                for (int i = 0; i < bytes / 2; i++) {
                  double value = Math.Round(samples[i] * 32768.0);
                  short pcm = (short)Math.Max(-32768, Math.Min(32767, value));
                  buffer[i*2] = (byte)pcm;
                  buffer[i*2+1] = (byte)(pcm >> 8);
                }
              }
              // QPC is in 100 ns units. Preserve gaps, including silence before the first packet.
              long sample = (long)((qpc - origin) * 0.0048);
              if ((flags & 4) == 0 && sample > file.Position / 4 + 240 &&
                  sample <= clock.Elapsed.TotalSeconds * 48000 + 4800) file.Position = sample * 4;
              if (file.Position + bytes > (seconds + 4) * 192000L) throw new InvalidDataException("Audio overflow");
              file.Write(buffer, 0, bytes);
            } finally { capture.ReleaseBuffer(frames); }
          }
          if (ending) break;
        }
        Check(process, window);
      } finally { client.Stop(); }
    }
  }
}
'@
[AppAudio]::new().Record([int]$env:OC_AUDIO_PID,[long]$env:OC_AUDIO_HWND,$env:OC_AUDIO_FILE,[int]$env:OC_AUDIO_SECONDS)
[Console]::WriteLine('AUDIO_DONE')
} catch {
  $stage = if ('AppAudio' -as [type]) { [AppAudio]::Phase } else { 'helper compilation' }
  [Console]::WriteLine('AUDIO_ERROR ' + $stage + ': ' + $_.Exception.GetBaseException().Message)
  exit 1
}`;

using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.IO;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
#if NETFRAMEWORK
using System.Web.Script.Serialization;
#else
using System.Text.Json;
#endif

namespace OpenCuaSurface
{
internal sealed partial class Program
{
    // Keep the wire keys identical for the framework and SDK builds.
    public sealed class Frame
    {
        public int x { get; set; }
        public int y { get; set; }
        public int width { get; set; }
        public int height { get; set; }
    }

    public sealed class Parameters
    {
        public string url { get; set; }
        public string[] blocked { get; set; }
        public string title { get; set; }
        public string name { get; set; }
        public Frame frame { get; set; }
        public Dictionary<string, object> args { get; set; }
        public Parameters()
        {
            url = title = name = "";
            blocked = new string[0];
            frame = new Frame();
            args = new Dictionary<string, object>();
        }
    }

    public sealed class Request
    {
        public long id { get; set; }
        public string method { get; set; }
        public Parameters @params { get; set; }
        public Request()
        {
            method = "";
            @params = new Parameters();
        }
    }

#if NETFRAMEWORK
    private readonly JavaScriptSerializer json = new JavaScriptSerializer { MaxJsonLength = 128 * 1024 * 1024 };
    private string Encode(object value) { return json.Serialize(value); }
    private T Decode<T>(string line) { return json.Deserialize<T>(line); }
#else
    private static string Encode(object value) => JsonSerializer.Serialize(value);
    private static T Decode<T>(string line) => JsonSerializer.Deserialize<T>(line)
        ?? throw new InvalidDataException("Missing JSON payload");
#endif

    private async Task<T> WithDeadline<T>(Task<T> task, int seconds)
    {
        using (var timer = CancellationTokenSource.CreateLinkedTokenSource(stopping.Token))
        {
            var delay = Task.Delay(TimeSpan.FromSeconds(seconds), timer.Token);
            var first = await Task.WhenAny(task, delay);
            timer.Cancel();
            stopping.Token.ThrowIfCancellationRequested();
            if (first != task) throw new TimeoutException("WebView2 operation timed out");
            return await task;
        }
    }

    // Read independently of the STA: EOF must interrupt navigation as well as idle reads.
    private void ReadRequests(BlockingCollection<string> requests)
    {
        try
        {
            using (var input = new StreamReader(Console.OpenStandardInput(), Encoding.UTF8))
            {
                string line;
                while (!stopping.IsCancellationRequested && (line = input.ReadLine()) != null)
                    if (!requests.TryAdd(line)) break;
            }
        }
        catch (IOException) { }
        finally { stopping.Cancel(); }
    }

    private async Task ServeAsync()
    {
        var requests = new BlockingCollection<string>(32);
        var reader = new Thread(() => ReadRequests(requests)) { IsBackground = true };
        reader.Start();
        using (var output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false)) { AutoFlush = true })
        {
            while (!stopping.IsCancellationRequested)
            {
                var line = await Task.Run(() => requests.Take(stopping.Token));
                stopping.Token.ThrowIfCancellationRequested();
                long? id = null;
                bool opening = controller == null;
                bool exit;
                string response;
                try
                {
                    var request = Decode<Request>(line);
                    if (request.id <= 0 || request.@params == null) throw new ArgumentException("Invalid request");
                    id = request.id;
                    var result = await DispatchAsync(request.method, request.@params);
                    response = Encode(new { id, result });
                    exit = request.method == "close";
                }
                catch (Exception error)
                {
                    stopping.Token.ThrowIfCancellationRequested();
                    response = Encode(new { id, error = error.Message });
                    exit = opening;
                    if (opening) Environment.ExitCode = 1;
                }
                await output.WriteLineAsync(response);
                if (exit) break;
            }
        }
    }
}
}

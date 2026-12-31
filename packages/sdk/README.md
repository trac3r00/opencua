# @opencua/sdk

High-level TypeScript SDK for native macOS and Windows computer-use automation with OpenCUA.

## Features

- **Cross-platform lazy loading:** importing `@opencua/sdk` never loads macOS FFI bindings (`koffi`, `node-mac-permissions`) on Windows. On `darwin` it dispatches to `@opencua/core`; on `win32` it dispatches to `@opencua/core/windows` (Windows UI Automation + Win32 persistent `-STA` PowerShell worker with `windowsHide: true`). Inject a custom `ComputerInterface` for fast, desktop-free tests.
- **Scoped app sessions:** `client.app("Notes")` / `client.app("notepad.exe")` resolves by name, bundle ID, `.app` or `.exe` filename, partial name, or PID and runs every mutating action inside `withTargetedApp` with observation-currency checks.
- **Indexed observations:** `Observation` builds a lazy `ObservationIndex` (O(1) `byId`/`byRole`/exact-label lookups + packed 24-bit ASCII trigram inverted indices) matching `@opencua/core`'s `matchElements` semantics bit-for-bit.
- **Stop-switch safety:** Windows checks the shared `StopSwitch` by default. A custom `StopStatusSource` can also stop input. On other platforms pass a switch explicitly. While stopped, new SDK mutations throw `SdkError("USER_STOPPED")` and reads remain available. See [Windows takeover and resume](../../docs/windows.md#take-control-and-give-it-back).
- **Reactive waits, batches, and parallel lanes:** `session.waitFor()`, `session.run(steps)` with `expect` checks, and `client.parallel(lanes)` backed by `HandsCoordinator` + `withCursorIdentity`.

## Quickstart

```ts
import { createOpenCUA, StopSwitch } from "@opencua/sdk";

const cua = createOpenCUA({
	delivery: "background",
	stopSwitch: new StopSwitch(),
});

try {
	const notes = await cua.app("Notes");
	const obs = await notes.observe();

	const saveBtn = obs.find({ role: "button", label: "Save" });
	if (saveBtn) {
		await notes.click(saveBtn.element.id);
	}

	const batch = await notes.run([
		{ kind: "type", text: "Hello from @opencua/sdk" },
		{ kind: "press", chord: "cmd+s", expect: { absent: { label: "Unsaved" } } },
	]);
} finally {
	await cua.close();
}
```

### Window gestures

Use `await session.hover(target)` to move without clicking and `await session.pinch(1.5, { target, duration: 120 })`
to zoom in. Omit `target` for the window centre. A target is an observed element id, a query or an
`{x,y}` point in screenshot pixels. Pinch requires driver support, a finite scale in (0, 10] and,
if supplied, a duration between 0 and 30,000 milliseconds. Both actions also work in `session.run`:

```ts
const viewer = await cua.app("Preview", { windowId });
await viewer.observe();
await viewer.run([
	{ kind: "hover", target: { label: "Zoom In" } },
	{ kind: "pinch", scale: 1.5 },
]);
```

Use a different session to change a pinned window. Batch expectations re-read the observed
window; `absent` fails if the window tree is incomplete. An input completing does not prove
that the app changed its zoom level.

## Live window stream

`session.live(options)` is an opt-in, local, bounded stream of one window. Nothing is read until you iterate it, and
frames stay in your process. Each frame is a guarded `observe()` of the bound window (the session's window, else the
latest observed window, else the first frame's): it carries the image, the accessibility diff from the previous frame
(`changes`), `capturedAt`/`elapsedMs`/`captureMs`/`skippedTicks`, and the window id and title.

```ts
const preview = await cua.app("Preview", { windowId });
const stream = preview.live({ intervalMs: 1000, maxDurationMs: 30_000, signal });
for await (const frame of stream) {
	if (frame.changes?.summary.changed) console.log(frame.elapsedMs, frame.changes.summary);
}
console.log(stream.endReason); // "frames" | "duration" | "stopped" | "aborted" | "user-stopped" | "handoff" | "error"
```

- Default `delivery: "pull"`: the next frame is read only when you ask for it. A newer observation or action can
  invalidate the previous frame's element ids. Ticks a slow consumer missed are counted in `skippedTicks`,
  never queued. Overlapping `next()` calls are serialized.
- Bounded: `maxDurationMs` defaults to 60 s, capped at one hour; `maxFrames` is optional. A read that returns after
  the deadline, or after `stop()` or an abort, is dropped. `stop()`, `break`, the `signal` and the stop switch end it.
- Guarded: a read of another pid, app or window, or one not bound to a window, ends the stream with
  `SdkError("OBSERVATION_REQUIRED")`. One stream runs per session at a time (`STREAM_ACTIVE`).

For a quiet window, set `maxIntervalMs` above a positive `intervalMs` to double the gap between identical reads,
up to that cap in whole ticks. A change returns to the base cadence. A change during a gap, including a new
prompt, is detected on the next read. Omit the cap for fixed-rate capture.

Use `delivery: "latest"` for a slow consumer. The stream keeps probing, replaces pending changes with
the newest one and preserves handoff frames. `maxFrames` counts deliveries. These snapshots are for
perception, not input: use a separate action session or end the stream and observe again for fresh IDs.

For a trusted local worker, `forwardSharedFrames` publishes a reusable `SharedArrayBuffer` slot.
The callback must await the worker's acknowledgement before returning. In the worker, use
`new SharedFrameReader()` and call `reader.read(frame)` for each descriptor. An expired descriptor
returns `undefined`. Call `reader.reset()` on shutdown; copy bytes before retaining them across reads.

```ts
import { forwardSharedFrames } from "@opencua/sdk";

await forwardSharedFrames(
  preview.live({ delivery: "latest", intervalMs: 100, maxIntervalMs: 400, onlyOnChange: true, signal }),
  sendAndAwaitWorkerAck,
  { consent: hasLocalSharingConsent },
);
```

Supply the callback and consent check in your application. By default, updates are ranges of encoded
bytes, not image coordinates. Supply `decodeRgba` for pixel rectangles. Skipped deliveries resync
from the full slot. This is a local SDK path, not shared memory across MCP processes.

To hand frames to a video model, pass a session you created to `forwardLiveVideo`. It sends each frame's captured
image unchanged as `sendRealtimeInput({ video: { data: base64, mimeType } })`, which is the Gemini Live realtime
input shape, and awaits each send before requesting the next delivery. Nothing is sent unless you call it. Only forward
a window whose contents may be shared with the provider. Check the session's supported image formats and
[frame rate](https://ai.google.dev/gemini-api/docs/live-api). The caller owns the connection.

```ts
import { forwardLiveVideo, type AppSession, type RealtimeVideoSession } from "@opencua/sdk";

async function shareWindow(app: AppSession, live: RealtimeVideoSession, signal: AbortSignal) {
	return forwardLiveVideo(app.live({ intervalMs: 1000, maxDurationMs: 60_000, signal }), live);
}
```

### Custom forwarding with `stream.canForward()`

`forwardLiveVideo` already calls `canForward()` before each send. If you send frames yourself,
call this synchronous method after the last `await`, immediately before sending. It returns `false`
if the stream has ended, or if an abort or the configured stop switch ends it during the check.
Read `stream.endReason` for the reason. Start a new stream to resume.

`true` is not permission to share a window. Check consent separately and handle frames that need
human intervention. The check cannot recall a send already in progress.

```ts
const stream = preview.live({ signal, stopOnHandoff: true });
for await (const frame of stream) {
	if (frame.needsHandoff) break;
	if (!frame.image) continue;
	if (!(await hasSharingConsent())) break;
	if (!stream.canForward()) break;
	await sendImage(frame.image);
}
```

Here `hasSharingConsent` and `sendImage` are callbacks supplied by your application.

## Agents and AI models (through the OpenCUA server)

An agent that is not an MCP host can still use OpenCUA: `connectOpenCUA` starts the installed OpenCUA server over
stdio, whose signed helper already holds the macOS Accessibility and Screen Recording grants. Hand its tools to any
model and run the model's tool calls; `harness` names your agent, and OpenCUA labels its cursor with that name.

```ts
import Anthropic from "@anthropic-ai/sdk";
import { anthropicToolResult, connectOpenCUA, runToolCall, toAnthropicTools } from "@opencua/sdk";

const cua = await connectOpenCUA({ harness: "My Agent", env: { OPENCUA_DELIVERY: "background" } });
const model = new Anthropic();
const messages: Anthropic.MessageParam[] = [{ role: "user", content: "What windows are on my screen?" }];
try {
	for (;;) {
		const reply = await model.messages.create({
			model: "claude-sonnet-4-5",
			max_tokens: 2048,
			tools: toAnthropicTools(cua.tools),
			messages,
		});
		messages.push({ role: "assistant", content: reply.content });
		const calls = reply.content.filter((block) => block.type === "tool_use");
		if (calls.length === 0) break;
		const results = [];
		for (const call of calls) {
			results.push(anthropicToolResult(call.id, await runToolCall(cua, { name: call.name, input: call.input })));
		}
		messages.push({ role: "user", content: results });
	}
} finally {
	await cua.close();
}
```

For OpenAI, pass `toOpenAITools(cua.tools)` as `tools`, run each `tool_calls` entry with
`runToolCall(cua, { name: call.function.name, arguments: call.function.arguments })`, and answer it with
`openAIToolMessage(call.id, outcome)`.

- `runToolCall` never throws: an unknown tool, arguments that are not a JSON object, a refusal, a timeout or a server
  that exited all come back as `{ isError: true, text }` the model can act on.
- Each request is bounded by `timeoutMs` (default 120 s); a server that exits rejects what is pending at once.
- The tool list reloads by itself when the server announces a change (it restarts after an update).
- `defaultServerCommand()` picks `OPENCUA_MCP_COMMAND`, else the installed helper in `~/.opencua/app` (`.app` bundle on macOS; `opencua-mcp.exe` or `server.js` via `process.execPath` under `%USERPROFILE%\.opencua\app` on Windows), else `opencua-mcp` on `PATH`; pass `command` and `args` to start another build. On Windows, `connectOpenCUA` hides child console windows (`windowsHide: true`) and handles `.cmd`/`.bat` shims safely.
- `get_app_state` with `app: "screen"` reads the whole display under the person's pointer (`"screen:<display_id>"`
  for another display): the windows drawn on it front to back, and its image when asked. `click` and `scroll` with
  x and y on a screen reach the app window frontmost there, through that app's own checks.

## Parallel multi-app lanes

```ts
const result = await cua.parallel([
	{
		id: "notes",
		app: "Notes",
		hand: "left",
		cursorLabel: "writer",
		run: async (session) => {
			await session.observe();
			await session.type("Drafting...");
		},
	},
	{
		id: "safari",
		app: "Safari",
		hand: "right",
		cursorLabel: "researcher",
		run: async (session) => {
			const state = await session.observe();
			return state.byRole("link").length;
		},
	},
]);
```

## Windows setup and testing

Prerequisites: Node.js >= 20, pnpm 10, Bun 1.4.4, and Windows PowerShell 5.1 (`powershell.exe`). `--ignore-scripts` skips macOS-only native build scripts (`node-mac-permissions`); no Windows native build step is required.

```powershell
pnpm install --frozen-lockfile --ignore-scripts
pnpm --filter @opencua/core build:ts
pnpm --filter @opencua/sdk build
pnpm --filter @opencua/mcp build
pnpm --filter @opencua/sdk test
node scripts/verify-windows-helpers.mjs
```

In an interactive Windows session, check two nonactivating, offscreen test windows in the same process. The check uses the built MCP server and SDK, verifies concurrent worker edits and Korean text, window-specific mouse messages, and invalid-handle refusals. It does not use Notepad or change the clipboard. It monitors fixture activation and samples the foreground HWND and OS pointer every 50 ms. External desktop changes make that check inconclusive. It checks the cursor paint request, not the visible overlay.

```powershell
node scripts/verify-windows-sdk.mjs
```

The fixture counts native menu commands delivered by the SDK, MCP and `run_script` independently of their replies. See [native menu commands](../../docs/windows.md#native-menu-commands-without-opening-the-menu) for `observe({appOnly:true})`, `menu()` and the limits of the menu-only mode. The fixture also verifies that `record_window` produces a new video-only MOV without an external encoder. See [Recording one window](../../docs/windows.md#recording-one-window) for the optional independent decoder check.

`packages/mcp/dist/server.js` selects the Windows UI Automation server on `win32`. Start with `get_capabilities`: the exposed tools and native limits differ by platform. See [Windows agent workflows](../../docs/windows.md).

## Testing without touching the desktop

```ts
import { createOpenCUA } from "@opencua/sdk";

const cua = createOpenCUA({ computer: fakeComputer });
const session = await cua.app("Notes");
const obs = await session.observe();
```

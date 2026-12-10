# @opencua/sdk

High-level TypeScript SDK for native macOS computer-use automation with OpenCUA.

## Features

- **Lazy native loading:** importing `@opencua/sdk` does not load macOS FFI bindings (`koffi`) until a live `MacOSHostComputer` is requested. Inject a custom `ComputerInterface` for fast, desktop-free tests.
- **Scoped app sessions:** `client.app("Notes")` resolves by name, bundle ID, `.app` filename, partial name, or PID and runs every mutating action inside `withTargetedApp` with observation-currency checks.
- **Indexed observations:** `Observation` builds a lazy `ObservationIndex` (O(1) `byId`/`byRole`/exact-label lookups + packed 24-bit ASCII trigram inverted indices) matching `@opencua/core`'s `matchElements` semantics bit-for-bit.
- **Stop-switch safety:** pass a `StopSwitch` (or custom `StopStatusSource`) so every mutating action throws `SdkError("USER_STOPPED")` while reads keep working.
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
- `defaultServerCommand()` picks `OPENCUA_MCP_COMMAND`, else the installed helper in `~/.opencua/app`, else
  `opencua-mcp` on `PATH`; pass `command` and `args` to start another build.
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

## Testing without touching the desktop

```ts
import { createOpenCUA } from "@opencua/sdk";

const cua = createOpenCUA({ computer: fakeComputer });
const session = await cua.app("Notes");
const obs = await session.observe();
```

# What an MCP call costs (2026-12-15)

Question asked: "MCP feels slow; is there a faster way to drive OpenCUA?"

## Method

- Dev checkout `release/v0.5.0` (ab98013 plus this run's changes), MCP server started through the signed helper
  (`packages/mcp/dist/opencua-mcp.app` + `dist/server.js`), a separate local stdio JSON-RPC client, warm server.
- macOS, Apple M1 Pro. The screen was locked. Reads only, not a benchmark of an interactive Finder window.
- Client time = from writing the request line to parsing the reply line.

## Results

| Case | Runs | p50 | p95 |
| --- | --- | --- | --- |
| `get_tool_usage` (small control request) | 30 | 1.23 ms | 1.83 ms |
| `get_app_state` Finder, `profile: "fast"` | 20 | 56.8 ms | 69.9 ms |
| 5 × `get_app_state` Finder, separate calls | 5 | 288.4 ms | |
| 5 × `observe` in one `run_script` | 5 | 341.5 ms | |

Server start: `initialize` answered in 20-24 ms on a warm helper (start cache), 514 ms on the first start of the
session.

## What this means

- The control includes dispatch and serialization. It neither isolates transport cost nor bounds savings for large payloads.
- Five script observations took longer here. The two paths use different options, so this is not a controlled speedup test.
  A script can still remove model round trips by testing a condition locally and returning only the decision.
- Use `run_steps` for known steps, `app.watch` for transitions, and the action reply's token for the next action.
  For a custom agent, compare the warm read-only CLI socket (`packages/cli/src/daemon.ts`) with the in-process
  SDK (`packages/sdk/src/client.ts`). The latter avoids stdio but puts host permissions in the embedding process.

## Not measured here

- No matched daemon or SDK run was made. Verify equivalent grants, target window, payload and successful outcomes before comparing.
- Model-turn time: depends on the model and harness; not measured in this run.

# Subagents, workers, and virtual cursors

One coordinator owns the task and the final verification. Subagents are optional: use them
only when two or more **independent** targets can make progress at the same time. A single
form, a single document, or a sequence whose next step depends on the last is faster with one
`run_steps` or `run_script` call.

## Desktop apps

1. The coordinator assigns each worker its own app, or its own window of an app, with
   `manage_workers {op: "assign", assignments: [{worker_id, task, app, window_id?}, ...]}`.
   `window_id` comes from `list_windows`; without it the worker holds the whole app. Two workers
   never share a window. The answer carries each worker's `cursor_id`, its observation, and its
   one-use token.
2. The coordinator spawns one host subagent per assignment. Pass only that worker's
   `worker_id`, token, app, task, and expected outcome. A worker id is attribution, not
   authentication; every worker still uses the coordinator's MCP session.
3. A worker refreshes only through `manage_workers {op: "observe", worker_id}` and mutates only
   through `run_worker` with its current token. It must not call `get_app_state` or any other
   unscoped observation on its app, because that replaces its token.
4. Workers return what they dispatched, what they independently read back, any refusal, and
   any remaining uncertainty. The coordinator verifies the combined outcome itself before
   releasing owners with `manage_workers {op: "release", worker_id}`.

The host spawns the language-model agents; the MCP server supplies bounded execution and
cursor ownership. Use one shared server session. Attended input remains serialized; background
apps and windows can run concurrently. Two windows of one app may go to two workers, each with its
`window_id`; their input steps into that app take turns, because keys reach the app's key window and a
click can change which window that is. A worker that only reads another window still needs its own `window_id`.

Agents that each run their own server can share one app the same way, one window each. Every input
action, `run_steps`/`run_worker` batch or `run_script` waits for that app's input turn (first come,
first served, up to 20 s), makes its own window key without activating the app, acts, and lets go; a
sheet you opened stays on your window and takes your keys again on your next turn. `APP_TURN_BUSY`
means another agent's batch is still running and nothing was sent: retry. On a shared app keep batches
and scripts short, put steps that must not be interleaved in one batch, and never count on the app's
focus staying on your window between calls. The person's own front app is never switched for you.

A window belongs to one session at a time, across servers. The first session that observes a window
for a token, acts on it, or opens it holds it; `list_windows` shows another session's windows as
`leased_to`. `WINDOW_LEASED` means the window is another session's and nothing was sent: do not retry on
it, work in a window of your own (`open_app` with a file or folder, or the app's File > New, then pass
its `window_id`). A window or panel your own action opened is yours from the reply that names it, so two
sessions that each run File > Open get a panel each. Call `manage_workers` `release_session` to hand
your windows back before you finish; they are also freed when your session ends.

All agents share one system clipboard and Finder's single undo stack. Put a copy and its paste in
one batch where you can; a paste after another agent's copy is refused (copy again). Do not use
Edit > Undo in Finder while other agents work there: it undoes Finder's latest action, which may be
another agent's move, and another agent's Undo can silently revert yours, so read the folder back
after a move before reporting it done.

### Prompt template

```text
You own worker "<worker_id>" for app "<app>". Your assignment token is "<token>".
Task: <task>. Expected observable outcome: <outcome>.
Use only manage_workers(op: "observe", worker_id: "<worker_id>") to refresh and
run_worker(worker_id, observation_token, steps, expect) to act. Do not observe or
mutate any other app. Do not reuse a token. Stop on refusal or uncertainty and report
the exact message, completed steps, and what you could verify. Return the read-back
value or visible result, not a claim that the action was dispatched.
```

### Host examples

`get_capabilities` reports `host` (the connected harness, from the client's initialize
`clientInfo` or its environment) and `host.workers`; every `manage_workers` assign answer repeats
it as `spawn`. `concurrent: true` means background delivery lets workers on distinct apps act at
the same time; `false` (attended) serializes their input, so extra workers only add overhead.
Start every worker in one round so they overlap. Worker refreshes omit screenshots unless
`include_screenshot: true`, which keeps rounds fast and cheap.

| `host.name` | How to start one worker per assignment |
|---|---|
| `omo` | One `task` call with a `tasks` batch and `run_in_background: true`, one item per worker; join, verify, then release. |
| `claude-code` | One `Task` (Agent) subagent per assignment, all launched in the same message; collect, verify, then release. |
| `codex` | Its subagent/worker facility when the build has one, keeping one MCP session; otherwise one `run_parallel` call per round. |
| `hermes`, `openclaw` | The host's delegation channel with the same prompt and worker identity. |
| `gemini`, `cursor`, `unknown` | The host's own spawn tool if it has one; otherwise one `run_parallel` call per round. |

If the host cannot spawn subagents, keep the coordinator as the only actor and use
`run_parallel` for independent apps.

## Bounds and recovery

- Keep desktop workers at the number of independent apps.
- Cancel or release a worker that stalls. Never take its token or app while it is busy.
- A stale token is refreshed by that worker's own `op: "observe"`, not by a coordinator-wide
  observation.
- A restarted app invalidates ownership; release and reassign.

# Usage reference

Use guarded MCP for autonomous desktop tasks. CLI and programmatic calls are low-level
interfaces; they do not enforce the MCP context-token workflow. Never use them to bypass a
paused or denied MCP action.

## Guarded MCP workflow

Build core and MCP, then let the harness own the stdio process:

```bash
pnpm --filter @opencua/core --filter @opencua/mcp build
node packages/mcp/dist/server.js
```

Explicitly name the target app; no whitelist is required by default. The optional app restriction
is host-controlled: unset permits named apps, while explicitly empty denies inspection/input; see
[harness configuration](harnesses.md). Do not send debugging text to stdout when launching
an MCP server: stdout carries its protocol.

Read-only tools:

- `list_apps`: inventory of running apps; no authorization implied.
- `list_displays` (full toolset): every display (id, main, bounds, scale, shown Space, whether
  it holds the person's pointer) and the frontmost app; posts no input.
- `get_app_state`: screenshot, AX elements and current context for the named app.
  Optional `diff_only` returns only what changed since the previous observation of that app
  (the `axChanges` list) instead of the whole tree; the first observation of an app is
  always the full tree, because element `id`s come from it. `include_screenshot: false`
  skips the image and keeps element geometry, which is the cheapest re-index before an
  element action. `max_elements` caps a very large tree; when the walk stops at the budget
  the answer sets `elementsTruncated` and a `note`, and a walk at a different budget is
  treated as a fresh baseline rather than diffed against a differently truncated tree.
  `subtree_of: <element id>` observes only that element's branch, under the ids its elements
  already have, which is the cheap way into a capped or very large tree.
  `include_menu_bar: true` adds application menus when the task needs them, as `menu_bar`:
  each menu's item titles under its title (a submenu is `{title: [items]}`), which are the
  paths `invoke_menu` takes. A table leaves out elements scrolled out of the window's view
  past the first 60 and counts them (`elements_out_of_view_omitted`): `find_elements` still
  searches them, and `max_elements` lists every one. It also leaves out what only repeats: an
  unlabelled wrapper around one element, and text that says what the control beside it says.
  Of many elements that say the same (the kind cell of every file, the checkbox of every
  reminder) it lists three and names the rest by id in one row (`1054,1058,1062-1064`), each
  still named among its own parent's `children`. A frame is `x,y,w,h` for an element that
  holds others and `x,y`, its centre, for one that holds none. An element keeps its id across
  reads for as long as it is there; a gone or relabelled element's id is refused, never reused. The answer leads with its
  `observation_token`, names the window it scoped to (`windowId`, `windowTitle`) and lists
  the app's other named windows by id and title (`windowCandidates`); `window_id` observes
  one specific candidate instead of the app's focused window. Which display the window is on
  and at what scale (`display`, `displays`) rides with an image only. A popover or a menu is
  a window to the WindowServer and none to accessibility: an action that opens one names it in
  `new_windows` with `owner_window_id`, and a read of its id answers through that owner
  (`read_through_owner`), where its controls are. In background delivery a window no display shows is read where it is, without
  raising, restoring or moving it or switching Spaces: the answer sets `windowOffscreen`
  (`other-space`, `minimized` or `hidden`) with a `windowOffscreenNote`, and its elements come from the
  window's own accessibility tree. A minimized window has no image (`screenshotUnavailable:
  "window-minimized"`) and refuses input until the person restores it. When macOS keeps an
  other-Space window out of accessibility, `windowSpaceNote` says so and `ocrText` reads its pixels.
  `space` (`ids`, `current: false`) says the observed window is on a Space no display shows, and
  `spaceUnknown` that the WindowServer could not place it; a window on a shown Space says neither.
- `find_elements`: resolves a description of a control — `role`, `label`, `label_contains`,
  `value_contains`, `text`, all of which must hold — against the app's live accessibility tree
  and answers the ranked matches with their `element_index`, geometry and `matched_by`
  evidence, plus the one-use `observation_token` for those ids. A miss answers `found: false`
  with `nearMisses` (candidates sharing words with the query or named by a common synonym of it,
  such as Done for OK or Send for 보내기, or, when a role was given, that role's own controls in
  reading order) instead of failing blind. A synonym is only ever a near miss, never a match: pick
  it by its id if it is the control you meant. `max_results` bounds the
  list, `max_elements` widens the walk, `window_id` picks a window, and no screenshot is
  captured unless `include_screenshot: true` — the cheap way to answer "what is this thing I
  am describing?" without spreading the whole tree.
- `verify_state`: re-reads the app freshly (no cached tree, no screenshot) and answers per
  expectation with `verified` plus the `actual` value found: `element_index` alone checks
  the element still exists, `exists: false` checks it is gone, `value`/`label` compare text.
  Instead of `element_index`, a check can name its element with `target` (`role`, `label`,
  `label_contains`, `value_contains`, `text`, as a click target does); it is matched in the read
  being checked, best match first, so it still finds a row whose id shifted when the UI inserted
  another. A matched element's id is in `actual`, and with `exists: false` no element may match.
  `window_title` checks that a window of that app is open. `timeout_ms` polls until
  every check passes or the deadline passes. Requires the latest `observation_token` and
  returns a fresh one.

- `open_app`: brings a running app forward or launches it when it is not running, and waits
  until it is observable before answering `launched`/`activated` with its pid and bundle id.
  It needs no `observation_token` and authorizes no observation and no input — call
  `get_app_state` or `find_elements` next. It is the only way to reach an app this server
  cannot observe yet. Pass `file` (absolute path) to open a document in the app in the
  background, such as a PDF just exported, in Preview; the answer names the new `window`.

Mutation tools all require `observation_token` from the latest applicable state, except
`click_target`, which observes for itself:

In the full toolset, `manage_workers` assigns, observes, inspects, and releases app ownership, and
`run_worker` executes the same bounded `run_steps` schema under that worker's
server-issued cursor identity. The main agent is responsible for spawning workers
through its host runtime and independently checking their reported results. The
MCP server is not an LLM scheduler. Background workers are invisible; attended
cursor overlays identify isolated worker contexts but are not separate OS mice.
Use screenshot pixels only when semantic frames clearly map to that image; missing
images or inaccessible controls are limitations to report, not permission to guess.
Assignments and observations return images as MCP image blocks, indexed by each
worker's `images` field. Refresh a worker with `manage_workers` using
`op: "observe"` and its `worker_id`; `include_screenshot: false` is the cheaper
semantic refresh. All workers must share the coordinator's MCP session.
`visual_context` names the AX/OCR coordinate spaces and the image-to-screen
mapping; window-scoped AX frames must not be scaled a second time.

- `click`: an observed element ID or screenshot coordinates.
- `click_target`: acts on a described element in one call — observes the app, resolves the
  same query shape as `find_elements`, waits up to `timeout_ms` for the element to appear,
  hovers to it first when `hover_first` is set, dispatches by AXPress when the control
  advertises that action (or `press: "auto"`/`"pointer"`, a non-left `mouse_button`, or a
  `click_count` that needs the pointer), reads the outcome, and verifies the optional
  `expect` block in the same answer. It answers `found: false` with the near misses and no
  input dispatched when nothing matched within the patience given, and it reports the target
  it resolved plus the `alternatives` it did not click.
- `perform_secondary_action`: an action advertised for the observed AX element.
- `set_value`: a supported editable element's value.
- `set_fields`: up to 10 observed element values in one call, each verified by reading the
  value back from the app; the answer reports per-field `verified`/`unverified`/`skipped`
  status plus `requested`/`inputDispatched`/`verified` counts so dispatched input is never
  mistaken for a confirmed outcome. It stops at the first field it cannot verify.
- `run_steps`: up to 20 actions (`MAX_RUN_STEPS`) in order in one call — `click`, `perform_secondary_action`,
  `set_value`, `select_text`, `drag`, `scroll`, `reveal`, `wait_for`, `type_text`, `press_keys`, `invoke_menu`,
  `set_window_frame`, `clipboard_write` or `open_url` steps — for sequences like fill-then-submit that
  would otherwise need one round trip per action. Every step is validated against the token
  observation up front, element steps are re-checked against a fresh observation right before
  they dispatch, and the batch stops at the first step that fails or whose element no longer
  matches, reporting per-step `dispatched`/`skipped`/`failed` status with a reason. Element
  steps may instead name a `target` query (role/label/text, with `target_index`), resolved against a
  fresh read right before the step runs, so a batch can open a sheet and then fill it; a `wait_for`
  step (`target`, `gone`, `window_title`, `timeout_ms` up to 10000) waits for the UI to show or
  stop showing something; its `window_title` matches any part of a title, in any letter case. An
  `invoke_menu` step takes `target_index` (the `invoke_menu` tool: `index`) to pick one of several
  same-titled last items, and a last item that only opens a submenu is refused with its items listed. Element ids still refer to the token observation; anything else that must
  react to new UI needs a query target or the returned continuation token.
  An `open_url` step (`url`, absolute) hands a link to the target app in the background (a meeting
  link, a deep link); a URL the host blocks is refused as `url-blocked` before any step of the batch
  runs. Its step reports route and delivery `unknown`, because the app may bring itself forward to
  show the link; follow it with a `wait_for` on the window it opens.
  A `reveal` step (`target` query required, `target_index`, `find`) scrolls the target into view
  with the bounded find (default 10 pages, max 50) and never clicks or edits it, so it is the way to
  navigate to off-screen content without acting; follow it with `get_app_state`/`find_elements`
  and `verify_state`. A `find` block (`scroll_within`, `direction`, `max_pages`, `vision`) on an action
  step is for deliberately acting on the target once it shows. `run_script` offers the same as
  `app.reveal(query, { scrollWithin, maxPages, vision, direction })`, which `read_only` rejects. The optional `expect` block verifies the outcome in the same call with
  the same checks as `verify_state` (`element_index` or `target` with `exists`/`value`/`label`,
  `window_title`, `timeout_ms`).
- `known`: an app's first `get_app_state` in a session may carry a `known` section, right after the
  token: what earlier runs learned about that app. `routes` are step lists that ended in a verified
  outcome (`ok` = how often), `controls` are controls of windows not open now and what using one did
  (`does`), `menus` are menu paths with their `keys`. Use it to act in one batch instead of
  exploring: pass a route's `steps` to `run_steps` (or `app.batch`), putting your own text where a
  step says `<text>` and your own key where it says `<key>`, and add an `expect`. A step may name a
  known control with `control` (its label, or `label|role` when two share a label) instead of
  `element_index` or `target`: it is matched against the live window right before the step, and when
  the control is in a sheet or popover that a step before it opens, the step waits for it. A control
  the live window does not have sends nothing and stops the batch, as a `target` miss does; the live
  tree always wins over `known`. `click_target` and `find_elements` with the exact `label` of a
  known control answer from the read your fresh token came from (`reused_observation: true`).
  Nothing a person typed, opened or named is stored: values, titles, file names and anything in a
  secure field stay out. `OPENCUA_LEARNING=off` turns learning and `known` off.
- On macOS, `get_capabilities` with `detail:true` lists the profile's tools and script step types.
  Use `app.hover(target)` to reveal a control without clicking it and `app.pinch(scale, target?)`
  to zoom. In `run_steps`, use `{type:"hover",target:{label:"Details"}}` or `{type:"pinch",scale:1.5}`.
  A point is in screenshot pixels; observe before using an id or point. `read_only` forbids both.
  Verify the effect in the app. A failed gesture with `sent` or `unknown` delivery is unsafe to replay.
- For a specific macOS window while the person is away, use `app.windowState("minimize")`,
  `"maximize"` or `"restore"`. The equivalent `window_state` step takes `action` and must run alone.
  Restore unminimizes first; undo a maximize in the same task, before cleanup. Check `detail.verified`.
  Moving or restoring a frame also requires the person to be away. Inspect the cleanup report.
- For `notificationcenter`, use only the exact `element_index` and `action` from an open
  `notifications.items` entry's `actions` with `perform_secondary_action` and its observation token.
  Never use clicks or clear a whole group. A closed or partial panel cannot prove item removal.
- `run_hands`: one guarded call for a person-like two-handed action. `keyboard` accepts
  `type_text`/`press_keys`; on macOS `pointer` accepts `click`/`hover`/`pinch` with an explicit
  `element_index` or `x`/`y`, `drag` by points and `scroll` by id; `vision` optionally captures the window.
  `overlap` defaults to `auto`: disjoint lanes may overlap in background delivery, while
  attended focus-sensitive lanes serialize. `always` is refused when lanes share a resource.
  The answer includes per-lane `wait_ms`, `duration_ms`, `overlap_ms`, the final fresh state,
  and the next observation token. Use it when typing and pointing are genuinely independent;
  use `run_steps` when order and intermediate reads matter.
  `intent: {keyboard, pointer, vision}` (1-200 characters, one line each) says what each hand is
  doing: the cursor that moves for that lane shows it as its purpose, and the lane report echoes
  it as `intent`. `chunks: [{keyboard, pointer, vision, intent, expect}, ...]` runs a longer flow
  in one call: lanes inside a chunk overlap and chunks run in order. A chunk's `expect` (the same
  checks as the top-level `expect`) is checked on a fresh read once that chunk's input ends; when
  it misses, no later chunk is sent, the chunk report is `failed` with its `verification`, and
  `hands.stoppedEarly` is true. That read is a new observation, so later chunks aim by `x`/`y`.
  The top-level `expect` still checks the final state. `app.hands(spec)` in `run_script` takes
  the same spec.
- `get_tool_usage`: read-only session counts, errors, bytes, p50/p95/max latency, and per-tool
  stats. Every tool result also carries `timing_ms` (`total`, `handler`, `bytes`, plus the
  existing `capture` phase when `OPENCUA_TIMING=1`); no token is needed for the usage report.
- `select_text`: exact text selection or caret placement in an observed text element.
- `drag`: bounded start/end coordinates from the screenshot.
- `scroll`: an observed scrollable element and direction.
- `type_text`: text into the established target's focused input.
- `press_keys`: a deliberate key/chord sequence, with optional timing.

`run_script` also exposes `apple.terminal()`: `await terminal.run(command)` sends a command to
Terminal.app and returns its dispatch marker, while `await terminal.read(windowId?)` reads the
visible text tail. Terminal.app must be running and allowlisted with
`OPENCUA_ALLOWED_BUNDLE_IDS=com.apple.Terminal`; command dispatch requires attended console
delivery and Apple Events authorization. `read_only` forbids terminal commands.

`run_script` also provides `apple.spaces()`: `active()` returns the active Space id and its
type when available; `displays()` returns the managed display/Space inventory; `layout()`
returns every display's Spaces as Mission Control shows them (`index`, `name` such as
"Desktop 3" or the full-screen app, `kind`, `current`, `windows`), the same listing
`list_windows` answers under `spaces`. These calls are read-only. `show(windowId)` moves the
person's display to the Space that window is on by bringing the window forward; it runs in
attended delivery, or in background delivery while the person is away, and is refused
otherwise (`USER_PRESENT_WOULD_RAISE`). A Space that holds no window cannot be shown.
If the window's Space is missing or conflicts with the layout, list the windows again instead of assuming visibility.
`apple.menubar()` reads the menu extras of every process that hosts one with `observe()` and
presses an observed id with `press(id)`. A press opens the extra's menu or panel on screen,
so it follows the same presence rule; it also needs a fresh observation, accessibility
permission, and `com.apple.controlcenter` approved on a host that restricts apps.

`list_windows` marks a window that shows a virtual machine with `vm` and lists the running
guests under `vms` (`tool`, `name`, `drive`). A guest has no accessibility on the host:
observe its window with `get_app_state` `profile: "visual"`, click by `x`,`y` on that
screenshot and send keys to that `window_id`. A guest with `drive: "cli"` has no window;
`get_capabilities` `vms.cli` says what each tool's CLI allows and whether it is installed.

Every mutation answers with the fresh post-action observation: what changed, the affected
controls and, when the input context is unchanged, a new one-use `observation_token`, so
consecutive actions need no extra `get_app_state`. That answer omits the full accessibility
tree (`treeOmitted: true`, with a `note` explaining it) and bounds long change lists with
`axChangesOmitted` counts; pass `full_state: true` on any mutation when the complete tree
is genuinely needed (it comes as the same `element_rows` table an observation uses). A call
refused with nothing sent (`disposition.delivery: "not_sent"`) leaves its token usable: fix
the call and send it again with the same token. When the answer carries no `observation_token` (`paused: true` or
`observationStatus: "context-changed"`), observe again before the next action.

The same answer closes the loop on the action itself:

```json
{
  "route": "accessibility",
  "delivery": "background",
  "effect": "observed_change",
  "evidence": [{ "kind": "ax_change" }],
  "windowEvents": [{ "id": 4211, "ownerPid": 1234, "ownerName": "TextEdit", "title": "Save" }]
}
```

`route`/`delivery` report how the input actually travelled, `effect` reports how far the
driver can account for the result (`confirmed` from a value read back, `partial` when some
updates verified, `observed_change` when the window changed after the action, `suspected_noop`
when nothing changed, `no_change` when an accepted menu command opened no window and changed
nothing, `unverifiable` when input went out with no evidence either way, and
`refused` when nothing was dispatched), and `evidence` lists what that judgment rests on.
`escalation` appears when the driver knows the
next honest step (`target` `pixel`, `foreground`, `page` or `session`, with a `reason`) instead
of retrying blindly. `windowEvents` names windows that appeared while the action ran, so a
modal sheet or newly opened window is not missed; `new_windows` (`window_id`, `title`, `app`,
also on `run_applescript`) names the ones this call opened, never another agent's. When the
call was not working in a window of its own (the observation named no `window_id`, or was
app-level) and it opened one, the reply goes on in that window instead: `followed_window`
names it with reason `window_opened`, and the reply's token and elements are that window's. A
`suspected_noop` or `no_change` is not permission to
replay a non-idempotent action: check the specific outcome with `verify_state`, or stop and
explain what is uncertain.

A refused call answers with `actionDispatched: false`, `effect: "refused"`, a machine-readable
`reason` and an `escalation` naming the next step, and it is flagged `isError` so a caller that
only checks that flag never reads a refusal as success:

```json
{
  "actionDispatched": false,
  "effect": "refused",
  "route": "unknown",
  "delivery": "not_applicable",
  "evidence": [],
  "reason": "window-changed",
  "escalation": { "target": "session", "reason": "no_window_target" },
  "paused": true,
  "needsExplicitObservation": true
}
```

Reasons seen in practice: `stale-observation-token` and `element-not-observed` (the token or its
ids are gone — observe again), `window-missing`, `window-changed` and `window-bounds-changed`
(the observed window is no longer the same one — never let the driver redirect input to another
window of that app), `app-not-frontmost` (use `get_app_state`, which fronts or re-observes the
target instead of typing into whatever is focused), `app-not-approved`, `url-blocked` and
`url-unavailable` (policy or the URL check could not be satisfied).

For example, the first MCP request is an observation, not a click:

```json
{
  "name": "get_app_state",
  "arguments": { "app": "com.apple.TextEdit" }
}
```

Read the result, identify the correct control and pass **its returned `id`** plus the returned
`observation_token` to the chosen mutation. Do not use an array offset or copy a sample ID.
On the next step, inspect the returned state before using any continuation token. On an
error, unchanged/unavailable observation, unexpected window transition or missing token,
stop input and observe explicitly again. A fresh read is for resolving uncertainty, not
for automatically repeating a potentially non-idempotent action.

## Human-directed CLI diagnostics

From the checkout, use the built CLI directly (or a configured `opencua` alias):

```bash
node packages/cli/dist/cli.js --help
node packages/cli/dist/cli.js permissions check screen
node packages/cli/dist/cli.js permissions check accessibility
node packages/cli/dist/cli.js --json apps list
node packages/cli/dist/cli.js --json apps state com.apple.TextEdit
```

`apps state` omits image bytes by default; add `--screenshot` when the consumer needs them.
`--max-elements <n>` caps a very large tree (the state then reports `elementsTruncated`),
`--menu-bar` adds application menus, and `--window-id <id>` observes one specific WindowServer
window instead of the app's focused window. When an app has several windows the observation
names the one it scoped to and lists the alternatives, so a caller can pass an explicit
`--window-id` next time. `diff_only` is deliberately not a CLI flag: a one-shot process has no
previous observation to diff against, so the state-honest place for it is the MCP server, which
keeps per-app snapshots.
For a separate screenshot artifact:

```bash
SHOT=$(mktemp -t opencua-shot.XXXXXX)
node packages/cli/dist/cli.js screenshot -o "$SHOT"
```

Inspect the captured image through the harness's image-reading capability before choosing
coordinates; writing an image to disk alone does not mean the model saw it. Remove temporary
artifacts after use.

CLI syntax (only use input verbs for an explicitly authorized, observed target):

| Action | Syntax |
|---|---|
| Click | `opencua click <x> <y>`; `-x`/`-y` aliases also supported |
| Drag | `opencua drag <fromX> <fromY> <toX> <toY>` |
| Type | `opencua type "literal text"` |
| Key chord | `opencua key s -m cmd` |
| Scroll | `opencua scroll --direction down --amount 5` |
| Cursor/screen metadata | `opencua cursor`, `opencua screen` |

Use `--target-pid` or `--target-bundle-id` deliberately; do not guess the focused app.
Raw CLI coordinates are global logical screen points, not necessarily screenshot pixels.
Each CLI invocation is a separate process: it does not carry a prior MCP observation token
or the retained native AX snapshot from another invocation. Keep unattended automation on
one guarded MCP connection instead.

## Direct library

`@opencua/core` remains available for integrations that supply their own policy. It is not a
prerequisite for OpenClaw or Hermes, and raw library calls are not guarded MCP calls.

For direct programmatic reads, release the computer in `finally`:

```typescript
import { MacOSHostComputer } from "@opencua/core";

const computer = new MacOSHostComputer();
try {
  const apps = await computer.listApps();
  console.log(apps);
} finally {
  await computer.close();
}
```

Do not drive independent CLI processes, multiple MCP connections or parallel agents against
the same desktop. Fixed sleeps are not a substitute for observing the right app and checking
a meaningful result. Irreversible-action confirmation is the harness's responsibility.

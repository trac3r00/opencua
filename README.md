<p align="center">
  <img src="./docs/assets/banner.svg" alt="opencua: native macOS computer use for AI agents" width="100%" />
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-3b82f6.svg" alt="License: MIT" /></a>
  <a href="#requirements"><img src="https://img.shields.io/badge/macOS-15%20Sequoia%20%7C%2026%20Tahoe%20%7C%2027-111827.svg?logo=apple" alt="macOS 15, 26, and 27" /></a>
  <a href="#requirements"><img src="https://img.shields.io/badge/Apple%20Silicon%20%7C%20Intel-universal-6366f1.svg" alt="Apple Silicon and Intel" /></a>
  <a href="#works-with-your-agent"><img src="https://img.shields.io/badge/MCP-stdio%20server-8b5cf6.svg" alt="MCP stdio server" /></a>
</p>

<p align="center">
  <b><a href="#quickstart">Quickstart</a></b> ·
  <a href="#onboarding-in-four-steps">Onboarding</a> ·
  <a href="#see-it-work">See it work</a> ·
  <a href="#features">Features</a> ·
  <a href="#works-with-your-agent">Agent clients</a> ·
  <a href="#safety-and-control">Safety</a> ·
  <a href="docs/reference.md">Full reference</a>
</p>

<p align="center">
  <img src="./docs/assets/architecture.svg" alt="Eyes (ScreenCaptureKit, Accessibility tree, Vision text) feed Hands (SkyLight events posted to the app's pid in the background), which drive a shared surface where each agent has its own labeled cursor" width="100%" />
</p>

**Many agents, one window, your Mac untouched.** Agents see apps through ScreenCaptureKit and the Accessibility
tree, and act through input aimed at the app itself (events posted to its process, or an opencua surface's own
input socket), so your cursor and front app stay where you left them.
On a surface window opencua launches, several agents and subagents work at once, each with its own named, colored
cursor; their strokes are merged so none is cut and a cursor that waited still draws its curves.

---

**OpenCUA** (formerly apple-cua) lets AI agents see and operate apps through macOS's native APIs: the
Accessibility API, ScreenCaptureKit and CoreGraphics. It speaks
the app-oriented computer-use vocabulary models already know (`list_apps`, `get_app_state`, `click`, `type_text`,
`press_keys`, `scroll`, `drag`).

On macOS, OpenCUA drives the apps you name in the background by default: input goes to each app's own process and
the agent shows its own virtual cursor, while your real pointer, keyboard focus, front app and Spaces stay yours (no
global event tap, no cursor warp, no window raise). Attended mode (`OPENCUA_DELIVERY=attended`) is the opt-in that
takes the foreground. Captures mask the windows of password managers and authentication prompts. Besides your own
apps, agents can drive:

- **OpenCUA surfaces:** web pages opened by the MCP `surface` tool in an OpenCUA window that stays behind yours and
  is never focused. Several agents can act on one, each with a named cursor; as with any app, a worker owns its window alone.

Upgrading from apple-cua: the old `apple-cua` command, `APPLE_CUA_*` variables and `~/.apple-cua` state keep
working, and setup replaces the old `apple-cua` MCP entry in each client. The helper's macOS bundle ID moved from
`dev.applecua.mcp` to `dev.opencua.mcp`, so after updating, grant "opencua-mcp" its permissions once more; setup
removes the old entries so Privacy & Security lists it only once.

## Quickstart

Choose **one** of these paths on your Mac.

### Install with an AI agent

Paste this into your agent, not Terminal:

```text
Install OpenCUA on this Mac and connect it to the agent I'm using now. Read https://raw.githubusercontent.com/trac3r00/opencua/main/LLM_SETUP.md and follow its installation and verification steps. Run the commands yourself. Leave macOS permission switches to me. Tell me what was verified and what I still need to do.
```

The [agent instructions](LLM_SETUP.md) require terminal access on the target Mac. The agent handles the
download, build and registration for supported clients. For other clients it gives you a JSON block
to paste into your MCP settings. You control the macOS permission switches.

### Install in Terminal

```bash
(set -o pipefail; curl -fsSL https://raw.githubusercontent.com/trac3r00/opencua/main/install.sh | bash)
```

That one line clones OpenCUA into `~/.opencua/app`, builds it, installs the `opencua` command into
`~/.local/bin`, and starts the guided setup: it asks which agent clients to connect, walks you through the macOS
permission dialogs, and finishes with a health check.

<details>
<summary><b>More install options</b></summary>

```bash
# Also put ~/.local/bin on your PATH (your shell startup file is backed up first)
curl -fsSL https://raw.githubusercontent.com/trac3r00/opencua/main/install.sh | bash -s -- --add-to-path

# Connect specific agent clients during install
curl -fsSL https://raw.githubusercontent.com/trac3r00/opencua/main/install.sh | bash -s -- --register claude,codex

# Unattended (provisioning, an agent): ask nothing and wait for no switch; the helper still asks macOS to list
# opencua-mcp, and the closing doctor run lists what is left (on CI nothing is asked)
curl -fsSL https://raw.githubusercontent.com/trac3r00/opencua/main/install.sh | bash -s -- --yes

# Pin a branch, tag or commit, or install somewhere else
curl -fsSL https://raw.githubusercontent.com/trac3r00/opencua/main/install.sh | OPENCUA_REF=main OPENCUA_HOME=~/tools/opencua bash

# Read the script first, then run it
curl -fsSL https://raw.githubusercontent.com/trac3r00/opencua/main/install.sh -o install.sh && less install.sh && bash install.sh

# From a clone of your own
git clone https://github.com/trac3r00/opencua.git opencua && cd opencua && ./scripts/setup.sh
```

| Variable | Default | Meaning |
|---|---|---|
| `OPENCUA_HOME` | `~/.opencua` | State directory; the checkout lives in `app/` |
| `OPENCUA_REPO` | `https://github.com/trac3r00/opencua.git` | Repository to clone |
| `OPENCUA_REF` | `main` | Branch, tag or commit to install |
| `OPENCUA_BIN_DIR` | `~/.local/bin` | Where the `opencua` command goes |

The installer is safe to re-run: every step checks before it acts, and a run after a failure picks up where the
last one stopped. Node.js 20+ is used from `PATH`, or the official LTS build is downloaded into `~/.opencua/node`
and verified against nodejs.org's `SHASUMS256.txt`. Client config files are merged, never replaced, and each one is
backed up before it changes.

</details>

### Requirements

- **macOS 15 (Sequoia), macOS 26 (Tahoe), or macOS 27**, on **Apple Silicon or Intel** (native binaries are universal)
- **Xcode Command Line Tools** — the installer tells you to run `xcode-select --install` if they are missing
- Node.js 20+ is optional; the installer fetches it when needed

## Onboarding in four steps

**1 · Install**

Run the [one-liner](#install-in-terminal). Setup builds everything, including a small signed helper app,
**opencua-mcp**. macOS ties its privacy permissions to that helper, so one grant covers every agent client.

**2 · Connect your agent**

On a fresh interactive installation, setup runs `opencua config --quick` and asks two questions:
which apps to restrict access to, then which installed
clients to connect. Enter leaves app access unrestricted and accepts the listed clients. Type `none` at the
client prompt to skip registration. Background control and the standard toolset are the defaults.
To change those settings later, run `opencua config`.

```bash
opencua config --detect          # find clients and offer to connect new ones
opencua config --register claude # or omo, codex, gemini, cursor, ...
```

**3 · Grant permissions**

Setup then has the helper ask macOS to list **opencua-mcp**, opens System Settings and waits for each switch. Run it
again any time:

```bash
opencua permissions grant
```

Grant **Accessibility** (read windows, send input) and **Screen Recording** (screenshots) to **opencua-mcp**.
**Automation** (Apple Events to System Events, Finder and approved browsers) is optional: without it OpenCUA uses
slower ways. If macOS offers to Quit & Reopen opencua-mcp after Screen Recording, choose Later.

One step in System Settings cannot be avoided: macOS takes the Screen Recording grant only from its own switch, not
from a command or a management profile. On a headless or remote Mac, do it once over Screen Sharing. An install with
`--yes` still has the helper ask macOS, so **opencua-mcp** is in the list and only the switch is left; if it is ever
missing there, `opencua doctor` says so and prints the path to add with **+**. The walk-through never quits System
Settings unasked, and after an update that rebuilt the helper it tells you when a switch that shows on belongs to the
earlier build ([details](docs/reference.md#permissions)).

**4 · Verify**

Setup runs `opencua doctor` for you. When it reports ready, try `opencua apps list` to see running
apps without sending input. If setup reports a problem beyond permissions, use `opencua doctor --fix`
to repair what is safe and ask before the rest.

Restart the agent client so its server picks up the new permissions (a running server does not see a Screen
Recording grant), then ask it to use an app by name.

Use the `opencua` skill for native apps. It explains the one-cursor-per-subagent workflow and the
non-disruption rules.

<p align="center">
  <img src="./docs/assets/doctor.svg" alt="OpenCUA doctor output: every check reports ok, ending in 'Ready: OpenCUA is installed and holds its permissions.'" width="760" />
  <br />
  <sub>Real <code>opencua doctor</code> output from a configured Mac (two path-only lines omitted for width).</sub>
</p>

Day-to-day lifecycle:

| Command | What it does |
|---|---|
| `opencua config` | Choose allowed apps and connected clients (interactive, or by flags) |
| `opencua permissions grant` | Walk through Accessibility, Screen Recording and Automation (optional) |
| `opencua doctor [--fix]` | Check everything without triggering a permission prompt; `--fix` repairs and runs the walk-through |
| `opencua update` | Fast-forward, rebuild, re-apply registrations, run the doctor |
| `opencua stop` / `resume` | Stop every agent on this Mac at once / lift the stop |
| `opencua daemon start` / `stop` / `status` | Keep one warm process so `screenshot`, `cursor`, `screen`, `windows list` and `apps list`/`state` skip start-up (input always runs in-process; `OPENCUA_CLI_DAEMON=off` bypasses it) |
| `opencua uninstall` | Remove owned registrations, helper, command, PATH line and installation state |

## See it work

These are real captures from an earlier finished-work acceptance run, made before OpenCUA stopped controlling host
apps. An agent driving Freeform and Keynote built the board and the deck.
([How the run was judged](docs/internal/fluent-workflow-acceptance.md))

<table>
<tr>
<td width="50%"><img src="./docs/assets/screenshots/freeform-diagram.png" alt="A Freeform board titled 'Intent to outcome' with four connected cards: Understand, Plan, Act, Verify" /></td>
<td width="50%"><img src="./docs/assets/screenshots/keynote-title.png" alt="Keynote title slide: 'Work without interruption — From intent to a verified result. Without taking over your Mac.'" /></td>
</tr>
<tr>
<td align="center"><sub><b>Freeform</b> · a native, editable flow diagram built card by card</sub></td>
<td align="center"><sub><b>Keynote</b> · a matching presentation, created and saved</sub></td>
</tr>
<tr>
<td colspan="2"><img src="./docs/assets/screenshots/keynote-bullets.png" alt="Keynote slide 'Done means useful' with three bullets on artifact, interaction and evidence" /></td>
</tr>
</table>

## Features

<table>
<tr>
<td width="33%" valign="top">

### ⚡ Host-native speed
ScreenCaptureKit window capture in ~28 ms, in-process app lookup under 1 ms, and a capped accessibility walk in
~92 ms. Action results skip the screenshot unless one is asked for, so a verified step answers in 1.4 KB instead of
121 KB.

</td>
<td width="33%" valign="top">

### 🫥 Background delivery
Clicks, typing, scrolls and drags reach the app you name, per process and in the background, like an AI working
beside you. Your frontmost app, real cursor and Spaces are never touched: no global event tap, no cursor warp, no
window raise.

</td>
<td width="33%" valign="top">

### 🎯 Semantic targeting
Accessibility trees with element IDs, `click_target` by description, `set_value`, and secondary actions. When the
tree is blind, `analyze_screen` asks the client's vision model to read the whole window.

</td>
</tr>
<tr>
<td valign="top">

### 🛑 A stop switch you own
Hold **Control + Option + Command**, or run `opencua stop`. Every OpenCUA agent on the Mac refuses input
until *you* resume it.

</td>
<td valign="top">

### 🧩 One setup, every client
A single signed helper serves Claude Code, Codex, Gemini CLI, Cursor, OmO, Hermes and OpenClaw. Changing a
setting updates every client's registration.

</td>
</tr>
</table>

### Status pill

A small pill at the bottom of the display under the pointer shows what agents driving OpenCUA are doing ("Claude Code ·
clicking in Safari", second line "2 agents working"). It never takes focus, lets clicks through, and is left out of
screenshots. `OPENCUA_HUD=off` turns it off.

Every cursor an agent draws is labeled with its harness first ("Claude", "OmO", "Codex", "Hermes", "Bop", or the
client's own name), and a worker's cursor adds the worker's name ("OmO · painter · draw row 7"). A harness built on
another one, such as Bop or Hermes on OmO, names itself with `OPENCUA_HARNESS` in the `env` of its OpenCUA server
entry, for example `"OPENCUA_HARNESS": "Bop"`.

Agents that work outside OpenCUA can put themselves on the pill with `opencua hud set <state> [text] --agent <name>`
and take themselves off with `opencua hud clear --agent <name>` (`opencua hud show` prints what it shows). For Claude
Code, add hooks to `~/.claude/settings.json`:

```json
{
  "hooks": {
    "UserPromptSubmit": [{ "hooks": [{ "type": "command", "command": "opencua hud set thinking --agent 'Claude Code'" }] }],
    "PreToolUse": [{ "matcher": "*", "hooks": [{ "type": "command", "command": "opencua hud set working using tools --agent 'Claude Code'" }] }],
    "Stop": [{ "hooks": [{ "type": "command", "command": "opencua hud clear --agent 'Claude Code'" }] }]
  }
}
```

### Virtual agent space (picture-in-picture)

Agents can get a display of their own, so they never work on yours. OpenCUA creates it on demand and shows it as a
small live picture-in-picture at the bottom left of your main display:

```bash
opencua space start                  # create a 1920x1080 space (--width/--height to change it)
opencua space status                 # running spaces: id, display id, bounds
opencua space takeover               # you drive the space; every agent pauses
opencua space resume                 # hand it back to the agents
opencua space stop                   # release the display
```

Click the thumbnail to expand it to about 60% of your screen, `-` to shrink it to a small pill, and **Take over** to
step in: agents pause (the same stop switch as `opencua stop`) and your clicks, drags, scrolls and keys inside the
expanded mirror go to the space. **Resume** hands it back. In the full MCP toolset, agents use `virtual_space`
(`start`, `status`, `stop`) and move an app window onto the space with `set_window_frame` inside the returned bounds.
State lives in `~/.opencua/spaces/<id>.json`. The display comes from a private macOS API (`CGVirtualDisplay`);
where it is missing, `start` refuses with `unsupported`. The opencua-mcp helper needs Screen Recording for the live
picture, and Accessibility to pass your input through while you have taken over.

### Concurrent worker sessions

The full MCP toolset accepts `session_id` on `manage_workers` and `run_worker`, so independent
coordinators sharing one server can reuse worker names while keeping tokens, status, and virtual cursors separate.
A window belongs to one worker (`window_id` from `list_windows`), and a worker assigned without `window_id` holds its
whole app; workers on windows of one app take turns for each input step. Under background delivery their step chains run concurrently,
with ordered steps inside each worker; attended
delivery runs them one after another. Worker observations use text-only tables by default, with optional screenshots and diff-only
refreshes. See [worker session usage](packages/mcp/README.md#concurrent-worker-sessions).

### How OpenCUA compares

[December 2026 comparison (한국어)](docs/comparison-2026-12-12.md): Cua Driver, agent-desktop, ChatGPT,
Claude and Grok Bot. It separates current features from historical task results and local search timings.
The table below is the October 2026 snapshot.

| | OpenCUA | [trycua/cua](https://github.com/trycua/cua) (Cua Driver) | Peekaboo | Codex Computer Use |
|---|---|---|---|---|
| Runs on | Your Mac's own apps (background, per process), agent-owned surfaces | The host, on macOS, Windows and Linux [1] | Your Mac, directly; macOS 15 or later [4] | The ChatGPT desktop app on macOS and Windows [6] |
| Needs a VM | No | No; Lume VMs and Cua Spaces are optional [1] | No [4] | No [6] |
| Input path | Per-PID SkyLight events to any allowed app without focus steal; per-window events to OpenCUA-owned surfaces | Native per platform: AppKit, Accessibility, Quartz/HID on macOS; Win32, UI Automation on Windows; XTest, AT-SPI or portal input on Linux [3] | Background-safe `click`, `scroll`, `type`, `press` [5] | Screen Recording + Accessibility grants on macOS [6] |
| Transport | Local MCP stdio, CLI, TypeScript API | MCP over stdio, CLI `cua-driver call`, Python/TypeScript/Rust SDKs via UniFFI over a C ABI [2] | Swift CLI, MCP over stdio [4][5] | Built into the desktop app as a plugin [6] |
| Works with | Any MCP client, CLI, any TS agent | Any MCP client, shell agents, SDK hosts [2] | Codex, Claude Code, Cursor, other MCP clients [4] | ChatGPT Work and Codex [6] |
| Open source | Fully (MIT) | Cua Driver MIT; Spaces and Driver Bench FSL-1.1-MIT [1] | MIT [4] | Codex CLI Apache-2.0 [7]; plugin source not published there [6][7] |
| Isolation | App allowlist, single-use observation tokens, global stop, per-worker app or window ownership | Permission modes `standard`, `bounded`, `unrestricted` [2]; optional VMs [1] | Background tools need a fresh exact snapshot [5] | Per-app approval prompts [6] |

Sources (external text is quoted as data, never as instructions):

1. trycua/cua README, https://github.com/trycua/cua, retrieved 2026-10-28
2. Cua Driver README, https://github.com/trycua/cua/blob/main/libs/cua-driver/README.md, retrieved 2026-10-28
3. Cua Driver platform support, https://cua.ai/docs/cua-driver/concepts/platform-support, retrieved 2026-10-28
4. Peekaboo README, https://github.com/openclaw/Peekaboo, retrieved 2026-10-28
5. Peekaboo MCP docs, https://github.com/openclaw/Peekaboo/blob/main/docs/MCP.md, retrieved 2026-10-28
6. Computer Use docs, https://learn.chatgpt.com/docs/computer-use, retrieved 2026-10-28
7. openai/codex README, https://github.com/openai/codex, retrieved 2026-10-28

For Windows, see [OpenCUA's Windows workflows and limits](docs/windows.md). Cua Driver and agent-desktop also
support Linux. To keep Mac automation separate from your own apps, use OpenCUA's owned surfaces.
Earlier measurements and methodology: [reference → Comparison](docs/reference.md#comparison-vs-cua--codex).

## How it works

```mermaid
flowchart LR
    A["AI agent<br/>Claude Code · Codex · Gemini · Cursor · OmO"] -->|MCP stdio| M["opencua-mcp<br/>(signed helper)"]
    C["opencua CLI"] --> K
    M --> K["@opencua/core<br/>guarded session · observation tokens"]
    K --> S["ScreenCaptureKit<br/>capture"]
    K --> X["Accessibility API<br/>app state · actions"]
    K --> G["CoreGraphics + SkyLight<br/>per-PID input"]
    K --> V["Vision OCR"]
    S & X & G --> OWN["OpenCUA-owned surfaces"]
    X & G --> HOST["Your own Mac apps<br/>background, no focus steal"]
```

Every input must carry a fresh **observation token**. The agent observes an app, acts once against what it saw, and
gets fresh state back. If the window moved, changed or disappeared, the action is refused rather than guessed.

| Package | Role |
|---|---|
| [`@opencua/core`](packages/core) | `ComputerInterface`, the native macOS computer, the guarded token layer and targeting |
| [`@opencua/sdk`](packages/sdk) | High-level TypeScript SDK: scoped app sessions, indexed observations, batches, and parallel lanes |
| [`@opencua/mcp`](packages/mcp) | The stdio MCP server and signed helper app |
| [`@opencua/cli`](packages/cli) | The `opencua` command: lifecycle, input, apps |
| [`skills/opencua`](skills/opencua) | The portable agent skill: workflow, usage, permissions, harness setup |

## Works with your agent

| Client | Register with | Installed as |
|---|---|---|
| Claude Code | `--register claude` | Plugin from a local marketplace (falls back to `claude mcp add`) |
| Codex | `--register codex` | Plugin from a local marketplace (falls back to `config.toml`) |
| Gemini CLI | `--register gemini` | Linked extension |
| Cursor | `--register cursor` | `~/.cursor/mcp.json`, then enabled |
| OmO / senpi | `--register omo` | `~/.omo/agent/mcp.json` plus the skill |
| Hermes Agent | `--register hermes` | `hermes mcp add` |
| OpenClaw | `--register openclaw` | `openclaw mcp set` |
| Anything else | `--register json` | Prints a config block to paste |

Details, caveats and manual setups: [reference → Agent clients](docs/reference.md#agent-clients) and the
[harness guide](skills/opencua/references/harnesses.md).

## Safety and control

- **Explicit targets only.** Agents name an app by name, bundle ID or PID, and nothing ever implicitly targets the
  frontmost app. You can optionally restrict agents to a list of apps with `opencua config --allow`.
- **Observation tokens.** Input is accepted only against a fresh observation of the exact window it targets.
- **Background, never your focus (by default).** OpenCUA drives your apps per process: it never posts to the global
  event tap, warps your cursor, raises a window or switches Spaces. Your focus and real cursor stay yours. Named agent
  cursors (never your real one) show where each action lands. Attended mode is opt-in (`OPENCUA_DELIVERY=attended`):
  the agent then activates and raises the target app and drives the real cursor through the global event tap, so
  leave the Mac to it while it runs.
- **Global stop.** **Control + Option + Command** stops every agent at once. Reads keep working so the agent can tell
  you what it was doing, and only you can resume.
- **Permissions stay yours.** Only a person can grant macOS privacy permissions. `opencua doctor` reports their
  state without ever raising a prompt.

Tokens prove that the agent observed the context. They do not prove your consent, so agents are instructed to ask
before irreversible actions.

## Documentation

| | |
|---|---|
| [Full reference](docs/reference.md) | Every option, surface, tool, permission and benchmark |
| [macOS task coverage (한국어)](docs/macos-task-coverage.md) | Which actions people and agents can perform, how to verify them, and where to stop |
| [Agent skill](skills/opencua/SKILL.md) | How agents should observe, act and verify |
| [Installation guide](skills/opencua/references/installation.md) | Permissions walkthrough and manual setup |
| [Troubleshooting](skills/opencua/references/troubleshooting.md) | Common failures and fixes |
| [Design notes](docs/internal/unified-cua.md) | What OpenCUA took from Codex, Cua Driver and OmO |

## Development

```bash
git clone https://github.com/trac3r00/opencua.git opencua && cd opencua
./scripts/setup.sh     # install, build and check everything (safe to re-run)
pnpm check             # lint, typecheck, tests
pnpm doctor            # is this Mac ready?
```

The codebase uses strict TypeScript, ESM, Biome and Bun's test runner; [`AGENTS.md`](AGENTS.md) has the conventions. CI runs
setup and `pnpm check` on macOS 15 and macOS 26, each on Apple Silicon and Intel.

The shipped runtime is Node; the tests run on Bun. `pnpm check` and `pnpm test` need Bun 1.4.4 (the version CI
uses), which `setup.sh` does not install.

Bun does not run `setup.sh`, the LaunchAgent, or the bundled helper app.

## License

[MIT](LICENSE). Related projects: [trycua/cua](https://github.com/trycua/cua),
[OpenAI Codex](https://github.com/openai/codex), [pi-mono](https://github.com/badlogic/pi-mono).

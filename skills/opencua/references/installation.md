# Installation and local permissions

OpenCUA runs on the Mac being controlled, in its logged-in graphical session: macOS 15 (Sequoia),
macOS 26 (Tahoe), or macOS 27, on Apple Silicon or Intel. Older macOS versions are not supported; setup and the
doctor refuse them. Autonomous harnesses should use the guarded MCP server. See
[harness configuration](harnesses.md) for OpenClaw/Hermes examples and the optional local app
allowlist.

## Install with one command

```bash
curl -fsSL https://raw.githubusercontent.com/trac3r00/opencua/main/install.sh | bash
```

The installer clones OpenCUA into `~/.opencua/app`, runs `scripts/setup.sh` there, and puts the
`opencua` command into `~/.local/bin`. With `bash -s -- --add-to-path` it also appends the one line
that puts `~/.local/bin` on `PATH` to your shell startup file, after backing the file up; without it,
setup prints the line to add. `OPENCUA_HOME`, `OPENCUA_REPO`, `OPENCUA_REF` and
`OPENCUA_BIN_DIR` override where it installs and what it clones. In a checkout of your own,
`./scripts/setup.sh` does the same for that checkout. Running either again repairs the installation.

Setup is safe to re-run and stops with an actionable message when something is missing. It checks
macOS and the Xcode Command Line Tools (`xcode-select --install` when they are absent), uses Node.js
20+ from PATH or downloads the official LTS into `~/.opencua/node` (verified against
`SHASUMS256.txt`), installs with the pnpm version `package.json` pins, builds every package, keeps
the committed universal (arm64 + x86_64) native binaries unless their sources changed, builds the
signed helper app "opencua-mcp" only when it is missing, broken or built from another launcher,
installs the `opencua` command, re-applies your MCP client registrations, and ends with
`opencua doctor`. In a terminal (without `--yes`) it also offers to put the command on PATH, asks on
a first run which apps to approve and which MCP clients to register with, and walks through the
helper's permissions (`opencua permissions grant`). With `--yes` it waits for no switch, but the
helper still asks macOS to list "opencua-mcp" under Accessibility and Screen Recording. Flags: `--add-to-path`, `--rebuild-native`, `--rebuild-helper`, `--yes`,
`--no-doctor`, and `--register`, `--allow`, `--delivery`, `--toolset` as shortcuts for
`opencua config`.

The built entry points are:

- CLI: the `opencua` command (a launcher for `packages/cli/dist/cli.js`)
- Stdio MCP: `packages/mcp/dist/server.js`, launched through the helper as
  `packages/mcp/dist/opencua-mcp.app/Contents/MacOS/opencua-mcp <absolute path to server.js>`

Use absolute paths in harness configuration; `opencua config --register json` prints a ready
block. Do not assume workspace-local bin aliases are on PATH in a background gateway process.

## Configure apps and MCP clients

`opencua config` keeps the settings in `~/.opencua/config.json` and writes them into every client
it is registered with. Without flags, in a terminal, it asks one question per setting; with flags it
asks nothing:

```bash
opencua config --allow TextEdit,com.apple.finder --register omo,codex
opencua config --detect          # installed agent clients; in a terminal, offers the missing ones
opencua config --show
```

Every client is fed from one per-Mac bundle, `~/.opencua/bundle` (the skill, an `.mcp.json` for the
signed helper with the saved settings, plugin manifests and a local `opencua-local` marketplace),
which `config`, setup and `update` regenerate. Each client is set up through its own command line:

| Client | `--register` name | How OpenCUA is added | Skill |
|---|---|---|---|
| OmO / senpi | `omo` | `~/.omo/agent/mcp.json`, `mcpServers["opencua"]` | linked into `~/.agents/skills` |
| Claude Code | `claude` | the `opencua` plugin from the local `opencua-local` marketplace (`claude plugin install`, user scope); `claude mcp add --scope user` on a Claude Code without plugins. Honors `CLAUDE_CONFIG_DIR` | inside the plugin |
| Codex | `codex` | the `opencua` plugin from the local `opencua-local` marketplace (`codex plugin add`); `[mcp_servers.opencua]` in `config.toml` on a Codex without plugins. Honors `CODEX_HOME` | inside the plugin |
| Gemini CLI | `gemini` | `gemini extensions link` of the bundle, so it follows settings changes by itself | inside the extension |
| Cursor | `cursor` | `~/.cursor/mcp.json`, then `cursor-agent mcp enable opencua` approves it | linked into `~/.cursor/skills` |
| Hermes Agent | `hermes` | `hermes mcp add` (`HERMES_HOME`) | linked into `<hermes home>/skills` |
| OpenClaw | `openclaw` | `openclaw mcp set` then `openclaw mcp reload` (`OPENCLAW_STATE_DIR`, `OPENCLAW_CONFIG_PATH`) | linked into `<state dir>/skills` |
| anything else | `json` | prints a block to paste | — |

Setup asks before adding OpenCUA to each detected client in a terminal and only re-applies earlier
choices without one. A setting change refreshes every client; restart it or start a new session.

Codex and Claude Code ask before each call of a destructive MCP tool, one tool at a time, so the
plugin install also lets OpenCUA's tools run without asking: `default_tools_approval_mode =
"approve"` for the plugin server in Codex's `config.toml`, and `mcp__plugin_opencua_opencua` in
Claude Code's `permissions.allow`. A mode or `ask`/`deny` rule you set yourself is kept.

Apps are given by name (resolved to their bundle id) or by bundle id. A client config file is copied
to `<file>.bak-<timestamp>` before it changes, and merged: other servers and settings, and unknown
keys of an existing `opencua` entry, are kept. Repeating a registration that already matches changes
nothing. `--unregister <client>` removes only the `opencua` entry (plugin, extension, package or
skill link). An old entry of this installation is migrated; another installation's is left alone and
reported with the command that removes it; a file OpenCUA cannot parse is never rewritten. A client
you never registered is never read or written. Gemini disables MCP servers in untrusted folders
(`GEMINI_CLI_TRUST_WORKSPACE=true`), and a Hermes or OpenClaw gateway running as a background service
still needs a logged-in Mac session.

## Grant permissions through the user

The process macOS identifies needs:

- **Screen Recording** for screenshot capture.
- **Accessibility** for AX queries/actions and native input.
- **Automation / Apple Events** where System Events or browser scripting is used. Optional: without it
  OpenCUA falls back to slower ways, so the doctor warns and `opencua permissions grant` still exits 0.

Through the helper that process is **opencua-mcp**, the name macOS shows in its dialogs and in
**System Settings → Privacy & Security**. `opencua permissions grant` (run by setup and by
`opencua doctor --fix`) first has the helper ask macOS for Accessibility and Screen Recording, which
is what lists "opencua-mcp" there, then opens each pane and moves on by itself as soon as the switch
is on. In a terminal, typing `s` skips one. Without a terminal, as when an agent such as OmO or
OpenClaw runs setup, it does the same and gives up on a switch after five minutes (re-running it
keeps what is already on, and asks macOS nothing twice). An agent whose command timeout is shorter
than that should run `opencua permissions grant --no-wait`, which only has the helper listed and
prints what is left, and then ask the person to switch it on. On CI and on a locked screen nothing
is asked and it only lists what is missing.

A person has to make the Screen Recording grant in System Settings once: macOS takes it from no
command and no management profile. On a headless or remote Mac that means Screen Sharing for this
one step. If "opencua-mcp" is missing from a list, `opencua doctor` reports `not-listed` and prints
the path to add with **+** (`~/.opencua/app/packages/mcp/dist/opencua-mcp.app` for an installer
checkout).

The walk-through never quits System Settings unasked and never clears an entry while System
Settings is open, because an open pane keeps showing the old switch. After an update that rebuilt
an ad-hoc signed helper, macOS refuses the entries of the earlier build while their switches still
show on; `opencua doctor` reports `earlier-build`. Then ask the person to quit System Settings and
run `opencua permissions grant` (it clears each old entry once and asks again), or, with System
Settings open, to switch "opencua-mcp" off and on once. Never run `tccutil reset` yourself.

Automation of System Events, Finder and approved running browsers is asked up
front so no dialog interrupts a task. Restart the MCP client afterwards: a running server does not see a
Screen Recording grant made after it started, and if macOS offers to Quit & Reopen opencua-mcp, choose Later.
Older helpers appear as
**node** in those lists; that entry is no longer used. Setup and
`opencua update` keep the helper, and so the grants, unless its launcher or Info.plist changed;
`opencua doctor --fix --rebuild-helper` creates a new code identity that macOS asks about again.
The CLI, and a server started with plain `node`, use the identity of the terminal, app or launcher
that starts them instead. Permission state belongs to the real process chain and user account, not
to a project directory. A working terminal test does not prove a separately launched gateway has the
same grants.

Do not automate clicks to approve permissions. If a request is denied or the captured image
is unusable, stop input and resolve the permission issue with the human. Restart the relevant
launcher if macOS requires it after a grant.

Read-only checks; none of them raises a permission prompt:

```bash
opencua doctor                  # Mac, Node, binaries, helper, its grants, client registrations, stop switch; exit 0 = ready
opencua --json doctor           # the same report as JSON
opencua config --show           # the settings and where each client is registered
opencua permissions check screen
opencua permissions check accessibility
opencua permissions check apple-events [bundle id]   # default com.apple.finder; the app must be running
opencua --json apps list
```

## Repair, update and uninstall

- `opencua doctor --fix` rebuilds missing or outdated native binaries and re-registers clients
  whose entry, plugin or skill link went stale or was switched off. It asks before rebuilding a broken helper (`--rebuild-helper` consents up
  front) and before lifting a stop, walks through a missing permission as `permissions grant`
  does, with or without a terminal (`--no-wait` has the helper listed and opens the pane without
  waiting, `--no-open` prints the command instead), and reports what it fixed and what is left.
- `opencua update` refuses a checkout with local changes or commits its upstream lacks, then
  fast-forwards it, reruns setup, re-applies the registrations, runs the doctor, and prints the old
  and new version and commit. It warns first when the helper must be rebuilt, since a rebuilt
  ad-hoc helper needs both permissions again (`opencua permissions grant`, with System Settings
  quit first).
- `opencua uninstall` lists what it will remove and asks first (`--yes` skips the question,
  `--dry-run` only lists): this installation's client registrations (plugins, marketplaces and their caches, extensions,
  packages and skill links through each client's command line; edited files backed up first),
  running OpenCUA servers and the cursor overlay, the helper app and its Accessibility and Screen
  Recording entries, the `opencua` command and its PATH line, `~/.opencua`, and the checkout if
  the installer created it. A developer checkout stays unless `--purge` is given. Registrations,
  launchers and permissions that belong to another installation are left alone.

## Configure MCP app approval

Any explicitly named app is available by default. The host owner can restrict access with
`OPENCUA_ALLOWED_BUNDLE_IDS`; `opencua config --allow` writes exact bundle IDs into every
registration. Unset permits named apps; explicitly empty permits none. The server does not
expose an approval tool to the model. Example of an optional TextEdit-only restriction:

```bash
OPENCUA_ALLOWED_BUNDLE_IDS=com.apple.TextEdit node packages/mcp/dist/server.js
```

Normally the harness starts this process and owns stdin/stdout. Configure the same environment
in its MCP server definition instead of starting a competing manual instance. Never run two
controllers against the same desktop and expect the server's per-process queue to coordinate
them. See [harnesses.md](harnesses.md) for complete configuration examples.

## Smoke-test without input

Connect the harness, inspect `tools/list`, then call `list_apps`. Only after the user has
approved an app in local configuration should the agent call `get_app_state` and inspect its
result. Do not use a click or a guessed `set_value` target as an installation test.

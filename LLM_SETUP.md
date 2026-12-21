# Install OpenCUA for the agent running this task

Paste this into a coding agent with terminal access **on the target Mac**:

```text
Install OpenCUA on this Mac and connect it to the agent I'm using now. Read https://raw.githubusercontent.com/trac3r00/opencua/main/LLM_SETUP.md and follow its installation and verification steps. Run the commands yourself. Leave macOS permission switches to me. Tell me what was verified and what I still need to do.
```

## Instructions for the agent

1. Work as the current user, not with `sudo`. Check `uname -s`, `sw_vers -productVersion` and
   `xcode-select -p`. Stop on a non-Mac or macOS older than 15. If the Command Line Tools are missing,
   ask the user to finish `xcode-select --install` and resume afterwards. Do not launch the installer dialog yourself.
2. Identify **your own client**, not every client installed on the machine. Use `omo` for OmO,
   `claude` for Claude Code, `codex` for Codex, `gemini` for Gemini CLI, `cursor` for Cursor,
   `hermes` for Hermes Agent or `openclaw` for OpenClaw. If uncertain, ask which one to connect.
   For another MCP client use `json` and give the user the printed registration block.
3. Set `client` to that one identifier and run the block below in Bash. It downloads the installer,
   builds OpenCUA and registers the client. Do not run another clone or package installation first.
   The installer reuses an existing checkout. Do not delete, reset or force-update it.

```bash
set -eu
case "${client:-}" in
  omo|claude|codex|gemini|cursor|hermes|openclaw|json) ;;
  *) echo "Set client to the current MCP client before running setup." >&2; exit 2 ;;
esac
installer=$(mktemp)
trap 'rm -f "$installer"' EXIT
curl -fsSL https://raw.githubusercontent.com/trac3r00/opencua/main/install.sh -o "$installer"
bash "$installer" --yes --defer-permissions --no-doctor --register "$client"
```

4. If installation fails, stop and report the first failing step and its suggested fix. Do not retry
   without `--defer-permissions`, change app restrictions, edit the shell profile or open System Settings.
   On success, run these checks in Bash. Read both outputs even when `doctor` exits 1.

```bash
set -eu
cua="${OPENCUA_BIN_DIR:-$HOME/.local/bin}/opencua"
home="${OPENCUA_HOME:-$HOME/.opencua}"
if [[ -z "${OPENCUA_HOME:-}" && ! -e "$home" && -d "$HOME/.apple-cua" ]]; then home="$HOME/.apple-cua"; fi
checkout=$(cd "$home/app" && pwd -P)
if [[ ! -f "$cua" || ! -x "$cua" || -L "$cua" || "$(sed -n '2p' "$cua")" != "# opencua-launcher checkout=$checkout" ]]; then
  echo "Launcher missing or owned by another installation. Leave it untouched and rerun setup with a separate OPENCUA_BIN_DIR." >&2
  exit 1
fi
"$cua" --version &&
"$cua" --json config --show &&
"$cua" --json doctor
```

5. Report the installed version, **registration** and **permissions** separately:
   - In `registrations`, check that the requested client has `state: "current"`. A printed JSON block
     or a manual registration is not a connection. Never print unrelated config or secrets.
   - If `onlyManualStepsRemain` is true, installation succeeded but access is pending. Give the user
     the full launcher path followed by `permissions grant`. They must enable Accessibility and Screen
     Recording for **opencua-mcp** themselves. Recheck `doctor` after they finish.
   - If `ready` is false for another reason, report the relevant failed check and its `nextSteps`.
     Do not run `doctor --fix` automatically.
   - Ask the user to reconnect or restart the selected client. If its OpenCUA tools are available,
     call `get_capabilities` once. Only report a working MCP connection if that call succeeded.
     Do not test by clicking, typing, taking screenshots or changing windows.

For a manual install instead, use the [Terminal one-liner](README.md#install-in-terminal).

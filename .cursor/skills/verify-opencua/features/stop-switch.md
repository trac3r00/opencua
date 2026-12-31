# Stop switch

A user stops computer use, confirms the stop, and resumes. The switch is a file in the state directory, so a verification run must use its own directory.

## Sub-features

- `status-clear` reports that computer use is not stopped.
- `stop` writes the stop and names the reason.
- `status-stopped` reports the CLI stop.
- `resume` lifts the stop.

## How to get to it (user POV)

- Run `opencua stop-status`.
- Run `opencua stop --reason <text>`.
- Run `opencua resume`.

## Driving it with the OpenCUA CLI

Preconditions:

- `packages/cli/dist/cli.js` exists.
- `OPENCUA_STATE_DIR` points at a directory this run created.

- **Clear status.** Run `.cursor/skills/verify-opencua/drive.sh stop-switch`. The first `stop-status` prints `computer use is not stopped` and exits 0.
- **Stop.** The helper runs `stop --reason verify`. Stdout contains `computer use stopped`.
- **Stopped status.** The next `stop-status` contains `stopped (cli`.
- **Resume.** `resume` prints `computer use resumed`. The final `stop-status` prints `computer use is not stopped`.
- **Proof.** `/tmp/opencua-verify/evidence/stop-switch/` holds each command and its output. The helper deletes only its state directory.

## Gotchas

- Without `OPENCUA_STATE_DIR`, `opencua stop` writes `stop.json` in the resolved state directory: `APPLE_CUA_STATE_DIR` when that variable is set, otherwise `~/.opencua`, or `~/.apple-cua` when that legacy directory exists and `~/.opencua` does not. A stop there halts every agent that shares the directory.
- A malformed stop file counts as stopped. Do not reuse a dirty state directory.

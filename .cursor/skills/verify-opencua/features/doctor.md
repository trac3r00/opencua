# Doctor

A user asks whether this machine is ready for OpenCUA. Doctor reports the host, the native binaries, the helper, permissions, and MCP registration, and exits 0 only when the machine is ready.

## Sub-features

- `doctor-run` prints one line per check.
- `doctor-linux` exits 1 on this Linux host because OpenCUA needs macOS 15.

## How to get to it (user POV)

- Run `opencua doctor`.

## Driving it with the OpenCUA CLI

Preconditions:

- `packages/cli/dist/cli.js` exists.

- **Run doctor.** Run `.cursor/skills/verify-opencua/drive.sh doctor`. On Linux the first failure line contains `opencua needs macOS 15.0` and the exit code is 1.
- **Proof.** `/tmp/opencua-verify/evidence/doctor/` holds the command, stdout, stderr, and exit code. A Linux run is not proof that a Mac is ready.

## Gotchas

- Doctor exit 1 on Linux is the expected result of this host, not a failed launch.
- `doctor --fix` can rebuild the helper and open permission panes. Do not run it during verification.

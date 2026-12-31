---
name: verify-opencua
description: Drive the OpenCUA CLI the way a user does and capture command evidence. Use when verifying opencua version, help, doctor, or the stop switch, or when a change touches packages/cli.
---

# Verify OpenCUA

The primary surface is the `opencua` CLI in `packages/cli`. MCP desktop control is the other surface. This Linux environment can drive the CLI commands that do not post input. It cannot drive a Mac desktop, a Windows desktop, or a phone.

## Launch

There is no server. Build once from the repository root:

```bash
pnpm --filter @opencua/core build:ts
pnpm --filter @opencua/cli build
```

Ready means `node packages/cli/dist/cli.js --version` prints `0.7.1` and exits 0. If `packages/cli/dist/cli.js` is missing, the build did not finish.

Each drive is a new process. Set `OPENCUA_STATE_DIR` to a directory this run created before any `stop`, `resume`, or `stop-status` command. Without that variable the CLI uses `APPLE_CUA_STATE_DIR` when it is set, otherwise `~/.opencua`, or `~/.apple-cua` when that legacy directory exists and `~/.opencua` does not. A stop in the resolved directory halts every agent that shares it.

## Doctor

```bash
node packages/cli/dist/cli.js doctor
```

On this Linux host the command exits 1 and the first failure is `opencua needs macOS 15.0`. That exit is the expected doctor result here. A missing `packages/cli/dist/cli.js` is a failed launch, not a doctor result.

Also run:

```bash
node packages/cli/dist/cli.js --version
node packages/cli/dist/cli.js stop-status
```

`--version` must print the package version. `stop-status` with a fresh `OPENCUA_STATE_DIR` must print `computer use is not stopped` and exit 0.

## Drive

Use the helper. It runs one mapped feature and writes evidence. `stop-switch` creates its own state directory.

```bash
.cursor/skills/verify-opencua/drive.sh version
.cursor/skills/verify-opencua/drive.sh doctor
.cursor/skills/verify-opencua/drive.sh stop-switch
```

`version` runs `--version` and `--help`. `doctor` runs `doctor` and, on this Linux host, requires exit 1 and `opencua needs macOS 15.0`. `stop-switch` runs `stop-status`, `stop --reason verify`, `stop-status`, `resume`, and `stop-status` against an isolated `OPENCUA_STATE_DIR`.

Do not run `click`, `type`, `key`, `screenshot`, or any other command that posts input or captures the screen. Do not run `opencua stop` without `OPENCUA_STATE_DIR`.

## Evidence

The helper writes the command, stdout, stderr, and exit code under `/tmp/opencua-verify/evidence/<feature>/`. A proof names the feature, the commands, and the observed exit codes. Cleanup deletes the state directory and leaves that evidence directory in place.

## Cleanup

The helper removes only the state directory it created. Do not delete `/tmp/opencua-verify/evidence`. Do not kill processes by name. These CLI commands exit on their own.

## Features

Read [features/README.md](features/README.md) before driving a feature the helper does not name.

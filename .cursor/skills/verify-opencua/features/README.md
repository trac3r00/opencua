# OpenCUA verification map

This directory is the maintained source for verifying user-facing OpenCUA behavior. Read this index, then use the matching feature file.

## Baseline preconditions

- Build with `pnpm --filter @opencua/core build:ts` and `pnpm --filter @opencua/cli build`.
- Drive `node packages/cli/dist/cli.js`.
- Set `OPENCUA_STATE_DIR` to a directory this run created before `stop`, `resume`, or `stop-status`.
- Run `.cursor/skills/verify-opencua/drive.sh doctor`. On Linux, exit 1 with `opencua needs macOS 15.0` is the expected result.
- Never drive a desktop input command from this skill.

## Driving conventions

- Start from a fresh CLI process.
- Treat every command as literal.
- Run the helper `.cursor/skills/verify-opencua/drive.sh`.
- Keep evidence under `/tmp/opencua-verify/evidence`.

## Proof and skip reporting

- Capture the command, stdout, stderr, and exit code.
- Report an unreachable path with the attempted command and the unmet precondition.
- Do not report a skipped desktop path as verified through `--help`.

## Feature entry contract

Each feature file starts with an H1 title and one paragraph. It then uses `Sub-features`, `How to get to it (user POV)`, `Driving it with the OpenCUA CLI`, and `Gotchas`.

## Features

- [CLI identity](./cli-identity.md) covers `--version` and `--help`.
- [Doctor](./doctor.md) covers the read-only health check.
- [Stop switch](./stop-switch.md) covers stop, status, and resume in an isolated state directory.
- [Desktop control](./desktop-control.md) covers click, type, and screenshot. Those paths need a Mac or Windows desktop and stay unverified on Linux.

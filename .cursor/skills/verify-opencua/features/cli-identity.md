# CLI identity

A user checks that the repository-built `opencua` command is the expected build and lists its commands.

## Sub-features

- `version` prints the package version.
- `help` prints the command usage.

## How to get to it (user POV)

- Run `opencua --version`.
- Run `opencua --help`.

## Driving it with the OpenCUA CLI

Preconditions:

- `packages/cli/dist/cli.js` exists.

- **Version.** Run `.cursor/skills/verify-opencua/drive.sh version`. Stdout of `--version` is `0.7.1` and the exit code is 0.
- **Help.** The same drive runs `--help`. Stdout contains `Usage: opencua` and the exit code is 0.
- **Proof.** `/tmp/opencua-verify/evidence/version/` holds the command, stdout, stderr, and exit code for both calls.

## Gotchas

- The version string comes from `packages/cli/package.json`. A release bump changes the expected line.
- `--help` exits 0. A missing build fails before help can print.

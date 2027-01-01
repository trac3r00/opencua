# OpenCUA

| Mistake | Where it fails |
| --- | --- |
| explicit `any`, a value import used only as a type, tab or width drift | `biome.json`, `pnpm lint` |
| a strict-flag violation, a relative import without `.js` | `tsconfig.json`, `pnpm typecheck` |
| macOS input preflight that accepts a missing process start time or a reused PID | `scripts/test-support/mac-process-identity.test.ts` |
| a process-info mock that drops exports the host computer loads | `scripts/test-support/process-info-mock.test.ts` |

Screenshot capture uses ScreenCaptureKit. The `screencapture` fallback is the command in `packages/core/src/platform/macos.ts`. Input is CGEvent through koffi. `CGEventPost` posts to the global tap. `CGEventPostToPid` posts to one process. Do not add a CLI keystroke tool. UI queries use `osascript`.

A test must not post input to this desktop. Fake the native call, as `packages/core/src/computer/host-interaction-policy.test.ts` does, or use a directory the test created. Call `mock.module` before the dynamic import of the module it replaces. `packages/cli/src/lifecycle-commands.property-2.test.ts` captures the real module first, then mocks it.

## Fast Checks
- Run the focused tests for what changed first: `scripts/bun-test.sh packages/<pkg>` (the script sets the environment
  that keeps tests off this desktop); build core first (`pnpm --filter @opencua/core build:ts`)
- `pnpm lint` and `pnpm typecheck` take seconds; run them before the suite. `bun test` does not type-check
- Run `pnpm check` once at the end, not after every edit
- CI: the Linux `preflight` job (Biome, typecheck, shellcheck, actionlint) gates the macOS runners; put any new check
  that does not need macOS there, so a mistake fails in seconds instead of after minutes of macOS time

## Agent Shell Output
- Use [rtk](https://github.com/rtk-ai/rtk) to compress the shell output agents read: `brew install rtk && rtk init -g`
  (`rtk init -g --codex`, `--gemini`, `--agent pi`, ... for other agents). Exit codes pass through unchanged
- When a full, unfiltered output is needed (a log to quote, a diff to apply), run `rtk bypass <command>`

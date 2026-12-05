# OpenCUA

| Mistake | Where it fails |
| --- | --- |
| explicit `any`, a value import used only as a type, tab or width drift | `biome.json`, `pnpm lint` |
| a strict-flag violation, a relative import without `.js` | `tsconfig.json`, `pnpm typecheck` |

Screenshot capture uses ScreenCaptureKit. The `screencapture` fallback is the command in `packages/core/src/platform/macos.ts`. Input is CGEvent through koffi. `CGEventPost` posts to the global tap. `CGEventPostToPid` posts to one process. Do not add a CLI keystroke tool. UI queries use `osascript`.

A test must not post input to this desktop. Fake the native call, as `packages/core/src/computer/host-interaction-policy.test.ts` does, or use a directory the test created. Call `mock.module` before the dynamic import of the module it replaces. `packages/cli/src/lifecycle-commands.property-2.test.ts` captures the real module first, then mocks it.

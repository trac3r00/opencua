# @opencua/core

Platform-abstracted computer-use interfaces for [OpenCUA](../../README.md).

This package is the engine the other surfaces wrap. It provides:

- `ComputerInterface` — screenshot, click, type, key, scroll, drag, cursor, app state, app list,
  and the accessibility operations (set value, secondary actions, selected text).
- `MacOSHostComputer` — the native macOS implementation of `ComputerInterface` for the shared host.
  Background delivery observes, captures, and posts input to one process. It refuses the physical
  pointer, the global HID tap, and taking focus or raising a window (`HostInteractionDenied`) unless
  this process was started with attended delivery (`OPENCUA_DELIVERY=attended`).
- `VMWindowComputer` — a virtual machine shown in a host window: pixels of that window plus input to it.
- The guarded layer — `GuardedComputerInterface`, observation tokens, preflight, and the
  per-app input lanes that stop an action naming an observation it no longer holds.
- Targeting — `matchElements` / `suggestNearMisses` (describe a control by role, label or text)
  and `openApplication` (launch or reopen an app, then wait until it is observable). The launcher
  uses `open -g -j`, so the app stays in the background.

Default keyboard targeting never raises a window or selects it through the Window menu. If another
document owns the app's keyboard focus, input is refused rather than bringing the target over the user's work.
Background delivery remains process/window-addressed; it shows background cursor cues unless
`OPENCUA_CURSOR_BACKGROUND_CUES=off`.

```bash
pnpm --filter @opencua/core build
```

```ts
import { MacOSHostComputer, matchElements } from "@opencua/core";
```

## Cursor motion

The agent cursor glides natively by default. Pass a `CursorMotionConfig` to use the planner from
[Cua Cursor Motion](https://github.com/trycua/cua/tree/a7524cfd1d3e959963b43954d43f27c4bd260f08/libs/typescript/cursor-motion)
(MIT, 0.1.0, vendored at that commit in `vendor/`). It plans paths and timing only; OpenCUA keeps its native pointer
artwork and cues and does not import the upstream canvas themes or effects.

```ts
import {
	CURSOR_MOTION_ENV, // "OPENCUA_CURSOR_MOTION"
	CURSOR_MOTION_STYLES,
	type CursorMotionConfig,
	cursorMotionFromEnvironment,
	MacOSHostComputer,
	parseCursorMotion,
} from "@opencua/core";

const motion: CursorMotionConfig = { style: "spring_settle", timing: "fitts", arcSize: 0.35 };
const computer = new MacOSHostComputer({ cursorMotion: motion }); // null keeps the native glide; omit to read the env

parseCursorMotion("magnetic"); // { style: "magnetic" }
parseCursorMotion("off"); // undefined (disabled); throws on unknown styles, fields or out-of-range numbers
cursorMotionFromEnvironment({ [CURSOR_MOTION_ENV]: '{"style":"signature_arc","glideDurationMs":500}' });
```

- Styles (`CURSOR_MOTION_STYLES`): `signature_arc`, `spring_settle`, `magnetic`, `comet_swoop`, `adaptive`, `classic`.
- `timing`: `native`, `fitts` or `fixed`.
- Bounds: `glideDurationMs` 0..5000, `startHandle`/`endHandle`/`arcSize` 0..1, `arcFlow` -1..1, `spring` 0.3..1,
  `turnRadius` 1..1000.
- `OPENCUA_CURSOR_MOTION` takes a style name, `off` or a JSON object. `OPENCUA_CURSOR=off` disables the overlay entirely.

### Menu bar item

The shared overlay daemon shows one `opencua` menu bar item while it is active (mode and motion style in its menu), but
only when no other opencua item is up: while an MCP server's Stop/Resume item is shown, the
cursor adds none, so the menu bar never carries two opencua items. It appears on cursor activity, and disappears when the cursor is hidden, the daemon quits, or it has been idle for 15
seconds. The daemon can outlive a short-lived process, so the item may linger briefly. A disabled caller never starts or
updates the overlay; another active client can still keep the shared item visible.

Docs: [root README](../../README.md) · [architecture](../../skills/opencua/references/architecture.md) ·
[permissions](../../skills/opencua/references/installation.md). MIT licensed — see [LICENSE](../../LICENSE).

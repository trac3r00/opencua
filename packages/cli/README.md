# @opencua/cli

The `opencua` command line, part of [OpenCUA](../../README.md).

```bash
pnpm --filter @opencua/core --filter @opencua/cli build
./packages/cli/dist/cli.js --version
./packages/cli/dist/cli.js screenshot -o /tmp/shot.png
./packages/cli/dist/cli.js --target-pid "$SAFARI_PID" click -x 500 -y 300
```

`click`, `type`, and `key` refuse unless you pass `--target-pid` or `--target-bundle-id`
(`app-target-required`). `--target-pid` drives that app while another stays frontmost. The CLI
is a low-level interface. It does not carry the MCP observation-token guard.

Use `apps find <app> --label Save` for matching controls and `apps wait-for <app> --text Loading --gone`
for an observed condition rather than a fixed delay. `apps menu <app> <path...>` and
`apps pinch <app> <scale>` use macOS background delivery. Pass `--window-id` from `windows list`
when several documents are open. See [targeting and coordinate units](../../docs/reference.md#per-pid-targeting).

It also manages the installation: `opencua config` (approved apps and MCP client registrations),
`opencua doctor [--fix]`, `opencua update` and `opencua uninstall`; see the
[Quickstart](../../README.md#quickstart).

Buddy commands:
- `opencua buddy voice [on|off|status] [--provider <name>] [--tts-voice <name>]`: configure Buddy voice output, dictation engine, and reply voice.
- `opencua buddy speak [text] [--stop]`: speak text aloud or stop current Buddy speech.
- `opencua buddy history [--limit <n>]`: show recent Buddy conversation history.
- `opencua buddy status`: print Buddy HUD, harness, voice, hotkey, lasso, and job status.
- `opencua buddy setup [--no-open] [--no-wait]`: run Buddy onboarding and permission setup.
- `opencua buddy check`: run the Buddy 5-pillar self-check.
- `opencua buddy hud start [--placement <mode>]`: start the live non-activating Buddy Notch HUD (`notch` or `bottom`).

Docs: [root README](../../README.md) · [usage](../../skills/opencua/references/usage.md).
MIT licensed — see [LICENSE](../../LICENSE).

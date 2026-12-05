# Feature cut, speed work and proof tables (2026-12-04)

Record of one run that carried out four orders on this repository: make it faster, delete half of it, turn every
fixed bug into a property test, and find the implicit invariants and prove them or find counterexamples.

## What was removed

Only about 540 tracked lines were reachable by nothing, so half could not come from dead code. Asked how far the
deletion may go, the owner chose "Everything but macOS core". Removed, with their tests, skills and docs:

- Packages: `packages/agent`, `packages/browser` (the `cua-browser` CLI and its MCP server), `packages/pi-extension`.
- Skills: `skills/cua-browser`, `skills/cua-history`.
- Windows and Linux platform code, isolated guests (Tart and UTM), iPhone Mirroring, history and passive memory,
  buddy, and the surface drivers that no launch path started.
- Benchmark and scenario harnesses: `scripts/bench-v2`, `scripts/bench-v3`, `scripts/bench-cdb`, `scripts/scenarios`.
- CLI commands: `browser`, `buddy`, `history`, `ios`, `onboard`, `utm` (117 help pages before, 57 after).
- MCP tools: `run_decision`, and the opt-in families `ios_*` (14 tools), `cua_history_*` (9) and `utm_*` (3).
- `@opencua/core` exports: 99 of 248 runtime names, 27 of 50 in `@opencua/core/light`; `@opencua/core/stop` is
  unchanged.

What stays: macOS host control in `packages/core`, `packages/cli` and `packages/mcp`, the `opencua` skill, and the
macOS owned surfaces (`owned-surfaces.ts`, `surface-listen.ts`, `native/opencua-surface*`).

The cut took tracked text from 211,472 lines to about 148,000 (30% fewer), and from 131,510 to about 72,500 without
tests and lockfiles (45% fewer). The new property tests are about 23,000 of the remaining lines. Work continued in the
checkout during the run: when the result was written there, the checkout held 225,541 lines and the result 159,128
(29% fewer; 44% fewer without tests and lockfiles).

Two kept native helpers still contain buddy code that nothing starts any more: the stop menu's two buddy items in
`cursor-overlay.m`, and the `--listen` and `--lasso` modes of `buddy-hud.m` (kept code starts it only with
`--status --feed`). Removing them needs a native rebuild, which re-signs the helper and can make macOS ask for
permissions again.

## The retired history service

A version with history could install a login service, `com.opencua.cua_history`, that restarts the recorder. The
recorder is gone, so `opencua uninstall` (`packages/cli/src/retired-history.ts`) and `scripts/setup.sh`
(`retire_history_service`) stop and remove that service when it belongs to this installation, and leave another
installation's service alone. What it recorded stays in `<state directory>/cua-history`.

## Speed

Measured on an Apple M1 Pro, old build and new build interleaved run by run. To repeat, build both trees and run:

```sh
<real node> scripts/bench-startup.mjs --runs 15 <old build> <new build>
bun scripts/bench-hotpaths.mjs <old build> <new build> --rounds 15
```

| Path | Before | After | Ratio |
| --- | --- | --- | --- |
| CLI `--help` | 104.0 ms | 70.4 ms | 1.48x |
| CLI `--version` | 102.9 ms | 68.3 ms | 1.51x |
| MCP `initialize` reply | 280.7 ms | 222.8 ms | 1.26x |
| MCP `tools/list` reply | 288.8 ms | 231.3 ms | 1.25x |
| Observation, 1,813 elements, in process | 4.33 ms | 2.47 ms | 1.75x |
| Element query that matches, 1,813 elements | 0.490 ms | 0.099 ms | 4.97x |
| JSON result wrapping, 1,813 elements | 3.03 ms | 0.918 ms | 3.30x |
| Full test suite, quiet machine, 5 interleaved pairs | 20.3 s | 14.9 s | 1.36x |

No path came near 100 times faster, and none can. An empty script takes 42 ms to start with the same Node binary, so
the CLI is within 1.7 times of that floor. The in-process stages are linear in the number of elements before and
after (growth exponent about 1.0), so nothing quadratic was left to remove. A second batch under heavy machine load
gave the same order with smaller ratios for the server (1.11x for `initialize`); over all ten suite pairs the median
ratio is 1.39x. The two suites are not the same tests: 4,160 before, about 3,150 after.

The gains come from one diff per observation instead of two, a compiled element query, a single parse of each tool
result when it is wrapped, fewer modules loaded at startup because the removed features are gone, and in the suite a
fake clock in place of two real waits.

## Proof tables

- `docs/internal/property-coverage/fix-map.json`: each of the 108 non-merge commits whose subject marks a fix, with
  its property test or the reason it has none.
- `docs/internal/property-coverage/invariant-map.jsonl`: each statement a sweep of `packages/*/src` found, with its
  test or the reason it has none. Statements about deleted code are counted in the first line, not listed.
- `scripts/test-support/property-coverage.test.ts` checks both tables against the test files.
- `scripts/test-support/property.ts` is the helper: `forAll` runs a seeded sample and reports the failing input,
  `exhaustive` runs every combination of a finite domain and returns the count.

A property test for a fix was kept only when putting the bug back made it fail. A test called exhaustive states its
domain size; a sampled test is evidence, not proof.

A counterexample is kept as an `it.failing` test: it passes while the defect exists and fails once the defect is
fixed, so whoever fixes it removes `.failing`. Each claimed counterexample got a second reading by a separate model
call; a claim that reading disputed was removed and is recorded in the table as `disputed`. The defects were found,
not fixed. The table marks the ones a caller can reach with valid input as `counterexample-bug` and the ones that
need malformed input as `counterexample-hardening`.

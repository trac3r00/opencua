---
name: check-input-identity
description: Model-check OpenCUA input preflight so a reused PID cannot authorize input. Use when changing process identity, preflightInput, processStart, or processChanged on macOS or Windows.
---

# Check input identity

A click authorized against a replaced process lands in the wrong app. The observation stores the process start time. Preflight refuses input when the live process is gone or its start time changed.

## When this applies

Read this before changing any of:

- `packages/core/src/platform/macos.ts` `preflightInput`, `processChanged`, or the `processStart` stored by `captureAppState`
- `packages/core/src/platform/windows/windows-host.ts` `preflightInput` or the `processStart` stored by `getAppState`
- `packages/core/src/platform/windows/windows-driver.ts` `processStart`
- `packages/core/src/platform/windows/windows-launch.ts` `GetProcessTimes`
- `specs/tla/live-recovery.tla.ts` model `input identity`

## Property

`NoReusedInput`: preflight authorizes only when the process is still alive and its start time equals the observed start time. On Windows, a driver that can read the creation time must return one, and the observation is refused when that time changes during the tree read.

`KeepSameProcess`: preflight does not refuse the same live process.

Harm: input is delivered to a new process that reused the PID.

## Run

```bash
pnpm check:model
```

That runs `bun specs/tla/live-recovery.tla.ts`. The `input identity` model must print coverage OK, and mutation `skipStart` must be rejected by `NoReusedInput`.

Also run the source check that ties the model to both hosts:

```bash
bun test scripts/test-support/process-identity.test.ts
```

Read every model result with the pstack `/statechart` skill. This TypeScript model prints the violating action path on failure. On success it prints the state count, edge count, maximum steps, and `coverage OK`.

## If the check fails

- `NoReusedInput` on the real model: preflight authorized a dead or replaced process. Fix the host, do not weaken the invariant.
- `skipStart` survived: the mutation no longer drops the start-time comparison. Restore the mutation.
- Source check failure: a host stopped recording or comparing the start time. Windows `getAppState` must call `readProcessStart` before `this.driver.getAppState` and again after that read. Windows `preflightInput` must call `sameProcess` before `listWindows` and again after it. The worker script must include `WINDOWS_LAUNCH`. macOS `processChanged` must contain `processStartTime(observation.pid) !== observation.processStart`. The error names the missing comparison.
- A modeling error is a transition the code cannot take. Say which function cannot take it before changing the model.

## Bounds

The model has one PID, two start times, and one preflight. It does not model window bounds, bundle changes, or approval. Those stay in the host tests.

macOS: `processChanged` in `packages/core/src/platform/macos.ts`.
Windows: `processStart` in `packages/core/src/platform/windows/windows-host.ts` and `GetProcessTimes` in `windows-launch.ts`.

## Sync

Last confirmed against commit `f22c62cc0d61349fde74fc06bc516220568079a9`. After a change to the files above, rerun both commands. Move the sync commit forward only after both pass and the model still names those functions.

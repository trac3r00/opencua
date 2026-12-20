# Passive Mac desktop benchmark

This is a protocol and an offline fixture, not a vendor result. The observer never starts a product, drives an app,
captures pixels, reads typed text or restores focus. It samples during an **independently run** task. A verified task
is not a noninterference pass. Keyboard delivery is **unmeasured**, even if focus stayed put.

## Replay without a desktop

From the repository root with Node 20 or later, no native modules or build needed:

```sh
node scripts/bench-desktop-fixture.mjs
node scripts/bench-desktop-fixture.mjs stable | node scripts/bench-desktop-mac.mjs compare -
node scripts/bench-desktop-fixture.mjs incomplete | node scripts/bench-desktop-mac.mjs compare -
node scripts/bench-desktop-fixture.mjs changed | node scripts/bench-desktop-mac.mjs compare -
```

The first command runs assertions and exits 0 on success. The next three intentionally exit **2, 2, 1**. Stable
samples leave keyboard evidence missing. The incomplete fixture also drops a focus read and a whole repetition,
so no pair qualifies for timing. The changed fixture restores both pointer and stacking order before the last
sample. Synthetic plans carry `source: "synthetic"` with inline traces, never Mac measurements.

## Physical protocol, only on an authorized, dedicated test Mac

1. Use an existing `packages/core/dist` with its macOS dependencies and existing Accessibility access. Do not
   run on someone's active workstation. Keep raw JSON private: it contains timestamps, pointer and frame coordinates,
   process IDs and window IDs. Redirect stdout to a **new** file per trial. Use a separate controller so running
   a command or changing terminal focus doesn't become part of the trial.
2. Freeze one suite ID for a particular machine, OS, display layout, app versions, model, budget, prompts, permissions
   and background mode. Record these and the exact product versions alongside the plan. `host` checks only Darwin
   release and architecture, not machine identity. Don't mix cloud, foreground and physical background runs.
3. Choose one task per plan. For example, start with two prepared test documents behind an unchanged, focused
   control window. Ask each product to put the same fixed marker once in the designated document, without switching
   windows. Independently check the target document ID, exact contents and untouched decoy. Use separate tasks for
   simultaneous windows, cancellation or an independently instrumented typing control. Reset outside measurement.
   Include an idle control to identify ordinary desktop churn. Don't subtract it from the results.
4. Predeclare all vendors and repetitions. Alternate product order each repetition and retain every attempt.
   Aim for at least 30 repetitions per product and task, as in the [comparison protocol](../comparison-2026-12-12.md).
   Do not retry a failure under the same ID. Labels use letters, digits, `.`, `_`, `+` or `-`, start alphanumeric
   and are at most 96 characters. Repetitions start at 1, up to 1000. Duration is a whole 1 to 600 seconds.

```sh
# Syntax: capture --live SUITE TASK VENDOR REP SECONDS
node scripts/bench-desktop-mac.mjs capture --live lab1 marker opencua-v1 1 60 > a1.json
# Separate trial after resetting the fixture:
node scripts/bench-desktop-mac.mjs capture --live lab1 marker vendor-v2 1 60 > b1.json
```

Only `capture --live` loads Mac sensors. One full warm-up snapshot is discarded before either clock starts.
Wait for the **timed baseline** on stderr before starting the independent task. Record epoch milliseconds on the
same clock from dispatch through independent verification, ending before the announced deadline. Keep observing
to the end, including a recovery interval. The capture duration is **not** task latency.

## Compare

Save a plan such as `plan.json` next to the traces. Replace the illustrative host with `host` from capture and the
example times and `proof` references with real independent observations. Use a nonempty reference to retained
evidence, not the product's claim of success. The comparator checks presence and time bounds, not proof contents.

```json
{
  "source": "mac-v1", "suite": "lab1", "host": "26.2.0-arm64",
  "task": "marker", "seconds": 60, "vendors": ["opencua-v1", "vendor-v2"], "repetitions": 1,
  "runs": [
    { "vendor": "opencua-v1", "rep": 1, "trace": "a1.json", "outcome": "verified",
      "startMs": 1800000005000, "finishMs": 1800000010000, "proof": "checker-A1" },
    { "vendor": "vendor-v2", "rep": 1, "trace": "b1.json", "outcome": "failed",
      "startMs": 1800000095000, "finishMs": 1800000098000, "proof": "checker-B1" }
  ]
}
```

```sh
node scripts/bench-desktop-mac.mjs compare plan.json
```

Trace paths are relative to the plan. `verified` and `failed` need complete sampled coverage, proof and times.
Use `aborted` or `skipped` for interrupted or unattempted work, including a trace if available. Omitted slots
are `missing`. Duplicate slots, unreadable files and mismatched conditions are errors. Reports recompute sensor
results from the samples. A missing read or invalid task record cannot count as verified. `pairedTaskMs` gives
the median and nearest-rank p95 only on repetitions verified by **all** products, or `null` if none qualify.
Those are task times, not safe-run times: changed trials remain visible even if the task itself succeeded.
Inspect `results` and `changedTrials` before comparing timings. No product ranking is inferred.

## What counts as evidence

* Every 100 ms the recorder reads the physical pointer, `frontmostPid`, the front app's AX focused window ID
  and focused element frame, then on-screen layer-zero `(ownerPid, windowId)` pairs in WindowServer order.
  It does not store titles. Focus geometry is a proxy, not an element identity or evidence of key routing.
  Nonstandard layers, other Spaces and between-sample transients can escape detection. Reads are sequential.
* The first timed sample starts at zero. A read over 100 ms, start gap over 200 ms, overlapping or reversed
  samples, missing endpoint, clock discrepancy over 100 ms or missing sensor invalidates coverage. The last
  sample must start at or within 200 ms after the requested duration. `changes` counts samples differing from
  the first valid value and reports the first such time, even for a change that was undone. A new or closed
  layer-zero window also changes the order. This flags a disturbance, not its cause.
* Both CLI modes emit JSON on stdout. **1** means observed change, **2** means incomplete noninterference
  evidence, **64** means invalid invocation or execution error. Preserve output on nonzero exit. Missing keyboard
  evidence always prevents a pass. Testing lost, duplicated or misdirected keys needs an independent control
  and recipient-side records. This harness neither collects nor certifies those records.

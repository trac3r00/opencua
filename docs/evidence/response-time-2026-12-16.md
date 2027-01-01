# OpenCUA response time, December 16, 2026

On this M1 Pro, warm Finder and Brave window reads met the 100 ms p95 target.
System Settings did not. No result here establishes 98% accuracy across apps.
These are local development builds, not a deployment or a comparison with another product.

## Live measurements

One warmup, then 20 requests per app through the signed development MCP helper.
Use background delivery, cursor and HUD off, verbose replies, `OPENCUA_TIMING=1`,
`get_app_state` with `profile: "fast"` and `diff_only: false`. Measure at the
client, including transport. Quantiles are nearest rank, in milliseconds.
The app and machine load can change between runs. No model time is included.

| Workload | Before p50 / p95 | After p50 / p95 | After first attempts |
| --- | ---: | ---: | ---: |
| Finder read | 116.65 / 292.50 | 59.51 / 66.63 | 20/20 |
| Brave Browser read | 98.88 / 161.19 | 51.75 / 58.04 | 20/20 |
| System Settings read | 344.15 / 1025.48 | 251.02 / 353.51 | 20/20 |
| Settings sidebar click reply | 931.31 / 1021.43 | 771.85 / 952.58 | 6/6 |
| Same click through independent confirmation | not timed | 974.88 / 1171.49 | same six |

Reads required a token, nonempty elements and matching PID and window ID.
The final run also compared bundle and title to the warmup. Settings had no
initial title, so matching it does not establish pane identity. Brave reached
the 250-row budget. This is not full web page coverage or browser input QA.
One front-app change stopped the action phase before any click. A separate
background run checked the front app before each action and after cleanup.
Only a newly launched Settings instance was used and quit. No preferences
were changed. No Finder or browser input was sent for this comparison.

Alternate Appearance and Displays using the current token and unique observed
sidebar button ID. Check the click reply title and a fresh read of the same
window with the requested title. The second timer includes that read; the
first does not. The six post-change click captures alone took 232, 797, 569,
640, 615 and 647 ms. This includes host work, not just OS time. Even removing
all other overhead would not meet the target on these captures. Do not
substitute dispatch time, stale state or a smaller tree for verified results.
The sample is too small to infer a 98% success rate. No retries counted.

## Isolated workloads

| Workload | Before | After | Check |
| --- | ---: | ---: | --- |
| `bun scripts/bench-wide-window.mjs` | 108.875 ms | 4.381 ms | 3,000 cells, every output row and child ID |
| `bun scripts/bench-reading-rows.mjs` | 3.400 ms | 2.231 ms | flat 2,000-element fixture |
| `bun scripts/bench-hotpaths.mjs --rounds 15` | 49.8 ms | 35.8 ms | 18,286 elements, observation median |
| Direct CLI `apps list` | 468.83 ms | 253.58 ms | daemon off, process median |

The first two numbers per column are medians of seven process-level benchmark
medians. The wide case passed the 10x stretch gate; the CLI did not (1.85x).
For the CLI, run `OPENCUA_CLI_DAEMON=off OPENCUA_CURSOR=off OPENCUA_HUD=off node packages/cli/dist/cli.js --no-cursor apps list`
seven times. Text no longer fetches unused usage data. JSON still does.

With one warmup and 100 measured requests, `forwardToDaemon` on an isolated
socket returned the expected Finder PID, bundle and name 100/100 times
(p50 15.60 ms, p95 22.97 ms). This excludes CLI process startup. SDK
`parallel` binding Finder and Brave to independently checked PIDs returned
both correctly 100/100 times (p50 19.16 ms, p95 44.71 ms). This measures
app resolution, not actions. Named lanes share one inventory per batch.

`bun scripts/bench-tools.mjs --runs 100 --rows 200 --replies compact` exercised
39 tools on a virtual host. The same 16 rejection and 16 replay cases ran
before and after. Worst tool p95 was `get_capabilities` (44.12 to 26.64 ms).
Virtual contracts are not desktop accuracy trials.

## Safety checks

The AX reader reuses constant attribute names and type IDs, not app content.
Window resolution metadata is local to a resolution. The table writer avoids
rescanning wide sibling lists. `click_target` can return the complete,
matching verification observation instead of taking a third snapshot.
`strategic-targeting.protocol.test.ts` exercises partial trees, different
windows, screenshots and a transient change. `verify-state.protocol.test.ts`
checks title handling. The focused protocol run including deadline, occlusion,
token lifetime, window claims and target freshness passed 100 tests.

`pnpm lint`, `pnpm typecheck` and `pnpm check` passed. The full suite reported
`5838 pass`, `1 skip`, `0 fail` across 578 files. The skipped case concerns
an app that stops answering accessibility messages. That live hang boundary
is not verified by this run.

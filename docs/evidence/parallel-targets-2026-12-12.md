# Two-app target resolution on macOS, 2026-12-12

The two parallel tools now resolve all names against **one running-app inventory per request**.
If a name was missing, that entry fails without another lookup or dispatch. Previously, Finder
could appear between checks and both `Finder` and `1234` could be reported as successful
observations of PID 1234. In a write batch, the missing entry could even dispatch. The other
entry should still run, and the unused token should work once on its actual target.

## Reproduce

From a checkout with dependencies present, build only the TypeScript core and run:

```sh
pnpm --filter @opencua/core build:ts
scripts/bun-test.sh packages/mcp/src/parallel-tools.protocol.test.ts packages/mcp/src/parallel-tools.property.test.ts
bun scripts/bench-parallel.ts --runs 30
bun --preload ./scripts/fixtures/parallel-native-inventory.mjs scripts/bench-parallel.ts --runs 30
```

The last command is macOS-only. It calls `getRunningApplications` once per inventory read and
discards the data. The same two fixture apps supply names, PIDs, observations and write effects
in both runs. The MCP client and server communicate in memory. This measures the protocol
round trip including the cost of native enumeration, **not** real screen capture, native input,
model time, or end-to-end desktop tasks.

## Results

Apple M1 Pro, Bun 1.4.5, baseline `98a1d4c` with identical benchmark and preload files.
Eight pairs of fresh processes, alternating which build ran first. These are medians of eight
per-process p50 and p95 values, not pooled percentiles. Each process ran 30 requests per row.

| Target and operation | Inventory reads before → after | p50 ms before → after | p95 ms before → after |
|---|---:|---:|---:|
| Name, `observe_apps` | 2 → 1 | 23.771 → 12.150 | 39.058 → 18.516 |
| Name, `run_parallel` | 2 → 1 | 24.023 → 12.337 | 33.262 → 17.755 |
| PID, `observe_apps` | 0 → 0 | 0.196 → 0.193 | 0.418 → 0.399 |
| PID, `run_parallel` | 0 → 0 | 0.230 → 0.220 | 0.389 → 0.384 |

Each row had 0 failed requests out of 240 per revision. Separately, all eight baseline drift
probes returned duplicate successes; all eight fixed runs reported a missing name and preserved
the numeric target. Without the preload, named `run_parallel` p50 was 0.348 → 0.381 ms:
the gain comes from avoiding native reads, not from making the in-memory dispatch faster.

The local Cua Driver 0.73.0 and agent-desktop 1.4.0 were behind npm's 0.73.7 and 1.4.1 at
measurement time. No other product ran this workload. These numbers do not rank vendors.

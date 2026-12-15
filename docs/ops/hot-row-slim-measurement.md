# GT-4.2 Hot DB Row Slimming — Real PostgreSQL 16 Before/After Measurement

This record provides the real PostgreSQL 16 proof for **GT-4.2** (hot-row slimming of `scan_queue.result_json`, daily `usage_events` and `api_calls` rollups, `/tmp` sweeper, and telemetry JSONL rotation).

## Scope & Code Under Measurement

- Core primitives: `src/core/hot-row-slim.js`
- Periodic worker-tick wiring: `website/app/lib/maintenance-tick.js` (`SCAN_QUEUE_SLIM_AGE_DAYS = 8`, bounded above the 7-day supersede lookback and below the 14-day `scan_queue` purge window)
- Scheduled CLI runner: `scripts/ops/run-retention-purge.js`
- Measurement harness: `scripts/ops/measure-hot-row-slim.js`
- Real PG16 control-pair tests: `tests/gt-4-2-hot-row-slim-benchmark.test.js`, `tests/gt-4-1-4-2-retention-slim-wiring.test.js`

## Command Executed

```sh
TMPDIR=/tmp GATETEST_REQUIRE_PG=1 node scripts/ops/measure-hot-row-slim.js
```

## Measured Before / After Summary (Per 1,000 Scans, Real PostgreSQL 16.15)

Workload: 1,000 aged `scan_queue` rows (10 days old, `>= 8d` slimming threshold) with realistic multi-KB `result_json` payloads (findings, snippets, diffs, module traces, raw file context), plus 50 fresh negative-control rows (2 days old, `< 8d`), 1,000 `usage_events` rows, and 500 `api_calls` rows in the 24-hour rollup window (plus 2 out-of-window 48-hour control rows). All 28 production schema migrations (`website/migrations/schema/`) were applied to a fresh local PostgreSQL 16.15 cluster.

| Metric (Per 1,000 Aged Scans) | Before `slimHotRows` | After `slimHotRows` (+ `VACUUM FULL`) | Bytes Saved | Reduction |
| --- | ---: | ---: | ---: | ---: |
| `SUM(pg_column_size(result_json))` (post-TOAST PG16 on-disk column bytes) | 5,759,119 B (5.49 MiB) | 501,980 B (490.2 KiB) | 5,257,139 B (5.01 MiB) | **91.28%** |
| `SUM(octet_length(result_json::text))` (uncompressed JSONB text bytes) | 13,070,978 B (12.47 MiB) | 400,748 B (391.4 KiB) | 12,670,230 B (12.08 MiB) | **96.93%** |
| `pg_table_size('scan_queue')` (heap + TOAST, incl. 50 untouched fresh rows) | 7,389,184 B (7.05 MiB) | 1,056,768 B (1.01 MiB) | 6,332,416 B (6.04 MiB) | **85.70%** |
| `pg_total_relation_size('scan_queue')` (heap + TOAST + all indexes) | 7,692,288 B (7.34 MiB) | 1,343,488 B (1.28 MiB) | 6,348,800 B (6.05 MiB) | **82.53%** |

Notes on PostgreSQL MVCC honesty:
- Immediately after `UPDATE` (before `VACUUM FULL`), `SUM(pg_column_size(result_json))` for the 1,000 aged rows drops immediately from 5,759,119 B to 501,980 B (**-91.28%**), while `pg_table_size` temporarily rises from 7,389,184 B to 7,905,280 B due to dead MVCC tuples awaiting autovacuum page reuse (`autovacuum_vacuum_scale_factor = 0.05` from migration `0019_scan_queue_archive.sql`).
- After `VACUUM FULL ANALYZE scan_queue`, TOAST storage drops from 7,159,808 B to 360,448 B (holding only the 50 untouched fresh control rows), cutting `pg_table_size` by **85.70%** and `pg_total_relation_size` by **82.53%**.

## Control-Pair & Idempotency Verification

- **Fresh rows negative control (50 rows `< 8d`):** `freshColumnBytes` unchanged (`287,599 B -> 287,599 B`), `freshTextBytes` unchanged (`648,192 B -> 648,192 B`), full `rawFiles` preserved.
- **Preserved summary fields on slimmed aged rows:** `slimVersion: 1`, `verdict`, `grade`, `score`, `blockingCount`, `commitSha`, and `topFindingIds` preserved; `rawFiles` and `logs` removed.
- **SQL daily rollup (`usage_events` + `api_calls`):** 1,500 in-window rows (1,000 `usage_events` + 500 `api_calls`) aggregated via PostgreSQL `GROUP BY` into 10 exact `(utcDay, surface, tier)` buckets (`1,251,500` tokens, `$12.00` estimated cost, `0` skipped, `0` truncated, 48-hour out-of-window controls excluded).
- **Idempotent re-run:** Second `slimHotRows` invocation reported `reSlimmedRows: 0`, `reCheckedRows: 0`, `rollupDeltaEvents: 0`, `rollupDeltaTokens: 0`, `rollupDeltaCostUsd: 0`, `rollupBucketsExactMatch: true`, `tmpSecondRunRemoved: 0`, `telemetrySecondRunRotated: 0`.
- **`/tmp` sweeper:** 3 aged `gt-*` directories removed (`12,888 B` freed), 2 fresh `gt-*` directories kept, 1 aged foreign directory preserved, 1 aged symlink escape target preserved.
- **Telemetry JSONL rotation:** Oversized `mcp-telemetry.jsonl` (`10,810 B`) rotated atomically to `.1.gz` (`3,015 B` gzipped, lossless gunzip round-trip, active file truncated to `0 B`); small `session-fixes.jsonl` untouched; absent `fix-attempts.jsonl` reported cleanly as `absent`.

## Exact Raw Measured Transcript

```json
{
  "status": "PASSED",
  "planRow": "GT-4.2",
  "measuredAt": "2026-12-13T12:00:00.000Z",
  "postgres": {
    "clusterMode": "ephemeral_pg_local",
    "version": "PostgreSQL 16.15 (Homebrew) on aarch64-apple-darwin27.0.0, compiled by Apple clang version 21.0.0 (clang-2100.3.34.2), 64-bit",
    "migrationsApplied": 28
  },
  "workload": {
    "agedScans": 1000,
    "freshControlScans": 50,
    "slimAgeThresholdDays": 8,
    "usageEventsInWindow": 1000,
    "apiCallsInWindow": 500,
    "batchesExecuted": 1,
    "totalChecked": 1000,
    "totalSlimmed": 1000
  },
  "storage": {
    "before": {
      "totalRelationBytes": 7692288,
      "tableBytes": 7389184,
      "heapBytes": 196608,
      "indexesBytes": 303104,
      "toastBytes": 7159808,
      "totalRows": 1050,
      "agedRows": 1000,
      "freshRows": 50,
      "slimmedRows": 0,
      "totalColumnBytes": 6046718,
      "agedColumnBytes": 5759119,
      "freshColumnBytes": 287599,
      "totalTextBytes": 13719170,
      "agedTextBytes": 13070978,
      "freshTextBytes": 648192
    },
    "afterSlimBeforeVacuumFull": {
      "totalRelationBytes": 8224768,
      "tableBytes": 7905280,
      "heapBytes": 712704,
      "indexesBytes": 319488,
      "toastBytes": 7159808,
      "totalRows": 1050,
      "agedRows": 1000,
      "freshRows": 50,
      "slimmedRows": 1000,
      "totalColumnBytes": 789579,
      "agedColumnBytes": 501980,
      "freshColumnBytes": 287599,
      "totalTextBytes": 1048940,
      "agedTextBytes": 400748,
      "freshTextBytes": 648192
    },
    "afterSlimAfterVacuumFull": {
      "totalRelationBytes": 1343488,
      "tableBytes": 1056768,
      "heapBytes": 696320,
      "indexesBytes": 286720,
      "toastBytes": 360448,
      "totalRows": 1050,
      "agedRows": 1000,
      "freshRows": 50,
      "slimmedRows": 1000,
      "totalColumnBytes": 789579,
      "agedColumnBytes": 501980,
      "freshColumnBytes": 287599,
      "totalTextBytes": 1048940,
      "agedTextBytes": 400748,
      "freshTextBytes": 648192
    },
    "per1000Scans": {
      "pgColumnBytesBefore": 5759119,
      "pgColumnBytesAfter": 501980,
      "pgColumnBytesSaved": 5257139,
      "pgColumnReductionPct": 91.28,
      "jsonTextBytesBefore": 13070978,
      "jsonTextBytesAfter": 400748,
      "jsonTextBytesSaved": 12670230,
      "jsonTextReductionPct": 96.93,
      "pgTableBytesBefore": 7389184,
      "pgTableBytesAfterVacuumFull": 1056768,
      "pgTableBytesSaved": 6332416,
      "pgTableReductionPct": 85.7,
      "pgTotalRelationBytesBefore": 7692288,
      "pgTotalRelationBytesAfterVacuumFull": 1343488,
      "pgTotalRelationBytesSaved": 6348800,
      "pgTotalRelationReductionPct": 82.53
    }
  },
  "dailyRollup": {
    "bucketCount": 10,
    "totalEventsRolledUp": 1500,
    "totalTokensRolledUp": 1251500,
    "totalCostUsdRolledUp": 12,
    "skippedRows": 0
  },
  "idempotency": {
    "secondRunStatus": "PASSED",
    "reSlimmedRows": 0,
    "reCheckedRows": 0,
    "rollupDeltaEvents": 0,
    "rollupDeltaTokens": 0,
    "rollupDeltaCostUsd": 0,
    "rollupBucketsExactMatch": true,
    "tmpSecondRunRemoved": 0,
    "telemetrySecondRunRotated": 0
  },
  "controls": {
    "freshRowsUntouched": true,
    "agedSummaryPreserved": true,
    "dailyRollupExactCount": true,
    "tmpSweeperControls": {
      "removedCount": 3,
      "keptCount": 2,
      "skippedForeign": 2,
      "bytesFreed": 12888,
      "foreignPreserved": true,
      "symlinkOutsidePreserved": true
    },
    "telemetryRotationControls": {
      "oversizedRotated": true,
      "oversizedOriginalBytes": 10810,
      "oversizedCompressedBytes": 3015,
      "oversizedTruncatedToZero": true,
      "archiveRoundTripOk": true,
      "smallUntouched": true,
      "absentHandledCleanly": true
    }
  }
}
```

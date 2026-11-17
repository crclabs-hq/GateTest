# Flywheel Pattern Miner — Nightly Report

_Generated 2026-10-26T03:04:58.398Z_

Inputs: 292 session-fix(es), 2322 fix-attempt(s), 258 MCP event(s).
Excluded: 4902 fix-attempt record(s) under known test-fixture rule keys.

## NOT CHECKED

This report is not a clean result. What was not checked, and why:

- **fix-attempts**: /home/bun/.gatetest/telemetry/fix-attempts.jsonl holds 4902 record(s) under test-fixture rule keys (totally-novel-rule 2408, rule-A 430, novel-rule-x 430, no-such-rule 430, test-rule-key 430, rare-rule 172, rule-B 172, rule-a 86, rule-b 86, rule-c 86, src-sensitive-file.js 86, old-rule 86): the test suite wrote into this store. Those are excluded below, but the same test runs also wrote records under real-looking keys that cannot be told apart, so the rule-key and layer figures are not production data

## Recommendations

- **investigate-module** — `support`: 26 session-fixes recorded — high-touch module, candidate for refactor or rule split
- **investigate-module** — `security`: 13 session-fixes recorded — high-touch module, candidate for refactor or rule split
- **investigate-module** — `perf:event-cleanup`: 13 session-fixes recorded — high-touch module, candidate for refactor or rule split
- **mcp-never-called**: Free MCP tools never invoked: scan_url, check_health, list_modules, get_badge — improve discoverability (prompts endpoint, description, /mcp page)

## Top modules by fix-count

| Module | Fixes |
| --- | --- |
| `support` | 26 |
| `security` | 13 |
| `perf:event-cleanup` | 13 |
| `admin` | 9 |
| `medic` | 7 |
| `engine` | 7 |
| `deploy` | 7 |
| `quality:console` | 6 |
| `onboarding` | 6 |
| `trainer` | 6 |

## Top rule keys by attempt count

_NOT CHECKED: the fix-attempts input is listed above._

| Rule key | Attempts |
| --- | --- |
| `js-reject-unauthorized` | 430 |
| `missing-header` | 430 |
| `(unspecified)` | 344 |
| `py-float-cast` | 344 |
| `logic:throws — parse throws` | 258 |
| `add() returns the wrong value` | 172 |
| `unitTests:unit-tests:run — failing test "clamp" — Expected values to be strictly equal:

1 !== 5` | 172 |
| `logic:arith — add() returns the wrong value` | 86 |
| `empty-catch` | 86 |

## Recurring subjects (recipe candidates)

_No recurring patterns yet._

## Under-tested modules (regression-test gaps)

_All modules are at ≥1 test added per fix on average._

## Flywheel maturity (Claude vs deterministic share)

_NOT CHECKED: the fix-attempts input is listed above._

- Total attempts: **2322**
- Claude share: **100.0%**
- Deterministic share (ast + rule + recipe): **0.0%**

| Layer | Attempts | Successes |
| --- | --- | --- |
| ast | 0 | 0 |
| rule | 0 | 0 |
| recipe | 0 | 0 |
| claude | 2322 | 1806 |
| null | 0 | 0 |

## MCP tool usage (discoverability signal)

Total calls: **258**

| Tool | Calls | Success rate | Avg latency | Gate denials |
| --- | --- | --- | --- | --- |
| `scan_local` | 172 | 100% | 380ms | 0 |
| `run_module` | 86 | 100% | 8ms | 0 |

**Never called (free tools):** `scan_url`, `check_health`, `list_modules`, `get_badge`


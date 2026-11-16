# Flywheel Pattern Miner — Nightly Report

_Generated 2026-10-28T03:03:08.575Z_

Inputs: 439 session-fix(es), 6483 fix-attempt(s), 510 MCP event(s).
Excluded: 13908 fix-attempt record(s) under known test-fixture rule keys.

## NOT CHECKED

This report is not a clean result. What was not checked, and why:

- **fix-attempts**: /home/bun/.gatetest/telemetry/fix-attempts.jsonl holds 13908 record(s) under test-fixture rule keys (totally-novel-rule 6832, rule-A 1220, novel-rule-x 1220, no-such-rule 1220, test-rule-key 1220, rare-rule 488, rule-B 488, rule-a 244, rule-b 244, rule-c 244, src-sensitive-file.js 244, old-rule 244): the test suite wrote into this store. Those are excluded below, but the same test runs also wrote records under real-looking keys that cannot be told apart, so the rule-key and layer figures are not production data

## Recommendations

- **investigate-module** — `support`: 47 session-fixes recorded — high-touch module, candidate for refactor or rule split
- **investigate-module** — `security`: 19 session-fixes recorded — high-touch module, candidate for refactor or rule split
- **investigate-module** — `admin`: 13 session-fixes recorded — high-touch module, candidate for refactor or rule split
- **candidate-recipe**: 4 commits with this signature — convert to deterministic recipe
- **candidate-recipe**: 3 commits with this signature — convert to deterministic recipe
- **candidate-recipe**: 3 commits with this signature — convert to deterministic recipe
- **mcp-never-called**: Free MCP tools never invoked: scan_url, check_health, list_modules, get_badge — improve discoverability (prompts endpoint, description, /mcp page)

## Top modules by fix-count

| Module | Fixes |
| --- | --- |
| `support` | 47 |
| `security` | 19 |
| `admin` | 13 |
| `perf:event-cleanup` | 13 |
| `website` | 10 |
| `deploy` | 9 |
| `engine` | 8 |
| `secrets` | 7 |
| `medic` | 7 |
| `quality:console` | 7 |

## Top rule keys by attempt count

_NOT CHECKED: the fix-attempts input is listed above._

| Rule key | Attempts |
| --- | --- |
| `js-reject-unauthorized` | 1220 |
| `missing-header` | 1220 |
| `(unspecified)` | 976 |
| `py-float-cast` | 976 |
| `logic:throws — parse throws` | 627 |
| `add() returns the wrong value` | 488 |
| `unitTests:unit-tests:run — failing test "clamp" — Expected values to be strictly equal:

1 !== 5` | 488 |
| `logic:arith — add() returns the wrong value` | 244 |
| `empty-catch` | 244 |

## Recurring subjects (recipe candidates)

| Pattern (head) | Hits |
| --- | --- |
| `fix(website): changelog page casts the gener` | 4 |
| `fix(cli): one pre-scan line honours both` | 3 |
| `fix(gitignore): env contract files stay in sco` | 3 |

## Under-tested modules (regression-test gaps)

_All modules are at ≥1 test added per fix on average._

## Flywheel maturity (Claude vs deterministic share)

_NOT CHECKED: the fix-attempts input is listed above._

- Total attempts: **6483**
- Claude share: **100.0%**
- Deterministic share (ast + rule + recipe): **0.0%**

| Layer | Attempts | Successes |
| --- | --- | --- |
| ast | 0 | 0 |
| rule | 0 | 0 |
| recipe | 0 | 0 |
| claude | 6483 | 5019 |
| null | 0 | 0 |

## MCP tool usage (discoverability signal)

Total calls: **510**

| Tool | Calls | Success rate | Avg latency | Gate denials |
| --- | --- | --- | --- | --- |
| `scan_local` | 340 | 100% | 85ms | 0 |
| `run_module` | 170 | 100% | 2ms | 0 |

**Never called (free tools):** `scan_url`, `check_health`, `list_modules`, `get_badge`


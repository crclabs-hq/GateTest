# Flywheel Pattern Miner — Nightly Report

_Generated 2026-10-30T03:27:02.160Z_

Inputs: 489 session-fix(es), 3267 fix-attempt(s), 213 MCP event(s).
Excluded: 7125 fix-attempt record(s) under known test-fixture rule keys.

## NOT CHECKED

This report is not a clean result. What was not checked, and why:

- **fix-attempts**: /home/bun/.gatetest/telemetry/fix-attempts.jsonl holds 7125 record(s) under test-fixture rule keys (totally-novel-rule 3500, rule-A 625, novel-rule-x 625, no-such-rule 625, test-rule-key 625, rare-rule 250, rule-B 250, rule-a 125, rule-b 125, rule-c 125, src-sensitive-file.js 125, old-rule 125): the test suite wrote into this store. Those are excluded below, but the same test runs also wrote records under real-looking keys that cannot be told apart, so the rule-key and layer figures are not production data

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
| `deploy` | 13 |
| `perf:event-cleanup` | 13 |
| `website` | 11 |
| `secrets` | 11 |
| `engine` | 8 |
| `medic` | 7 |
| `(unattributed)` | 7 |

## Top rule keys by attempt count

_NOT CHECKED: the fix-attempts input is listed above._

| Rule key | Attempts |
| --- | --- |
| `js-reject-unauthorized` | 625 |
| `missing-header` | 625 |
| `(unspecified)` | 500 |
| `py-float-cast` | 500 |
| `logic:throws — parse throws` | 267 |
| `add() returns the wrong value` | 250 |
| `unitTests:unit-tests:run — failing test "clamp" — Expected values to be strictly equal:

1 !== 5` | 250 |
| `logic:arith — add() returns the wrong value` | 125 |
| `empty-catch` | 125 |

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

- Total attempts: **3267**
- Claude share: **100.0%**
- Deterministic share (ast + rule + recipe): **0.0%**

| Layer | Attempts | Successes |
| --- | --- | --- |
| ast | 0 | 0 |
| rule | 0 | 0 |
| recipe | 0 | 0 |
| claude | 3267 | 2517 |
| null | 0 | 0 |

## MCP tool usage (discoverability signal)

Total calls: **213**

| Tool | Calls | Success rate | Avg latency | Gate denials |
| --- | --- | --- | --- | --- |
| `scan_local` | 142 | 100% | 95ms | 0 |
| `run_module` | 71 | 100% | 2ms | 0 |

**Never called (free tools):** `scan_url`, `check_health`, `list_modules`, `get_badge`


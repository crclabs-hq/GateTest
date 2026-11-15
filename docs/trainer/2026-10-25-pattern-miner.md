# Flywheel Pattern Miner — Nightly Report

_Generated 2026-10-25T13:09:52.571Z_

Inputs: 356 session-fix(es), 6375 fix-attempt(s), 498 MCP event(s).
Excluded: 13680 fix-attempt record(s) under known test-fixture rule keys.

## NOT CHECKED

This report is not a clean result. What was not checked, and why:

- **fix-attempts**: /home/bun/.gatetest/telemetry/fix-attempts.jsonl holds 13680 record(s) under test-fixture rule keys (totally-novel-rule 6720, rule-A 1200, novel-rule-x 1200, no-such-rule 1200, test-rule-key 1200, rare-rule 480, rule-B 480, rule-a 240, rule-b 240, rule-c 240, src-sensitive-file.js 240, old-rule 240): the test suite wrote into this store. Those are excluded below, but the same test runs also wrote records under real-looking keys that cannot be told apart, so the rule-key and layer figures are not production data

## Recommendations

- **investigate-module** — `support`: 16 session-fixes recorded — high-touch module, candidate for refactor or rule split
- **investigate-module** — `security`: 15 session-fixes recorded — high-touch module, candidate for refactor or rule split
- **investigate-module** — `admin`: 13 session-fixes recorded — high-touch module, candidate for refactor or rule split
- **candidate-recipe**: 4 commits with this signature — convert to deterministic recipe
- **candidate-recipe**: 3 commits with this signature — convert to deterministic recipe
- **candidate-recipe**: 3 commits with this signature — convert to deterministic recipe
- **mcp-never-called**: Free MCP tools never invoked: scan_url, check_health, list_modules, get_badge — improve discoverability (prompts endpoint, description, /mcp page)

## Top modules by fix-count

| Module | Fixes |
| --- | --- |
| `support` | 16 |
| `security` | 15 |
| `admin` | 13 |
| `perf:event-cleanup` | 13 |
| `website` | 10 |
| `engine` | 8 |
| `deploy` | 8 |
| `secrets` | 7 |
| `medic` | 7 |
| `onboarding` | 6 |

## Top rule keys by attempt count

_NOT CHECKED: the fix-attempts input is listed above._

| Rule key | Attempts |
| --- | --- |
| `js-reject-unauthorized` | 1200 |
| `missing-header` | 1200 |
| `(unspecified)` | 960 |
| `py-float-cast` | 960 |
| `logic:throws — parse throws` | 615 |
| `add() returns the wrong value` | 480 |
| `unitTests:unit-tests:run — failing test "clamp" — Expected values to be strictly equal:

1 !== 5` | 480 |
| `logic:arith — add() returns the wrong value` | 240 |
| `empty-catch` | 240 |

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

- Total attempts: **6375**
- Claude share: **100.0%**
- Deterministic share (ast + rule + recipe): **0.0%**

| Layer | Attempts | Successes |
| --- | --- | --- |
| ast | 0 | 0 |
| rule | 0 | 0 |
| recipe | 0 | 0 |
| claude | 6375 | 4935 |
| null | 0 | 0 |

## MCP tool usage (discoverability signal)

Total calls: **498**

| Tool | Calls | Success rate | Avg latency | Gate denials |
| --- | --- | --- | --- | --- |
| `scan_local` | 332 | 100% | 85ms | 0 |
| `run_module` | 166 | 100% | 2ms | 0 |

**Never called (free tools):** `scan_url`, `check_health`, `list_modules`, `get_badge`


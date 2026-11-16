# Flywheel Pattern Miner — Nightly Report

_Generated 2026-10-25T03:03:41.457Z_

Inputs: 241 session-fix(es), 1596 fix-attempt(s), 57 MCP event(s).

## Recommendations

- **investigate-module** — `perf:event-cleanup`: 13 session-fixes recorded — high-touch module, candidate for refactor or rule split
- **investigate-module** — `security`: 12 session-fixes recorded — high-touch module, candidate for refactor or rule split
- **investigate-module** — `admin`: 9 session-fixes recorded — high-touch module, candidate for refactor or rule split
- **mcp-never-called**: Free MCP tools never invoked: scan_url, check_health, list_modules, get_badge — improve discoverability (prompts endpoint, description, /mcp page)

## Top modules by fix-count

| Module | Fixes |
| --- | --- |
| `perf:event-cleanup` | 13 |
| `security` | 12 |
| `admin` | 9 |
| `medic` | 7 |
| `engine` | 7 |
| `onboarding` | 6 |
| `php:eval` | 5 |
| `quality:console` | 5 |
| `vendored` | 4 |
| `perf:render-blocking` | 4 |

## Top rule keys by attempt count

| Rule key | Attempts |
| --- | --- |
| `totally-novel-rule` | 532 |
| `js-reject-unauthorized` | 95 |
| `missing-header` | 95 |
| `rule-A` | 95 |
| `novel-rule-x` | 95 |
| `no-such-rule` | 95 |
| `test-rule-key` | 95 |
| `(unspecified)` | 76 |
| `py-float-cast` | 76 |
| `logic:throws — parse throws` | 57 |

## Recurring subjects (recipe candidates)

_No recurring patterns yet._

## Under-tested modules (regression-test gaps)

_All modules are at ≥1 test added per fix on average._

## Flywheel maturity (Claude vs deterministic share)

- Total attempts: **1596**
- Claude share: **57.1%**
- Deterministic share (ast + rule + recipe): **32.1%**

| Layer | Attempts | Successes |
| --- | --- | --- |
| ast | 171 | 0 |
| rule | 171 | 0 |
| recipe | 171 | 0 |
| claude | 912 | 684 |
| null | 171 | 0 |

## MCP tool usage (discoverability signal)

Total calls: **57**

| Tool | Calls | Success rate | Avg latency | Gate denials |
| --- | --- | --- | --- | --- |
| `scan_local` | 38 | 100% | 377ms | 0 |
| `run_module` | 19 | 100% | 8ms | 0 |

**Never called (free tools):** `scan_url`, `check_health`, `list_modules`, `get_badge`


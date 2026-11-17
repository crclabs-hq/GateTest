# Flywheel Pattern Miner — Nightly Report

_Generated 2026-10-31T03:02:17.087Z_

Inputs: 217 session-fix(es), 0 fix-attempt(s), 0 MCP event(s).

## NOT CHECKED

This report is not a clean result. What was not checked, and why:

- **fix-attempts**: /home/bun/.gatetest/telemetry/fix-attempts.jsonl does not exist, so nothing was read from it
- **mcp-telemetry**: /home/bun/.gatetest/mcp-telemetry.jsonl does not exist, so nothing was read from it

## Recommendations

- **investigate-module** — `support`: 47 session-fixes recorded — high-touch module, candidate for refactor or rule split
- **investigate-module** — `perf:event-cleanup`: 13 session-fixes recorded — high-touch module, candidate for refactor or rule split
- **investigate-module** — `quality:console`: 7 session-fixes recorded — high-touch module, candidate for refactor or rule split

## Top modules by fix-count

| Module | Fixes |
| --- | --- |
| `support` | 47 |
| `perf:event-cleanup` | 13 |
| `quality:console` | 7 |
| `deploy` | 6 |
| `security` | 6 |
| `trainer` | 6 |
| `ssrf` | 5 |
| `precision` | 5 |
| `php:eval` | 5 |
| `secrets` | 4 |

## Top rule keys by attempt count

_NOT CHECKED: the fix-attempts input is listed above._

_None._

## Recurring subjects (recipe candidates)

_No recurring patterns yet._

## Under-tested modules (regression-test gaps)

_All modules are at ≥1 test added per fix on average._

## Flywheel maturity (Claude vs deterministic share)

_NOT CHECKED: the fix-attempts input is listed above._

_No fix attempts yet. The flywheel hasn't had a chance to mature._

## MCP tool usage (discoverability signal)

_NOT CHECKED: the mcp-telemetry input is listed above._


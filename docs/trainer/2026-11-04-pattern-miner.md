# Flywheel Pattern Miner — Nightly Report

_Generated 2026-11-04T03:04:08.611Z_

Inputs: 144 session-fix(es), 0 fix-attempt(s), 0 MCP event(s).

## NOT CHECKED

This report is not a clean result. What was not checked, and why:

- **fix-attempts**: /home/bun/.gatetest/telemetry/fix-attempts.jsonl does not exist, so nothing was read from it
- **mcp-telemetry**: /home/bun/.gatetest/mcp-telemetry.jsonl does not exist, so nothing was read from it

## Recommendations

- **investigate-module** — `support`: 19 session-fixes recorded — high-touch module, candidate for refactor or rule split
- **investigate-module** — `auth-bypass`: 11 session-fixes recorded — high-touch module, candidate for refactor or rule split
- **investigate-module** — `precision`: 7 session-fixes recorded — high-touch module, candidate for refactor or rule split

## Top modules by fix-count

| Module | Fixes |
| --- | --- |
| `support` | 19 |
| `auth-bypass` | 11 |
| `precision` | 7 |
| `test-integrity` | 6 |
| `pentest-gate` | 5 |
| `ssrf` | 5 |
| `report` | 4 |
| `secrets` | 4 |
| `log-pii` | 3 |
| `security` | 3 |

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


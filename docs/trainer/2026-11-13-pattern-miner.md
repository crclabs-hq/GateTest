# Flywheel Pattern Miner — Nightly Report

_Generated 2026-11-13T07:42:11.942Z_

Inputs: 76 session-fix(es), 0 fix-attempt(s), 0 MCP event(s).

## NOT CHECKED

This report is not a clean result. What was not checked, and why:

- **fix-attempts**: /home/bun/.gatetest/telemetry/fix-attempts.jsonl does not exist, so nothing was read from it
- **mcp-telemetry**: /home/bun/.gatetest/mcp-telemetry.jsonl does not exist, so nothing was read from it

## Recommendations

- **investigate-module** — `auth-bypass`: 11 session-fixes recorded — high-touch module, candidate for refactor or rule split
- **investigate-module** — `precision`: 7 session-fixes recorded — high-touch module, candidate for refactor or rule split
- **investigate-module** — `test-integrity`: 6 session-fixes recorded — high-touch module, candidate for refactor or rule split

## Top modules by fix-count

| Module | Fixes |
| --- | --- |
| `auth-bypass` | 11 |
| `precision` | 7 |
| `test-integrity` | 6 |
| `pentest-gate` | 5 |
| `report` | 4 |
| `flaky-tests` | 2 |
| `stream-decode-stall` | 2 |
| `cveFeed` | 2 |
| `lint` | 2 |
| `n-plus-one` | 2 |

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


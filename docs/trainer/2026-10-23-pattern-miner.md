# Flywheel Pattern Miner — Nightly Report

_Generated 2026-10-23T03:04:39.125Z_

Inputs: 217 session-fix(es), 4683 fix-attempt(s), 0 MCP event(s).

## Recommendations

- **investigate-module** — `security`: 13 session-fixes recorded — high-touch module, candidate for refactor or rule split
- **investigate-module** — `website`: 10 session-fixes recorded — high-touch module, candidate for refactor or rule split
- **investigate-module** — `secrets`: 6 session-fixes recorded — high-touch module, candidate for refactor or rule split
- **candidate-recipe**: 4 commits with this signature — convert to deterministic recipe
- **candidate-recipe**: 3 commits with this signature — convert to deterministic recipe
- **candidate-recipe**: 3 commits with this signature — convert to deterministic recipe

## Top modules by fix-count

| Module | Fixes |
| --- | --- |
| `security` | 13 |
| `website` | 10 |
| `secrets` | 6 |
| `admin` | 6 |
| `onboarding` | 5 |
| `accessibility` | 5 |
| `admin-security` | 5 |
| `a11y` | 4 |
| `bashSafety` | 4 |
| `engine` | 4 |

## Top rule keys by attempt count

| Rule key | Attempts |
| --- | --- |
| `totally-novel-rule` | 1596 |
| `js-reject-unauthorized` | 285 |
| `missing-header` | 285 |
| `rule-A` | 285 |
| `novel-rule-x` | 285 |
| `no-such-rule` | 285 |
| `test-rule-key` | 285 |
| `(unspecified)` | 228 |
| `py-float-cast` | 228 |
| `add() returns the wrong value` | 114 |

## Recurring subjects (recipe candidates)

| Pattern (head) | Hits |
| --- | --- |
| `fix(website): changelog page casts the gener` | 4 |
| `fix(cli): one pre-scan line honours both` | 3 |
| `fix(gitignore): env contract files stay in sco` | 3 |

## Under-tested modules (regression-test gaps)

_All modules are at ≥1 test added per fix on average._

## Flywheel maturity (Claude vs deterministic share)

- Total attempts: **4683**
- Claude share: **56.2%**
- Deterministic share (ast + rule + recipe): **32.9%**

| Layer | Attempts | Successes |
| --- | --- | --- |
| ast | 513 | 0 |
| rule | 513 | 0 |
| recipe | 513 | 0 |
| claude | 2631 | 1947 |
| null | 513 | 0 |

## MCP tool usage (discoverability signal)

_No MCP tool calls recorded yet._


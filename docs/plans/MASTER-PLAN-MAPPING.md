# Master Build Plan to GT row mapping

> **SUPERSEDED 2026-12-10:** `docs/MASTER_BUILD_PLAN.md` is superseded by `docs/plans/build-plan.json` (the one plan) and `docs/plans/launch-path.json` (its order; prose in `docs/plans/LAUNCH-PATH.md`). That file is protected and left unedited, kept as history. Verdicts below were read from code against main 423f54369; each unfinished milestone maps to the GT row that now owns it.

## Fold-in table (2026-12-10): where each Master milestone went

Verdicts come from a read-only code check against main 423f54369 (tests were not run for these rows). DONE and STALE rows have no remaining work.

| Master item | Verdict | Remaining work | Owning row |
| --- | --- | --- | --- |
| 0.1 Sequential Gate Discipline | STALE | Retired: continuous shipping per CLAUDE.md (2026-12-06) | none (retired) |
| M1.1 Live hardening checks | NEEDS_LIVE_CHECK | 5 live curl and config checks; teardown confirmation | GT-3.1, GT-3.9 |
| M1.2 Governance guardrails | PARTIAL | `prepare` script so hooks install; dry-run block test | GT-S.29 |
| M1.3 Parsers and rule standing | PARTIAL | Reconcile ledger counts (0/141 vs 103/239 proven); prove default-on enforcement | GT-S.30 |
| M1.4 Website de-bloat and CI cleanup | NOT_STARTED | 197,527 lines to under 40,000; worktree pruning | GT-S.33 |
| M2.1 External oracles | DONE | Needs node_modules to reproduce | none |
| M2.2 Speed and SARIF | PARTIAL | Official SARIF 2.1.0 schema validation; timing artifacts | GT-S.31 |
| M2.3 PHP/WordPress AST | PARTIAL | woocommerce, classic-editor and 1 MB PHP 8.4 torture runs | GT-S.31 |
| M2.4 CVE-diff flywheel | PARTIAL | Re-measure estate and holdout blocking false positives under 5%; offline replay timing | GT-S.14, GT-S.15 |
| M3.1 Sovereign appliance | NEEDS_LIVE_CHECK | infra/appliance/systemd missing; offline boot proof | GT-S.33 |
| M3.2 LSP and report render | PARTIAL | Live editor latency on a 50k-LOC repo | GT-F.62 |
| M3.3 Bake-off | PARTIAL | Run opengrep, bandit, gosec; fix semgrep 0.25 claim; then publish | GT-S.32 |
| M4 pack contract | DONE | none | none |
| M4.1 ai-app-rescue | DONE | Run its test on main | none |
| M4.2 wordpress-agency | PARTIAL | 5-plugin fleet audit; N-1/N backdoor-diff fixture | GT-S.31 |
| M4.3 tech-dd-license | DONE | CycloneDX 1.6 validate not run | none |
| M4.4 mcp-security | NOT_STARTED | On unmerged branch (a01c82891) | GT-S.26 |
| M4.5 eu-cra | NOT_STARTED | On unmerged branch (c671d9a7e) | GT-S.26 |
| M4.6 eu-ai-act | NOT_STARTED | On unmerged branch (592a198c0) | GT-S.26 |
| M5.1 Commercial activation | NEEDS_CRAIG | PAID_PACKS is empty; entity, billing, publication, unpause sales | GT-S.28, GT-C.6, D-C2 |
| artifacts/goal-proof.json | PARTIAL | Regenerate against current main (waveAPacksVerified false) | GT-S.29 |
| Weekly flywheel | NEEDS_LIVE_CHECK | Confirm scheduled runs and holdout grading on Merjax | GT-S.13, GT-0.1 |

Dashboard claims of 2026-11-30 that the check disproved: "13 packs" (there are 12); "website sells packs" (no price or checkout; GT-S.28); "Wave B packs on main" (none; GT-S.26); "auditors reachable by customers" (CLI only, not MCP or the website; GT-S.27). Packs register and load (55 audit kinds: 43 auditors and 12 packs).

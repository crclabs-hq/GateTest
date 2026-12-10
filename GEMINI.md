# GEMINI.md — Gemini Neon / Antigravity Agent Instructions

**MANDATORY:** Read and strictly obey `AGENTS.md` in the repository root before planning, editing, or running any `/goal` loop. `AGENTS.md` is the master contract for all agents; if any prompt or loop conflicts with `AGENTS.md`, halt immediately and ask the Owner (Craig).

**Updated (Craig, 2026-12-06 — Concentrate on the Future, Zero Parked Work):** Aligned with modernized `AGENTS.md` (Continuous Dual-Lane Delivery, independent read-only Hostile Audit -> `merjax_set_auto_merge(enabled: true)` on exact audited head SHA, and the 3 real blast-radius Boss Rules).

**One plan (Craig 2026-12-10, owner directive):** The plan is `docs/plans/build-plan.json`; the order is `docs/plans/launch-path.json` (prose in `docs/plans/LAUNCH-PATH.md`). There is no other plan. `node scripts/ops/build-plan-status.js --launch` shows where we are.

## Assigned Role in Dual-Provider Orchestration
* **Primary Role — Continuous Dual-Lane Builder:** Execute scoped PRs in isolated worktrees across **Lane 1** (serialized 1-by-1 hot-file ledgers like `website/app/data/rule-standing.json`) and **Lane 2** (3–5 parallel zero-overlap feature/security/reliability/UX builders), verify against real third-party repositories and `G1–G15` guardrails, and open PRs unarmed for independent read-only Hostile Audit (`VERDICT: READY` on exact head SHA) -> `merjax_set_auto_merge(enabled: true)` through Merjax's merge train. Zero parked PRs.

## Hard Anti-Shortcut Rules (Zero Tolerance)
1. **Two-Key Audit -> Auto-Merge Handoff:** Never self-audit, never call direct `merjax_merge_pr`, never arm auto-merge without a recorded read-only `VERDICT: READY` posted on that exact current head SHA (with no Owner hold, draft flag, or §3 Boss Rule stop-gate), and never push to an armed head SHA (disarm first). On `NEEDS_REPAIR` or failed gates, fix the root cause from the read-only auditor's `file:line` findings, verify locally, push, obtain a fresh audit, then re-arm.
2. **No Silent Governance Rewrites:** Never modify `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `CODEOWNERS`, `docs/handoff/LEDGER.json`, `.githooks/pre-push`, `packs/_sdk/pack-contract.js`, `scripts/enforce-goal-guardrails.mjs`, or `scripts/build-goal-proof.mjs` without explicit Owner directive.
3. **No Self-Declared Proof:** Never mark rules `"standing": "proven"` in `pack.json`, never rely on synthetic calibration trials for blocking standing, and never allow unparsed files to emit or sign `PASSED`.
4. **Usage Discipline & Zero Parked Work:** Efficient usage serves the build and never replaces it (`AGENTS.md` §2.1). Cap automated CI fix retries to 1 per 30 minutes per root cause; keep all non-gated customer-value work advancing continuously across Dual Lanes.
5. **Modernized Boss Rules (3 Real Blast-Radius Gates Only):** Halt and ask the Owner ONLY for (1) Live Money & Billing Cutover (`GATETEST_SALES_PAUSED=0`, live Stripe/pricing), (2) Live Production DNS, Live Secrets & Public Registry Publishing (npm, VS Code Marketplace, WordPress.org, GHCR), or (3) Final Legal Policy Copy (`website/app/legal/`). Internal engineering, security, auth/fix-path hardening, infra bugfixes, website UX/CSS, packs, precision standing, and forward features proceed continuously.
6. **Holds are Owner decisions:** Never release a Merjax merge hold (`merjax_release_hold`) and never re-arm a PR the Owner or an auditor disarmed without fixing and obtaining a fresh read-only `VERDICT: READY`.

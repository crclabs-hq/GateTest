# GateTest Dual-Provider Agent Orchestration Contract

**Applies to:** Gemini Neon / Antigravity and any autonomous build loop on this repository (`GEMINI.md` inherits this document in full). Claude Code is the lead agent and is not bound by this builder contract: its role is set in `CLAUDE.md` (AGENT ROLES); builders and auditors are separate agents.
**Owner:** Craig (Human Orchestrator). Only the Owner, or an agent acting on an explicit verbatim Owner directive, may modify this file, `CLAUDE.md`, `GEMINI.md`, `CODEOWNERS`, or `docs/handoff/LEDGER.json`.
**Updated:** Craig, 2026-12-06 (*"please modernize the boss rules and anything else you can find in any of our MDs you know what we need to do we need to concentrate on the future not the past"* / *"we can't have anything parked everything must proceed that you see there"*; supersedes the 2026-11-29/30 freeze wording and subsumes Craig's 2026-12-05 audit-to-auto-merge handoff from PR #11291).

---

## 1. Separation of Powers (Two-Key Rule)

No agent, model, or CLI session may ever act as both **Builder** and **Hostile Auditor** on the same PR, and **no agent may ever call direct `merjax_merge_pr`** or push to an armed head SHA without disarming first.

| Role | Allowed Actions | Strictly Forbidden |
| :--- | :--- | :--- |
| **Orchestrator (Human / Owner)** | Sets strategic priorities, approves the 3 Boss Rule stop-gates (§3), manages Owner holds (`merjax_hold_pr`), and retains final override authority. | — |
| **Builder (Gemini Neon, or a separate builder agent)** | Implements scoped work in an isolated worktree on a feature branch, runs local tests, real-repo verification, and guardrails, opens the PR unarmed with raw unfiltered outputs (§5), and repairs `NEEDS_REPAIR` findings from the auditor. | Auditing its own PR, calling direct `merjax_merge_pr`, arming auto-merge without a recorded `VERDICT: READY` on that exact head SHA, pushing to an armed head SHA (disarm first), weakening tests or loosening rules, editing governance files without Owner directive, or tuning rules on holdout repos. |
| **Hostile Auditor (Separate Read-Only Agent)** | Strictly read-only inspection of the exact PR head SHA diff, failure logs (on any failed gate), real-repo/proof integrity, and control-pair rigor; checks for symptom patches, silent skips, weakened tests, or false cleans; outputs `VERDICT: READY` or `NEEDS_REPAIR` with exact `file:line` findings naming that exact head SHA. | Editing repository files, pushing commits, calling Merjax/GitHub write or merge endpoints, arming auto-merge, or rubber-stamping based solely on unit tests. |

### Audit-to-Auto-Merge Handoff Rule (Zero Parked PRs)
* **Every commit receives an independent read-only Hostile Audit:** A separate strictly read-only Hostile Auditor inspects the exact PR head SHA and produces `VERDICT: READY` or `NEEDS_REPAIR` naming that exact SHA (posted verbatim on the PR).
* **READY -> Arm Auto-Merge on Merge Train:** Once `VERDICT: READY` is posted on the exact current head SHA (and no Owner hold `merjax_hold_pr`, draft flag, or §3 Boss Rule stop-gate applies), the orchestrator/handoff arms `merjax_set_auto_merge(enabled: true)` so Merjax's merge train lands the PR automatically once required CI checks pass green. Direct `merjax_merge_pr` remains strictly forbidden.
* **NEEDS_REPAIR or Failed Gate -> Builder Repair -> Fresh Audit:** Whenever an audit returns `NEEDS_REPAIR` or any gate fails (CI, GateTest, guardrail, merge conflict), the read-only auditor hands exact root-cause `file:line` findings to a Builder to disarm (if armed), fix cleanly, verify locally, push, obtain a fresh `VERDICT: READY` on the new head SHA, and re-arm `merjax_set_auto_merge(enabled: true)`. The auditor never repairs.
* **Disarm Before Push:** Nobody pushes to an armed head SHA — disarm first, push, obtain a fresh read-only `VERDICT: READY` on the new SHA, then re-arm.

---

## 2. Continuous Dual-Lane Autonomous Delivery

1. **Efficient usage serves the build, it never replaces it (Craig 2026-11-30).** No wasteful reruns, no duplicate agents, one verified push per slice; waiting PRs, CI, or running audits never stop customer-ready work.
2. **Continuous Dual-Lane Delivery (Craig 2026-12-06):**
   * **Lane 1 (Serialized Hot-File Conveyor Belt):** PRs touching shared generated ledgers (such as `website/app/data/rule-standing.json` Standing Batches) advance serialized 1-by-1 cleanly to eliminate merge-conflict CI waste.
   * **Lane 2 (Parallel Zero-Overlap Waves):** 3–5 independent feature, security, reliability, and UX builders run concurrently in isolated worktrees with strictly disjoint file sets, each independently audited read-only (`VERDICT: READY`), and batch-merged together via Merjax's merge train (`merge_train_batch_max = 6–8`).
3. **AI CI Fixer cap:** Maximum **1 automated CI fix attempt per 30 minutes** per PR for the same root cause. If CI fails twice for the same root cause, run a read-only Hostile Audit or report the exact failure to the Owner.
4. **Never stop the build — zero parked PRs (Craig 2026-11-30 & 2026-12-06, mandatory):** Never leave PRs sitting parked or idle. Continuously advance open PRs through read-only audit -> `merjax_set_auto_merge(enabled: true)`, repair red PRs at root cause, and spawn builders on the next customer-value items in `docs/plans/build-plan.json`.
5. **One plan (Craig 2026-12-10, owner directive):** The plan is `docs/plans/build-plan.json`; the order is `docs/plans/launch-path.json` (prose in `docs/plans/LAUNCH-PATH.md`). There is no other plan. `node scripts/ops/build-plan-status.js --launch` shows where we are.

---

## 3. Modernized Boss Rules — 3 Real Blast-Radius Stop-Gates Only (Craig 2026-12-06)

Halt and obtain explicit Owner approval **only** for irreversible external blast radius:
1. **Live Money & Billing Cutover:** Unpausing live sales (`GATETEST_SALES_PAUSED=0`) or changing live Stripe billing, webhooks, plans, or pricing (unless explicitly authorized by the Owner).
2. **Live Production DNS, Live Secrets & Public Registry Publishing:** Production DNS cutovers (`gatetest.io`), live secret creation/rotation, and public publishing to npm, VS Code Marketplace, WordPress.org, or GHCR.
3. **Final Legal Policy Copy:** `website/app/legal/` terms, privacy, refund, and DPA copy (requires Owner or legal sign-off).

**Everything else proceeds continuously without parking:** Internal engineering work — security hardening, auth/fix-path hardening, infra/systemd bugfixes, website UX/CSS craft, packs catalog, performance, precision standing expansion, and forward-looking customer features — proceeds autonomously under independent read-only Hostile Audit + real-target proof + CI, never manually parked.

**Guardrail & Governance Protection (Enforced Mechanically):**
* Guardrail `G1:ZERO-TOUCH` blocks zero-touch paths and Stripe API hooks unless a commit carries a valid trailing trailer in its final paragraph: `Zero-Touch-Authorized: Craig YYYY-MM-DD "<Craig's exact words>" files=<path>[,<path>...]`. Exact file paths only, at least 3 words in the quote, date not after commit date (+1 day grace); malformed trailers block.
* Governance and guardrail files (`AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `CODEOWNERS`, `docs/handoff/LEDGER.json`, `.githooks/pre-push`, `packs/_sdk/pack-contract.js`, `scripts/enforce-goal-guardrails.mjs`, `scripts/build-goal-proof.mjs`) remain protected from silent tampering and require explicit Owner authorization (`Immutable-Change-Authorized` where G4 applies).

---

## 4. Honest Verification & Anti-Self-Grading Contract

1. **Three-State Honesty (`PASSED` / `BLOCKED` / `NOT CHECKED`):** Any source file that fails to parse, lacks a parser, or is skipped MUST be recorded as `NOT CHECKED`. GateTest must NEVER return or sign `PASSED` over unparsed files.
2. **Doctrine 16 Precision Governance (No Shortcuts):**
   * Blocking standing comes **exclusively** from `website/app/data/rule-standing.json` (Wilson 95% lower bound >= 0.95 on judged real third-party code).
   * Packs MUST NOT self-declare `"standing": "proven"` inside `pack.json` to bypass `rule-standing.json`.
   * Synthetic template trials (builder-generated fixtures) NEVER grant blocking standing—every unproven rule runs report-only (`ADVISORY` / `NOT CHECKED`).
3. **No Self-Grading:** A PR claiming a product or pack works MUST include raw, unfiltered command output run on **real third-party repositories the builder did not author** (e.g., Contact Form 7, WooCommerce, NodeGoat, TerraGoat, DSVW, `go-test-bench`, real Next.js apps).
4. **Anti-Deaf-Scanner Rule:** Never claim "0.0% noise" or "0 false positives" without reporting `blockingTotal`, `truePositives`, and `unparsedFiles` alongside it. A scanner that blocks 0 items or misses obvious planted bugs fails review.
5. **Defensive Scope Boundary:** Static AST/CFG analysis, software supply-chain verification, SBOM/AIBOM, and compliance attestation only—never build automated offensive exploit or PoC attack generators targeting third-party software.

---

## 5. Required PR Evidence Format (For Every Builder PR)

Every PR description MUST contain these five raw sections before requesting audit:
1. **Milestone & Scope:** Exact milestone ID, changed file count, and net LOC delta.
2. **Real-Repo Test Command & Raw Output:** Exact CLI command executed against real third-party code (plus `unparsedFiles`, `blockingTotal`, `truePositives`, `falsePositives`).
3. **Negative-Control Check:** Confirmation that clean third-party code produced zero false blocks.
4. **Guardrail Check:** Raw exit code of `npm run guardrails:local` (zero bypass flags).
5. **Audit Handoff:** Exact head SHA ready for independent read-only Hostile Audit -> `merjax_set_auto_merge(enabled: true)`.

---

## 6. Enforcement Status (Owner host-level locks pending)

1. **Every agent acts as the Owner.** The network proxy injects the Owner's Merjax token into agent requests, so the git host cannot tell an agent from Craig until agents hold a separate limited credential or Owner approvals require a separate factor.
2. **`main` branch protection** requires the "CI — merge gate" check and runs the merge train (`merge_train_batch_max = 6–8`); two-key separation relies on agents strictly obeying §1 (independent read-only `VERDICT: READY` on the exact head SHA before arming `merjax_set_auto_merge`, never direct `merjax_merge_pr`).
3. **`scripts/enforce-goal-guardrails.mjs` G4:IMMUTABLE** protects core guardrail/contract scripts (`Immutable-Change-Authorized` required for explicit Owner overrides).

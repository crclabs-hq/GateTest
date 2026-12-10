# GateTest Launch Path: revenue and a first impression that blows people away

Owner: Craig. This is the prose for `docs/plans/launch-path.json`, the order in which the one build plan (`docs/plans/build-plan.json`) is worked. There is no other plan. `node scripts/ops/build-plan-status.js --launch` shows where we are, per wave.

The older `docs/MASTER_BUILD_PLAN.md` is superseded history (protected file, left unedited); the mapping from its milestones to GT rows is in `docs/plans/MASTER-PLAN-MAPPING.md`.

Mandatory rule (Craig 2026-12-09): always be aggressively better than the competition. Think the 20 to 50 most aggressive moves that remove customer pain, give a better experience and smash Snyk, Semgrep, Aikido, GitHub Advanced Security, SonarQube, FOSSA and Black Duck. Rebuild anything that must be rebuilt to work in the customer's favour.

## Why the order matters (Craig 2026-12-09)
Everything is judged on first impressions: a customer who is blown away tells 10 to 20 people. So we do not launch half-ready, and we do not polish internals nobody sees. We do the work that gets us selling and stuns the first customer, in this order.

## One plan, worked in Launch Path order
Phase C (commercial) is a phase inside `docs/plans/build-plan.json`, not a second plan. Work the waves below in order, across phases. Items not on the Launch Path (CI tuning, storage growth, parked F items, cross-product Merjax and Tallrig work) are done only when they block a wave or when the Launch Path is waiting on Craig.

### Wave 1: Trust and safety floor (a customer must never be hurt or misled)
GT-3.1 harden the production unit; GT-3.2 and GT-F.116 hosted scans isolated (customer code never in the production process); GT-F.104 unpriced or unguarded fix-path calls; GT-F.50 retire noisy rules (over 20% silenced); GT-F.52 public status page live; GT-F.30 medic armed; GT-3.9 break-glass deploy.

### Wave 2: Money rails (Stripe Sandbox, end to end)
GT-C.2 evidence ledger wired; GT-C.3 canonical catalog; GT-C.4 Stripe Sandbox sync; GT-C.5 webhook events; GT-C.6 entitlements and bundle fulfilment; GT-C.7 checkout clickwrap and consent; GT-F.118 support facts carry every price.

### Wave 3: First-impression experience (the wow)
GT-C.33 instant re-checks; GT-C.31 first verdict under 60 s; GT-C.9 /pricing redesign; GT-C.8 /account/catalog; GT-C.14 diff-only blocking (green first PR, no legacy wall); GT-C.13 precision shown on every finding; GT-C.16 attack chain ranked first; GT-C.17 gated auto-fix PRs; GT-C.12 export and one-click cancel; GT-F.53 lead with the fake-fix detector; GT-C.10 replace-the-incumbent calculator.

### Wave 4: Distribution (found and installed in 60 seconds)
GT-F.48 GitHub App and Marketplace listing; GT-F.33 first npm release; GT-D.6 MCP and VS Code registries; GT-F.62 editor extension; GT-C.26 badges; GT-F.74 domain 301s; GT-D.2 honest distribution copy.

### Wave 5: Launch gate (Craig decides)
GT-C.28 full Sandbox end-to-end proof of every SKU, then GT-C.1 legal merge (counsel), D-C3 company facts, D-C2 live Stripe, GT-C.29 live cutover.

### Wave 6: Keep smashing (after first revenue)
GT-C.32 fixes proven in a micro-VM and GT-C.34 "we ran your tests for you" (both need the GT-3.2 compute tier); GT-C.11, C.15, C.18 to C.25, C.27, C.30; then the rest of Phase F and S by customer impact. The Master-plan items folded in on 2026-12-10 are GT-S.26 to GT-S.33.

## How each /goal session runs
1. Read `AGENTS.md`, `GEMINI.md`, this file, and run `node scripts/ops/build-plan-status.js --launch`.
2. First advance any open PR from this goal (audit, then arm). Zero parked PRs.
3. Take the earliest unfinished wave, pick its next open and unblocked items, build in isolated worktrees (parallel only with disjoint files), cohesive 150 to 600 LOC PRs, title tagged `[GT-x.n]`.
4. Verify for real: unit tests, `npx tsc --noEmit` in `website/`, `node scripts/enforce-goal-guardrails.mjs --mode=local --base=origin/main --no-proof`, and Stripe Sandbox proof where relevant.
5. A separate read-only Hostile Audit posts `VERDICT: READY` on the exact head SHA, then `merjax_set_auto_merge(enabled: true)`. Never `merjax_merge_pr`.
6. Flip the item status in `docs/plans/build-plan.json` in the same PR (`in_progress` with `since` and a note, or `done` with an evidence commit and a dated measurement).
7. Prune worktrees, end with a five-line summary, and keep going until Phase C is done or only gated items remain.

## Hard gates (stop and ask Craig)
- **D-C2** Live Stripe, `GATETEST_SALES_PAUSED=0`, live keys, live prices (Boss Rule 1). Sandbox only until decided.
- **D-C3** Registered company facts (GateTest Limited is the sole contracting party; GateTest Holdings Limited is the IP holding company and is never named as a party).
- `website/app/legal/` copy merges only after NZ counsel sign-off (Boss Rule 3); the legal draft PRs #11722 and #11728 stay Draft until then.

## Stripe Sandbox access
- Sandbox key lives on Craig's Mac, never printed. Read it in Node from the key file under `~/.config/gatetest/`; never print or commit it. Refuse any `_live_` key without D-C2.
- The Sandbox holds 22 GateTest products plus one junk product to archive, all `Needs info` (no tax code); the webhook has only 3 events; the Billing Portal is already set (cancel at period end, terms and privacy URLs).

## Decided pricing: D-C1 market-rate ladder (USD, ex tax)
- Org tiers: Starter $149/mo, Growth $399/mo, Scale $899/mo, Enterprise from $2,000/mo (MSA, invoiced).
- One-time: Web or WP Full Report $39, Quick $49, Full $149, Scan+Fix $299, Forensic $599.
- Account-catalog packs: $99, $199 or $299 per month by suite (Agency/WP, AppSec and Cloud, Sovereign and Compliance).
- M&A: tech-dd-license $4,900, mergers-dataroom $4,900, bundle $7,900 (episodic, not MRR).
- D-C4 (Craig 2026-12-10, decided): adopted all four additions in `docs/plans/PRICING-PROPOSAL-2026-12-10.md` on top of D-C1: active-committer caps per org tier (Starter 10, Growth 30, Scale 60, Enterprise above 60), Enterprise sized above 100 committers, the Sovereign Appliance listed separately from $100,000 a year (quoted), and the per-tier inclusion split. The website, checkout and CLAUDE.md pricing table are being updated by a separate builder; live pricing still goes out only through D-C2.
- Rule: only self-serve-sell what the code fulfils end to end. Reports are software evidence, never legal opinions (non-reliance clause already in draft PR #11722).

## Phase C items (source of truth: `docs/plans/build-plan.json`)
GT-C.1 legal suite merge (blocked); C.2 evidence ledger and statute watch wiring; C.3 canonical catalog; C.4 Stripe Sandbox sync script; C.5 webhook events; C.6 entitlements and bundle fulfilment; C.7 checkout clickwrap and consent ledger; C.8 /account/catalog; C.9 /pricing redesign; C.10 to C.27 competitive moves; C.28 full Sandbox end-to-end proof; C.29 live cutover (blocked); C.30 scheduled statute watch; C.31 to C.34 wow items.

## State of the carried-forward PRs (checked against main 423f54369, 2026-12-10)
- #11746 (Phase C plan) is merged (`1d4347027`); Phase C is in `build-plan.json` on main.
- #11727 (statute watch) is merged (`17016d188`). #11726 (refund evidence ledger) is NOT on main; GT-C.2 stays open until it lands and its evidence events are wired.
- #11722 and #11728 are legal drafts held for counsel.

## How trustworthy the statuses are
Every unfinished item carries a dated 2026-12-10 note from a read-only code check against main 423f54369 (code reading only; tests were run only for the 16 items flipped to done). 45 done items cannot be re-proven from history alone: their PR and SHA traces predate the history re-root of 2026-07-20 and the pre-rename refs. Code spot-checks found the code present.

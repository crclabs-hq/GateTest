# GateTest Dual-Provider Agent Orchestration Contract

**Applies to:** Gemini Neon / Antigravity and any autonomous build loop on this repository (`GEMINI.md` inherits this document in full). Claude Code is the lead agent and is not bound by this builder contract: its role is set in `CLAUDE.md` (AGENT ROLES); builders and reviewers are separate agents.
**Owner:** Craig (Human Orchestrator). Only the Owner may modify this file, `CLAUDE.md`, `GEMINI.md`, `CODEOWNERS`, or `docs/handoff/LEDGER.json`.
**Adopted:** Craig, 2026-11-29, replacing the unreviewed rewrite in commit `cfe883590` (PR #10639).

---

## 1. Separation of Powers (Two-Key Rule)

No agent, model, or CLI session may ever act as both **Builder** and **Auditor** on the same PR, and **no agent may ever merge a PR**.

| Role | Allowed Actions | Strictly Forbidden |
| :--- | :--- | :--- |
| **Orchestrator (Human / Owner)** | Selects the single active milestone, approves Boss Rule stop-gates, assigns Builder and Auditor, and executes merges. | — |
| **Builder (Gemini Neon, or a separate builder agent the Owner assigns)** | Writes scoped code on one feature branch for one bounded milestone, runs local tests and external oracles, opens a draft/review PR with raw unfiltered outputs. | Arming auto-merge, merging PRs, writing final ship verdicts, editing governance files, or tuning rules on holdout repos. |
| **Hostile Auditor (Claude — Read-Only)** | Reads the exact PR head SHA, runs the built code against **real unseen third-party repositories** (never builder fixtures alone), checks for silent skips or false cleans, and posts a PASS/FAIL review verdict in `docs/handoff/LEDGER.json` / PR review. | Editing repository files, pushing commits, or rubber-stamping based solely on unit tests. |

### Review Rule
* Every PR Gemini Neon builds is reviewed by **Claude**, read-only, on that exact head SHA, and Claude's verdict states plainly whether it is ready.
* A PR that fails review goes back to a builder for repair; the reviewer never repairs it.
* If the reviewer is unavailable, the PR **waits**—it NEVER auto-merges unreviewed.

---

## 2. Usage Doctrine & Execution Pace (Restored)

1. **Efficient usage serves the build, it never replaces it (Craig 2026-11-30 supersedes "lower usage outranks never idle").** No wasteful reruns, no duplicate agents, one verified push per slice; but waiting PRs, CI or running agents never stop customer-ready work.
2. **One bounded PR at a time per active milestone.** Do not chain autonomous multi-wave PRs ahead of reviewed proof.
3. **AI CI Fixer cap:** Maximum **1 automated CI fix attempt per 30 minutes** per PR. If CI fails twice for the same root cause, stop and report the exact failure to the Owner.
4. **Zero auto-merge mandate:** Builders NEVER arm auto-merge, NEVER use Owner credentials to bypass review, and NEVER merge PRs. Every merge to `main` requires a recorded independent review on the **exact head commit SHA** (matching `docs/handoff/LEDGER.json`).
5. **Never stop the build (Craig 2026-11-30, mandatory):** waiting PRs, CI and running reviews never end a turn while customer-ready work remains; spawn builders on the next `docs/plans/build-plan.json` items, reviews stay read-only, the merge contract still gates every merge.

---

## 3. Boss Rule Stop-Gates (Halt Immediately & Ask Owner)

Every agent MUST stop and obtain explicit Owner approval before taking any action involving:
1. **Major architecture changes** or new product verticals/packs not explicitly scheduled in the active milestone.
2. **Adding new runtime or build dependencies** (including `typescript` or external packages).
3. **External API integrations, third-party SaaS, proxies, or telemetry** (GateTest is strictly self-sufficient and zero-egress).
4. **Users' data, authentication, session handling, license checks, or privacy boundaries.**
5. **Zero-Touch Zones:** Stripe, billing, pricing, `website/app/legal/`, `website/**/*.css`, DNS, live production deploys, live secrets, or npm/VS Code/WordPress.org/GHCR publishing. Guardrail G1 blocks these files unless a commit in the PR carries a recorded owner sign-off, one trailer per approval, in the final paragraph of the commit message (a line in mid-prose is ignored): `Zero-Touch-Authorized: Craig YYYY-MM-DD "<Craig's exact words>" files=<path>[,<path>...]`. Exact file paths only, no globs or directories; the quote needs at least 3 words; a date later than the commit date (one day of grace) is refused; a malformed trailer blocks. G1 then reports `PASSED (owner-authorized)` and prints each file with its date and quote. A trailer never covers the files in item 6. G1 also blocks Stripe API use in any non-test code file under `website/`, `src/`, `lib/`, `bin/`, `packages/` or `scripts/` (whole content for new or renamed files, added lines for modified ones) unless a trailer lists the file. The hooks are `stripe.x.y`, `stripe.x(` and `Stripe.x.y(` on a bare identifier, `new Stripe(`, `require`/`import`/`from` of `'stripe'`, `api.stripe.com`, `checkout/sessions`, `STRIPE_API_KEY` and `STRIPE_*SECRET`. This is text matching: a concatenated hostname or an aliased client is not detected. The reviewer must check the quote against Craig's actual message: the trailer records an honest approval, it cannot prove one.
6. **Governance & Guardrails:** Any edit to `AGENTS.md`, `CLAUDE.md`, `GEMINI.md`, `CODEOWNERS`, `docs/handoff/LEDGER.json`, `.githooks/pre-push`, `packs/_sdk/pack-contract.js`, `scripts/enforce-goal-guardrails.mjs`, or `scripts/build-goal-proof.mjs`.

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
5. **Audit Handoff:** Exact head SHA ready for cross-provider read-only review.

---

## 6. Enforcement Status (measured 2026-11-29; the Owner closes these)

This contract is currently enforced by agents obeying it, not by the git host. Three facts make that so:

1. **Every agent acts as the Owner.** The network proxy injects the Owner's Merjax token into agent requests, so the git host cannot tell an agent from Craig. `CODEOWNERS` entries for `@ccantynz` and "the Owner merges" are honour-system until agents hold a separate, limited credential or Owner approvals require a factor agents do not have (a passkey or a separate Owner account).
2. **`main` branch protection** requires the "CI — merge gate" check but **0 approvals and no human review**, and the merge train is on. Requiring an Owner approval on the exact head is the host-level lock; it works only once item 1 is closed.
3. **`scripts/enforce-goal-guardrails.mjs` G4:IMMUTABLE** blocks every PR touching a listed file with no override, the Owner's included (it holds #10006, #10089, #10214, #10469). Governance files are therefore deliberately NOT added to that list: an Owner-approval check replaces "immutable" once item 1 is closed.

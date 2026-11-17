# ADR-016: Customer assurance modes — manual, assisted, autopilot

**Status:** PROPOSED (design only, no code). Authored 2026-11-15 from Craig's words the same day: *"we will have two types of customers, ones that will want to check everything manually and customers who want to solely rely on AI, and we need to give them that choice. Especially on the other platforms as well like merjax and tallrig."*
**Needs Craig:** which tiers expose which modes (Boss Rule 3, §9 open decision D-1); executing any stage that merges on a customer repository (Boss Rule 9, money/users' data). Designing is pre-authorised.
**Records:** one new cross-platform contract (§4), a new `assurance` key in `.gatetest.json`, and one resolver module that every AI-acting call site must pass through.

## 1. What is true today (measured 2026-11-15 on `origin/main` 240eec04)

There is no assurance setting. Every AI-acting path decides for itself; the only existing switches are per-feature, per-surface and mutually unaware. No GateTest code merges a PR (grep for `merge_pr`, `mergePr`, `auto_merge`, `enable_auto_merge` under `src`, `bin`, `website/app/lib`, `website/app/api` finds none; `website/app/lib/pr-composer.js:518` prints "GateTest never auto-merges"). So `autopilot` is a new capability, not a flag over an existing one.

| # | Call site | What it does today | Evidence |
|---|---|---|---|
| 1 | CLI `--auto-pr` | After a BLOCKED / REPORT_ONLY gate, AI-fixes every finding with a file path, pushes a branch, opens a PR on Gluecron or GitHub. Opt-in per run by flag; off by default | `bin/gatetest.js:192-193` (flag), `:1348-1360` (trigger), `:1491` `runAutoPr`; PR open `src/core/auto-pr-host.js:111` (`openPullRequest`), `:125` (`openGluecronPr`); offline mode drops it `bin/gatetest.js:734-737` |
| 2 | CLI `fix --apply` | AI fix engine writes changes to the working tree, no git or PR | `bin/gatetest.js:114`, `:681`, `:1671` `runFixApply`; `src/core/cli-fix-orchestrator.js:673-697` (accepted / withheld) |
| 3 | CLI/runner `--fix` auto-fix pass | Runs every failed check's `autoFix()` closure; AI closures are injected onto checks that lack one when an API key exists | `src/core/runner.js:674` (`autoFix: false` default), `:1025-1034` (inject + run), `:1316-1318` (`_runAutoFixes`) |
| 4 | `gate.autoFix: true` in config defaults | A key with no reader found (`grep autoFix src bin` shows only `runner.js` options and `vendored.js:343`); it looks like a setting and does nothing — a Doctrine #1 hazard this ADR removes | `src/core/config.js:732` |
| 5 | Admin softening (Forbidden #25) | Per-run opt-in `GATETEST_ADMIN=1` opens a BLOCKED gate, loudly; `.gatetest.json` `admin`/`owner` deliberately do NOT soften (KI #107) | `src/core/admin-override.js:39` (`ENV_VAR`), `:20-36` (rationale); `src/core/runner.js:1813-1820` |
| 6 | Hosted fix route `POST /api/scan/fix` | Paid tiers: AI fixes files, creates a branch on the customer repo, commits, opens a PR; pair-review on Scan+Fix and Forensic; BYOK key per request; time and USD budgets | `website/app/api/scan/fix/route.ts:1262` (handler), `:616` (`maxDuration = 300`), `:2532` (`createBranch`), `:2860-2937` (pair-review), `:2989-2991` (skipped for lower tiers) |
| 7 | Pair-review agent | A second AI critiques each fix on four axes; its score feeds a confidence value. Advisory: a failure is recorded, the fix still ships | `website/app/lib/pair-review.js:54` (`buildReviewPrompt`), `:97` (`parseReviewOutput`), `:140` (`summariseReviews`); `route.ts:2930-2934` |
| 8 | GitHub callback auto-fix PR | On a failed gate, comments "Want these fixed automatically?" and reports `autoFixPrUrl` when a fix PR was opened | `website/app/lib/github-callback.js:582-616` |
| 9 | Watches tick | Per watch row `auto_fix_enabled`; a due repo watch with findings and a fresh push calls the fix route as an automatic caller under the daily USD ceiling | `website/app/api/watches/tick/route.ts:142` (column), `:438` and `:515` (`checkServerSpend`), `:489` (auto-fix branch); `website/app/lib/watch-tick-calls.js:146` (`requestAutoFix`); `website/app/lib/server-spend-guard.js:225-234` (`AUTOMATIC_CALLER_HEADER`, `isAutomaticFixCaller`) |
| 10 | Heal sentry webhook | Intake only: records the production error; diagnosis and a **draft** PR happen later in the medic surgeon, which "never merges, approves, deploys" | `website/app/api/heal/sentry-webhook/route.ts:194` (POST), `:244` (next step); `website/app/lib/medic/surgeon.js:22` |
| 11 | MCP `fix_issue` | AI fix of one finding, written **in place** on the user's disk, BYOK only; `GATED_TOOLS` is empty so nothing is paid-gated locally | `bin/gatetest-mcp.mjs:441` (tool), `:1226` `handleFixIssue`, `:2612` (dispatch), `:170` (`GATED_TOOLS`) |
| 12 | MCP `compose_pr`, `verify_fix` | Render a PR body / re-run modules on changed files; neither writes to the repo or calls AI | `bin/gatetest-mcp.mjs:481`, `:647`, `:1619` |
| 13 | Continuous tier | Scans every push; AI reviews metered by a ledger; "Fix PRs NOT included (per-scan upsell)", so it takes no fix action itself | `website/app/lib/continuous-subscription-store.js:28-31`; CLAUDE.md PRICING |
| 14 | AI CI Fixer workflow | On a failed workflow run of GateTest's own repo, opens a repair; default branch only, 30-minute cap | `.github/workflows/ai-ci-fixer.yml:12-29`; `.github/workflows/ai-ci-fixer-remote.yml`; CLAUDE.md Usage Doctrine 7 (runs nowhere today) |
| 15 | Existing `mode` vocabulary | `gating.mode` is rejected as unsupported by the config validator; advisory is `--report-only` / `reportOnlyUntil`. `mode` also means `strict`/`admin`/advisory in commit-status copy. The new key must not reuse `mode` | `src/core/config-keys.js:13-15`; `website/app/lib/github-callback.js:174` |
| 16 | Audit trail | `audit-log-store.js` is an append-only SHA-256 hash chain with `actor, action, resource_type, resource_id, metadata`; **no tenant column**. `audit.js` under `website/app/lib/secrets/` is the secrets panel's own trail | `website/app/lib/audit-log-store.js:1-40` |
| 17 | Org identity | The org is the repo owner prefix (Continuous is org-flat, matched by host/owner prefix); web sessions for operators exist (`admin-session.ts`, `step-up.js`), a customer-org admin role does not | CLAUDE.md PRICING (Continuous); `website/app/lib/admin-session.ts`; `website/app/lib/secrets/step-up.js` |

Reading of the table: rows 1-3, 6-11 and 14 are AI-acting call sites (row 4 is a dead switch). They differ on whether they write to disk, open a PR, or only comment, and none can merge. The customer cannot say "never touch my repo" in one place, and cannot say "just do it" at all.

## 2. Decision

### 2.1 Three modes, exact names

| Mode | Promise to the customer | AI may |
|---|---|---|
| `manual` | "I check everything myself." | Analyse, explain and **suggest**. No branch, no commit, no PR, no write to disk, no merge, no auto-remediation, no automatic caller. Every AI output is labelled `SUGGESTION — not applied` and the human applies it. |
| `assisted` (**default**) | "Do the work, I decide." | Everything in `manual`, plus open fix PRs and comments. A human merges. This is today's behaviour exactly; no existing customer changes. |
| `autopilot` | "Solely rely on the AI." | Everything in `assisted`, plus fix, re-scan, and merge or arm auto-merge **on the customer's repo only when** (a) the gate is green on the PR's exact head, (b) an independent AI review was recorded on that head (reviewer identity and model differ from the author's), (c) the change set is inside the autopilot budget (§2.5), (d) the audit record is written before the merge call, and (e) a one-click revert is armed. Any condition unknown is **not checked**, and not checked never merges. |

`autopilot` is never inferred from absence. An unknown, misspelled or unresolvable value resolves to `assisted` and the report says `assurance: assisted (default; "autopilott" is not a mode)`; a value that would **escalate** and cannot be authenticated resolves one step down and says so.

### 2.2 Where the mode lives and who may change it

- **One resolver:** `src/core/assurance-mode.js` is the only place that knows the mode names, the precedence and the capability matrix. The website imports it (the dual-copy pattern of `site-url.js` is rejected: this module has no website-only dependency, and `website/app/lib/` already requires `src/core` files, so one definition, imported; Doctrine #4). Exports: `MODES`, `resolveAssurance(input)`, `allowed(action, resolved)`, `describe(resolved)`.
- **Storage:** per org, with a per-repo override.
  - Org setting: a `assurance_settings` table (migration runner, ADR-003 stage 3b; no request-time DDL): `org` (host/owner prefix, the same key Continuous uses), `mode`, `updated_by`, `updated_at`, `version`.
  - Repo override: `.gatetest.json` `{"assurance": "manual"}` (new closed key in `KNOWN_ROOT_KEYS`; named `assurance`, not `mode`, because of row 15) and an `assurance_repo_overrides` row for repos where the customer prefers the dashboard to the file.
- **Precedence, highest first:** CLI flag `--assurance <mode>` > repo `.gatetest.json` `assurance` > hosted per-repo override row > org setting > default `assisted`. The CLI flag and the file are local-run inputs. **The hosted path never reads a client flag or a client-supplied mode for escalation**: the dispatcher resolves from the stored org and repo rows only, plus the repo file as read from the customer's own default branch (see D-4).
- **Direction asymmetry (security invariant):** any source may *lower* the effective mode (`autopilot` -> `assisted` -> `manual`) at any time, with no authentication beyond what the source already has: a repo file saying `manual` wins over an org saying `autopilot` for that repo. **Raising** to `autopilot` is possible only from the org or hosted per-repo row, set by an authenticated org admin through a step-up-protected, CSRF- and Origin-checked action (`website/app/lib/secrets/step-up.js` pattern; httpOnly Secure SameSite=Lax cookie). A repo file or CLI flag can never raise above the stored org/repo ceiling: the stored value is the **ceiling**, the local sources can only lower beneath it. For purely local CLI use with no stored org (an offline run), the ceiling is `assisted`, and `autopilot` locally additionally requires `--assurance autopilot` **and** `--i-accept-autopilot` plus a host that the CLI itself can verify the gate and review for (otherwise it degrades to `assisted` with the reason printed).
- **Kill switch ("force manual"):** an org admin (or the platform operator) can force an org to `manual` instantly; the pending-merge queue drains to "needs a human". Merges in flight check the mode again immediately before the merge call (time-of-check/time-of-use closed in the resolver, not at job start).

### 2.3 Capability matrix

`A` allowed, `S` suggest-only (output produced and labelled, nothing written or opened), `B` blocked (not run, reported as such), `G` allowed only through the autopilot gate of §2.1.

| Call site (row of §1) | `manual` | `assisted` | `autopilot` |
|---|---|---|---|
| 1 CLI `--auto-pr` (open fix PR) | S: prints the patch, opens nothing | A | A, then merge step `G` |
| 2 CLI `fix --apply` (writes the tree) | S: prints the diff, `--apply` refused with the reason | A | A |
| 3 runner `--fix` / `_runAutoFixes` (deterministic `autoFix` closures) | S: lists what would change | A (the user passed `--fix`) | A |
| 3 runner AI-injected closures (`injectAutoFixes`) | B (not injected) | A when `--fix` | A |
| 4 `gate.autoFix` config key | removed (§8, GT-AM.1) | removed | removed |
| 5 admin softening `GATETEST_ADMIN=1` | unchanged; orthogonal. It opens a gate, it never lets AI act, and it never counts as "gate green" for the autopilot merge condition (a softened verdict is `adminOverride: true`, which blocks `G`) | unchanged | unchanged |
| 6 `POST /api/scan/fix` (branch, commit, PR) | B for the PR; the route returns the fix set as a downloadable patch and a PR-body draft (`S`); a paid fix purchase in `manual` delivers the patch, never a write to the repo | A | A |
| 7 pair-review | A (it only produces text, labelled; useful to a human reviewer) | A | A and **mandatory**: a missing, failed or same-model review is not checked, so no merge |
| 8 GitHub/Merjax callback "auto-fix PR" comment and `autoFixPrUrl` | comment only, no PR URL, no "fixed automatically" CTA | A | A |
| 9 watches tick auto-fix (`auto_fix_enabled`) | B: the row is ignored, the tick still scans and records; the watch UI shows "auto-fix off: assurance manual" | A | A |
| 10 heal sentry-webhook intake | A (intake is not AI) | A (intake) + medic draft PR | A (intake) + medic draft PR; merge only through `G` |
| 10 medic surgeon draft PR | S: diagnosis comment on the incident, no PR | A (draft PR) | A; merge is out of scope for the medic until a later ADR (it stays draft; see D-5) |
| 11 MCP `fix_issue` (writes in place) | S: returns the proposed patch as text, writes nothing | A | A |
| 12 MCP `compose_pr`, `verify_fix`, `explain_finding` | A | A | A |
| 13 Continuous tier push scan | A (scan and AI review comment); no fix action exists | A | A, plus the merge step `G` for fix PRs created under this mode |
| 14 AI CI Fixer (GateTest's own repo) | n/a, internal; keeps its own caps | n/a | n/a |
| NEW merge or arm auto-merge on a customer repo | B | B | `G` only |
| NEW conflict resolution commit on a customer PR | S | A (commit to the fix branch only) | A (fix branch only) |

The matrix is data in `assurance-mode.js` (`CAPABILITIES[action][mode]`), and a test (§8) fails if a registered AI-acting action has no cell. Adding a new AI call site without a row fails CI: the class of "each path decides for itself" is closed, not patched.

### 2.4 Three-state honesty (Doctrine #1, #6)

- Every report (console, JSON provenance, PR comment, MCP tool result, hosted scan page) carries `assurance: { mode, source, ceiling, effective, ai: { acted, suggested, blocked, notChecked } }`.
- Source says why: `source: "org" | "repo-file" | "repo-row" | "cli" | "default" | "degraded"`; `degraded` always names the reason.
- Wording is fixed by the resolver's `describe()` and tested: `manual` prints "AI ran in suggest-only mode: N suggestion(s), nothing was applied"; a blocked action prints what it would have done and "not run: assurance manual"; an `autopilot` run that did not merge says which condition was **not checked** ("independent review not recorded"). "0 fixes" is never printed for a blocked or suggest-only run: it prints "not applied".
- A mode that silently did nothing is the defect class; the control pair in each stage's tests is: the same input in `assisted` produces the PR, in `manual` produces the labelled suggestion and zero writes.

### 2.5 Autopilot guardrails

- **Scope budget** per org setting, defaults deliberately small: max changed files and lines per PR, max merges per repo per day, severity floor, and an allow-list of paths (default: excludes `.gluecron/`, `.github/workflows/`, `infra/`, `migrations/`, secrets and any path matching the repo's CODEOWNERS-like list). A fix touching an excluded path is `assisted` for that PR.
- **Independent review:** the reviewer is a separate agent run with a different prompt and a different model family or tier than the fixer where available, never the fixer's own context; it records `reviewer`, `model`, `head_sha`, `verdict`. The review is bound to the head SHA; any push after review invalidates it (matches the platform merge contract, `docs/handoff/LEDGER.json` `mergeContract`).
- **Gate:** the customer's required checks green on the exact head (the host's status API), plus the GateTest rerun on the head. An unknown status is not checked.
- **Revert:** every autopilot merge records the merge SHA and creates the revert PR text in advance; "Undo" in the dashboard and a `gatetest revert <id>` command open the revert PR (a human or the customer's own policy merges it; reverts of autopilot merges are themselves allowed to be autopilot only if the org enables it, default off).
- **Audit before act:** the audit row is written and hash-chained before the merge call; if the write fails, no merge (fail closed).
- **Pair with spend:** autopilot is an automatic caller under `server-spend-guard.js` (row 9), so the daily ceiling applies; not checked at the ceiling.

## 3. Audit log

Extends the existing append-only hash chain; adds the tenant dimension the current table lacks (row 16), which the ZERO-TRUST invariant "every query scoped to its tenant" requires.

```
assurance_audit(
  id BIGSERIAL PRIMARY KEY,
  org TEXT NOT NULL,                 -- host/owner prefix; every query has WHERE org = $1
  repo TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  actor TEXT NOT NULL,               -- "ai:fixer", "ai:reviewer", "user:<id>", "system"
  action TEXT NOT NULL,              -- mode.changed | ai.suggested | ai.pr_opened | ai.review_recorded
                                     -- | ai.merge_attempted | ai.merged | ai.reverted | ai.blocked | ai.not_checked
  mode_effective TEXT NOT NULL,      -- manual | assisted | autopilot
  mode_source TEXT NOT NULL,         -- org | repo-file | repo-row | cli | default | degraded
  head_sha TEXT, base_sha TEXT, merge_sha TEXT, pr_ref TEXT,
  reviewer TEXT, reviewer_model TEXT, verdict TEXT,
  metadata JSONB,                    -- ids and hashes only; never source or secrets (audit-log-store rule)
  prev_hash TEXT NOT NULL, row_hash TEXT NOT NULL   -- chain per org, GENESIS per org
)
```

- The chain is per org so one tenant's verification never reads another's rows; the verifier walks one org.
- Reads: org admins see their own org; the operator panel sees all through the existing admin guard. Writes are server-side only.
- Retention follows the existing audit retention; no raw code, no tokens.
- `mode.changed` records old and new value, the authenticated admin, and the step-up proof id.

## 4. Cross-platform contract (GateTest, Merjax, Tallrig)

Craig asked for the choice "especially on the other platforms as well like merjax and tallrig". The contract is the same three names and one JSON shape, so a customer's choice means the same thing everywhere and a report from any platform is readable by the others.

```json
{
  "assurance": "manual | assisted | autopilot",
  "scope": { "org": "<owner-prefix>", "repo": "<optional>" },
  "ceiling": "manual | assisted | autopilot",
  "source": "org | repo-file | repo-row | cli | default | degraded",
  "setBy": "user:<id> | system",
  "setAt": "2026-11-15T00:00:00Z",
  "version": 1
}
```

Rules every platform adopts verbatim: the three names; default `assisted`; lowering always allowed; raising only by an authenticated org admin with step-up; an org-scoped "force manual" (§2.2; on Merjax it is not the operator's `merjax_press_kill_switch`); unknown value resolves to `assisted` with the reason; three-state reporting (`acted` / `suggested` / `blocked` / `notChecked`); an audit record before any autonomous write. Each platform keeps its own store (platforms stay separate; no shared secrets or database, per the 2026-10-31 separation rule): the contract is a shape and a vocabulary, published as a short spec in `docs/contracts/assurance-v1.md` by GT-AM.8 for the other repos to copy. GateTest does not read or write another platform's setting; where a customer uses both, a platform may *display* the other's declared mode only if the customer links them (out of scope here).

| Platform | `manual` maps to | `assisted` maps to | `autopilot` maps to |
|---|---|---|---|
| **GateTest** | Suggest-only per §2.3 | Today's behaviour | AI fix, review, gate, merge behind §2.1 |
| **Merjax** (git host) | Agent AI review posts comments only (no `request_changes`, no approve); `set_auto_merge` and `merge_pr` refused for agents; `dismiss_review` blocked for agents; `propose_pr_conflict_resolution` returns a proposal, while `commit_pr_conflict_resolution` and `resolve_pr_conflict` are blocked; agent write tools (`write_file`, `apply_patch`, `create_pr`, `open_draft_pr`) refused on that org | Agent AI review may comment and request changes; agents may open draft PRs and commit a conflict resolution (`commit_pr_conflict_resolution`, `resolve_pr_conflict`) to the PR branch only, and write to non-protected branches; `merge_pr` and `set_auto_merge` refused for agents, `dismiss_review` blocked for agents; a human merges and approves | Agent AI review may approve only when the independent-review rule of §2.5 is met; `set_auto_merge` and `merge_pr` allowed for agents only through gate G (§2.1); conflict resolution on the PR branch only, then checks re-run; an agent may dismiss only its own review |
| **Tallrig** (platform: deploys, mail, comms, AI gateway, storage) | For the tenant's projects, AI and the medic only report: no unattended restart, redeploy or rollback of the tenant's app (recorded as "not run: assurance manual"); agent-called playbooks, onboarding steps and patch PRs return the plan as text and write nothing. For the tenant's outbound mail and messages, AI drafts and a person sends; live AI answers to the public are replaced by a fixed acknowledgement. Diagnostics, classification and scoring stay on, labelled as suggestions | The medic may restart a tenant's app and redeploy the last good build under its existing caps (no code or configuration changes); agent callers may run playbooks and open a patch PR on the tenant's repo, and a person merges. AI sends only a fixed template or a reply a person approved; live AI answers run only where the tenant placed them and take read-only actions | Everything in `assisted`, plus: AI may send its own reply without a person inside the confidence floor and the tenant's limits; the unattended self-heal pipeline may roll a tenant's project back (ANDed with the per-project opt-in `projects.autoHealEnabled`, `schema.ts:868-877`); agents may complete onboarding and DNS steps without a per-step human confirm. Each needs the audit row first and a recorded undo |

The Merjax column is confirmed by the Merjax owner against Merjax main 4c018017a, with these rules:

- **A person is never gated by the mode.** A person merging, or arming auto-merge, or dismissing a review, is that person's own approval and is allowed in every mode. The matrix constrains agents only.
- **"Agent" on Merjax** means a request made with an `agt_` agent-session token or a `glct_` OAuth connector token, over API, MCP or git push (Merjax #8725, `src/lib/agent-cause.ts`). An agent on a plain PAT is indistinguishable from a person, so enforcement cannot see it (open decision D-9).
- **The customer's stop is not `merjax_press_kill_switch`.** That is the operator's platform-wide incident control: site-admin only, pauses every model call, and suspends PATs used in the last 24 h. A customer must never reach it. The customer's stop is the org-scoped "force manual" of §2.2, new on Merjax: org admin, step-up via `lib/step-up.ts`, CSRF and Origin checks, an audit row.

The Tallrig column is the replacement row posted by the Tallrig session (tallrig-9d, with the Tallrig lead's go) as a comment on PR 8740 on 2026-11-15, measured on Tallrig Main `c13a410db`; its full measurement is tallrig PR 8752, `docs/plans/ASSURANCE_MODES_TALLRIG_2026-11-15.md`. Tallrig accepts the three names, the `assurance` key, the JSON shape and the rules above as written, with these corrections:

- **`assisted` is not today's behaviour on Tallrig.** Its support auto-responder e-mails an AI reply with no human at confidence 85 or higher (`apps/api/src/support/auto-responder.ts:811-834`, threshold `:86-90`), and the public contact form returns an AI answer (`apps/api/src/trpc/procedures/contact.ts`). By this ADR's definitions that is `autopilot`. This ADR therefore does **not** claim that default `assisted` changes nothing for Tallrig; whether Tallrig's own tenant moves to `assisted` is Craig's decision on the Tallrig side (T-1 in that document).
- **A tenant's mode governs AI and automation acting on the tenant's own projects, not the operator's own platform switches** (the medic surgeon, the code fixer, the deploy supervisor's rollback). Tallrig the company is a tenant of its own platform.
- **The unit is the tenant plus a per-project override:** `scope.org` is the tenant id and `scope.repo` is the project id. Tallrig has no repo file and no CLI run, so it never emits `source: "repo-file"` or `"cli"`.
- **An agent on a plain API key is indistinguishable from a person** (D-9 again). Until decided, Tallrig enforces on the medic, the MCP servers and unattended loops, and reports `notChecked` for other key callers.
- **Recorded difference from §3:** Tallrig keeps one global audit hash chain with a non-null `tenant_id` on every assurance row, not one chain per tenant (the Tallrig lead's decision, 2026-11-15).
- **Verified fact from the Tallrig lead:** the Tallrig medic redeploys and restarts customer apps (`medic-served-redeploy.ts`, `repair-registry.ts:1641`) without reading the tenant opt-in `projects.autoHealEnabled`. Not verified: production environment values on tallrig-01.

Nothing in §4 is executed from this repo.

## 5. Interaction with pricing — open decision D-1 (Craig, Boss Rule 3)

Not decided here. Facts: `manual` removes AI cost and risk, so it costs us less to serve; `assisted` is what the fix tiers sell today; `autopilot` is new, high-value and high-liability. Today the PRICING table makes Scan+Fix ($199) and Forensic ($399) the tiers that open fix PRs; Quick, Full and Continuous never do.

Recommendation: (a) `manual` and `assisted` available on every tier at no extra price, because a customer must always be able to choose to be safer than the default; (b) `autopilot` as an entitlement, not a tier: sold as a licensed capability using the `src/core/licensed-modules.js` / ADR-011 pattern (key, org-flat, `/api/v1/license/verify`), the price Craig's to set; (c) in the hosted flow, `manual` on a fix tier delivers the patch and PR body for download instead of opening the PR (the customer still gets the work product); (d) the free public-repo PR comment stays comment-only whatever the setting, as today.

## 6. What this retires or changes

| Surface | Change |
|---|---|
| `gate.autoFix: true` (`src/core/config.js:732`) | Removed: an inert key that looks like a setting (row 4). `assurance` replaces it; a config containing the old key gets the validator's "did you mean" hint, not silence |
| Per-surface ad hoc decisions (rows 1-3, 6, 8, 9, 11) | Each calls `allowed(action, resolved)` first; the check is the single definition (Doctrine #4) |
| `watches.auto_fix_enabled` | Stays as the per-watch opt-in; becomes ANDed with the resolved mode (cannot exceed it); no data migration |
| "GateTest never auto-merges" copy (`pr-composer.js:518`) | Becomes mode-aware ("GateTest merged nothing: assurance <mode>" or the autopilot merge line); copy is Craig's brand surface (Boss Rule 8), so the text change is proposed in GT-AM.6, not made here |
| `persistent-memory.js:10,272` "tune confidence auto-merge" comments | Comments referring to a merge that does not exist; reworded in GT-AM.4 to point at the autopilot confidence floor |
| CLAUDE.md, public copy, listing | Updated in the stage that ships the user-visible setting (Sync Rule); vendor-neutral wording (no AI vendor or model named to customers) |

## 7. Risks and honest limits

- **Local CLI cannot be hard-enforced.** The engine is open JavaScript (ADR-011 §2.6); `manual` locally is a promise by the tool the user runs, honoured by our code. The enforced boundary is hosted, where the server owns the credentials to the repo. Nobody should later add obfuscation.
- **Autopilot on a repository the customer owns still changes their code.** It is therefore off until an admin turns it on, defaults to a small scope, writes audit first, and ships the revert.
- **Time-of-check/time-of-use:** mode is re-resolved immediately before every write and merge, not at job start.
- **A model-judged "independent" review is not independent of a shared blind spot.** The guardrail is necessary, not sufficient; the scope budget and the deterministic gate carry the rest. The report says "AI-reviewed", never "verified".

## 8. Staged execution (GT-AM.n are this ADR's stage labels; they are not yet items in `docs/plans/build-plan.json`, where ids must read GT-<phase>.<n>, so the orchestrator adds them under a phase when the work is scheduled)

| Stage | Delivers | Tests added | Retires |
|---|---|---|---|
| **GT-AM.1** Resolver and matrix | `src/core/assurance-mode.js`: names, precedence, direction asymmetry, `CAPABILITIES`, `describe()`; `assurance` key in `KNOWN_ROOT_KEYS`; `gate.autoFix` removed | `tests/assurance-mode.test.js`: precedence table; lowering always accepted; escalation without authority degrades with reason; unknown value -> `assisted`; every registered AI action has a cell (fails on a new uncovered action); control pair: same action `assisted` allowed, `manual` suggest-only | `gate.autoFix` dead key |
| **GT-AM.2** CLI and MCP enforcement | `--assurance`, `allowed()` at rows 1-3 and 11; suggestion labelling; honest summaries | CLI: `manual` with `--auto-pr` opens nothing and exits as the gate dictates; `fix --apply` refused with reason; MCP `fix_issue` returns text and writes zero bytes (file stat before/after); `assisted` unchanged (golden output) | per-path ad hoc decisions on the CLI |
| **GT-AM.3** Hosted store and API | migration for `assurance_settings`, repo overrides, `assurance_audit`; org-admin set/get endpoint with CSRF, Origin and step-up; the "force manual" action of §2.2 | tenant-scoping test (org A can never read or change org B); escalation without admin session -> 403; client-supplied mode in a scan request ignored; audit row hash chain per org verifies; downgrade needs no step-up | request-time DDL (none added); audit table without a tenant for this feature |
| **GT-AM.4** Hosted enforcement | dispatcher resolves mode; `/api/scan/fix`, watches tick, callback, medic call `allowed()`; `manual` returns patch + PR-body download; watch rows ANDed | route tests per mode (branch created only in `assisted`/`autopilot`); `manual` run produces zero host write calls (recorder); watch with `auto_fix_enabled` under `manual` does not call the fix route; reports carry `assurance` provenance | `auto_fix_enabled` acting alone |
| **GT-AM.5** Autopilot engine (needs Craig's go to enable) | independent-review record, gate check on exact head, scope budget, merge/arm step through the host bridge (`HostBridge`, both hosts), revert PR, audit-before-act | merge refused when: review missing, review on older head, same-model review, gate unknown, scope exceeded, audit write fails, mode lowered between check and merge; each is a separate case; the green path merges once and records the merge SHA; revert opens a PR | the assumption "GateTest never merges" |
| **GT-AM.6** Surfaces | settings page for org/repo, dashboard line "Assurance: manual \| assisted \| autopilot", mode-aware PR comment footer, listing/permissions update in `src/core/github-app-permissions.js` if a new API call is added (merge needs `pull_requests:write`/`contents:write` disclosure) | copy sync tests (`marketplace-sync`, `module-count-sync` unaffected), vendor-neutral copy test, a11y of the setting control | stale copy |
| **GT-AM.7** Doctor and docs | `doctor.js` check that reports the effective mode and why; `docs/ARCHITECTURE.md`, `docs/MODULES.md` notes; CLAUDE.md PRICING row only after D-1 | doctor test (prereq line printed for each mode); docs-audit | undocumented behaviour |
| **GT-AM.8** Cross-platform spec | `docs/contracts/assurance-v1.md` (shape + vocabulary + table of §4), handed to Merjax and Tallrig owners | JSON schema test of the shape; example fixtures per platform | a second private vocabulary |

Order: 1 -> 2 -> 3 -> 4 are pre-authorised routine work and ship in that order (each stage independently useful). 5 ships dark behind the licensed-capability flag and is enabled only on Craig's go (D-1, D-2). 6-8 follow their prerequisites. Each stage is its own PR; none changes `assisted` behaviour (the golden-output tests prove it).

## 9. Open decisions

| # | Decision | Owner | Recommendation |
|---|---|---|---|
| D-1 | Which tiers expose which modes; price (if any) of `autopilot` | Craig (Boss Rule 3) | §5: `manual`/`assisted` everywhere; `autopilot` a licensed entitlement, price his |
| D-2 | Enabling autopilot merges on customer repositories (first customers, first host) | Craig (Boss Rule 9) | Dark launch on our own and estate repos first (Zoobicon), then invited customers; Merjax before GitHub |
| D-3 | Is the default `assisted` for **new** orgs, or should a first-run prompt force a choice? | Decided by the lead 2026-11-15 under Craig's delegation ("if it benefits us then yes you should know this as lead"); recommendation adopted | Default `assisted` plus a one-time visible choice on first dashboard load; never blocks scanning |
| D-4 | May the repo file be read from the PR branch, or only the default branch? | Decided by the lead 2026-11-15 under Craig's delegation ("if it benefits us then yes you should know this as lead"); recommendation adopted | Default branch only. A file can never raise (see §2.2), so the question is only whether a PR branch may lower the mode for its own run: yes, lowering is always safe, and the report names the source |
| D-5 | May the medic surgeon ever merge its own draft PRs in autopilot? | Decided by the lead 2026-11-15 under Craig's delegation ("if it benefits us then yes you should know this as lead"); recommendation adopted | No, until autopilot has run clean for a period; medic stays draft-only (`surgeon.js:22`) |
| D-6 | Which independent-reviewer model and vendor policy (customer BYOK, ours, or either) | Decided by the lead 2026-11-15 under Craig's delegation ("if it benefits us then yes you should know this as lead"); recommendation adopted | Reviewer must differ from fixer; on BYOK the customer's key funds both; names never appear in customer copy |
| D-7 | Retention and customer export of `assurance_audit` | Decided by the lead 2026-11-15 under Craig's delegation ("if it benefits us then yes you should know this as lead"); recommendation adopted | Same retention as the existing audit log; export as signed JSON per org |
| D-8 | Merjax and Tallrig mappings in §4 | Merjax and Tallrig owners | **Confirmed by the Merjax owner with the corrections in §4** (merge_pr, resolve_pr_conflict, dismiss_review added; agent definition; kill switch replaced by org force-manual). Merjax writes its own `docs/plans/ADR-assurance-merjax.md` using these names and the JSON shape verbatim. **Tallrig answered 2026-11-15 (PR comment): names, key, shape and rules accepted, its §4 column replaced, with the differences listed in §4; the open Tallrig-side decision is T-1 (its own tenant's support auto-send).** **Jarvis's answer (received 2026-11-15; Jarvis is not a column of the §4 table, and where it belongs in this ADR is an open question for Craig):** one org (the estate), call sites mapped; the ALWAYS_HUMAN classes (payment, credential, legal_filing, production_data, public_content, infrastructure) never auto-approve in any mode; mutating PC verbs always need a human HMAC; Jarvis never merges into a platform's main |
| D-9 | On Merjax, an agent using a plain PAT is indistinguishable from a person, so mode enforcement cannot see it. Require agent tokens (`agt_`, `glct_`) for agents, or accept the gap? | Merjax owner and Craig | Open follow-up. Until decided, Merjax enforcement covers `agt_`/`glct_` requests only and says so in its reports (not checked for PAT callers) |

## 10. Alternatives rejected

- **A per-feature toggle on each surface (status quo plus more flags).** Rejected: that is how row 4 became a dead switch and how nine paths came to decide for themselves. One resolver, one matrix.
- **Two modes (manual / AI) as Craig's sentence reads.** Rejected: customers who want AI help but a human merge are the largest group and are exactly today's product; collapsing them forces a false choice. The two named ends are `manual` and `autopilot`; `assisted` is the honest middle and the default.
- **Mode as a pricing tier.** Rejected for `manual` and `assisted`: a customer must be able to choose the safer behaviour without paying more. `autopilot` as an entitlement is proposed instead (§5), the decision stays Craig's.
- **Let the repo file raise the mode.** Rejected: whoever can push a file could escalate AI authority over the repo; the stored org value is the ceiling.
- **Store the mode client-side or in a cookie / env var only.** Rejected: untrusted, per-device, not auditable; env var stays only as a lowering input for CI.
- **Reuse `gating.mode`.** Rejected: the validator already rejects it with a hint at `config-keys.js:13`, and `mode` already means strict/admin/advisory in the status line.
- **A shared cross-platform settings service.** Rejected: platforms are kept separate (no shared secrets or stores); a published shape and vocabulary give the consistency without coupling.
- **Autopilot via the existing admin override.** Rejected: `GATETEST_ADMIN=1` opens a gate for the operator (Forbidden #25) and must never double as authority for AI to merge (§2.3 row 5).

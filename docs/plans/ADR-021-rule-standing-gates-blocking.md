# ADR-021: Rule standing gates blocking

**Status:** PROPOSED, 2026-11-17. Design only: no code, data or doctrine edit in the PR that adds this file. Writing it needs no authorization. Executing Stage 1 changes what the paid tiers block and so needs Craig's go (section 9); Stage 0 is read-only and needs none.
**Amended 2026-11-29 (Craig, owner): the Stage 1 grace is ended and removed.** Asked "only rules measured at 95%+ precision block; everything else shows as advisory; hosted scans, the App and the CLI alike", he answered "End grace now (Recommended)". Measured that day on Merjax main 2291a4075: blocking precision on the answer keys 98/171 = 0.573, on the unseen holdouts 81/163 = 0.497, no rule above a 0.95 lower bound at n >= 59. `GRACE_START`, `GRACE_DAYS`, `graceEnd()` and `graceActive()` were deleted from `src/core/rule-standing.js`; an unproven rule now reports `unproven — advisory until measured` and does not block; proven rules block; below-0.80 rules stay not checked; `secrets`, `supply-chain` and `injection` keep the warning floor. Text below that describes the grace is the record of the design, not the current behaviour.

**Plan item:** GT-S.12 (`docs/plans/build-plan.json`) covers the ledger and the standing function; this ADR adds the enforcement half and its migration. The orchestrator adds the new items (Stages 1 and 2 below) when the plan is next edited.
**Builds on, and does not redesign:** ADR-015 section 3.2 (the precision flywheel: ledger, standing, telemetry guards), ADR-019 (the scan-outcome feed; PROPOSED on `origin/docs/adr-outcome-feed`, not yet on `main`), ADR-017 (the AND-gate for any model-proposed rule), DOCTRINE section 16.
**Numbering:** `ls docs/plans/ADR-02*` is empty on `origin/main` (`ad79e518e`); ADR-020 exists only on an unmerged branch (`git log --all -- 'docs/plans/ADR-02*'`); no branch carries 021.

## 1. What is true today (measured 2026-11-17 on `origin/main` `ad79e518e`)

| Fact | Evidence |
|---|---|
| Doctrine 16 says a rule blocks only while the Wilson lower bound of its judged precision is at least 0.95 over at least 20 findings. | `CLAUDE.md` Doctrine 16; `docs/DOCTRINE.md:291` |
| Nothing in the engine computes a Wilson bound or a standing. `grep -rni wilson src scripts website/app/lib` returns nothing. | measured |
| "Blocking" is: severity `error`, not suppressed, not overridden, confidence at least 0.7, and not a model-judged verdict. No precision input exists. | `src/core/confidence.js:33` (`BLOCK_THRESHOLD = 0.7`), `:494` `isBlockingFinding`, `:511` `isBlockingCheck`; `src/core/finding-registry.js:139-141`; `src/core/runner.js:493` `blockingErrorChecks`; `src/core/compliance-evidence.js:39` (a third reader) |
| The only rule-level softening is `rule-demotion.js`, applied once in `runner.js` `addCheck` (`:286`). Its data file `data/rule-demotions.json` is `status: not-enough-data`, `scans: 0`, `demotions: {}`, generated 2026-09-17 and never again. | `src/core/rule-demotion.js`; `data/rule-demotions.json` |
| Hosted Merjax gate rows are always judged strict: "Gluecron's receiver has no advisory concept". The GitHub callback judges `strict` / `admin` / `advisory` per install. | `website/app/lib/gluecron-callback.js:97-100`; `website/app/lib/github-callback.js:132,175,242` |
| Result: `error-swallow:catch-noop` has `findings: 3`, `controlPairs: 0` in the published ledger and blocked estate PR nyilo #9019 on a false positive. | `website/app/data/precision.json` (rule row), `gluecron-callback.js:100` |
| Judged evidence is thin. `reliability-corpus/verdicts.json` holds **5** verdicts (3 real, 2 false-positive) across **4** rules (`a11y:input-label` 2 real, `ci-security:branch-pin` 1 real, `links:dead-links` 1 FP, `python:exec` 1 FP) on 3 of 20 repos. NodeGoat's planted list has 20 entries, 19 judged (`expect: blocks`). | `reliability-corpus/verdicts.json`; `nodegoat-planted.json`; `real-world.json` has 20 repos |
| The published per-rule table lists **85** rule ids that fired at error severity on the corpus (285 findings, 31 modules, generated 2026-10-31, engine 1.62.0). **12** carry a `// control-pair:` marker. The most prolific rule has 46 findings; only 1 rule has 20 or more. 17 fired on a zero-ceiling repo, the shape of a false positive. | `website/app/data/precision.json` `rules[]`; `src/core/control-pairs.js` counts the marker |
| Rule identity is not stable for 9 of those 85 ids: they embed message text (`quality:eval() usage detected`, `security:open redirect risk`). | `precision.json`; `src/core/rule-identity.js` strips only the file and line |
| Blocking-capable rules overall are not countable statically: 65 of 162 files under `src/modules` contain 215 lines with a literal `severity: 'error'` (single-quoted; double-quoted adds none), a floor since many severities are variables, and `addCheck(` has 1,020 call sites. The corpus-observed 85 is the measured set; the inventory is a Stage 0 deliverable. | `git grep -cE "severity: ?'error'" ad79e518e -- src/modules`, summed: 65 files, 215 lines (the same on the working tree with `grep -rEc`; the double-quoted form `['"]error['"]` gives the same 65 and 215); NOT CHECKED beyond the floor |
| The arithmetic of the bar. Wilson 95% lower bound (z = 1.96): 0 false positives needs **73** judged real findings for 0.95 and **16** for 0.80; 1 false positive needs **110** and **25**. So 20 findings is not the binding constraint; the bound is. | computed 2026-11-17 |

Consequence, stated plainly: **on today's judged evidence no rule has a lower bound of 0.95, and none has 0.80 either.** The best judged rule has two findings. Enforcing Doctrine 16 literally on today's data would make every hosted gate green. The design has to answer that, not hide it.

## 2. Target state

### 2.1 One definition of standing

`src/core/rule-standing.js` (ADR-015's name; it absorbs `rule-demotion.js`) is the only place a rule's standing is decided. Everything else reads the stamp it leaves. The Wilson function, the thresholds and the family list live there and nowhere else (Doctrine 4); a test greps for a second `1.96`.

Inputs, per rule identity, all from `data/rule-precision.json` (generated by `scripts/generate-rule-precision.js`, never hand-edited):

- `tp`, `fp`: judged corpus verdicts (`reliability-corpus/verdicts.json`, "real" / "false-positive"; "environment" is not rule evidence) plus planted-vulnerability hits (NodeGoat and the language-recall set, `expect: blocks`).
- `controlPairs`: the `// control-pair:` count (`src/core/control-pairs.js`). A control pair is a **precondition**, never Wilson evidence: counting an author's own fixture as a judged real finding would be self-certification.
- Later (a stage after Stage 2, once ADR-019 ships): `TP_CONFIRMED` outcome labels count as `tp`; `FP_CLAIMED` never counts as `fp` directly. A claim nominates; it becomes an `fp` only as a corpus verdict through ADR-019's AND-gate (control pair, corpus, independent review).

### 2.2 The standing table

| Standing | Condition (first match) | Effect on every surface |
|---|---|---|
| `proven` | `n = tp + fp >= 20` and Wilson lower bound >= 0.95 | the rule blocks |
| `provisional` | has a control pair, and either (`n < 20` and `fp = 0`) or (`n >= 20` and 0.80 <= bound < 0.95) | reported as a warning, never blocks, printed with its bound or "precision n/a" |
| `not_checked` | no control pair; or `n >= 20` and bound < 0.80; or `n < 20` and `fp >= 1` | reported as *not checked* with the reason, never as a pass, never a warning, not counted as an issue |
| `incumbent` | grandfathered at Stage 1 only (section 4); blocks, printed "incumbent, precision n/a, until DATE" | blocks until its sunset, then falls to the row it earns |

- **Why 20 findings also guards the low bar.** The doctrine's "over at least 20 findings" is applied to both bars: two judged findings must not silence a rule any more than they may promote one. Below 20, absence of evidence is `provisional`, not proof of badness. This is a reading of Doctrine 16 the rewrite in section 9 writes down.
- **A new rule** (no judged evidence): with a control pair it is `provisional` (a warning), without one it is `not_checked`. It cannot block until it has crossed the bar on judged evidence. That is ADR-015's "ships as a warning" and Doctrine 3 together.
- **Protected families.** `secrets`, `supply-chain` and `injection` are defined once, as module names, in `rule-standing.js` (Stage 0 fills the list from the registry and a test pins it). Their floor is `provisional`: a finding in these families is never `not_checked` and never silent, whatever the evidence or telemetry says.
- **Telemetry demotes, never promotes.** Silenced and fired counts (`scan-telemetry.js`) move a rule at most one step down per nightly PR, only with at least 10 distinct orgs and 50 findings (ADR-015 section 3.2.3), never below `provisional` for a protected family, never up. Promotion to `proven` comes only from judged evidence.
- **Ratchets.** The thresholds, the family list and the incumbent list only move toward strict. A test refuses a diff that lowers a bar, adds an incumbent, or removes a family member.
- **Unstable ids.** A standing is looked up by `ruleIdentity`. The 9 message-embedded ids are fixed first (Stage 0 adds a stable-id map in `rule-identity.js`, the one home), otherwise a rule's evidence fragments across spellings and falls to `not_checked` by accident. Stage 0 reports every unmapped id; Stage 1 does not start while any blocking-capable id is unstable.

### 2.3 Where it is applied

At `runner.js` `addCheck`, beside the demotion it replaces, **once**: stamp `check.standing = { state, bound, n, tp, fp, controlPairs, reason, source }`. Under enforcement the same call sets severity (`provisional`: `warning` with `demotedBy.kind = 'standing'`; `not_checked`: `info` with `notChecked: true`). Because `isBlockingFinding` (`confidence.js:494`) and its three readers (runner, `finding-registry.js`, `compliance-evidence.js`) all read the finding, none gains a second rule; `blocking` for a non-`proven`, non-`incumbent` finding is false, `wouldBlock` is preserved (as the model-verdict policy already does) so a report can say what the old gate would have decided.

Enforcement is a single switch, `gate.enforceStanding` (config), `GATETEST_ENFORCE_STANDING=1|0` (env), `--enforce-standing` (CLI). The hosted worker sets it at Stage 1; the CLI and MCP default flips at Stage 2.

### 2.4 Honesty surfaces

Each says "not blocking: unproven rule (precision n/a)" (or "precision 0.87, below 0.95") instead of passing silently. The wording comes from one function, `rule-standing.js` `explain(standing)`.

- **PR comment** (`github-callback.js`, strict and advisory): a collapsed section "Not blocking" lists each finding with its standing and reason; a clean verdict with such findings reads "passed; N findings from unproven rules not blocking".
- **Merjax callback** (`gluecron-callback.js`): the receiver's contract is `passed | failed | error`, so status is unchanged and the sentence goes in `summary` and `details.notBlocking` (rule, standing, bound or "n/a"). Unverified: that Merjax renders `details`; Stage 1 checks it on a live estate PR.
- **JSON report provenance**: `provenance.ruleStanding = { source: 'data/rule-precision.json', generatedAt, sha256, counts: {proven, provisional, notChecked, incumbent}, enforcement: 'shadow' | 'hosted' | 'all' }`, covered by the existing report signature (`gatetest verify-report`). A report scanned without the ledger says `ruleStanding: not checked`, and the scan falls back to today's rule (never to "everything blocks" or "nothing blocks" silently): the fallback is printed.
- **Console and `/precision`**: one line, "Rule standing: P proven, V provisional, N not checked, I incumbent (enforcement: hosted)"; the `/precision` rules table gains the standing and bound columns.

## 3. Measured migration cost (what stops blocking)

Population: the 85 corpus-observed error-severity rules (the full inventory is Stage 0).

| | Count | Note |
|---|---|---|
| `proven` today | **0 of 85** | best judged `n` is 2 |
| with a control pair (so `provisional` at best) | 12 | `python:sql-concat`, `security:npm-audit`, `secrets`, `auth-bypass:admin-gate-unapplied`, `python:eval`, `security:plaintext-password-*`, `security:weak-password-policy`, `log-pii:log-injection`, `cookie-sec:*`, `auth-bypass:session-fixation` |
| without one (`not_checked`) | 73 | a floor on coverage: control pairs written as prose, before the marker existed, do not count (unverified how many) |
| would stop blocking at Stage 1 with no grace | up to **85 of 85** | every currently blocking rule among them |

Two things follow. First, the 20-repo corpus cannot lift almost any rule to `proven`: 73 judged real findings with zero false positives is more than the whole corpus produces for any rule (maximum 46). Evidence therefore has to come from more places than the 20 repos: all 20 judged (GT-S.14), the planted sets, weekly corpus growth (ADR-015 6), and the ADR-019 feed. Second, a flip to literal Doctrine 16 on day one removes the product's red gate. So the migration carries a bounded, shrinking grace (section 4), and Craig decides it.

## 4. Staged execution (each stage its own PR; each needs its own control pair)

### Stage 0: compute and publish standing, read-only (no Craig item)

- Add `scripts/generate-rule-precision.js` -> `data/rule-precision.json` (reuses `real-world-precision.js` `aggregateRulesByCorpus`, `corpus-verdicts.js`, `control-pairs.js`; no new corpus run), `src/core/rule-standing.js` (Wilson, the table, families, `explain`), the full rule inventory, the stable-id map, and the nightly regeneration in `.gluecron/workflows/precision.yml`.
- `runner.js` stamps `check.standing` and a shadow field `wouldStandBlock`; **severity and `blocking` are untouched.** The console, `/precision` and JSON provenance report the counts with `enforcement: 'shadow'`.
- Retires: the dead `data/rule-demotions.json` path (absorbed; `rule-demotion.js` becomes a re-export until Stage 2), the hand-run `generate-rule-demotions.js`.
- Tests: `tests/rule-standing.test.js`. Wilson pinned at the section 1 values (0 FP: 73 and 16; 1 FP: 110 and 25). Control pair: a synthetic ledger with a rule at 80 real, 0 FP is `proven` and `wouldStandBlock: true`; a rule with 3 findings and no control pair is `not_checked` and `wouldStandBlock: false`; `secrets` with no evidence is `provisional`, not `not_checked`. A second test asserts the real `error-swallow:catch-noop` row is `not_checked` (the nyilo regression, as data). Determinism check (`scripts/determinism-check.js`) because the runner changes; wall-clock before and after (Doctrine 14).

### Stage 1: enforce in hosted strict verdicts (Craig's go; section 9)

- The hosted worker sets `gate.enforceStanding`. Merjax rows (`gluecron-callback.js:100`) and GitHub strict/admin installs then fail only on `proven` and `incumbent` findings. Advisory installs are unchanged (they never failed).
- **Grace, if Craig approves:** `data/rule-standing-incumbents.json`, generated once by Stage 0's inventory, lists rules that blocked before, have a control pair, and have no judged false positive. They block as `incumbent` until a sunset (proposed 60 days after the Stage 1 merge; the date is data, not code). The file only shrinks (ratchet test). A rule leaves it when it earns `proven` or when the sunset passes and it falls to its table row. If Craig declines grace, there is no incumbent state and the set that blocks at Stage 1 is `proven` only.
- All surfaces in 2.4 go live for hosted; the sentence is part of the same PR as the behaviour (Sync Rule), and the website, listing and install copy are updated if they describe what blocks.
- Retires: confidence-only as a sufficient condition for blocking on hosted; `data/rule-demotions.json` for good.
- Tests: control pair at the verdict level (`tests/gate-verdict*.test.js`, a callback test per host): a `proven` rule's finding in the diff fails the Merjax payload (`status: failed`); the same finding shape from an unproven rule leaves `status: passed` and puts the rule in `details.notBlocking` and the summary sentence. nyilo #9019 replayed from its stored report: passes, with the sentence. A `secrets` finding with no evidence is a visible warning. A flood-of-silences test shows telemetry cannot move a protected rule below `provisional` or move any rule up. `GITHUB_ACTIONS=true` run of the fast suite (the callbacks read host variables).

### Stage 2: enforce in the CLI and MCP (after Stage 1 has run for one release with no red-gate regression)

- `GATETEST_ENFORCE_STANDING` defaults on in `bin/gatetest.js` and the MCP tools; `--no-enforce-standing` stays for a release, printed as "not enforcing standing" so it is never silent. The npm package ships `data/rule-precision.json` (it ships `src/` and `bin/`; `data/` must be added to the package `files`, verified in Stage 2).
- Retires: the shadow field, the Stage 0 re-export of `rule-demotion.js`, the opt-out after one release, and the incumbent list at its sunset.
- Tests: the same control pair through the CLI exit code and an MCP `scan_local` call: a proven rule exits non-zero, an unproven one exits zero with the "not blocking: unproven rule" line; `tests/integrations.test.js` still passes (the protected platforms' gate is not weakened without Craig: see section 9, it consumes the CLI).

## 5. Interaction with auto-promotion of pending rules

Auto-promoting a pending rule (the next plan item; ADR-017's candidates) is safe only once standing gates blocking. Before that, a promoted rule enters the engine at `error` and blocks on its first firing, on the confidence rule alone. After Stage 2: a promoted rule enters with no judged evidence, so it is `provisional` (it has the control pair the AND-gate required) or `not_checked`, and cannot block until corpus verdicts or outcome labels take it over the bar. **Rule: auto-promotion may not merge before Stage 2, and promotion can never write `proven`.** Rejected alternative: a separate `maxSeverity: warning` cap on promoted rules. It would be a second blocking rule beside standing (Doctrine 4) and would not cover rules added by hand.

## 6. Testing and rollback

- Every stage carries the pair in section 4: a proven rule that still blocks, an unproven rule that stops blocking. Plus the corpus (`scripts/real-world-precision.js`: ceilings unchanged, NodeGoat at or over its floor) because the same rules run; standing must not change what the corpus counts at Stage 0.
- Rollback is the switch: `GATETEST_ENFORCE_STANDING=0` on the box (hosted) or the CLI flag, no deploy, no data change. A ledger that is missing, unreadable or older than 14 days makes the scan report `ruleStanding: not checked` and fall back to today's rule, printed; it never fails a scan.
- A wrong standing is a PR to `data/rule-precision.json` through the merge contract (ADR-015 3.2.5), so every demotion is reviewed by an agent that did not write it.

## 7. Cost (estimate)

No model calls and no new service. One JSON read per scan, cached once in the runner; Stage 0 measures before and after. The nightly generation reuses the corpus run that already happens. Engineering: three PRs of the order of a few hundred lines each plus tests. The real cost is evidence work: judging the 15 unjudged repos (GT-S.14) and writing control pairs for 73 rules or marking the ones that already have prose pairs.

## 8. Alternatives rejected

- **Keep confidence-only blocking and demote reactively.** The bad block already merged a false positive onto an estate PR; reacting after the fact is the failure Doctrine 16 exists to stop.
- **Telemetry-driven standing.** Poisonable (ADR-015 3.2.3); telemetry may only demote, one step, with an org floor.
- **Count control pairs as evidence.** An author's fixture proves the rule can fire, not that it is right on code we did not write (Doctrine 2).
- **Lower the 0.95 bar or the 20-finding floor.** Bars only tighten (Doctrine 16). The scarce resource is evidence, so the design adds evidence sources and a time-boxed grace instead.
- **Wilson over the bare corpus only.** As section 3 shows, no rule could ever reach `proven`.
- **A per-customer rule allow-list as the control.** Moves the precision problem to every customer and still lets a new rule block first.
- **Enforcing standing in `gate-verdict.js` only.** Leaves the CLI, MCP and compliance reader on a different rule (Doctrine 4).
- **A host-specific hold for Merjax rows only.** Merjax is not special; the receiver has no advisory concept, so the fix is in what the finding says, not in who receives it.

## 9. Rules rewritten, and what needs Craig

**Rewritten in the Stage 0 PR (docs change first):** `CLAUDE.md` Doctrine 16 and `docs/DOCTRINE.md` section 16 gain (a) the four standings, (b) the "at least 20 findings applies to both bars" reading, (c) control pair as precondition, not evidence, (d) the incumbent exception with its sunset. `docs/ARCHITECTURE.md` names `rule-standing.js` as the one home.

**Craig must decide before Stage 1 (Boss Rule 3 and 9: what a paid tier blocks, and public-facing wording):**
1. **Stage 1 changes what Scan+Fix, Forensic and Continuous block and what the free Merjax gate fails.** Today those rows fail on confidence alone; after Stage 1 they fail only on `proven` and `incumbent` rules. No price changes, but the deliverable's meaning does. Approve, or hold at Stage 0.
2. **Grace or no grace.** With grace (recommended): the incumbent set blocks for 60 days while evidence accumulates. Without it: on today's data the hosted gate blocks on nothing at Stage 1. The sentence in the PR comment is public copy; the exact words are his.
3. **The arithmetic.** Accept that `proven` needs 73 real judged findings per rule at zero false positives, and that reaching it is an evidence-building program, not a code change (or choose a different bar, which is Doctrine 16's owner's call).
4. The protected platforms (Tallrig, Merjax) gate through the CLI and a webhook: Stage 2 changes what their gates fail on. `integrations/` is not edited, but he is told before Stage 2 ships (CLAUDE.md, Protected Platforms rule 1).

To add by the orchestrator (this PR touches only this file): the three decision lines above into `docs/ops/blocking-on-craig.json`, and plan items for Stage 1 and Stage 2.

## 10. Not checked

- The count of blocking-capable rules beyond the 85 corpus-observed (static floor only).
- How many of the 73 rules without a marker carry a prose control pair.
- Whether Merjax renders `details` from the callback payload.
- The live value of `gate.enforceStanding` consumers outside `runner.js`, `finding-registry.js`, `compliance-evidence.js` (the three readers found by grep; any other reader of `severity === 'error'` for a verdict is a Stage 1 audit item).
- ADR-019's schema as built: it is PROPOSED on a branch, so the outcome-feed evidence source is conditional on it.

## 11. Stage 0 as built (2026-11-18)

- Names: the three standings are `proven`, `warning` (ADR text: `provisional`) and `unproven` (ADR text: `not_checked`); the conditions are unchanged. `incumbent` does not exist before Stage 1. A control pair is required for `proven` as well as `warning`.
- One home: `src/core/rule-standing.js` (Wilson, thresholds, protected families by module name, `standingFor`, `provenanceLine`). The ledger is `website/app/data/rule-standing.json`, generated by `scripts/generate-rule-standing.js` (`--check` for staleness) and deterministic: no timestamp, so a test regenerates and compares.
- Evidence counted: `real` and `false-positive` verdicts; a planted vulnerability (`expect: blocks`) only when its entry lists exactly one rule, because the files do not record which of several rules fired. Control pairs are the live `// control-pair:` markers, counted as a precondition only; a marker whose id is not shaped like a rule identity (a test quoting the marker in a string) is ignored.
- Stamp: `check.standing = {state, n, fp, bound, controlPair, reason}` on every failing check, set in `runner.js` `addCheck` after severity and `wouldBlock` are final; `finding-registry.js` copies it. `blocking` does not read it. A missing ledger stamps nothing and provenance says `ruleStanding: not checked`.
- Surfaces: `provenance.ruleStanding` (`enforcement: 'shadow'`), `gatetest --standing`. Not built here: the nightly regeneration in `.gluecron/workflows/precision.yml`, the console line, the `/precision` columns, the stable-id map for the message-embedded ids (listed in the ledger as `unstableIds`), absorbing `rule-demotion.js`. The npm package does not yet ship the ledger (Stage 2).

## 12. Decision log and Stage 1 as built (2026-11-19)

Decisions (the lead, 2026-11-18, under the rewritten Boss Rule): Stage 1 goes ahead with a 60-day grace; the `secrets`, `supply-chain` and `injection` floors are unchanged; every other open choice follows this ADR's recommendation.

| Open choice | Decision |
|---|---|
| Grace or no grace | Grace, 60 days. `GRACE_START` (2026-11-18) and `GRACE_DAYS` (60) live once in `src/core/rule-standing.js`; the end date (2027-01-17) is derived and imported by every surface. The ADR proposed a data file (`rule-standing-incumbents.json`); a constant was chosen instead (Craig's rule: one committed value, imported), so there is no incumbent list and no `incumbent` state. |
| Who is in grace | A failing rule that blocks today and cannot yet be decided: fewer than 20 judged findings, or enough findings that would prove it but no control pair (the precondition is missing, precision is not in question). A rule with 20 or more judged findings is decided at once: bound >= 0.95 blocks, 0.80 to 0.95 warns, below 0.80 is not checked. |
| Where enforcement is on | Hosted scans by default (ADR 4, Stage 1); the CLI and MCP only with `--enforce-standing`, `gate.enforceStanding: true` or `GATETEST_ENFORCE_STANDING=1`; `=0` forces it off everywhere. The CLI default flips at Stage 2. A committed `gate.enforceStanding: true` softens a CLI gate, so an untrusted scan withholds it (`trust-context.js` `configGate`). |
| How it is applied | Once, in `addCheck`, by `standingDecision` / `applyStanding`: a warn lowers severity to `warning`, not checked to `info` (never `notChecked: true`, which closes a module's gate); `wouldBlock` keeps the old decision. Every reader (`blockingErrorChecks`, `finding-registry`, the hosted verdict, SARIF, GitLab, compliance) already reads severity, so none gained a second rule. |
| Labels | `check.standingEffect` / `finding.standingEffect` carry the label ("unproven — blocking under grace until DATE", "not blocking: unproven rule (...)", "not checked: unproven rule (...)"); `summary.standing` counts them; shown in the console, `provenance.ruleStanding` (`enforcement: 'enforced'`, `grace`) and the PR comment (`lib/pr-comment.js` `renderStandingLines`, used by the Action script and the hosted comment). |

Not built in Stage 1: the Merjax callback `details.notBlocking` list, the `/precision` columns, the stable-id map, the telemetry demotion cadence, the ratchet tests on thresholds. After the grace date, a rule that never reaches 20 judged findings stops blocking: the evidence program (section 3) must deliver before 2027-01-17, or the date is extended by a recorded decision.

## 13. Accumulation of judged verdicts across files (2026-11-25, GT-F.263)

**Defect.** `applyJudgedSource` folded one verdict file at a time and kept one `held` record per rule, so the `MIN_JUDGED` (20) threshold was checked inside each file: a rule judged 13 + 13 + 10 times by three independent runs stayed "held" for ever, while a protected family (which takes evidence from every source) did accumulate. The two paths disagreed.

**Decision.** `applyJudgedSources` (`src/core/rule-standing.js`) folds all of `reliability-corpus/verdicts/*.json` once, then applies the threshold to the per-rule total.
- **Identity.** Two rows are one finding when they share a `fingerprint` OR the same (repo, file, line, rule); the keys are unified across files (union-find), so a fingerprint present in one file and missing in another cannot count a finding twice. A row with neither key (the estate files carry only an opaque index) is distinct.
- **Conflicts are conservative.** Any `false-positive` judgement of a finding makes it a false positive; otherwise any `unsure` makes it unsure (counted against the rule); a true positive (`real`, `acceptable`) stands only when every judgement is true. A true/false disagreement is reported as `judgedConflicts: [{rule, n}]`. No file wins by being later.
- **Opt-in (`apply`).** A finding counts toward a rule only if a source whose OWN `apply` lists the rule judged it, and the rule's standing moves when that deduplicated count is at least `MIN_JUDGED`; a protected family takes evidence from every source. A file that did not opt in adds no findings, but its verdict still counts in resolving a finding an opted-in file judged: an FP or unsure from any file drags it down, and the disagreement is reported in `judgedConflicts`. A rule with 25 verdicts and no `apply` anywhere does not move. A repo-level "all files apply" switch was considered and not built: it would let one file promote every rule it mentions without a human naming it, which is the failure `apply` exists to stop. Telemetry is unchanged: it can demote, never promote.
- **Protected families.** Unchanged: the warning floor holds whatever accumulates.
- **Determinism.** Sources are processed in (`judgedOn`, `id`) order and rules in name order, so the ledger is byte-identical whatever order the files are read in (tested by reversal).
- **Provenance.** `judged` still lists one row per contributing source (its deduplicated share); `evidenceNote` says "N judging runs" when more than one source contributed.

Measured on main (2026-11-25): one verdict file exists, so the regenerated ledger is unchanged (0 proven, 55 warning, 86 unproven of 141). The change takes effect when a second file lands.

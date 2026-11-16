# ADR-014: Claude Code skills for GateTest engineering and design

Status: proposed 2026-11-07. Owner: any session (orchestrator). Plan items: GT-F.155 to GT-F.160.
Skills are routine tooling inside the approved architecture, so building them is pre-authorized (CLAUDE.md, Boss Rule "Pre-authorized"). The one exception is the public-copy skill: it only drafts, and shipping copy stays Boss Rule 8.

## 1. What is true today (measured 2026-11-07 on `origin/main` 161340dc)

- **No project skills.** `.claude/skills/` does not exist.
- **Four agents** in `.claude/agents/`:
  - `scout` (haiku, read-only);
  - `builder` (sonnet; one work package, never merges);
  - `reviewer` (sonnet; independent review on the exact head, never edits);
  - `marketer` (sonnet; proposes copy, never ships it).
- **One hook.** `.claude/settings.json` runs `.claude/scripts/sweep.sh` on Stop. It covers:
  - the docs hygiene check via `scripts/ops/session-end-docs.js`;
  - the fast suite;
  - the website build;
  - at most 3 rewakes.
- **Where the procedures live today:** CLAUDE.md (about 500 lines, loaded every session), `docs/DOCTRINE.md` (14 principles), `docs/ENGINEERING_STANDARD.md` (§1-9) and `DESIGN.md` (visual and IA rules, Craig 2026-11-02).
  - Each procedure is prose. A session re-derives it from that prose every time, and a brief to a builder retypes it.
- **The recurring work**, from this session and the ledger (`docs/handoff/LEDGER.json`), with how often it is re-derived and what it cost when done wrong:

| Work | How often | What a miss cost (evidence) |
|---|---|---|
| Merge contract: PR on Gluecron, gate green on the exact head, independent review, merge, prove on `/api/platform-status` | every PR (dozens per day; 5 PRs on 2026-11-07 alone) | Unreviewed merges (`watch-unreviewed-merges`, baeb60b1). Merges refused by Gluecron's static scan on marker placement (`record-session-2026-11-07`: 8290, 7829). |
| The sweep (CLAUDE.md "The sweep", 10 steps; the suite run plain and again under `GITHUB_ACTIONS=true`; self-scan last) | every turn | A red merge is a production deploy within about 2 minutes. One red merge fired the AI CI Fixer eleven times (`docs/HISTORY.md`, Usage Doctrine 7). |
| Store to migration ledger (ADR-003 stage 3b) | batch 1 (PR 8283); batch 2 in flight on this branch | In batch 2 the builders' own tests passed, but the integration broke 6 places none of them owned: a TS caller still passing `sql`; a 500 from `/api/medic/status`; heavy tests that built tables through the stores; the lazy-schema-first control table; the `db-migrate-pg` diff on `customers`; the Neon-to-local walk counting DDL from source only. |
| Rule change and the precision corpus (Doctrine 2, 3) | most engine PRs | `build-precision-program-2026-10-21`. Ceilings only ratchet down. |
| New module (registry, generated counts, Sync Rule) | about monthly (modules 122-124 in 2026-09/11) | The Sync Rule exists because surfaces drifted (CLAUDE.md "THE SYNC RULE"). |
| Sync Rule, four surfaces | any capability change | An undisclosed GitHub API call is the cause; stale copy is the symptom (`tests/marketplace-sync.test.js`). |
| Red main or a stalled deploy | weekly | `incident-deploy-2026-10-25`; GT-F.153 (CI run 1432, a CPU burst hid quadratic work). |
| Session close: owner docs, ledger, `blocking-on-craig.json`, build-plan flip | every session | Craig 2026-10-21: "we can never rely on docs if you dont update them every session". The Stop hook enforces it. |
| An ADR for a major capability | about weekly (ADR-009 to ADR-013 in 10 days) | ENGINEERING_STANDARD §9: plan first; a two-turn design for major capabilities. |
| A website page or component held to DESIGN.md and the 2026 bar | continuous | DESIGN.md: "a page that breaks one is a defect". Quality Bar §4, §10, §11. |
| Customer-facing copy | continuous | Vendor neutrality (`tests/public-copy-vendor-neutral.test.js`); Boss Rule 8. |

## 2. Target state

- **One home: `.claude/skills/<name>/`.** Each skill holds:
  - `SKILL.md`: YAML frontmatter with `name` and a `description` that says when it fires, then a body under 80 lines;
  - `references/`: detail loaded on demand;
  - `scripts/`: only where no script already exists under `scripts/`;
  - `evals/`: a control pair (§4).
- **A skill is a procedure, not a second rulebook.**
  - It links to the rule (`CLAUDE.md#the-sweep`, `docs/DOCTRINE.md` §3) and never restates it (Doctrine 4: one definition, imported).
  - A skill that copies a rule's text is a defect, caught by the test in §4.
- **Agents call skills.** A builder brief says "follow skill `store-to-migration`" instead of retyping it. This makes the brief shorter and the contract the same every time (Usage Doctrine 3).
- **Cost.**
  - Only a skill's `description` sits in context until it fires.
  - CLAUDE.md can shed its procedural sections (the sweep steps, the merge-contract mechanics) in favour of links, so every session loads less.
  - Skills run on whatever model runs the session. They change no model choice (Usage Doctrine 10).

## 3. The skills, ranked

Ranking is (how often the work happens) × (what a miss costs). Each skill must leave every check in one of three states: **clean**, **found** or **NOT CHECKED**, and must print the third (Doctrine 1, 6). An unrun step is never reported as passed.

### Engineering

1. **`merge-contract`**: drives one PR from branch to verified production.
   - **Fires on:** "open a PR", "merge", "land", "ship this", a green gate.
   - **Encodes:**
     - the `mergeContract` statement in `docs/handoff/LEDGER.json` (linked, not copied);
     - the claim: `node scripts/work-claims.js acquire …`, with the hand check when it answers `not_checked`;
     - `scripts/pr-overlap-check.js`;
     - the gate on the exact head SHA, read with the Gluecron PR-checks tool;
     - the reviewer agent on that SHA;
     - re-review after any push (disarm, push, re-review, re-arm);
     - static-scan marker placement: `gluecron:allow-static-scan` directly followed by its reason;
     - after the merge: `/api/platform-status` `commit` equals main, `schema.status`, `failedStep`.
   - **Prevents:** Doctrine 13; `watch-unreviewed-merges`; the 8290/7829 refusals.
   - **Ships:** nothing new (it reuses `scripts/work-claims.js`, `scripts/pr-overlap-check.js` and `scripts/ops/required-checks.js`).
   - **Eval:** (a) planted: a head that moved after its review, so the skill must refuse to merge and ask for a re-review; (b) clean: reviewed and green, so it merges and reports the production commit.

2. **`sweep`**: the end-of-turn verification, run in order, with self-scan and corpus last.
   - **Fires on:** "done", "ready", "run the sweep", the Stop hook's findings.
   - **Encodes:**
     - the fast suite, run plain and again under `GITHUB_ACTIONS=true CI=true GITHUB_REPOSITORY=…`;
     - the heavy suite; eslint on the root and the site;
     - `tsc` plus `next build`, written to the scratchpad and never to a path outside the repo;
     - `--list` = 124;
     - the corpus and the determinism check when their triggers apply;
     - the quick self-scan last;
     - how to tell a pre-existing red from your own: re-run on a stash of `main` and compare counts, as done for the 9 site eslint errors on 2026-11-07.
   - **Prevents:** Doctrine 8, the red-merge cost (Usage Doctrine 8).
   - **Ships:** `references/triage.md`. It reuses `.claude/scripts/sweep.sh` and `scripts/run-tests.js`.
   - **Eval:** (a) a planted failing test only under `GITHUB_ACTIONS=true`, which the skill must catch; (b) a clean tree, which must report each step's summary line.

3. **`store-to-migration`**: moves a store's DDL to the migration ledger (ADR-003 stage 3b and every future schema change).
   - **Fires on:** "convert store", "add a column/table", "migration", `CREATE TABLE` in a diff.
   - **Encodes:**
     - match each removed table, column, index and constraint to `website/migrations/schema/*.sql`;
     - `assertSchema` vs `requireSchema` chosen by the store's existing failure contract;
     - the control pair, using `tests/helpers/schema-ledger.js` with `ledger.at(1)` and `ledger.at(0)` plus zero queries;
     - **the integration checklist that batch 2 needed:**
       - grep every caller, TS ones included;
       - every route answers 503 `not_checked`, never a 500 or an empty 200;
       - heavy tests build with `runMigrations`;
       - `tests/lazy-schema-first.test.js` control tables;
       - the `db-migrate-pg` omit list;
       - the Neon-to-local walk;
     - the shared ratchet files (`tests/helpers/ddl-extract.js` `DDL_ALLOW_LIST` and `CONVERTED_STORES`, the count in `tests/schema-home.test.js`, the `STORES` map in `tests/heavy/stores-schema-pg.test.js`) are edited by the orchestrator only, never by parallel builders.
   - **Prevents:** Doctrine 1, 3, 4; the batch-2 misses listed in §1.
   - **Ships:** nothing new (it reuses `scripts/db-migrate.js` and `scripts/db-baseline-generate.js`).
   - **Eval:** (a) a planted store conversion that leaves a caller passing `sql`, which must be found by `tsc`/grep before the hand-back; (b) a clean conversion, where the ratchet passes.

4. **`rule-precision`**: adds a rule or changes a rule's recall or scope.
   - **Fires on:** "false positive", "new rule", "recall gap", a module diff under `src/modules/`.
   - **Encodes:**
     - the control pair: the real line that fires and the idiom that must stay quiet;
     - a positive control before any probe that reports silence;
     - `node scripts/real-world-precision.js` against `reliability-corpus/real-world.json` (ceilings only go down, NodeGoat is a floor), or a dispatch of "Precision corpus — Nightly" with the run cited;
     - `node scripts/determinism-check.js` when a file set changed;
     - an exemption tied to the finding's own evidence (memory `precision-fix-exemptions`).
   - **Prevents:** Doctrine 2, 3, 5.
   - **Ships:** nothing new (it reuses `scripts/real-world-precision.js` and `scripts/ops/precision-verdict.js`).
   - **Eval:** (a) a planted fix that silences the rule by path substring (`includes('.git')`), which must be refused under Doctrine 5; (b) a token-level fix with a passing corpus.

5. **`new-module`**: a module from registration to all four surfaces.
   - **Fires on:** "add a module", "module 125".
   - **Encodes:**
     - `src/core/registry.js`;
     - the control pair;
     - suite membership: `quick` is Craig's (Boss Rule 3);
     - `scripts/generate-module-manifest.js` and `scripts/generate-site-stats.js`;
     - `tests/module-count-sync.test.js`;
     - the CLAUDE.md `## VERSION` line (Forbidden 17);
     - `docs/MODULES.md`;
     - licensed-module handling through `src/core/licensed-modules.js`.
   - **Prevents:** Doctrine 7 (generated over typed); the Sync Rule.
   - **Ships:** `references/checklist.md`.
   - **Eval:** (a) a planted module with a hand-typed count in the website copy, which must fail `module-count-sync`; (b) a clean module, where `--list` reads N+1.

6. **`red-main`**: incident response when main, CI or a deploy is red.
   - **Fires on:** "main is red", "deploy stalled", "production is on an old commit", a failing gate on main.
   - **Encodes:**
     - measure first: `/api/platform-status` `commit`, `failedStep`, `schema`, against `git rev-parse origin/main`;
     - the Gluecron workflow logs tool for the failure classes (`flaky`, `known`, `infra`, `new`);
     - a load-sensitive control re-run on the same head before any code change (GT-F.153);
     - the root cause, never a symptom (Gate Rule 7);
     - `--main-red` on the claim;
     - one red merge is the expensive event (Usage Doctrine 8).
   - **Prevents:** `incident-deploy-2026-10-25`; the eleven-fire AI CI Fixer.
   - **Ships:** nothing new (it reuses `scripts/ops/deploy-stalled-issue.js` and `scripts/ops/readiness-probe.js`).
   - **Eval:** (a) a planted infra-classed failure, where the skill re-runs and does not edit code; (b) a planted real regression, where it bisects to the commit.

7. **`session-close`**: the end-of-session owner docs.
   - **Fires on:** "close the session", "handoff", the Stop hook's docs finding.
   - **Encodes:**
     - re-measure before writing;
     - `docs/handoff/LEDGER.json` entries and their `nextAction`;
     - `docs/ops/blocking-on-craig.json` `asOf`;
     - the build-plan status flip, by the PR title `[GT-x.y]`;
     - Known Issues moved to `docs/HISTORY.md`;
     - `node scripts/ops/session-end-docs.js`, where exit 2 means NOT CHECKED;
     - a status from either owner file is never reported as current without its date.
   - **Prevents:** stale docs (Craig 2026-10-21); ENGINEERING_STANDARD §8.
   - **Ships:** nothing new (it reuses `scripts/ops/session-end-docs.js`, `scripts/ops/blocking-on-craig.js` and `scripts/chatlog.js`).
   - **Eval:** (a) a planted plan flip without a ledger move, which `session-end-docs` must flag; (b) a clean close, which exits 0.

8. **`sync-surfaces`**: a capability change that crosses engine, website, listing and App.
   - **Fires on:** a change to a tier, a capability list, a GitHub API call or a webhook event.
   - **Encodes:**
     - `src/core/github-app-permissions.js` declared in the same commit;
     - `tests/marketplace-sync.test.js`;
     - `scripts/marketplace-preflight.js`;
     - Craig's hand steps go to `docs/marketplace/CRAIG-PRE-SUBMIT-CHECKLIST.md`;
     - dated evidence is never rewritten.
   - **Prevents:** the Sync Rule (2026-07-30, 2026-08-05).
   - **Ships:** nothing new.
   - **Eval:** (a) a planted new Octokit call that is not declared, which must fail; (b) a declared call, which passes.

9. **`adr-author`**: designs a major capability before building it.
   - **Fires on:** "design", "architecture", "plan the …", any change needing Boss Rule 1 execution.
   - **Encodes:**
     - ADR-003's section shape: measured facts, target state, staged execution, what each stage retires, testing, rollback, cost, alternatives rejected, steps needing Craig's hands;
     - the next ADR number;
     - build-plan items added in the same PR;
     - a rule the decision outgrows is rewritten in the same PR ("Rules serve the outcome").
   - **Prevents:** ENGINEERING_STANDARD §9 (no bolt-on patches, plan first).
   - **Ships:** `references/template.md`, derived from ADR-003, not a copy of it.
   - **Eval:** (a) a planted ADR with no measured facts, which must be refused; (b) a complete ADR that passes `tests/build-plan.test.js`.

### Design

10. **`design-system`**: enforces DESIGN.md on any `website/app/**` UI change.
    - **Fires on:** a `.tsx`/`.css` diff, "page", "component", "admin view".
    - **Encodes:**
      - the rules of DESIGN.md as it stands on the day the skill is built (rewritten 2026-11-16 for the matte navy look; the 2026-11-02 four-tier greys, 4px to 6px radius and Geist rules this list used to name are retired), read from the file, never restated here: the colour tokens, glass panel and figure row, the radius scale, the type rules, the imagery rules;
      - the customer and admin IA split: dense ruled admin rows, slide-over drawers, a blast-radius control on every state change;
      - `tests/no-hardcoded-color-literals.test.js`;
      - tokens imported from the code home named in DESIGN.md, never typed.
    - **Prevents:** DESIGN.md defects; Forbidden 19.
    - **Ships:** `scripts/design-lint.js` *only if* the existing tests cannot express a rule; otherwise it adds a test case to them.
    - **Eval:** (a) a planted `#333` and a proportional-font price, which must be flagged; (b) a token-only component, which passes.

11. **`page-2026`**: builds or reworks a page to the Quality Bar.
    - **Fires on:** "new page", "redesign", "landing", "the page looks …".
    - **Encodes:**
      - every state handled (pending, scanning, complete, failed; Forbidden 4);
      - 320-2560px;
      - keyboard access and visible focus;
      - Lighthouse targets: Performance 95+, Accessibility 100, SEO 100;
      - FCP under 1.0s;
      - metadata (title, description, OG, canonical through `siteUrl()`, structured data);
      - every link and button clicked through Website E2E (`.gluecron/workflows/e2e.yml`);
      - screenshots with `scripts/site-v2-screenshots.js` and `scripts/capture-visual-baseline.mjs`;
      - a step that cannot be measured locally (Lighthouse without Chrome) is printed NOT CHECKED.
    - **Prevents:** Quality Bar §4, §9-§11; Forbidden 8, 19.
    - **Ships:** `references/checklist.md`.
    - **Eval:** (a) a planted page with no failed state and an `<img>` with no alt, which must be flagged; (b) a clean page, which passes E2E.

12. **`public-copy`**: drafts customer-facing words.
    - **Fires on:** README, listing, release notes, any website copy.
    - **Encodes:**
      - delegate to the `marketer` agent;
      - a claims register (claim, source, verified how);
      - counts imported from `website/app/data/site-stats.json`;
      - vendor-neutral (`tests/public-copy-vendor-neutral.test.js`);
      - the Forensic honesty note on mutation and chaos;
      - **drafts only**: taglines, positioning and pricing words go to Craig (Boss Rule 8). Factual sync is not brand work.
    - **Prevents:** Boss Rule 8; the PRICING honesty note.
    - **Ships:** nothing new.
    - **Eval:** (a) a planted draft naming a model vendor, which must fail; (b) a sourced factual-sync edit, which passes.

## 4. Rules for the skills themselves

1. **One home:** `.claude/skills/`. No skill text lives in agents, CLAUDE.md or a memory file. Those link to the skill.
2. **Short:** `SKILL.md` stays at 80 lines or fewer, and its `description` at 300 characters or fewer, naming its triggers. Detail goes in `references/`.
3. **No duplicated rules:**
   - A skill links to `CLAUDE.md`, `docs/DOCTRINE.md`, `docs/ENGINEERING_STANDARD.md` or `DESIGN.md` by section.
   - The test rejects any run of 25 or more consecutive words shared with those files.
4. **Paths are real:** every path, script and test a skill names must exist.
5. **Three states:** every skill's report format has a NOT CHECKED line.
6. **Held to a control pair:**
   - Each skill has `evals/positive.md` (a planted defect it must catch) and `evals/negative.md` (a clean task it must let through).
   - Until a recorded run of both exists (`evals/RESULTS.json`: date, model, verdicts), the skill is listed as **not checked** in `.claude/skills/README.md`.
7. **Enforced by `tests/claude-skills.test.js`** (added in GT-F.155). It checks:
   - the frontmatter shape, name equals directory name, and the length caps;
   - every referenced path exists;
   - the duplicated-text scan;
   - both evals present.
   - Its own control pair: a planted skill with a dead path, and one with copied doctrine text, must each fail.
8. **Model:** skills inherit the session's model. A skill that delegates names the agent (`scout`, `builder`, `reviewer`, `marketer`) and never overrides the agent's `model` upward (Usage Doctrine 1, 10).
9. **Changing a rule moves its skill:** a PR that changes a linked CLAUDE.md or DOCTRINE section also touches the skill that links it.
   - `docs/LIVING-DOCS.json` gains the mapping, so `scripts/ops/session-end-docs.js` flags drift.

## 5. Staged execution (each stage is its own PR under the merge contract)

| Item | Stage | Retires |
|---|---|---|
| GT-F.155 | `.claude/skills/` scaffold, `README.md` (the ranked list and each skill's check state), `tests/claude-skills.test.js` with its control pair, and the first three skills: `merge-contract`, `sweep`, `session-close` | the merge and sweep mechanics retyped into every builder and reviewer brief |
| GT-F.156 | `store-to-migration`, `rule-precision`, `new-module` | the hand-written batch briefs for ADR-003 stage 3b (batch 3 onward uses the skill) |
| GT-F.157 | `red-main`, `sync-surfaces`, `adr-author` | ad hoc incident triage; ADRs that start from a blank page |
| GT-F.158 | `design-system`, `page-2026`, `public-copy` | DESIGN.md enforced only by review comments |
| GT-F.159 | Eval runs: each skill's positive and negative case run in a headless session; `evals/RESULTS.json` committed; README check states flip from not checked to checked | "the skill works" taken on trust |
| GT-F.160 | Slim the procedure out of CLAUDE.md (the sweep steps, the merge-contract mechanics) and the four agent files into links to the skills; `docs/LIVING-DOCS.json` maps rule sections to skills | about 100 lines of CLAUDE.md loaded every session; the duplicate procedure text in agent files |

The order follows the ranking. GT-F.160 lands last, so CLAUDE.md never points at a skill that is not there yet.

## 6. Testing and rollback

- **Testing:**
  - `tests/claude-skills.test.js` (fast suite);
  - the eval runs (GT-F.159);
  - the existing tests each skill names stay the judge of the work the skill guides. A skill adds no new gate on the code.
- **Rollback:** delete the skill directory. Nothing in `src/`, `bin/` or `website/` depends on a skill, and the rules stay in their homes.

## 7. Cost

- Build: six PRs of markdown plus one test file and at most one small script (`design-lint.js`, only if needed).
- Runtime: only skill descriptions are always in context, about 12 × 300 characters. That is less than the CLAUDE.md text GT-F.160 removes.
- Evals: one headless session per eval case per stage, run on the cheapest model that can follow the skill (Usage Doctrine 10).

## 8. Alternatives rejected

- **Put every procedure in CLAUDE.md.** It is already the largest always-loaded file. Its procedures are re-derived from prose each time, and it cannot hold scripts or evals. It also mixes rules (stable) with procedures (which change with the tooling).
- **More agents instead of skills.** An agent is a model and tool envelope, not a procedure. A builder still needs the procedure, and agents cannot share one without retyping it into each brief. Agents stay as they are and call skills.
- **Third-party skill packs.** That is a new dependency (Boss Rule 2), written for other repos' rules, and it would duplicate rules that already have one home (Doctrine 4). General-purpose skills already installed in the harness (`code-review`, `frontend-design`, `security-review`) may be called from inside a GateTest skill. They never replace one.
- **Hooks for everything.** The Stop hook stays as the backstop. A hook can block, but it cannot guide the work that comes before the block.

## 9. Steps that need Craig's hands

- None to build or run the skills.
- The `public-copy` skill produces drafts. Approving taglines, positioning and pricing words stays with Craig (Boss Rule 8), as it does today.

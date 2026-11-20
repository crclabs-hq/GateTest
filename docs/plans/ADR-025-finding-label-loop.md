# ADR-025: Finding labels from git hosts, and the rule-standing loop they feed

**Status:** PROPOSED, 2026-11-20. Design only: no route, migration, store, callback change or doctrine edit in the PR that adds this file. Writing it needs no authorization. Executing it needs no Boss Rule item as designed (no new secret, dependency, third party or pricing); the privacy sentence in stage 4 is a Sync Rule edit that ships with the stage that publishes the numbers.
**Plan item:** GT-F.223 (`docs/plans/build-plan.json`).
**Why now:** Craig, 2026-11-20 (relayed by the Merjax lead): "we need gatetest to learn more and faster". Today a rule's precision moves only when a person judges a corpus finding, which is slow and bounded by 20 repos.
**Builds on, and does not redesign:** ADR-021 (rule standing; section 2.1 reserves `TP_CONFIRMED` for a later stage and says a false-positive claim "nominates"), ADR-019 (the PR-level outcome feed), ADR-017 (the AND-gate for any model-proposed change), ADR-012 (estate repos count as one group), DOCTRINE section 16.
**Numbering:** `ls docs/plans/ADR-02*` on `gluecron/main` (`bb7459999`, fetched 2026-11-20) ends at 021 (ADR-022 to 024 are named in memory as security priorities, not files on main); `git log --all -- 'docs/plans/ADR-025*'` and `git ls-tree` over every local and remote branch found no 025. Plan ids: the highest `GT-F.` on `gluecron/main` is 220 (the ids are not in file order, so a tail of the file understates it; measured with `grep -o` and a numeric sort, 2026-11-20); no other branch carries a higher one; this ADR takes 223, which is free across all branches.

## 0. Decision

A git host sends GateTest one signed batch of **per-finding labels** per merged pull request. Each label says: the finding we reported on that PR was (`tp`) acted on by a fix, or (`fp`) silenced by the author, with the **evidence** the host saw in the merged diff. GateTest stores the labels per tenant, caps and weights them so one host or one repo cannot steer a rule, and turns them into exactly three outputs: (1) a field-precision figure per rule, published; (2) standing changes under ADR-021's rules (demote only, never promote, floors kept); (3) a queue of **false-positive classes** for human-reviewed control-pair fixes. A label never edits a rule, a severity or a ledger by itself.

How this differs from ADR-019, which is **not** replaced: ADR-019 carries PR-level outcomes (`merged_clean`, `merged_overridden`, `reverted`) and a rule-level `findingIds` list with no location or evidence. This ADR carries a per-finding label with the evidence class and the exact finding it came from. The two share the door (same signature, replay window and rejects table) and the same AND-gate; they do not share a table, because the shapes differ (section 3.3). Where both exist for a PR, the per-finding label wins and ADR-019's `fixed_after_finding` and `marked_false_positive` for the same finding are not counted twice (section 3.5).

## 1. What is true today (measured 2026-11-20 on `gluecron/main` `bb7459999`)

| Fact | Evidence |
|---|---|
| The Merjax callback does **not** carry a finding id. `blockingInChange.findings[]` has `module, rule, file, line, message, ignoreLine` and is capped at 25 (`BLOCKERS_LISTED_MAX`), the cap stated by `truncated` and `total`. So stage 1 below is real work. | `website/app/lib/gate-verdict.js:916`, `:938-953` (`inChangeBlockersOf`); `website/app/lib/gluecron-callback.js:168-187` |
| The engine has an internal finding id, `${module}:${check.name}`, and the check name embeds file and line. It is not stable across scans, is not sent, and is not stored per scan. | `src/core/finding-registry.js:122` |
| The stable thing is a **rule** identity: the check name with file and line stripped. Nine of the 85 corpus-observed error rules embed message text, so their identity is unstable until ADR-021's stable-id map ships. | `src/core/rule-identity.js:9-20`; ADR-021 section 1 |
| The ignore line has one parser and one table of foreign markers; module markers have one list (`INLINE_MARKERS`, `error-ok` among them). A marker is honoured only in a trusted scan; in an untrusted scan the finding stays and the marker is counted, because "the author is grading their own homework". | `src/core/ignore-file.js` (`parse`, `suggestLine`); `src/core/foreign-markers.js` (`MARKERS`); `src/core/inline-markers.js:9-14` (`INLINE_MARKERS`, `honoured`) |
| The existing flywheel sends per-rule `fired` and `silenced` **counts** only, never code, paths or repo names; `silenced` counts ignore-file and ignore-reply suppressions and excludes baselined findings. It has no notion of a fix and no tenant. | `src/core/scan-telemetry.js:52-72`; `website/app/api/telemetry/scan/route.ts` (anonymous, rate-limited, `sanitizeRecord` rejects path-shaped keys) |
| The Merjax inbound door is `POST /api/events/push`: HMAC `X-Signal-Signature: sha256=<hmac(secret, rawBody)>`, verified before the queue is touched. | `website/app/api/events/push/route.ts:9,91`; `website/app/lib/events-push.js` |
| ADR-019 is PROPOSED and not built: `ls website/app/api/events` shows only `push`; no `scan_outcomes` migration exists. The schema contract and fixture are on main. | `ls website/app/api/events`; `git ls-tree` on `website/migrations`; `docs/contracts/scan-outcome.v1*.json` |
| Last migration on main is `0034_control_jobs.sql`. | `git ls-tree -r --name-only gluecron/main website/migrations` |
| Standing is built (Stage 0 and 1 of ADR-021): `standingFor`, Wilson bound, protected families by module name. Judged evidence today: no rule has a lower bound of 0.95; the best has two judged findings. | ADR-021 sections 1, 11, 12 |
| Not measured: how many merged PRs per week carry a GateTest finding on the estate, so the label volume per rule is unknown. Stage 3 reports it before anything depends on it. | not measured |

Consequence stated plainly: the labels cannot lift any rule to `proven` on their own and this ADR does not try. What they change is **speed and direction of learning**: a false-positive class is visible within days of one noisy rule firing on merged PRs instead of at the next corpus judging round, and a rule that authors fix is shown to be real from code we did not write.

## 2. Target state

### 2.1 A finding id that the host can only echo

Stage 1 changes the callback and mints ids at send time.

- `findingId` is an opaque string `f1_` + 32 lowercase hex: the first 16 bytes of `sha256(eventIdOrScanId | ruleIdentity | file | line | n)`, where `n` disambiguates two findings of one rule on one line. Scoped to the scan: the same defect on the next head gets a different id.
- **The store is authoritative, the hash is not.** At callback build time GateTest writes one row per labelable finding into `scan_finding_ids` (section 3.2); a label is accepted only if its `findingId` is a row there. Nothing is recomputed from the label, so a host cannot invent an id and a leaked id cannot be replayed against another scan or tenant.
- The callback gains `findingId` on each entry of `blockingInChange.findings[]` (additive: the key set for a clean result is unchanged, as `tests/callback-event-id.test.js` pins) and a top-level `findingIdsMinted` count. Scope of stage 1 is the blocking in-change list the author is shown (at most 25, cap stated). Labels for non-blocking findings (warnings) need a second list; that is stage 5, not assumed here.
- `rule` in a label is a **cross-check**, never the join key: it must equal the stored rule identity or the label is rejected (`422 mismatch`). Labels attach to the identity stored at scan time and are re-keyed through ADR-021's stable-id map when read, so the nine unstable ids do not fragment evidence.

### 2.2 The batch

`POST /api/events/labels`, a sibling of `/api/events/push`. Body, signed:

```json
{
  "schemaVersion": 1,
  "host": "gluecron",
  "repository": "owner/name",
  "prNumber": 123,
  "mergeSha": "<40 hex>",
  "emittedAt": "2026-11-20T10:00:00Z",
  "labels": [
    { "findingId": "f1_...", "rule": "secrets:...", "file": "src/a.js", "line": 42,
      "label": "tp", "evidence": "fix-touched-line", "reason": "line-changed" }
  ]
}
```

| Field | Rule |
|---|---|
| `evidence` (the only enum) | `fix-touched-line`; `fix-touched-nearby(N)` with N an integer 1 to 10 (the nearest changed line was N lines away; a weaker `tp`); `gatetestignore` (the PR added an entry to `.gatetestignore` that covers the finding); `inline-marker:<name>` where `<name>` is a member of `INLINE_MARKERS` or a key of the foreign `MARKERS` table (one definition: the validator imports both, so a new marker needs no schema change); `error-ok` is the `inline-marker:error-ok` case and is accepted in the short spelling the lead used. Anything else is `400`. |
| `label` | `tp` only with a `fix-*` evidence; `fp` only with `gatetestignore` or `inline-marker:*`. A mismatched pair is `400` (a marker cannot prove a true positive). |
| `reason` | a token `[a-z0-9-]{1,40}`. **Free text is refused (`400`), not stored and not truncated**: an author's reason can carry names and code, and GateTest keeps no such field (the same rule ADR-019 D-OF2 states). The lead's `reason` is kept as a short machine token. |
| `file`, `line` | cross-checked against the stored finding; a mismatch is `422`. They are stored only in the tenant-scoped label row (section 3.3), never in an aggregate, an export or a published figure. |
| limits | `labels` at most 500, body at most 128 KiB (`413`), `emittedAt` within 300 s past and 60 s future (`401 stale`), idempotent on `(findingId, evidence)`: a repeat is `200 {duplicate:true}` and writes nothing. |

Auth is the same as `/api/events/push`: HMAC over the raw body with the existing Merjax emitter secret, constant time, **signature only** (a bearer proves possession, not body integrity, and these bodies change what the product learns). No new secret. Responses: `202 {accepted, rejected, duplicate}` with a per-label reason list capped at 50, `400`, `401`, `413`, `422` (the batch's repository or sha does not match a scan we sent), `429` with `Retry-After`, `503 {error:"secret not set"}` or `not_checked` when the schema is behind (never a 500; the ADR-003 ledger rule). No response echoes label contents beyond ids.

### 2.3 What a label means, and how much it weighs

Weights are constants in one module, `src/core/label-evidence.js` (the one home; the route, the aggregator and the published page import it; a test greps for a second copy):

| Evidence | Meaning | Counts as | Weight |
|---|---|---|---|
| `fix-touched-line` | the merged diff changed the finding's own line | `tp` (confirmed by fix) | 1.0 |
| `fix-touched-nearby(N)` | a changed line within N lines, the finding's line not changed | `tp`, weak | 0.5 at N <= 3, 0.25 at N 4 to 10 |
| `gatetestignore` | the PR added an ignore entry covering the finding | `fp`, **claimed** | 0.5 |
| `inline-marker:<name>` | the PR added the marker | `fp`, **claimed** | 0.5; **0.25** when the scan that raised the finding was untrusted (the marker was not honoured, so the author was grading their own homework) |

Two honesty points. A fix touching a line is not proof the rule was right (a refactor can touch a flagged line); that is why it is evidence with a weight, counted with the weights above and never as a judged verdict. A silence is a claim (the finding may be real and merely unwanted); ADR-021 already says a claim "nominates; it becomes an `fp` only as a corpus verdict". Both rules are kept: **labels are field evidence, a separate column from judged evidence**.

### 2.4 Where the labels go: three outputs, no silent edit

1. **Field precision per rule** (`label_precision`): over the capped and weighted labels of the trailing 90 days, `tpW / (tpW + fpW)` with its Wilson interval, the number of distinct owners, and `n`. A rule below the volume floor (section 2.5) says `field precision: not checked (n labels from k owners)`, never a number. Computed nightly by `scripts/generate-label-precision.js` into `website/app/data/label-precision.json` (generated, deterministic, no timestamp inside, `--check` for staleness, as `generate-rule-standing.js` does), then imported by the one reader.
2. **Standing changes**, through ADR-021's one function and only in the demote direction:
   - Labels are the "telemetry" of ADR-021 section 2.2 and obey its guards unchanged: at most one step down per nightly PR; at least 10 distinct owners and 50 weighted labels; never up; never below `provisional` (`warning`) for `secrets`, `supply-chain` and `injection`, which are named in `rule-standing.js` and are not redefined here.
   - Labels never **promote**. `proven` still needs judged evidence. `tp` labels do one thing for standing: they are counter-evidence (a rule with confirmed fixes from at least 3 owners is not demoted by `fp` claims alone, as ADR-019 D-OF5 already says).
   - The output is a **PR to the ledger** (a nightly generated change reviewed under the merge contract by an agent that did not write it), not a database write that changes behaviour. Rollback is the existing `GATETEST_ENFORCE_STANDING=0` and the ledger's revert.
3. **The false-positive class queue** (`label_fp_classes`): `fp` labels grouped by `(rule identity, evidence-agnostic location shape)` where shape is the file extension plus the enclosing directory class (`test`, `fixture`, `vendor`, `src`) taken from the one test-path definition, never the path. A class with at least 5 labels from at least 3 owners becomes a row in a generated queue file, `docs/ops/fp-class-queue.json`. Each row is the **input to a control-pair fix** by an agent (the real line that fires, the idiom that must stay quiet, then the corpus, then review: `rule-precision` skill). Nothing consumes the queue automatically; it is a work list, and a fixed class drops out when its control pair merges.

### 2.5 Poisoning guards (a host is an untrusted writer)

The emitter secret is shared across every Merjax repo (ADR-019 D-OF3), so a signed batch proves the host sent it, not that the repo is honest. The guards are structural:

| Attack or accident | Guard |
|---|---|
| A repo floods `fp` labels to silence a rule for everyone | cap per rule per repo: at most **K = 5** labels count per rolling 30 days toward any aggregate; the rest are stored and shown to the owner but weigh 0 |
| One owner with many repos does the same | per-owner weight: one owner contributes at most **10%** of a rule's weighted total, and estate repos count as one owner group (ADR-012); a demotion needs labels from at least 10 distinct owners |
| Blanket silencing (`path/**` ignore, or a marker pasted on every line) | an ignore entry that covers many findings counts as **one** label per rule per entry; a repo whose `fp` share of its last 30 labels exceeds 90% has weight 0 (the same guard ADR-019 D-OF5 names) |
| A label for a scan the repo does not own, or an invented id | the join: `findingId` must be a stored row for the batch's `repository` and `host`, and `mergeSha`'s PR must be the stored PR; otherwise `422`, recorded in the rejects table (counts and reason, 30 days), never a label |
| A repo labels only the findings it likes | the denominator is **all findings we minted for that PR**, not only the labelled ones: a finding with no label on a merged PR is `unlabelled`, a third state, not a `tp`. Precision uses only `tp` and `fp`; the unlabelled share is published beside it (section 2.6) so coverage is visible |
| A label on a protected family used to bury it | floors above; additionally a `fp` label on `secrets`, `supply-chain` or `injection` never moves that rule's standing at all in stage 3: it goes to the class queue for a human, whatever its count |
| A host replays an old batch | the 300 s window plus `(findingId, evidence)` idempotency |
| Hosts disagree (GitHub and Merjax both label one finding) | one label per `(findingId, evidence class)`; a finding with both `tp` and `fp` labels counts as `tp` (a fix beats a silence) and is flagged in the owner's view |

### 2.5a Owner trust: both sides are hostile

Owner identity is **not Sybil-resistant** here: Merjax accounts are cheap, so "10 distinct owners" can be one person with ten throwaway accounts, and a label's `tp` or `fp` can be forged by anyone who can merge a PR into a repo they control. Distinct-owner counts alone are therefore never sufficient. Every label, `tp` and `fp` alike, carries an **owner-trust weight** (computed at read time, the owner's trust class recorded in the batch's join, not in the label):

| Trust class | Condition (host-reported, verified where we can) | Multiplier |
|---|---|---|
| `estate` | repo is in the first-party estate registry (ADR-012) | 1.0 (counted as one owner group) |
| `paid` | owner has an active GateTest paid plan or Continuous subscription (our own billing record, not the host's claim) | 1.0 |
| `verified-domain` | owner proved control of a domain (a verified e-mail domain on the platform) | 0.75 |
| `aged` | account older than 90 days with at least 20 merged PRs before the label | 0.25 |
| `unknown` | none of the above | **0**: stored and shown to the owner, never counted toward any aggregate |

A label counts toward a **demotion nomination** or toward **counter-evidence against one** only through owners of class `estate`, `paid` or `verified-domain`; the "at least 10 distinct owners" and "confirmed fixes from at least 3 owners" thresholds count **trusted owners only** (multiplier of at least 0.75), and `aged` owners may add weight to the figure but never satisfy an owner threshold. The account-age and merged-PR facts are host-reported and unverified by us; that is why they earn only 0.25 and cannot satisfy a threshold. The trust class table lives in `label-evidence.js` beside the weights (one home); how Merjax reports an owner's age and domain verification is an open question for its side (section 9).

Both directions get the same treatment because both are attackable: a forged `fp` flood tries to demote a rule; a forged `tp` (a touch on the flagged line costs nothing) tries to block a demotion through the counter-evidence rule. Therefore `tp` weights pass through the same owner-trust multiplier, the same K = 5 per repo per rule per 30 days, the same 10% per-owner share and the same 90% blanket guard (applied to a repo whose `tp` share exceeds 90% of its last 30 labels, a pattern a real rule does not produce), and `tp` counter-evidence needs 3 **trusted** owners, none of them the owner(s) whose `fp` claims it offsets.

### 2.6 Published per-rule precision

The `/precision` page gains two columns beside ADR-021's standing and bound: **field precision** (value, Wilson interval, `n`, owners) and **coverage** (labelled share of minted findings). A rule under the volume floor prints `not checked`. Data comes from the generated JSON only (Doctrine 7); no number is typed. Only rule ids and integers are published: no file, line, repo, owner, host or evidence string.

### 2.7 Host parity

Merjax first: the sender is Merjax's merge handler, which has the merged diff and the scanned head (its responsibilities are listed in section 5). The GitHub twin is the same endpoint and schema with `host: "github"`, derived from the App's `pull_request` closed-and-merged webhook plus a compare of the scanned head to the merge commit; it needs an App-side change (and its Sync Rule declaration in `github-app-permissions.js` if a new API call is made), so it is **TODO(host-parity)** and is not built or promised here. Labels do not depend on which host sent them, so the bridge interface (`HostBridge`) gains one optional method, `labelFindings()`, in stage 5, not before.

## 3. Storage

One migration per table through the runner and the `store-to-migration` conventions (`CREATE TABLE IF NOT EXISTS`, forward only, no request-time DDL, `assertSchema` in the store). Numbers are the next free at build time (0035 and 0036 on main today).

### 3.1 Tenant

The tenant is `scan_queue.repository` of the scan the finding came from, plus `host`. Every query takes the tenant; the aggregate views are the only cross-tenant read (ZERO-TRUST invariant, tenant scoping). "An owner's own repos only" is enforced by that join: a label can only name a finding that was minted for the batch's own repository.

### 3.2 `scan_finding_ids` (written by stage 1)

`(finding_id TEXT PRIMARY KEY, scan_id, event_id, tenant TEXT NOT NULL, host TEXT NOT NULL, repository TEXT NOT NULL, sha TEXT NOT NULL, pr_number INT, rule TEXT NOT NULL, module TEXT NOT NULL, file TEXT NOT NULL, line INT, severity TEXT NOT NULL, trusted BOOLEAN NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`, index `(tenant, repository, pr_number)`. Retention 120 days (a PR open longer than that is out of scope and says so). `trusted` records whether the scan honoured markers, which sets the 0.25 weight above.

### 3.3 `finding_labels`

`(id BIGSERIAL PRIMARY KEY, finding_id TEXT NOT NULL REFERENCES scan_finding_ids, tenant TEXT NOT NULL, host TEXT NOT NULL, merge_sha TEXT NOT NULL, label TEXT NOT NULL, evidence TEXT NOT NULL, nearby INT, reason TEXT, weight REAL NOT NULL, received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), emitted_at TIMESTAMPTZ NOT NULL, check_state TEXT NOT NULL DEFAULT 'checked')`, `UNIQUE (finding_id, evidence)`, indexes on `(tenant, received_at)` and `(rule via join, received_at)`. Weight is computed once at write by `label-evidence.js` and stored so a later constant change never rewrites history: a changed weight is a new generator run, not a silent edit (same posture as ADR-019 D-OF8's `unknown_fields`). `finding_label_rejects(id, received_at, reason, tenant)`, 30 days.

Why a new table and not ADR-019's `scan_outcomes` or `finding_dismissals`: `scan_outcomes` is one row per PR outcome with `finding_ids TEXT[]` and no per-finding evidence or weight; `finding_dismissals` has an anonymous writer, `ip` and free text, no tenant and no idempotency key. Joining a per-finding evidence row to a PR-level array would need a second lookup on every read and would mix signed and anonymous sources.

### 3.4 Retention and deletion

Raw label rows 400 days; then reduced to per `(rule, owner-hash, month, label, evidence)` counts kept indefinitely (the owner becomes a salted hash, as `dissent-store.js` does for reviewers). A tenant's rows are deleted on its request and with its account. The 90-day field-precision window reads raw rows only.

### 3.5 Overlap with ADR-019

If both stages ship: for one finding, the per-finding label supersedes the rule-level `FP_CLAIMED` and `TP_CONFIRMED` that ADR-019 would derive from `findingIds`, and the aggregator counts the finding once (join on `(tenant, pr, rule)`). ADR-019's `merged_overridden`, `merged_clean` and `reverted` outcomes are untouched and remain its own. If ADR-019 is never built, this ADR stands alone.

## 4. Staged execution (each stage its own PR, its own control pair, none starts before the last is merged and measured)

### Stage 1: finding ids in the callback, and the contract (no Craig item)

- `src/core/finding-label-id.js` mints ids; `scan_finding_ids` migration and store; `gluecron-callback.js` adds `findingId` to `blockingInChange.findings[]` and `findingIdsMinted`. The schema `docs/contracts/finding-labels.v1.schema.json` and fixture `finding-labels.v1.json` land here (docs change first), with a contract test, so Merjax builds its sender against the same two files as ADR-019.
- **Retires:** the callback that names a finding the host cannot refer to (the "which of these 25" problem).
- **Tests and control pair:** a scan with two findings of one rule on one line gets two distinct ids; the same finding on a second scan gets a different id; a clean result's payload key set is unchanged (`tests/callback-event-id.test.js` still passes); a finding listed after the cap gets no id and `truncated` says so.
- **Done when:** a real PR scan on a sandbox repo writes the id rows and the payload names them.

### Stage 2: intake and storage

- Migration `finding_labels`, `finding_label_rejects`; `website/app/lib/finding-labels-store.js`; the pure handler beside `events-push.js` reusing its `verifySignalSignature`; the route `/api/events/labels`; a `doctor` check that the emitter secret is set.
- **Retires:** nothing yet; it adds the door.
- **Tests and control pair:** the fixture's valid batches accepted and invalid ones refused (a `tp` with `gatetestignore`, free-text `reason`, an unknown marker name, an id from another repo = `422`); replay outside the window; duplicate `(findingId, evidence)` writes nothing; schema behind answers `503 not_checked`, never 500. Control: one valid batch writes exactly one row per label and a repeat writes none.
- **Done when:** a sandbox PR merged on Merjax produces rows for its labelled findings and the per-finding unlabelled count.

### Stage 3: the aggregator, the demotion nominations, the fp class queue (read-only first)

- `src/core/label-evidence.js` (weights and caps, one home), `scripts/generate-label-precision.js` -> `website/app/data/label-precision.json`, `scripts/generate-fp-class-queue.js` -> `docs/ops/fp-class-queue.json`; the nightly step in `.gluecron/workflows/precision.yml`. **No standing change** in this stage: the output is a report, `shadow`, as ADR-021's Stage 0 was. The first thing it reports is the measured label volume per rule (the unmeasured fact in section 1), so the volume floors are set from data and not from this document.
- **Tests and control pair:** one repo flooding 1000 `fp` labels on one rule leaves that rule's weighted total at 5 (K cap); five repos of one owner count as one owner; ten owners at the floor nominate a demotion and nine do not; a `secrets` rule with 100 `fp` claims is not nominated and appears in the class queue; a `tp` with `fix-touched-line` plus an `fp` on one finding counts once, as `tp`.
- **Done when:** the generated files are deterministic (a test regenerates and compares) and a week of real labels has been read.

### Stage 4: standing effect and publication (Craig is told; section 6)

- The nightly job proposes the ledger change as a PR (demote only, one step, the floors above) under the merge contract; `rule-standing.js` reads `label-precision.json` as ADR-021's telemetry input and does not gain a second definition of the bars. `/precision` shows field precision and coverage; the privacy page and the listing say what is received and that only rule ids and counts are published (Sync Rule, same commit).
- **Retires:** the unfed telemetry-demotion cadence ADR-021 left unbuilt, and `data/rule-demotions.json` as a concept (already retired by ADR-021 stage 1; verified at build).
- **Protected families stay human-queue-only in this stage too.** `fp` labels on `secrets`, `supply-chain` and `injection` rules never nominate or cause a standing change in stage 4, whatever their count or owner trust: they go to the class queue for a human, exactly as in stage 3. The nightly job skips those rules by the module-name list in `rule-standing.js`, and a test plants 100 trusted-owner `fp` labels on a `secrets` rule and asserts no proposed ledger change.
- **Tests and control pair:** a nominated rule steps down exactly one standing and a `proven` rule with `tp` counter-evidence from 3 trusted owners does not, while ten `unknown`-class accounts (a Sybil) satisfy neither the demotion owner threshold nor the counter-evidence threshold; no code path sets a standing up from a label; the page shows `not checked` for a rule under the floor.

### Stage 5: the GitHub twin and warnings (host parity)

- `TODO(host-parity)`: the same endpoint from the GitHub App's merged-PR event, declared in `src/core/github-app-permissions.js` if it needs a new API call (then the listing and install page move in the same commit); a second list of non-blocking in-change findings so warnings are labelable too. Each is its own PR and is not started by this ADR's approval.

## 5. Merjax's responsibilities (the sender)

1. Keep GateTest's `findingId` list for each scanned head and, at merge, diff the merged PR against the **scanned head**, not the base: only findings the author could see and act on are labelled.
2. For each listed finding: `fix-touched-line` if the finding's line is in a changed hunk and the finding is gone from the final head's scan; `fix-touched-nearby(N)` for the nearest changed line within 10; `gatetestignore` or `inline-marker:<name>` if the diff added the covering entry or marker; no label otherwise. Never infer a `tp` from a deleted file alone (a deleted file removes the finding without proving it right): send nothing.
3. One signed batch per merged PR, re-signed with a fresh `emittedAt` on retry; retry on 429 and 5xx with backoff; never retry a 400 or 422 unchanged; treat a `422` as a bug on its side and alert.
4. Never send free text, code, paths beyond the finding's own `file`, names or emails.
5. Build its sender's contract test from `finding-labels.v1.json`.

## 6. What needs Craig, and rules rewritten

Nothing in stages 1 to 3: no money, secret, dependency, DNS, deploy or pricing. **Stage 4 changes what a rule is allowed to block through data we receive from third parties** and publishes a new precision figure, which is public-facing communication (Boss Rule 9); under the 2026-11-18 rewrite the lead decides, and Craig is told in the PR. The privacy sentence is Sync Rule copy and the exact words are his.

**Rewritten in the stage 4 PR (docs change first):** `docs/DOCTRINE.md` section 16 and `CLAUDE.md` Doctrine 16 gain one sentence: "field labels from git hosts are evidence, weighted, capped per repo and per owner, and demote only"; `docs/ARCHITECTURE.md` names `label-evidence.js` as the one home of the weights. `docs/handoff/LEDGER.json` gains the stage 1 item. No rule is rewritten by this proposal.

## 7. Cost (estimate)

No model calls, no new service, no new dependency. Storage: at the ADR-020 measured rate of about 40 heads per hour and at most 25 ids each, `scan_finding_ids` is at most 1,000 rows an hour at the extreme (about 24,000 a day, pruned at 120 days: roughly 3 million rows at the ceiling; the real figure is a fraction, since most scans find nothing in the change); `finding_labels` is a small fraction of that. One indexed insert per finding on the scan path (Stage 1 measures wall-clock before and after, Doctrine 14). Engineering: five PRs of the order of a few hundred lines each plus tests; the Merjax sender is theirs (a handler of about the size of their existing gate callback). The real cost is calendar time: field precision needs a few weeks of merged PRs before a rule has enough owners.

## 8. Alternatives rejected

- **Derive labels in GateTest by rescanning the merge commit.** Needs no host cooperation, but costs a scan per merged PR on a one-lane, 2 vCPU box whose queue already runs hours behind (ADR-020), and it cannot see what the PR changed without the host's diff. Kept as stage 3's optional **cross-check** for the labels the host sends when a scan row for `mergeSha` already exists (default-branch pushes already queue one; unverified that every merge does): a label whose finding is still reported on the merge sha is marked `contradicted` and weighs 0.
- **Count a silence as a false positive.** A claim is not a verdict; a rule would be demoted by whoever silences loudest (ADR-021 rejected the same thing for telemetry).
- **Let labels promote.** Promotion needs judged evidence from code we did not write (Doctrine 2); a fix on one's own repo is not that.
- **Reuse `finding_dismissals` or ADR-019's `scan_outcomes`.** Section 3.3.
- **Bearer auth.** No body integrity.
- **Send only counts, as the telemetry flywheel does.** Counts cannot name which finding was fixed, so no `tp` and no class queue: the whole point.
- **Trust the host's `rule` and `file` instead of joining on a stored id.** A compromised or buggy sender could label findings of rules we never reported to that repo.
- **Free-text `reason`.** PII risk and no use: the evidence enum already carries what the loop reads.
- **Auto-apply the class queue as rule edits.** A rule change is unvalidated until the corpus says otherwise (Doctrine 2); the queue feeds humans and the control-pair method.

## 9. Not checked

- Label volume per rule: no data exists; stage 3 measures it and sets the floors.
- Whether Merjax can diff the scanned head against the merged head and keep ids through force-pushes (ADR-019 D-OF10 item 1 assumes the same; unverified on their side).
- Whether a default-branch push scan exists for every merge (the cross-check depends on it).
- How Merjax can report owner account age, merged-PR count and domain verification, and whether we can verify any of it ourselves; until then only `estate` and `paid` (our own records) are fully trusted.
- Whether `blockingInChange` ids survive Merjax's own storage of the callback.
- ADR-019's S1 status when stage 2 starts (the overlap rule in 3.5 depends on it).
- How many of the nine unstable rule ids will still be unmapped when stage 3 starts (ADR-021's stable-id map).

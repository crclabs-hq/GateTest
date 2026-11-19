# ADR-019: Scan-outcome feed from Merjax

**Status:** PROPOSED, 2026-11-17. Design only: no route, no migration, no store code in the PR that adds this file. Executing it needs no Boss Rule item (no new secret, dependency, third party or pricing); the privacy sentence in §10 is a Sync Rule edit that ships with stage S1.
**Builds on:** `docs/plans/LEARNING_ENGINE.md` Stage 1 (outcome labels; §4 point 2 records that none exist), ADR-017 (the AND-gate), ADR-007 (platforms separate), ADR-016 (assurance modes).
**Contract:** `docs/contracts/scan-outcome.v1.schema.json` is the one schema; `docs/contracts/scan-outcome.v1.json` is the shared fixture (five valid, three invalid); `tests/scan-outcome-contract.test.js` validates it. Merjax builds its sender's contract test from the same two files.

## 1. What is true today

| Fact | Evidence |
|---|---|
| No outcome labels exist. A fix PR's merge, close or revert is recorded nowhere. | `LEARNING_ENGINE.md` §4 point 2 |
| The inbound Merjax door is `POST /api/events/push`: HMAC `X-Signal-Signature: sha256=<hmac(GLUECRON_EMITTER_SECRET, rawBody)>` or `Authorization: Bearer` with the same secret. | `website/app/lib/events-push.js:16-18`, `verifySignalSignature` `:74`, `verifyBearer` `:87` |
| Merjax already keeps GateTest's `eventId` (legacy bodies' own `eventId` is the idempotency key). | `events-push.js:111-118`, `scan_queue.event_id TEXT UNIQUE` |
| `finding_dismissals` has `scan_id`, `rule`, `file`, `line`, `reason`, `comment`, `ip`, `owner_hash`; the only writer is the anonymous `/api/finding/dismiss`; `dissent-store.js` defines five dissent kinds that nothing calls. | `0001_baseline.sql:272`, `:729`; `website/app/api/finding/dismiss/route.ts`; `website/app/lib/dissent-store.js:37-43` |
| `scan_findings` is a per-scan aggregate (`modules JSONB`), with no per-finding rows and no join key to `scan_queue`. | `0001_baseline.sql:551` |
| A rule only reaches the gate through control pair then real-world corpus then independent review; ADR-017 makes that the AND-gate for any model-proposed candidate. | ADR-017 §0 |
| Last migration file is `0033_self_scan_runs.sql`. | `website/migrations/` |

## 2. Decisions

### D-OF1 Endpoint and auth

`POST /api/events/outcome`, a sibling of `/api/events/push`.

- **Signature only.** `X-Signal-Signature: sha256=<hmac(GLUECRON_EMITTER_SECRET, rawBody)>`, verified by the existing `verifySignalSignature` (constant time). **Bearer is not accepted**: it proves possession but not body integrity, and these events change what the product learns.
- **No new secret.** Reusing `GLUECRON_EMITTER_SECRET` adds no key to rotate. The cross-use risk (a captured push signature replayed here) is closed because the signature covers the body and a push body fails this schema (no `schemaVersion`, no `outcome`); it also fails the timestamp window below. A separate secret is justified only if the push secret is ever split per tenant (see D-OF3); then the outcome route takes the same per-tenant key.
- **Replay window.** The signed body carries `emittedAt` (UTC, `...Z`). Reject when `|now - emittedAt| > 300 s` (401 `stale`), and when `emittedAt` is more than 60 s in the future. A retry after the window is re-signed with a fresh `emittedAt` and the same idempotency key.
- **Idempotency key `(eventId, outcome, sha)`**, a unique index. A repeat returns `200 {duplicate:true}` and writes nothing. A different `sha` for the same `eventId` and `outcome` is a new row (a later head), not a duplicate.
- **Responses:** `202 {accepted:true}`, `200 {duplicate:true}`, `400 {error:"malformed"}`, `401 {error:"invalid signature"|"stale"}`, `413` over 64 KiB, `422 {error:"unmatched"}` (D-OF3), `429` with `Retry-After`, `503 {error:"secret not set"}`. No response echoes event contents.

### D-OF2 Schema (version 1)

Exact fields, types and enums are in `scan-outcome.v1.schema.json`; summary:

| Field | Type | Rule |
|---|---|---|
| `schemaVersion` | integer | const `1`; required |
| `eventId` | string | GateTest's id, `[A-Za-z0-9._:-]{1,128}`; required |
| `outcome` | enum | `merged_clean` `merged_overridden` `reverted` `fixed_after_finding` `marked_false_positive`; required |
| `repository` | string | `owner/name`; required |
| `host` | enum | `gluecron` `github`; optional, default `gluecron` |
| `sha` | string | PR head SHA the scan judged, 40 lowercase hex; required |
| `pullRequestNumber` | integer | `>= 1`; optional |
| `emittedAt` | string | UTC date-time; required |
| `findingIds` | string[] | 0 to 200 ids (`module:rule`, the identity from `src/core/rule-identity.js`); required and non-empty for fixed and false-positive; **forbidden for `merged_overridden`** |
| `reasonCode` | enum | required for overridden and false-positive. `merged_overridden`: `false_positive` `accepted_risk` `gate_unavailable` `urgent_fix` `other`. `marked_false_positive`: `false_positive` `not_applicable` `other`. **Enum only: the admin's free-text reason is never sent, so no PII can arrive.** |
| `expiresAt` | string | UTC date-time; optional, `merged_overridden` only: when the override lapses |
| `revertSha` | string | required for `reverted` |
| `fixedBySha` | string | the new head that cleared the findings; required for `fixed_after_finding` |

No code, paths, finding text, names or emails exist in the contract. Merjax's per-commit override (#8760) is a `gate_overrides` row (`repositoryId`, `commitSha`, `gateName`, `reason` admin free text, `createdBy`, `createdAt`, `expiresAt`, `revokedAt`/`revokedBy`; read 2026-11-17 from Merjax `src/db/schema.ts:454`). It covers the whole gate on that sha and carries no finding ids, so `merged_overridden` has none: GateTest takes the blocking findings from its own `scan_queue.result_json` by `eventId` and sha. Merjax maps the admin's free text to `reasonCode` on its side; the text, `createdBy` and `repositoryId` are never sent. A revoked override (`revokedAt` set) is recorded as nothing: no event, no label. Versioning: additive optional fields stay v1; a breaking change is `schemaVersion: 2` on the same route, and v1 is served for at least 12 months after v2 ships.

### D-OF3 Tenant scoping

The tenant is `scan_queue.repository` of the row whose `event_id` matches. The intake joins `eventId` to `scan_queue` and requires `repository` and `host` to equal that row's, and `sha` to equal the row's `sha` (for `reverted` and `merged_*`) or the row's `sha` as the *scanned* head (for `fixed_after_finding`, whose new head is `fixedBySha`). Any mismatch or unknown `eventId` is `422 unmatched`, stored in `scan_outcome_rejects` (counts and reason only, 30 days) so the sender can see it; it never becomes a label. A repo therefore cannot label another repo's scan. Because the emitter secret is shared across all Merjax repos, a compromised sender could still label any matching scan: this is why influence is capped per tenant (D-OF5) and why the table records the signing key id (`key_id`, `'emitter-v1'` today) for per-tenant keys later.

### D-OF4 Mapping to Learning Engine labels

| Outcome | Label | Meaning for a rule in `findingIds` |
|---|---|---|
| `fixed_after_finding` | `TP_CONFIRMED` | the finding was real and the customer fixed it |
| `marked_false_positive` | `FP_CLAIMED` | a human says it is noise (a claim, not a fact) |
| `merged_overridden` | `false_positive` gives `FP_SOFT` (a gate-level override, weaker than a per-finding dismissal); `accepted_risk` and `urgent_fix` give `RISK_ACCEPTED`; `gate_unavailable` and `other` give no label | `gate_unavailable` is an availability signal only (counted, never a rule label); the blocking findings it applies to come from `result_json`, so labels attach only to rules that were blocking on that sha |
| `merged_clean` | `CLEAN_MERGE` | negative evidence: a scan with no blocking finding and a merge. Denominator only |
| `reverted` | `MISS_IF_GREEN` | if the GateTest result for `eventId` was green (read from `scan_queue.result_json`, never from the sender), a recall miss; if red, `REVERTED_RED` (informational) |

GateTest reads its own result for the green/red decision; the sender never asserts it. A `reverted` event never creates a label for any single rule (it has no rule); it is a PR-level miss and feeds the S3 report only. These labels extend, and replace the unused kinds of, `dissent-store.js`.

### D-OF5 Labels feed calibration only through the AND-gate

Labels are **evidence, never a verdict.** No label changes `data/rule-demotions.json`, a severity or a rule by itself.

- **Per-tenant cap.** For one rule, one tenant counts for at most `K = 5` labels per rolling 30 days toward any aggregate, and at most 10% of the rule's weighted total. A flood of `marked_false_positive` from one tenant moves the rule's score by at most five.
- **Breadth.** A rule is a *demotion candidate* only when it has at least 20 weighted `FP_CLAIMED`/`FP_SOFT` labels from at least 5 distinct tenants, and its FP share of all labelled scans exceeds the existing demotion threshold (`rule-demotion.js`, 20%). Estate repos count as one tenant group (ADR-012).
- **The AND-gate.** A candidate becomes a change only by the path every rule takes (ADR-017 §0): a control pair (the real line that fires, the idiom beside it that stays quiet), then `scripts/real-world-precision.js` with every repo at or under its ceiling and NodeGoat at or over its floor, then independent review. Labels may nominate; they cannot approve. `TP_CONFIRMED` labels are the counter-evidence: a rule with confirmed true positives from at least 3 tenants cannot be nominated for demotion by false-positive labels alone.
- **Anti-poisoning.** Labels from an unmatched or rejected event never count. Label weight is zero for a tenant whose `marked_false_positive` rate over its last 30 labels exceeds 90% (blanket dismissal is not signal).

### D-OF6 Storage: a new table, not `finding_dismissals`

`finding_dismissals` holds `ip`, free-text `comment`, a nullable `scan_id`, and an anonymous writer; it has no idempotency key and no tenant column. Extending it would mix an untrusted anonymous source with a signed tenant-bound one and drag PII columns into the label store. A new migration (next free number, `0034_scan_outcomes.sql` when written, through the runner and the `store-to-migration` conventions: `CREATE TABLE IF NOT EXISTS`, `ALTER ... ADD COLUMN IF NOT EXISTS`, `assertSchema` in the store, no request-time DDL):

- `scan_outcomes(id BIGSERIAL PK, event_id TEXT NOT NULL, outcome TEXT NOT NULL, sha TEXT NOT NULL, schema_version INT NOT NULL, tenant TEXT NOT NULL, host TEXT NOT NULL, pull_request_number INT, finding_ids TEXT[] NOT NULL DEFAULT '{}', reason_code TEXT, revert_sha TEXT, fixed_by_sha TEXT, label TEXT NOT NULL, gate_status TEXT, key_id TEXT NOT NULL, emitted_at TIMESTAMPTZ NOT NULL, received_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), unknown_fields JSONB, check_state TEXT NOT NULL DEFAULT 'checked')` with `UNIQUE (event_id, outcome, sha)`, an index on `(tenant, received_at)` and one on GIN `finding_ids`.
- `scan_outcome_rejects(id, received_at, reason, tenant)`.
- Every query takes the tenant; the aggregate views are the only cross-tenant read (ZERO-TRUST invariant, tenant scoping).

### D-OF7 Retention

Raw `scan_outcomes` rows are kept 400 days, then reduced to per-`(rule, tenant-hash, month, label)` counts that are kept indefinitely (the tenant becomes a salted hash, as `dissent-store.js` does for reviewers). `scan_outcome_rejects` is kept 30 days. A tenant's rows are deleted on its request, and with its account.

### D-OF8 Unknown fields and values are not checked, never dropped

- Unknown top-level fields in a v1 body are accepted, stored verbatim in `unknown_fields`, and the row is `check_state = 'not_checked'` with the field names surfaced in the S1 admin summary.
- An unknown `outcome` value, an unknown `reasonCode`, or a `schemaVersion` greater than 1 is stored the same way (`outcome` as received, `label = 'UNKNOWN'`, `check_state = 'not_checked'`) and answered `202`, so the sender is not made to retry; it never feeds a label. The sender's own contract test rejects them before sending (the fixture's `unknown_outcome_enum` case), so these are a drift alarm, not a normal path.
- A body failing required-field or format rules is `400` and counted in `scan_outcome_rejects`.

### D-OF9 Staged execution

Each stage is its own PR with its own control pair; none starts before the previous one is merged and measured.

- **S1 intake and storage.** The migration, the store (`website/app/lib/scan-outcome-store.js`), the pure handler beside `events-push.js`, the route, the privacy sentence in `website/app/legal/privacy/privacy-content.ts`, a `doctor` check for the secret. Tests: the contract fixture through the real handler (five accepted, three refused), replay outside the window, duplicate on `(eventId, outcome, sha)`, cross-tenant `eventId` refused as `unmatched`, unknown field recorded as `not_checked`. **Done when** each outcome in a sandbox repo writes exactly one row and a repeat writes none.
- **S2 calibrator use.** Read the labels into the rule-noise maths with the D-OF5 cap, breadth and anti-poisoning rules; output is a *candidate list* artifact, never an edit to `data/rule-demotions.json`. Control pair: one tenant flooding 1000 `marked_false_positive` events leaves the candidate list unchanged; five tenants at the threshold nominate it. A nominated rule still goes through the corpus before any change.
- **S3 the miss report.** `reverted` events joined to the scan's green result: a published count and a per-module list of "green then reverted" PRs, "not checked" where `result_json` is missing. This is a recall signal that feeds the mined-corpus work in `LEARNING_ENGINE.md` Stage 2, not a rule change.

### D-OF10 Merjax's responsibilities

1. Persist GateTest's `eventId` and the scanned head SHA on every PR it sends to GateTest, and keep them through force-pushes (an old head's `eventId` keeps its own outcome).
2. Send one signed event per outcome per `(eventId, sha)`, re-signing on retry with a fresh `emittedAt`; retry on 429 and 5xx with backoff; never retry a 400 or 422 unchanged.
3. Map its override reason and dismissal reason to `reasonCode` itself; never send free text, code, paths, names or emails.
4. Build its sender's contract test from `scan-outcome.v1.json` (every valid example must pass the schema, every invalid one must be refused before send).
5. Detect reverts (the revert commit's reference to the merged head), and send `fixed_after_finding` only when a new head's scan no longer reports the listed ids.
6. Treat a `422 unmatched` as a bug on its side and alert on it; do not drop it.

## 3. What each stage retires

S1 retires the "no outcome labels" Known Issue and the dead `dissent-store.js` kinds; S2 retires the hand-set demotion ceiling as the only noise signal; S3 gives the first measured recall-miss number.

## 4. Alternatives rejected

- **Extend `finding_dismissals`:** anonymous writer, `ip` and free text; no tenant or idempotency (§D-OF6).
- **Bearer auth on the new route:** no body integrity.
- **A new secret:** one more key for no isolation gain until per-tenant keys exist.
- **Let Merjax assert green/red:** GateTest already holds the result; a sender claim would be an input an attacker controls.
- **Auto-demote on label counts:** a poisoning channel; labels nominate, the corpus decides.

## 5. Not checked in this ADR

The mesh range `10.77.0.0/24` handling is not relevant (inbound only). The override payload was read on 2026-11-17 from Merjax `src/db/schema.ts:454` (D-OF2). Whether Merjax already persists the scanned head per PR was not read; D-OF10 states it as a requirement, not a fact. The thresholds `K = 5`, 20 labels, 5 tenants, 90% are first proposals to be tuned at S2 against real volumes.

## 6. Follow-up edits (not in this PR)

`docs/plans/build-plan.json` items for S1 to S3, `LEARNING_ENGINE.md` Stage 1 cross-reference, the privacy sentence, `docs/ROADMAP.md` Known Issue closure after S1.

# ADR-006: SOC 2 evidence and readiness, a separate product that never certifies

**Status:** PROPOSED, 2026-10-31. Design only: this PR changes no code, enables no framework column, calls no host API and contacts no auditor.
**Owner's directive (Craig, 2026-10-31, verbatim):** "when do we start building the pen tester and soc2 compliance tools they will also be separate products i think the pen tester is incredilbly important considering security risk is becoming a big problem".
**Builds on:** D-9 (`docs/plans/build-plan.json`, 2026-10-01: "No SOC 2 mapping and no pen testing in any tier; both are separate future products"), GT-F.59 (DPA, sub-processor list, compliance roadmap; status blocked on D-N), GT-D.14 (evidence packs, in progress), ADR-004 (estate mutual scanning, branch protection step), `docs/handoff/LEDGER.json` `mergeContract`.
**Sibling:** ADR-005 (pen-test edition). They share the signed-report envelope and nothing else.

**Decision:**
1. A separate product: **continuous evidence collection and control monitoring**, mapped to the AICPA Trust Services Criteria (the CC series first), producing an auditor-ready evidence export and a readiness view.
2. GateTest **cannot** certify SOC 2. Only a licensed CPA firm issues a SOC 2 report. Every surface says "evidence" and "readiness", never "compliant", "certified" or "SOC 2 ready" as a pass/fail verdict.
3. The three-state rule applies to every control: **evidenced**, **exception** (evidence says the control is not operating), **not evidenced** (we could not collect it, or only a human document can show it). Silence is never green.
4. We dogfood first: GateTest's own repos and merge contract are the first evidence set, including the controls it currently fails.
5. Nothing here lifts D-9 for any current tier. The SOC 2 mapping stays out of the current packs; the product gets its own pack kind and command.

---

## 1. What is true today (measured 2026-10-31 on `origin/main` 359c3b7b)

### 1.1 The compliance evidence engine

| Fact | Evidence |
|---|---|
| `buildComplianceEvidence` files scan findings under frameworks, per control, with five statuses: `pass` (a mapped module ran and found nothing), `fail`, `warn`, `not-checked`, `no-module`. A pass from silence is explicitly rejected | `src/core/compliance-evidence.js:3-12, 70-76, 133-135` |
| The framework list is OWASP Top 10 2021 and CIS Controls v8. SOC 2 is skipped on purpose: "SOC 2 compliance is a future, separate product, not sold today — the soc2 mapping column is kept for it" | `compliance-evidence.js:29-33` (comment at :31); `src/reporters/compliance-reporter.js:5` |
| The kept mapping column: 46 modules carry an explicit SOC 2 mapping, covering 14 distinct codes: `CC2.2 CC3.1 CC6.1 CC6.6 CC6.7 CC6.8 CC7.1 CC7.2 CC8.1 CC9.1` plus `A1.1 PI1.1 P4.1 P8.1` (availability, processing integrity, privacy). `node -e` over `listMappedModules()` and `getComplianceMapping(m).soc2`, 2026-10-31 | `src/core/compliance-mappings.js:61-71, 107-215` |
| The mapped criteria titles in that file are short paraphrases (for example "CC7.2 Threat Intelligence"). Whether they match the AICPA wording is NOT CHECKED; the product must cite the AICPA text, not our paraphrase | `compliance-mappings.js:61-71` |
| Modules without an explicit mapping never feed a control; they are listed as `unattributed` | `compliance-evidence.js:14-18, 115-120` |
| The pack is signed: provenance and an HMAC-SHA256 signature keyed by `GATETEST_REPORT_SIGNING_KEY`; `gatetest verify-report` verifies it | `src/reporters/compliance-reporter.js:15, 31-37`; `src/core/report-provenance.js:171-196`; `bin/gatetest.js:87, 565` |
| **What the evidence is built from: scan findings only.** It reads the runner summary of one scan of one tree. It has no host signal (branch protection, review, CI), no time dimension (no freshness, no period), no human-attested evidence, no history | `compliance-evidence.js:82-84` (input is `summary.results`) |
| Evidence-pack kinds already exist for PCI and CRA, each declaring the signed claim fields (`notChecked`, `notAssessed` included) so an unsigned extra key fails verification | `report-provenance.js:82-85`; `src/reporters/pci-reporter.js`; `src/reporters/cra-reporter.js:1-24, 25` |
| The CRA pack states what it does not assess ("NOT certified or assessed … supporting evidence only") and says known-vulnerability data is not included (no offline vulnerability source) | `cra-reporter.js:15-20` |
| The EAA (accessibility) pack: `grep -ril "accessibility act"` over `src bin scripts` finds no code; GT-D.14 is `in_progress` and names it. Not built | `docs/plans/build-plan.json` GT-D.14; repo search 2026-10-31 |
| A tamper test exists for packs | `tests/compliance-pack-tamper.test.js` |

### 1.2 Merge contract and branch protection (the first evidence set)

| Fact | Evidence |
|---|---|
| The merge contract: PR on Gluecron, a green "CI — merge gate" run on the PR's exact head, an independent review comment naming the reviewed sha, then merge by the orchestrator. Builders and reviewers never merge | `docs/handoff/LEDGER.json` `mergeContract` (line 6) |
| `main` on Gluecron is not branch-protected as last read: `protected: false`, read 2026-10-25. The contract is the only barrier; it is a convention enforced by agent behaviour, not by the host | CLAUDE.md "STRATEGIC DIRECTION AND THE MERGE CONTRACT"; ADR-004 section 1.10. Re-measured today: NOT CHECKED (no API call made in this task) |
| The planned fix is `gluecron_set_branch_protection` with `required_checks: ["CI — merge gate"]` and `require_pr_run: true`; it needs admin, so Craig does it. ADR-004 stage 8 | ADR-004 sections 1.10 and 7 |
| The review is a PR comment, not a formal approval; Gluecron's auto-merge does not disarm on a push | `LEDGER.json` `mergeContract` |
| Production deploys only a commit whose merge-gate run succeeded; no verdict is a bounded wait, an unreadable one is failed | ADR-004 section 1.10 (`scripts/deploy/pull-deploy.sh:424-432`, `scripts/deploy/gluecron-ci-verdict.js:466`) |
| A nightly dogfood scan workflow exists | `.gluecron/workflows/dogfood-nightly.yml` |
| Gluecron has read tools for branch protection, backups and tokens (`gluecron_get_branch_protection`, `gluecron_backup_status`, `gluecron_list_tokens`); none was called here, so what they return is NOT CHECKED | MCP tool listing (names only) |

### 1.3 What a SOC 2 evidence product needs that does not exist

| Need | State |
|---|---|
| Host signals over time (protection, reviews, CI results, token and collaborator lists) | No collector. NOT built |
| Evidence freshness and period views (Type II looks at a period, usually months) | None. The engine reports one scan |
| Human-attested documents (policies, access review sign-offs, risk assessment, vendor review) | None. GT-F.59 (DPA, sub-processors) is blocked on D-N |
| Vulnerability and patch-age data (the CRA pack explicitly has no vulnerability source) | None |
| Backups and restore evidence | ADR-001 stage 3 plans PITR; today: NOT CHECKED |
| Logging, alerting and incident records | Sentry named as the error monitor (CLAUDE.md cutover item 5); retention and review: NOT CHECKED |
| Sub-processor list matching the code (CC9.2-type evidence) | `website/app/legal/_facts.js` exists per CLAUDE.md; GT-F.59 proof ("matches the code that talks to each processor") is blocked |
| An auditor export | None; the signed JSON plus Markdown of the compliance reporter is the nearest thing |

---

## 2. What this product is and is not

It is: a system that collects the machine-readable evidence an auditor will ask for, keeps it fresh, shows which controls have evidence and which do not, and exports it in the shape an auditor can sample.

It is not: an audit, a report, an attestation or a guarantee. A SOC 2 report is an auditor's opinion of design (Type I, a point in time) or operating effectiveness (Type II, a period). Our output is input to that opinion. It cannot decide whether a policy is adequate, whether a control is well designed or whether a person did their job.

Wording rules (pinned by a test in stage 0): "evidence", "readiness", "evidenced", "exception", "not evidenced", "supports your audit". Never "compliant", "certified", "SOC 2 compliant", "audit-proof", "passes SOC 2", "guaranteed". No colour-coded score that reads as a pass mark; the headline is counts per state plus the oldest evidence age. Public copy stays vendor-neutral (`tests/public-copy-vendor-neutral.test.js`).

---

## 3. Target state

### 3.1 The control catalogue

One catalogue file (Doctrine 4: one home) lists controls, not modules. Each entry: `id`, the TSC references (cited from the AICPA criteria, version pinned), a plain-language statement, the **automation level**, the **signal sources**, a **freshness class**, an **owner role** and the **auditor's usual question**.

Automation levels:
- **auto**: a collector reads a system and the result is the evidence.
- **semi**: a collector reads the system, a human confirms or attaches context (an access review).
- **human**: only a person's document or attestation can show it; we store, date and hash it, we do not judge it.

Initial catalogue, CC series, with what can be automated from the signals this repo and its hosts expose:

| TSC | Control (readiness statement) | Level | Signals |
|---|---|---|---|
| CC8.1 | Changes to the default branch go through review and a green automated gate | auto | Host: branch protection settings; per merged PR: review present, check green on the exact head, no direct pushes to the default branch in the period. Today's contract: review comment naming the sha on a Gluecron PR plus the merge-gate run (section 1.2) |
| CC8.1 | Production deploys only a commit that passed the gate | auto | Deploy log versus gate verdict (`pull-deploy.sh` path, ADR-004 1.10) |
| CC6.1, CC6.2, CC6.3 | Access to code, hosts and secrets is limited and reviewed | semi | Host: collaborators and roles, deploy and repo tokens, bot identities (ADR-004 stage 3), secrets panel membership (ADR-002); a dated access-review sign-off by a named person |
| CC6.6, CC6.7 | Transport is protected on public endpoints | auto | Outside-in TLS, header and redirect checks on the in-scope hosts (the estate probe, `.gluecron/workflows/estate-probe.yml`) |
| CC6.8, CC7.1 | Malicious or vulnerable code is detected before release | auto | Scan runs per change (the existing modules: secrets, dependencies, ci-security, SBOM), their coverage and the count of unresolved blocking findings |
| CC7.1 | Dependency vulnerabilities are patched within a stated SLA | auto (needs data) | Lockfile age plus a vulnerability source. **Gap:** no vulnerability source exists in the engine (`cra-reporter.js:18`); adding one is an external API [CRAIG] |
| CC7.2 | Anomalies and failures are monitored | semi | Alerting configuration present, alert history, error monitor active; contents of Sentry rules NOT CHECKED |
| CC7.3, CC7.4, CC7.5 | Incidents are recorded, handled and reviewed | semi / human | Incident issues with labels and timestamps (a convention to be defined); post-incident reviews as documents |
| A1.2, A1.3 | Backups exist and a restore was tested | semi | Backup status from the host (`gluecron_backup_status`-class), a dated restore-test record |
| CC6.1, C1.1 | Secrets are not in code or history | auto | The `secrets` module and `secret-rotation` findings |
| CC9.2 | Vendors are known and reviewed | semi | Sub-processor list diffed against code that calls each processor (GT-F.59); dated vendor reviews |
| CC3.1, CC3.2, CC3.3, CC3.4 | Risks are assessed and reviewed | human | A risk register document, review date, approver |
| CC1.x, CC2.1, CC2.2, CC2.3, CC4.1, CC4.2, CC5.1-5.3 | Control environment, communication, monitoring of controls, policies | human | Policy documents (information security, access, change, incident, vendor, acceptable use), board or leadership review minutes, training records, onboarding and offboarding checklists. **These are the gaps that need human policy documents**; the product tracks them but cannot produce them |
| CC6.4, CC6.5 | Physical access, media disposal | human / inherited | Largely the hosting provider's report (a "carve-out"); we record the provider reports as documents. NOT CHECKED which providers issue one |

The 46 existing module mappings (section 1.1) are the seed for the "scan" rows only. A module mapped to a criterion is evidence of one detective control, not of the criterion (the same argument `compliance-evidence.js:14-18` makes for OWASP).

### 3.2 The evidence record

Append-only table (ADR-003 migrations), one row per collection:
`control_id`, `tsc_refs`, `source` (host, API, document), `collected_at`, `collector_version`, `window_start/end` (for period evidence), `state` (evidenced / exception / not evidenced), `reason`, `artefact_digest` (SHA-256 of the raw response or document), `artefact_ref` (object store), `valid_until` (from the freshness class), `attested_by` (for human evidence). A row is never edited; a correction is a new row. Rows are hash-chained and the export signs the chain head.

**Freshness.** Each control has a class: continuous (valid 24 h), periodic (valid until the next scheduled review, for example 90 days for an access review), annual (policy approvals). Expired evidence turns to **not evidenced** automatically; the readiness view shows the age of the oldest evidence beside every count (Doctrine 6: say what was not checked, where the report is read).

**Exceptions** are first-class: a failed control keeps its evidence, its first-seen time, its owner, a remediation note and its closure evidence. A Type II auditor wants the exception and the response, not a deleted failure.

**Period views.** Type I: state at a date. Type II: for a window, the fraction of days a continuous control was evidenced, every exception and its closure, and the population lists auditors sample from (every merged PR in the window, with review and gate evidence).

### 3.3 Collectors

- Read-only, least-privilege tokens, one bot identity per platform (ADR-004 stage 3 / ADR-002). Never the owner's token; never a write scope.
- A collector returns one of three outcomes; an unreadable API is **not evidenced** with the reason, never a pass and never silently omitted.
- Host-neutral by the `HostBridge` rule (CLAUDE.md): Gluecron first, a GitHub twin before any customer sells (or a `TODO(host-parity)` note), then others. Host-specific features ship with their twin.
- Scan evidence reuses `buildComplianceEvidence` unchanged, with the SOC 2 framework added only to a new pack kind (`soc2-evidence`) so the current OWASP/CIS pack and every current tier stay as D-9 requires.

### 3.4 Document evidence

A register of required documents per control family: upload (or link), owner, approver, effective date, next review date, SHA-256. The product stores and dates; it does not judge adequacy. Templates ("a starting-point information security policy") are a drafting aid, written as such, never presented as audited-adequate; their wording is Craig's (Boss Rule 8) and a lawyer or auditor should review them [CRAIG].

### 3.5 The auditor export

A signed archive: an index (control, TSC ref, state, date range, artefact ref), the artefacts or their digests, the population lists, the exceptions log, the document register, a manifest with the hash-chain head and an HMAC signature that `gatetest verify-report` verifies (new pack kind in `PACK_KINDS`, `report-provenance.js:82-85`). The export carries a fixed first page: what this is, what it is not (section 2), the collector versions and what could not be collected. Customers give it to their auditor; an auditor-side read-only portal is a later option, not designed here.

### 3.6 Dogfood: GateTest's own estate is evidence set number one

The first run is on `ccantynz/gatetest`, then `Gluecron.com` and `tallrig` under ADR-004's identities. Expected honest findings on day one, and why that is the point:

- CC8.1 branch protection on `main`: **exception / not evidenced** (`protected: false`, 2026-10-25) until Craig sets it (ADR-004 stage 8). The merge contract is real but enforced by convention, so the evidence we can show is the per-PR record (review comment naming the sha, merge-gate run on the head) plus the exception that the host does not enforce it. An auditor would call it a manual control; the product reports it that way.
- CC8.1 review: our reviews are PR comments, not formal approvals (`mergeContract`). Counted as evidence of review only if the comment names the head sha; otherwise not evidenced.
- CC6.x access review: no dated review sign-off exists in the repo that this ADR measured. NOT CHECKED beyond that.
- Human families (CC1, CC2, CC3, CC4, CC5): policies not found in the docs this ADR read. NOT CHECKED whether Craig holds any elsewhere.

Running our own estate through the product first means the product's first customer-visible claim is the one we can prove, and every false positive or unclear state is found on code we control (Doctrine 9).

---

## 4. Staged execution (each stage its own PR under the merge contract)

**[CRAIG]** marks a step needing Craig. Boss Rule numbers in brackets.

| Stage | Delivers | Retires | Needs |
|---|---|---|---|
| 0. Catalogue and wording | The control catalogue as one data file with TSC references cited from the published AICPA text (version pinned); a wording test (forbidden terms listed in section 2, applied to the catalogue, the export template and the pack renderer); a count test (every control has a level, a freshness class and a signal or a human-document slot). No collector, no endpoint, no framework enabled | The paraphrased titles at `compliance-mappings.js:61-71`; "SOC 2" being a mapping column with no product around it | **[CRAIG]** confirms the product, its name and that D-9's "not in any tier" is kept and a separate-product rule is recorded in the build plan (Boss Rule 3 is not triggered; this is scope) |
| 1. Evidence store and dogfood collectors (read-only) | Evidence table and chain; collectors for branch protection, per-PR review and gate result, merge population, token and collaborator lists, backup status; three-outcome results; freshness engine; run on our own repos on the box via a systemd timer (no new scheduler) | The manual relay of "is main protected"; the 2026-10-25 reading going stale | ADR-004 stage 3 read tokens **[CRAIG]** (creates the bot identities and secrets); a Gluecron-side API check that the read tools return what is needed: NOT CHECKED |
| 2. Scan-derived evidence in a separate pack | `soc2-evidence` pack kind and command (`--soc2-evidence`, name is Craig's), built from `buildComplianceEvidence` with the SOC 2 column enabled **only** for this pack, signed and verified; current packs and tiers unchanged (a control pair: the OWASP/CIS pack still carries no SOC 2 column; the new pack does) | The "skipped on purpose" comment for this product only | **[CRAIG]** to amend the D-9 wording in `build-plan.json` and CLAUDE.md for the separate product (the same-PR rule rewrite, "Rules serve the outcome") |
| 3. Document register and attestations | Per-control document slots, owners, review dates, hash and date evidence, expiry; access-review and restore-test attestation forms; policy templates marked "starting point, not audited" | The human families being invisible in any report | **[CRAIG]** approves template wording [Boss Rule 8]; a lawyer or auditor reviews the templates **[CRAIG]** |
| 4. Readiness view and exceptions | Counts per state, oldest-evidence age, exception workflow with owner and closure evidence, period views (Type I date, Type II window), alerts when evidence expires; no score | "pass" as a possible reading of silence | none |
| 5. Auditor export | Signed archive (3.5), population lists, `verify-report` support, a worked example built from our own estate and shared with an auditor for format feedback | the compliance reporter's Markdown as the only handover | **[CRAIG]** auditor relationship (see 6); sharing our evidence outside is a data-handling decision [Boss Rule 9] |
| 6. Customer connectors | GitHub twin and further hosts, cloud-account and identity-provider read connectors, a vulnerability-data source for the patch-age control | single-host evidence; the CRA pack's "no vulnerability source" limit | **[CRAIG]** each connector is a new external API (Boss Rule 7) and each vulnerability or cloud/IdP provider is a possible new dependency or sub-processor (Boss Rules 2, 7; the sub-processor list in `website/app/legal/_facts.js` changes in the same commit, Sync Rule) |
| 7. Paid launch | Product page, checkout, onboarding, customer data isolation and retention, DPA and sub-processor update (GT-F.59), support | the absence of a product | **[CRAIG]**: pricing and packaging [Boss Rule 3]; Stripe [Boss Rule 6]; brand and copy [Boss Rule 8]; terms [Boss Rule 9]; auditor partnership terms and any referral arrangement; first-time production deploy [Boss Rule 5] |

Rule for every stage: proven before the next starts; a state change in any control needs a control pair (evidence present is evidenced, absent or unreadable is not evidenced, expired is not evidenced).

---

## 5. Cost

- Engineering: stage 0 small; stages 1-2 moderate; the evidence store reuses the Postgres and object-store plans (ADR-001 stage 3).
- Collection cost is API calls, not AI. Any AI use (for example drafting a policy summary) follows the Usage Doctrine: cheapest model, capped; the engine's states are deterministic.
- External costs: vulnerability-data or connector providers if chosen (stage 6); legal review of templates. Amounts: not measured.
- A SOC 2 audit of GateTest itself, if Craig wants the report enterprise buyers ask for (D-N, GT-F.59), is a separate CPA-firm engagement; its fee is NOT CHECKED, and this product would shorten the evidence-gathering part of it, not replace it.
- Competitive position: no competitor claim is made. Sourced competitor facts (compliance-automation vendors, features, pricing) are **to be researched**; the repo has none to cite.

## 6. Alternatives rejected

- **Add the SOC 2 column back to the current packs.** Contradicts D-9 and invites the claim "this scan proves SOC 2"; the mapping from a scan finding to a criterion is one detective control, not the criterion.
- **A single "SOC 2 score".** A number reads as a pass mark; the three states and evidence age are the honest headline.
- **Generate policies and call them compliant.** Policy adequacy is an auditor's judgement; generated policies are starting points only.
- **Build around one auditor.** Partnerships are Craig's to negotiate [CRAIG]; the export format is the interface, not an exclusive.
- **Pull evidence with the owner's token.** Forbidden by the ADR-004 posture: read-only bot identities only.
- **Fold into the pen-test edition.** Different buyer, different risk, different launch gates (ADR-005 is authorization-first; this product has no probe at all).
- **Wait for branch protection before dogfooding.** The absence is the first evidence; waiting would hide it.

## 7. Steps that need Craig, and open decisions

1. Schedule the product, and confirm the D-9 wording amendment for a separate product (stage 2).
2. Name, packaging and pricing (Boss Rules 3, 8); Stripe (Boss Rule 6).
3. Set branch protection on `main` (ADR-004 stage 8; needs admin) so the first evidence set shows a host-enforced control.
4. Read-only bot identities and tokens for the dogfood collectors (ADR-004 stage 3, ADR-002).
5. Auditor relationship: one CPA firm for format feedback, and whether to pursue referral partnerships; sharing real evidence with them.
6. Whether GateTest pursues its own SOC 2 report (D-N, GT-F.59), and when.
7. Template policy wording and review by a lawyer or auditor.
8. Any external vulnerability, cloud or identity-provider API (Boss Rules 2, 7) and the matching sub-processor list change.
9. Whether the first customers outside the estate are on Gluecron (host-parity twin pending) or GitHub.

## 8. NOT CHECKED in this ADR

- Live branch protection on `ccantynz/gatetest` (last read 2026-10-25; no API call made here) and on `Gluecron.com` and `tallrig`.
- Whether any information security policy, access review, risk register, incident record or restore test exists in the estate outside the docs read.
- The exact AICPA Trust Services Criteria wording and the current points-of-focus revision; the catalogue must cite the published text at build time.
- Output of Gluecron's read tools (branch protection, backups, tokens) for the fields stage 1 needs.
- Retention and review of logs and alerts (Sentry configuration).
- Which hosting providers publish a report usable as a carve-out for CC6.4 and CC6.5.
- Competitor products, features and pricing.
- Auditor fees and timelines; any legal conclusion.

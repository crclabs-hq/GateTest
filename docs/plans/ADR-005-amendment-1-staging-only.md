# ADR-005 Amendment 1: staging first, opt-in production-safe checks, agency-grade procedure, full-pass reporting

**Status:** PROPOSED, 2026-11-29. Design only: changes no code, arms no probe, runs no scan, contacts no host.
**Amends:** `docs/plans/ADR-005-pentest-edition.md`. Where the two differ, this amendment wins. Everything in ADR-005 not changed here stands, including stage 0 as the first build step and every "never automated" item.

**Owner's directives (Craig, 2026-11-29, verbatim):**
- "I want to make sure that we can actually build the testing tool or the pen testing tool from start to finish. As a normal human agency Would."
- "there would have to be some very serious procedures involved before releasing this product to people, as there needs to be proof of ownership of platform. Never on a live site. It would have to be a stage copy."
- "the whole point of a report is to report on everything that's failing, not just one thing. This could one report could take 3 months, and that's not acceptable."
- "Or am I totally misreading the market and companies actually want us to test their live site as opposed to staging?" Followed by approval of the split model: "yes lets update".

**Decisions:**
1. **Staging first; production only by opt-in, and only production-safe (D-PT1, revised 2026-11-29).** Full testing, repairs and continuous mode run on a GateTest-built sandbox (Mode S, default) or a verified staging host (Mode H). A production host is tested only if the customer opts in to Mode P (section 2.4): read-only production-safe checks (P1) by default, deeper non-destructive checks (P2) only with a separate signed sign-off. Without the opt-in a production host is refused. This tightens ADR-005's "a stage that touches a live host waits for a signed scope". Reason for the revision: compliance regimes and auditors often expect the real environment to be tested, and live-only misconfigurations (CDN, WAF, DNS, certificates, cloud permissions) are invisible on staging.
2. **The engagement follows a human agency's procedure (D-PT2),** section 3, with each step enforced by the engine where it can be and recorded where it cannot.
3. **One full pass, reported as it runs (D-PT3).** "Proof of exposure" (ADR-005 3.5) limits depth **per finding**, never breadth: the engine records the smallest proof for a weakness and moves on to the next check. A finding never pauses the engagement. Only the auto-stop triggers of ADR-005 3.3 and the customer's own pause or stop do.
4. **Fix and retest per finding, not per engagement (D-PT4),** section 4. No "fix everything, then book a retest" cycle.

---

## 1. Why

A human engagement commonly runs as: scoping, a test window, a report weeks later, the customer fixes, a retest is booked, another report. Measured end to end that can be months (Craig's "3 months" is the owner's experience, not a measured number here). The engine's advantages in ADR-005 3.10.1 (continuity, coverage, deterministic replay) only pay off if the report is live and retest is per finding. Testing a staging copy instead of production removes the largest operational risk (harming a customer's live users or data) and makes continuous testing on every change practical.

## 2. Target modes

### 2.1 Mode S: GateTest-built sandbox (default, offered first)

- The engine builds the customer's application from a pinned commit of their repository into a per-engagement isolated microVM on the compute tier (ADR-001 stage 2 / GT-3.2), seeds it with **synthetic data only**, tests it and destroys it.
- **No customer host is contacted at all.** Ownership is proven by repository access through the installed GateTest app / Merjax read access plus the signed Rules of Engagement (section 3). DNS proof is not required because nothing is sent to a customer host; it is still collected if the customer adds Mode H later.
- The customer supplies a sandbox environment file of **test-only values**. Production secrets are refused: the intake rejects values matching known live-key formats (the secret patterns the scanner already ships), and the RoE states production secrets must not be supplied.
- **Egress from the sandbox:** none, except the per-engagement canary receiver (ADR-005 3.2). Third-party services the app calls (payments, email, external APIs) are replaced by stubs; checks that need the real service are NOT TESTED with the reason "external dependency stubbed".
- If the app cannot be built or started, the engagement reports exactly what failed and offers Mode H. A partial build is never reported as a clean result.
- Mode S is also what makes continuous testing cheap: a fresh sandbox per merge or per pull request (section 4.4).

### 2.2 Mode H: customer staging host

Allowed only when all of these hold, checked at engagement start and at the start of every run:

| Check | Rule |
|---|---|
| Ownership of the parent domain | DNS TXT proof as in ADR-005 3.1, bound to the signed token |
| Staging marker | `/.well-known/gatetest-staging.txt` over HTTPS on the exact staging origin, carrying a value derived from the engagement. Missing or wrong value: refused |
| Production deny list | The customer declares their production hostnames in the scope. A target equal to a declared production host, the apex, or `www.` of the verified domain is refused |
| Separation heuristics | A target resolving to the same address set or presenting the same TLS certificate as a declared production host is flagged, and the engagement holds until a human operator reviews it. Heuristics only ever add a hold, never clear one |
| Data attestation | The signatory attests in the RoE that the staging environment holds no real personal or customer data. The engine cannot verify this, and the report says so |
| Hosting provider | Where the staging host runs on a third-party platform, the provider's testing policy is recorded in the engagement. Whether notification is needed is per provider, NOT CHECKED here |

Control pairs to add (Doctrine 3), landing with stage 1b: a target equal to a declared production host is refused while a distinct staging host with a valid marker is accepted; a staging host whose marker is missing or holds another engagement's value is refused; the apex and `www.` are refused even when not declared.

### 2.3 Dogfood (replaces ADR-005 3.8 targets)

The first engagements are on **staging copies** of GateTest, Merjax and Tallrig (Mode S from their own repos first, then Mode H if staging hosts exist). After those, P1 production-safe runs (section 2.4) on gatetest.io, merjax.com and tallrig.com under a production addendum signed by Craig, in a window he picks. GateTest now runs on its own dedicated host (`gatetest-1`; shared host 161 was retired 2026-11-02), superseding the shared-host note in ADR-005 3.8, while retaining conservative rate limits on estate staging targets to protect production-adjacent infrastructure. P2 on our own estate only after stage 3 and the P1 runs. The signed scope in Craig's name stands.

### 2.4 Mode P: live production, opt-in only

Off unless the customer signs a **production addendum** to the RoE. The addendum needs two signatures: a technical owner and a business owner of the service. Ownership is proven on the production origin itself (DNS TXT plus the well-known file, ADR-005 3.1), re-checked every run. Hosts named in the addendum become allowed for Mode P only; Mode H's production deny list still refuses them for staging-mode checks.

| Tier | What runs | Rules |
|---|---|---|
| **P1 production-safe** (default once opted in) | Read-only checks: TLS and certificates, security headers, cookie flags, CORS and CSP responses, DNS and email posture, version and error disclosure, a fixed list of known exposed paths and files, directory listing, subdomain-takeover candidates and public cloud storage on declared zones and buckets | `GET` and `HEAD` only; no payload classes; no authentication; no form submission; low default rate (1 request per second per host, customer may lower); any distress signal stops the run |
| **P2 deep production** (separate signed sign-off, usually for compliance) | A named subset of the Mode S non-destructive probe classes, chosen per engagement | Only inside an agreed window, with the on-call contact acknowledging at start; test accounts only, never real users' accounts; no mutating request except on objects the test accounts own; lower rate caps than Mode S; no login-attempt testing that could lock accounts; stop on first distress signal |

Not in Mode P at any tier: anything ADR-005 lists as never automated, repairs that change a running system (repairs are code changes only, section 8), and continuous high-frequency runs (P1 may be scheduled, at most daily by default).

**Drift report.** Where an engagement has both Mode P1 and Mode S or H results, the engine compares the same checks and flags each difference as "staging does not match production" (for example a header present on staging and missing live). The report lists drift as its own section, because it says how far staging results can be trusted.

Every finding is labelled with the mode and tier that produced it.

Control pairs (Doctrine 3), landing with stage 2: a P1 engagement refuses any method other than `GET`/`HEAD` and any payload class, while a P1 read-only check is accepted; a P2 probe class is refused without the P2 signature and accepted with it; a production host without the addendum is refused in every mode.

## 3. The engagement procedure (agency-grade)

Each step lists what the engine enforces and what is recorded. An engagement cannot advance past a step whose required record is missing.

| # | Step | What a human agency does | Engine enforces | Recorded |
|---|---|---|---|---|
| 1 | Intake and scoping | Scoping call, questionnaire | Scope form: mode, repo and commit or staging hosts, declared production hosts (deny), paths, window, rate limits, check classes, exclusions, test accounts, emergency contacts (two, one 24/7) | Scope JSON and `scope_digest` |
| 2 | Authority check | Confirms the signer can authorise testing | Signatory email must be on the verified domain (Mode H) or a repo admin (Mode S). A third-party (consultant) signer needs a second signature from the asset owner | Signatory identity, role, method |
| 3 | Rules of Engagement and contract | Signed authorisation letter, contract, insurance certificates | E-signature of the RoE version; the engagement stays `draft` without it | Signed RoE version, time, IP, digest |
| 4 | Ownership verification | Confirms asset ownership | Mode S: repo access. Mode H: DNS TXT plus staging marker plus production deny checks (2.2). Re-checked every run and on an interval | Proof results per run |
| 5 | Pre-flight | Kick-off call, comms check | Dry run sending no payloads: reachability, marker, a latency baseline for the distress detector, emergency contact acknowledges a test notice | Pre-flight report |
| 6 | Window notice | Emails the client before testing | Notices 24 h before, at start, and at finish (ADR-005 stage 6) | Notification log |
| 7 | Execution | Testers work through the methodology | Full pass across every in-scope check (ADR-005 3.5), through the one chokepoint and egress proxy, with auto-stop triggers | Hash-chained audit log |
| 8 | Critical-finding escalation | Phones the client about a critical finding | A critical or high finding alerts the emergency contacts immediately, out of band. **Testing continues** unless the customer presses pause | Alert time and acknowledgement |
| 9 | Live triage | Testers validate findings | Each finding is replayed once to confirm before it shows as confirmed. Unconfirmed findings are labelled so | Replay record |
| 10 | Report | Report delivered weeks later | Live dashboard throughout; signed `pentest-evidence` report version 1 when the pass ends (ADR-005 3.7) | Report version and signature |
| 11 | Fix and retest | Retest booked weeks later | Per-finding retest by replay at any time (section 4) | Retest results, report versions |
| 12 | Close-out | Destroys test data, confirms completion | Token revoked, sandbox destroyed, canary retired, retention policy applied, close-out notice | Close-out record |
| 13 | Quality review (optional tier) | Senior tester reviews the report | Optional human review of findings and wording before version 1 is issued. Accredited sign-off (CREST or similar) is a Craig decision, section 6 | Reviewer identity and changes |

## 4. Speed: full pass, live findings, per-finding retest

### 4.1 Full pass

Every in-scope check runs in one pass. The engagement's end state is a complete three-state picture (TESTED / FOUND / NOT TESTED, ADR-005 3.7), never "stopped at the first finding". Time per pass is measured per engagement and published in the report. A duration target is set only after the lab benchmark (ADR-005 stage 1a) gives real numbers; none is claimed here.

### 4.2 Live findings

Findings appear on the customer dashboard as they are confirmed, each with severity, reproduction, evidence (redacted), fix guidance and, where the fix path supports it, a fix pull request (ADR-005 3.7, Boss Rules unchanged). The customer can start fixing during the pass.

### 4.3 Per-finding retest

- Each confirmed finding stores its exact request sequence and observable (ADR-005 3.10.1). The customer presses **Retest** on one finding; the engine replays it against the current target (in Mode S, a fresh sandbox at the new commit) and records fixed / still present / not retestable.
- A retest runs under the same engagement token, scope and window. A retest after the window ends needs the window extended by the signatory.
- Each retest result produces a new signed report version. The report keeps history: when found, when fixed, which commit fixed it. Versions are diffable.

### 4.4 Continuous mode (Mode S)

With continuous mode on, every merge to the customer's chosen branch (and optionally every pull request) rebuilds a sandbox and reruns the pass, or a chosen subset, inside the signed scope. New findings alert; fixed findings close themselves with evidence. A finding that reappears is flagged as a regression. This is the ADR-005 3.10.1 "continuity" advantage made concrete. Pricing for continuous versus one-off is Craig's (Boss Rule 3).

### 4.5 Chains

Chains of findings (ADR-005 3.10.2) are reported as hypotheses unless every link has a replayed observable. The engine never executes a chain beyond the individual proofs.

## 5. Changes to the ADR-005 stage table

| Stage | Change |
|---|---|
| 0 | Unchanged, still first |
| 1a | Unchanged. The lab is itself a Mode S style isolated network |
| 1b | Adds Mode H staging checks (2.2) and their control pairs; adds the procedure records of section 3, steps 1 to 6 and 12 |
| **1c (new)** | **Sandbox builder (Mode S):** build from a pinned commit into an isolated microVM, synthetic data seeding, test-only environment intake with live-key rejection, stubs for external services, destroy on close. Needs ADR-001 stage 2 / GT-3.2. Whether Merjax's existing PR-sandbox provisioning can be reused is NOT CHECKED |
| 2 | Full checks on a sandbox or verified staging host. The first armed run is a Mode S run on GateTest's own repo. Mode P1 (production-safe, read-only) lands here too, with its control pairs, after that first Mode S run; the first P1 run is on our own estate (2.3) |
| **3b (new)** | Mode P2 (deep production, separate sign-off), after stage 3 and the dogfood P1 runs. The drift report (2.4) lands with the first engagement that has both P1 and staging results |
| 3 | Authz matrix runs on sandbox or staging test accounts only |
| 4 | Unchanged (repo only) |
| 5 | Adds the live dashboard, critical-finding alerts, per-finding retest, versioned signed reports with history |
| 6 | Adds continuous mode as a product option, and the optional human quality-review tier |

## 6. Steps that need Craig

1. Approve D-PT1 to D-PT6 (merging this amendment; individual implementation PRs remain gated per stage).
2. Lawyer: the RoE must include the staging clause, the synthetic-data attestation, the no-production-secrets clause, and the consultant-signer rule (section 3, step 2), plus a separate **production addendum** (two signatures) covering P1 and, as its own sign-off, P2. Adds to ADR-005 section 7 item 2.
2a. Which compliance standards to target first for Mode P (for example PCI DSS or SOC 2 auditors' expectations); confirm with a compliance adviser what each accepts from staging versus production testing.
3. Whether to offer the human quality-review tier, and whether to pursue an accredited sign-off (CREST or similar; requirements and cost to be researched, NOT CHECKED here).
4. Pricing shape: one-off engagement versus continuous mode, retest included or metered (Boss Rule 3).
5. Schedule the edition (GT-F.76 is still parked; unchanged from ADR-005).

## 7. NOT CHECKED in this amendment

- Build success rate of Mode S on real customer repositories, and how many apps can run with stubbed external services.
- Whether Merjax PR-sandbox tooling fits Mode S.
- Pass duration for any application: no number exists until stage 1a.
- Hosting-provider testing policies for Mode H.
- Accreditation schemes' requirements for automated tooling.
- Any legal conclusion; nothing here is legal advice.

## 8. D-PT5: opt-in repair on the spot

**Owner's directive (Craig, 2026-11-29, verbatim):** "this is not for every customer. This would be only if the customer selects it. But one thing that would set this tool apart is if the customer is able to ask the tool to do the repair, as opposed to sending it back to the DevOps team. It could do the repair on the spot if they allow that in their paperwork or online application for pen test."

**Decision:** a customer may opt in, in the signed RoE or the online application, to let GateTest repair confirmed findings during the engagement. Off by default. It builds on the existing fix path (ADR-005 3.7); Boss Rules on fixes are unchanged.

### 8.1 What "repair" means

- **A repair is a code change, never a change to a running system.** The engine never edits files, config or data on a staging host, and never touches production. Every repair is a commit on a branch in the customer's repository, so it is reviewable, attributable and revertible.
- **Verify before offering.** For each repair the engine (1) builds a fresh Mode S sandbox at the repair commit, (2) replays the finding and requires "fixed", (3) runs the customer's own test suite and requires no new failures, (4) reruns the rest of the pass, or the checks touching the changed files, and requires no new findings. A repair that fails any step is not offered; the finding stays open with the attempt recorded.
- **On the spot:** a verified repair is ready on the finding in the dashboard while the pass is still running. The customer chooses **Apply** (opens the pull request) or ignores it.

### 8.2 Permission levels (chosen in the RoE, changeable only by the signatory)

| Level | Behaviour |
|---|---|
| 0. Off (default) | Findings and fix guidance only |
| 1. Suggest | Verified repair attached to the finding as a patch; nothing is pushed |
| 2. Pull request | Verified repair opened as a pull request; the customer's reviewers merge |
| 3. Auto-merge | Verified repair merged automatically, **only** where the customer's own branch protection and required checks pass, and only for severities and paths the customer selected. Never bypasses their protection rules |

Limits at every level: the customer can exclude paths (for example infrastructure, migrations, auth, billing); changes to infrastructure-as-code, database migrations, dependency major versions and secrets handling are never auto-merged (level 3 drops to level 2 for them); production secrets are never read or written; the engine only uses the repo access the customer granted.

### 8.3 Accountability

- Each repair records the finding, the commit, the four verification results and who applied or merged it, in the hash-chained audit log, and appears in the signed report ("fixed by GateTest repair, commit X, merged by Y").
- Revert is one click (a revert pull request), and a reverted repair reopens its finding.
- Liability for repairs is a lawyer question: the RoE and Terms must state the customer remains responsible for merging and deploying, and what GateTest warrants (Craig, with the lawyer; Boss Rule 9).

### 8.4 Stage table

Repair lands in **stage 5** after per-finding retest (it depends on replay and Mode S), levels 1 and 2 first; level 3 only after the repair success and revert rates are measured on the lab (stage 1a) and the dogfood estate. Those numbers are printed before level 3 is offered.

### 8.5 Needs Craig

- Whether repair is included or priced separately, and per level (Boss Rule 3).
- Lawyer wording for repair permission and liability.

### 8.6 NOT CHECKED

- Repair success rate on real findings: no number exists.
- How the existing fix path handles multi-file or framework-specific fixes.

## 9. D-PT6: local and self-hosted runs

**Owner's directive (Craig, 2026-11-29, verbatim):** "This is why it's important that dev teams and enterprise can run this tool locally, because that way, if they do, they have access to their repo and everything else they need."

**Decision:** the edition runs in three places, with the same engine, checks, procedure and report format:

| Deployment | Where the engine runs | Who it suits |
|---|---|---|
| Hosted | GateTest's compute tier (ADR-005 3.4) | Small teams, no infrastructure to run |
| Self-hosted runner | A signed GateTest container on the customer's own machines, cloud account or CI runners | Dev teams that want their code, data and repairs to stay inside their network |
| Air-gapped | The same container with an offline licence and offline token bundle | Regulated enterprise with no outbound internet from the test environment |

### 9.1 Why it matters

- Source code, the sandbox, test data and findings never leave the customer's network. This is the main enterprise objection to hosted testing.
- The engine uses the customer's own repo access, build tools, CI and package mirrors, so Mode S builds are more likely to succeed (section 2.1) and repairs (section 8) go through their own git and review rules.
- Mode S becomes a local sandbox: the app is built and tested on the customer's own infrastructure, so no traffic leaves their network at all.

### 9.2 What changes for safety, stated honestly

Code that runs on a customer's machine can be modified by that customer. The controls therefore shift:

- **Authorization stays ours (asymmetric signing prerequisite).** The container refuses to run probes without a valid `gt1` token issued by GateTest for a signed engagement (ADR-005 stage 0). Air-gapped customers receive a token bundle signed for a fixed engagement and window. **Current state on `main`:** `src/core/pentest-auth-token.js` (`GATETEST_PENTEST_AUTH_KEY`) currently uses symmetric HMAC-SHA256, so shipping verification into a customer-controlled container would expose the signing secret. Migrating token verification to asymmetric signing (e.g., Ed25519 — private signing key held only by GateTest, public verification key shipped in self-hosted/air-gapped images) is a mandatory prerequisite before stage 6b can claim unforgeable offline authorization.
- **Validity is in the report, not the binary (asymmetric signing prerequisite).** A report is only valid if `gatetest verify-report` verifies its signature, its engagement and its audit-chain head against our records (or the offline bundle). **Current state on `main`:** `src/core/report-provenance.js` (`GATETEST_REPORT_SIGNING_KEY`) also currently uses symmetric HMAC-SHA256. Migrating both signing paths to asymmetric signing (private signing key held only by GateTest, public verification key shipped in self-hosted/air-gapped images) is a mandatory prerequisite before stage 6b can claim unforgeable offline report verification; otherwise a run on a modified engine holding a symmetric key could forge signatures.
- **The same checks and nothing more.** The container holds only the non-destructive payload classes; destructive and post-exploitation code does not exist in any build (ADR-005 3.2). Local mode adds no capability beyond what openly available scanners already offer, so a tampered copy gains an attacker nothing new.
- **Scope rails still run inside the container** (chokepoint, egress proxy, production deny list, kill switch), and the audit log is hash-chained locally and synced to GateTest when online.
- **Contract and licence** carry the rest: the RoE and the self-hosted licence terms bind the customer to the signed scope (lawyer, Boss Rule 9).

### 9.3 Stage table

Self-hosted is **stage 6b**, after the hosted path is proven (stages 0 to 5 and the dogfood estate), because it reuses every piece. The existing `bin/gatetest.js` CLI is the starting point for the runner. Air-gapped follows self-hosted.

### 9.4 Needs Craig

- Licence model and pricing for self-hosted and air-gapped (Boss Rule 3).
- Lawyer wording for the self-hosted licence and liability.

### 9.5 NOT CHECKED

- Asymmetric signing keypair migration (Ed25519), keypair rotation, and revocation distribution in air-gapped environments.
- Hardware or container-image attestation (e.g., signed OCI digests / execution attestation) to prove an air-gapped runner was unmodified.
- Offline container and bundle size, dependency closure, and air-gapped update delivery mechanics.
- Nested-virtualization / microVM availability on customer CI runners and self-hosted infrastructure for local Mode S sandboxes.

# ADR-031: The first whole-repository scan is free: one per verified git-host account, on the deterministic suite, with the fix as the paid step

**Status:** PROPOSED, 2026-11-22. Design only: the PR that adds this file changes no code, test, price, pricing table, public copy or owner document. Writing it needs no authorization. Stages 1 to 4 are code inside the approved architecture and ship dark. Stage 5 (the offer becomes public, the pricing table and the listing change) is Boss Rules 3, 8 and 9 and waits for Craig.
**Mandate (owner Craig, 2026-11-22):** "$29 is going to be a hard sell so we should make the first scan free." The same day: nothing is posted publicly during the build-out, and pen testing is a separate future feature that must not be mixed into any tier.
**Plan items:** none yet. `tests/build-plan.test.js` does not require an item per ADR, and the ledger's statuses are `open`, `in_progress`, `blocked`, `done` (there is no `proposed`). The proposed items and the decision entry are section 12; the orchestrator adds them when `docs/plans/build-plan.json` is next edited.
**Builds on, and does not redesign:** D-AL and GT-D.7 (public repositories free on every pull request), ADR-011 (licensed modules), ADR-020 (diff-scoped hosted scans), ADR-029 (complete or amber, proposed), ADR-003 (migrations), D-3 (nothing may depend on a paid model call), D-9 (no pen testing in any tier), the sales pause (`website/app/lib/sales-pause.js`).
**Numbering:** 031 is the next free number. `merjax/main` holds up to 029; 030 is taken by open PR 9945 (`docs/adr-model-gateway`); 022 and 026 live on open branches. No remote branch carries a 031 (checked with `git branch -r` and `merjax_list_prs`, 71 open PRs, 2026-11-22).

## 1. What is true today (measured 2026-11-22 on `merjax/main` `f4442127f`)

| # | Fact | Evidence |
|---|---|---|
| 1 | An anonymous visitor can already scan free: the playground runs the "free suite" on a public GitHub repository, no sign-in, no payment. It runs the Quick tier's modules, 3 of them hosted, on at most 60 files, limited to 1 scan per 10 seconds per IP. Results are not stored unless the visitor saves them by signing in (`tier = 'free'`). | `website/app/api/playground/scan/route.ts:1-25,118-125`; `website/app/lib/free-suite.js:30-38`; `lib/rate-limit.js` `PRESETS.freeSuite`; `website/app/data/site-stats.json` `hosted.free: 3`; `website/app/lib/scan-claim.js:27-29` |
| 2 | Quick Scan ($29) is sold as 4 modules and the hosted path runs 3 of them (linting never runs hosted). It is the same module set as the free playground, read over more files (cap 4000 instead of 60). | `website/app/lib/checkout-tiers.ts:31-36`; `site-stats.json` `hosted.quickTierSold: 4`, `hosted.free: 3`; `website/app/lib/scan-engine-dispatch.ts:185-196`; ADR-029 row 15 |
| 3 | Installing the App is free and already runs the `deterministic` tier on every push and pull request, on public and private repositories alike: the `full` suite with the model-calling modules skipped. Advisory by default, commit status and pull-request comment. | `website/app/lib/scan-worker.js:688-705` (`tier = 'deterministic'`); `website/app/lib/github-callback.js:101-104`; `integrations/marketplace/listing.md:55,63,71-79` |
| 4 | The `full` suite has 92 modules. Hosted, 4 never run (linting, unit, integration and end-to-end tests), so the paid Full tier runs 88. Three of those call a model on the server key (`aiReview`, `agentic`, `fakeFixDetector`). The `deterministic` tier is the same suite without them: 85 hosted modules, of which the licensed No-Slop Gate reports not checked without an entitlement, leaving 84 that run. | Command: `node -e` over `src/core/config.js` `DEFAULT_CONFIG.suites.full`, `website/app/lib/tier-exclusions.js` `AI_ENGINE_MODULES`, `website/app/lib/cli-engine-runner.js:67` (output: full 92, model modules in full 3, hosted-unsafe in full 4, deterministic hosted 85, without No-Slop 84); `site-stats.json` `hosted.full: 88`; `website/app/lib/licensed-entitlement.js:27-39` |
| 5 | **The paid Full tier is not deterministic.** Its description sells "AI review", and its three model modules spend the server key. The daily ceiling for that key is unset in production, which means no ceiling, and the engine's model modules reached through the hosted worker are still outside the daily guard. | `checkout-tiers.ts:37-42`; CLAUDE.md Usage Doctrine rule 9; `docs/ops/FEATURE-SWITCHES.md` row `GATETEST_DAILY_API_BUDGET_USD`; `build-plan.json` GT-F.104 `open`; decision D-3 "nothing may depend on a paid model call" |
| 6 | Paid checkout is closed. `POST /api/checkout` answers 503 unless `GATETEST_SALES_PAUSED` is exactly `0`; the pause message already says "The free scan works today". | `website/app/lib/sales-pause.js:21-23,48-52`; `website/app/api/checkout/route.ts:96-100` |
| 7 | Hosted caps: 4000 files per engine scan (6000 only when diff-scoped), 1 MiB per file, 240 s wall clock, 2 scans at once by default. The box is 2 vCPU / 3 GB. | `website/app/lib/scan-executor.ts:64-66,83`; `website/app/lib/scan-queue-store.js:41,119`; CLAUDE.md CURRENT FACTS (measured 2026-11-21) |
| 8 | A customer's tenant key is a verified e-mail address. The session also carries the git-host login (`u`) and, for GitHub, an OAuth token with scope `read:user user:email`. It carries **no immutable host account id**. Sign-in providers: GitHub, Merjax, Google, e-mail and password; GitLab is hidden. Merjax sessions carry no user token. | `website/app/lib/verified-account-core.js:1-17`; `website/app/lib/customer-session.ts:36-54`; `website/app/api/auth/github/route.ts:52-57`; `website/app/lib/repo-ownership.js:16-18` |
| 9 | Ownership of a private repository is proven only by the host: an App installation the host lists for the customer's own token, or that token showing push access. A purchase is never proof. | `website/app/lib/installation-claim.js:1-17`; `website/app/lib/customer-repo-credential.ts:1-17`; `website/app/lib/repo-ownership.js:1-18` |
| 10 | Visibility for the free pull-request comment is the signed webhook's `repository.private === false`; anything else is not public. | `website/app/lib/github-callback.js:1137-1139`; `website/app/lib/scan-worker.js:153` |
| 11 | A run-once claim already exists for paid sessions: one guarded `INSERT ... ON CONFLICT` made before any work, three-state answer, released on recorded failure. | `website/app/lib/paid-session-claims.js:1-27` |
| 12 | The five live pen-test probes are registered, in no suite, and armed only by a flag Craig holds. | `docs/ops/FEATURE-SWITCHES.md` row `GATETEST_PENTEST_ARMED`; decision D-9 |
| 13 | Not measured here: the real wall-clock distribution of a whole-repository deterministic scan on the box, the share of customer repositories over 4000 files, and the stored size of one result. Stage 4 measures them. | none; stated as unverified |

**What these facts say about the mandate.** The $29 Quick Scan sells three hosted checks that an anonymous visitor already gets free on the playground, and a free App install already gives more than the $99 tier's deterministic part on every push. So the product is already mostly free; what is missing is a way to see the full result on a whole repository without installing anything, and a clear paid step after it.

## 2. Decision in one paragraph

A person who signs in with their git host gets one free whole-repository scan. It runs the `deterministic` tier (row 4: the repository suite without the model-calling modules), through the existing queue and worker, under the existing caps, and never spends the server model key. The whole finding list is shown, with file and line, exactly as the App shows it. "First" is counted per immutable git-host account id for a public repository, and also per installation account (the organisation) for a private one, in our own table. The paid step is everything that needs a model or writes to the repository: the fix pull request (Scan + Fix), model review and the Forensic report, and Continuous. The free next step, offered at the same moment, is installing the App. No Stripe object is created or changed. The capability ships dark behind one flag and becomes public only when Craig turns it on, in the same PR that changes the pricing table, the pricing page and the listing.

## 3. Options

| Option | What it gives | AI spend on our key | Verdict |
|---|---|---|---|
| (a) First Quick scan free | 3 hosted checks on up to 4000 files. The playground already gives the same 3 checks free and unlimited on 60 files (rows 1, 2). | None | **Rejected.** It gives away nothing a visitor cannot get today and shows the product at its smallest. |
| (b) One free Full scan per account or organisation, as the **paid `full` tier** | 88 hosted modules including model review | Yes: three model modules per scan, no daily ceiling set, guard gap GT-F.104 open (row 5). Breaks D-3. | **Rejected as stated.** |
| (b') One free whole-repository scan on the **`deterministic` tier** | 85 hosted modules listed, 84 run, No-Slop findings counted and held back (row 4) | None, by construction: the tier's skip list is `AI_ENGINE_MODULES` | **Recommended.** |
| (c) Free scan shows every finding; the fix pull request and the report are paid | The paywall shape, not a scan definition | Depends on the suite under it | **Adopted as the paywall of (b').** Not adopted in its "run everything including model review, hide nothing" form, for the same reason as (b). |
| (d) Findings counted but blurred until payment | Counts only | None | **Rejected.** The App and the open CLI already show the same findings free (row 3); hiding them on one surface would be theatre and reads as a trick. |
| (e) Do nothing new; send visitors to the App install | Today's state | None | **Rejected.** Installing an App is a bigger first step than pasting a URL; the mandate is about the first step. |

**The lead's lean was (b). Tested against the code it holds, with two corrections.**
1. "The Full scan is deterministic so costs no AI spend" is not true of the tier sold as Full: it runs three model modules on our key and hosts 88 modules, not 92 (rows 4, 5). The free scan must be the `deterministic` tier, a different tier key that already exists and already runs for every App push. Selling it honestly means the paid Full Scan's difference from the free scan is model review and the No-Slop Gate, and nothing else.
2. "First" protects box time, not revenue. The same scan is already free and unlimited through the App (row 3). The limit exists because a whole-repository scan is not diff-scoped and can hold a scan slot for 240 s (row 7).

A consequence Craig should see: once this is public, Quick Scan at $29 has nothing left to sell (question 4).

## 4. What "first" means, and how repeat use is stopped

### 4.1 Identity

| Rule | Design |
|---|---|
| Who may claim | A session signed in through a git host: GitHub or Merjax. Google and e-mail-and-password sessions prove an address, not a git-host account, and are asked to sign in with their git host. An e-mail address, a cookie or an IP address is never the key. |
| The key | `(host, host_account_id)`: the host's immutable numeric account id. The session does not carry it today (row 8); a login can be renamed and re-registered, so it is display text only. Stage 1 adds the id to the session payload at sign-in. A session issued before that has no id and is asked to sign in again. Whether the Merjax OAuth user record carries a numeric id is unverified; Stage 1 reads it before Merjax is enabled, and until then Merjax is `TODO(host-parity)` and answers "not available for this host yet". |
| Organisations | For a **private** repository the scan is also keyed on the installation's account id `(host, owner_account_id)`, so an organisation of fifty people gets one free private whole-repository scan, not fifty. For a **public** repository no owner key is taken: any signed-in person may spend their own scan on any public repository, and nobody can use up a stranger's. |
| One store | New table `free_scan_grants`, created by the migration runner (ADR-003): `id, host, actor_host_id, actor_login, owner_host_id NULL, repo_key, visibility, state, attempts, queue_id, scan_id, created_at, finished_at`. Unique on `(host, actor_host_id)` and on `(host, owner_host_id)` where the owner id is set, both excluding released rows. Every query is scoped by `(host, actor_host_id)` (tenant scoping). |
| The claim | One guarded `INSERT ... ON CONFLICT` before the job is enqueued, the pattern of `paid-session-claims.js`. Answers are three-state: `won`, `refused` (with the earlier scan's id), `not_checked` (store unreadable: nothing runs, the page says so, the grant is not spent). |
| When the grant is spent | When a result is delivered that is green, amber or red. A scan that could not judge (crash, budget cut, host-refused read, engine fallback) or failed to read the repository releases the grant; at most 3 attempts. A file-cap result is delivered and spent: it is deterministic, a re-run cannot cure it (ADR-029 section 2), and the page says the size before the scan starts (section 5). |
| Same commit twice | A public repository already scanned at the same commit by anyone returns the stored result and spends nothing. |

### 4.2 Abuse and capacity

Git-host accounts are free to make, so a determined person can get more than one scan. What that costs us is box time only: the same scan is free through the App, and there is no model spend to steal. The controls therefore bound capacity.

| Control | Value (one constants file, `website/app/lib/free-first-scan.js`) | Why |
|---|---|---|
| Account age | At least 14 days old at claim time (the host's `created_at`) | Makes throwaway accounts slow; a newer account is offered the playground and the App, which work at once |
| Per IP | 3 claim attempts per day, Postgres-backed limiter (`dbLimiter`, fail closed for this route) | Burst and script control |
| Daily ceiling | 100 free first scans per UTC day, counted from `free_scan_grants` | Worst case 100 x 240 s = 6.7 lane-hours of the 48 the two lanes have in a day |
| Lane share | Free-first rows hold at most 1 of the scan slots and are claimed after merge-gate, paid and App rows | A free scan never delays a paying customer or a merge gate |
| Caps | Unchanged: 4000 files, 1 MiB per file, 240 s. Not diff-scoped (there is no base) | The 2 vCPU / 3 GB box; lifting them is ADR-013 and ADR-029 Stage 3, for paid scans first |
| Work location | The route only claims and enqueues (`scan_queue`, reason `free_first`); the worker runs it | Quality bar 6: no long-running work in a request, no in-memory state |
| SSRF | The only fetch targets are the two git hosts through the existing parsed-URL reader (`repo-url.js`); no customer-supplied URL is fetched | Zero-trust invariant |
| State changes | `POST` with CSRF and `Origin` checks, session cookie `httpOnly; Secure; SameSite=Lax` | Zero-trust invariant |

### 4.3 Private stays private

- Visibility is the host's own answer read server-side at claim time: public only when the host says `private === false`. A missing, failed or ambiguous answer is treated as private.
- A public repository is read without the server's git credential (`withoutServerCredential`, as the playground does), using the customer's own session token where the host issues one.
- A private repository is eligible only through an App installation the host lists for the signed-in person (`installation-claim.js` `owned`), read with that installation's token. Without that the page says how to install the App; nothing is read. `not_checked` (host could not answer) refuses with "could not check, try again", never a guess.
- A private result is stored as private and shown only to the signed-in verified owner. It never gets a share link, a badge, a public grade page (`/r/...`), a line in public stats, or a telemetry record beyond the existing rule-id counts (Craig 2026-11-21: a private repository's score, findings and history are never public).
- The scan runs untrusted for anyone who is not proven the owner (`trust: "untrusted"`, GT-F.93): a public repository's own committed softening is not believed.

## 5. What the customer sees

Words are plain and name no vendor or model. Counts are generated (`site-stats.json` gains `hosted.freeFirst` from a real dry run), never typed; `{N}` below is that number (84 today) and `{M}` is the held-back No-Slop count.

| State | Headline | Body and action |
|---|---|---|
| Signed out | Your first full repository scan is free | "Sign in with your git host to run it. No card." Buttons: the git-host sign-ins. |
| Signed in without a git host | Sign in with your git host | "The free scan belongs to a git-host account, so we know it is yours." |
| Account under 14 days old | Not yet | "This account is new. The instant scan and the App both work now; the full free scan opens on {date}." |
| Eligible | Scan {owner}/{repo} free | Before the button: "{N} checks on the whole repository. Reads up to 4,000 files; this repository has {files}." When over the cap: "The first 4,000 are read; the rest are listed as not read." Under it: "Not in the free scan: model review, automatic fixes, the No-Slop Gate." |
| Private, no proven installation | Install the App to scan a private repository | "We only read a private repository through an installation you control." |
| Queued | In the queue | Position and "you can close this page; the result is saved to your account". |
| Running | Scanning | Per-module progress as the scan page shows today; never a bar stuck at 0 (Forbidden 4). |
| Complete, green | All {N} checks passed | The list of what ran; the next-step panel. |
| Complete, amber | Passed, with {K} not checked | ADR-029's words and list ("3 checks not checked", "1,035 files not read"), each with its reason. Never "All clear". |
| Complete, red | {B} blocking issues, {W} warnings | Every finding with file, line and reason, most severe first; then the next-step panel. |
| Could not judge | We could not finish this scan | "This is on our side and did not use your free scan. Run it again." (retry button; third failure: "Tell support", with the scan id) |
| Could not read | We could not read this repository | The host's reason in plain words (not found, private, access refused). Free scan not used. |
| Used | You have used your free scan | Link to the stored result, then the next-step panel. |
| Busy (daily ceiling) | Free scans are full for today | "Yours is still unused. The instant scan and the App work now." |
| Store unreadable | Could not check | "We could not check whether your free scan is available, so we did not start one." |

**The upsell moment: exactly one, after the result, never before it and never over it.** Under the finding list on a red or amber result (and as a quieter line on green) one "Next steps" panel shows, in this order:
1. "Fix these for me": the fix pull request, Scan + Fix. While sales are paused it shows the existing paused line (`SalesGate`, `SALES_PAUSED_LINE`), with no price and no button.
2. "Keep it checked on every pull request, free": install the App.
3. Only when `{M}` is above zero: "{M} No-Slop findings held back" with the gate's own line (ADR-011 wording).
4. "Go deeper": model review and the Forensic report, one line, same sales gate.

Nothing is blurred, counted-but-hidden or time-limited. No e-mail is sent beyond what the account already opted into.

## 6. Pen testing

Nothing in this design probes a live system. The free scan reads repository files only; it takes no site URL, runs no live probe, and the five dormant live probes stay in no suite (row 12). No copy for the free scan or any tier uses the words pen test, penetration or exploit. Pen testing stays the separate future product of D-9 and GT-F.76.

## 7. Surfaces, rules and Stripe

**Sync Rule surfaces, changed together in the Stage 5 PR and not before** (while the flag is off the public product is unchanged, so no surface is stale):

| # | Surface | Change |
|---|---|---|
| 1 | Engine | None in `src/` or `bin/`. `scripts/generate-site-stats.js` gains `hosted.freeFirst` (generated, Stage 1). |
| 2 | Website | Pricing page: a "First scan free" card rendered from the flag and the generated count (`website/app/components/Pricing.tsx`); the free-scan page and result states; `/docs/api`; `llms.txt`; the support assistant's facts. The home-page call to action is D-O / GT-F.55 and is Craig's wording. |
| 3 | Marketplace listing | One factual paragraph in `integrations/marketplace/listing.md`; the live listing is pasted by Craig. |
| 4 | App config | **No change.** No new permission, webhook event or URL: private reads use the installation's existing contents permission; the OAuth scope stays `read:user user:email`. `tests/marketplace-sync.test.js` must stay green with no edit to `src/core/github-app-permissions.js`; if a build step finds it needs one, that step stops and comes back here. |

**CLAUDE.md, in the same PR as Stage 5 (text proposed here, not applied):**
- PRICING gains a row: "First scan | Free | One whole-repository scan per verified git-host account (per organisation for a private repository): the deterministic repository suite, `hosted.freeFirst` checks, generated. Every finding shown. No model review, no fix pull request, No-Slop findings counted and held back. Never spends the server key. Code: `website/app/lib/free-first-scan.js`; design ADR-031."
- The Quick Scan row changes only if Craig answers question 4.
- VERSION gains a dated note naming the new free entitlement and the flag.
- The decision ledger gains an entry amending D-2 for this one entitlement, the way D-AL did.

**Stripe: no impact.** No product, price, coupon, Checkout Session, webhook event or metadata is created or changed. The grant is a row in our own table. `POST /api/checkout` is not touched, the sales pause keeps working exactly as it does, and the free scan works while sales are paused.

**Rules rewritten in this PR:** none. "Built means on" is met by recording the flag as class d in `docs/ops/FEATURE-SWITCHES.md` when Stage 2 adds it: it stays off because turning it on is a public offer and a pricing-table change (Craig's).

## 8. Staged execution

One flag, `GATETEST_FREE_FIRST_SCAN`, read in one place: unset or `0` is off (the route answers 404), `admin` serves only admin sessions (the dark run), exactly `1` is public. Sales stay paused throughout; no stage depends on checkout.

| Stage | PR contents | Retires / needs |
|---|---|---|
| 0 | This ADR | Nothing |
| 1 (turn one: schema and contracts, reviewed alone) | Migration for `free_scan_grants`; host account id in the session payload; `free-first-scan.js` with the pure eligibility function, constants and typed refusal codes; `hosted.freeFirst` generated | Nothing public |
| 2 | `POST /api/scan/free` (claim, enqueue), queue reason `free_first`, lane share and claim order, the worker running `deterministic` whole-repository, grant settle and release; flag off, class d | Rebased on the queue-priority work in open PR 9871 if that has merged |
| 3 | The page and every state in section 5, the next-step panel, the dashboard entry, private repositories through a proven installation, Merjax parity or its `TODO(host-parity)` | Uses ADR-029's amber words once its Stage 4 has shipped; until then today's partial wording |
| 4 | Admin measurement: grants per day, wall-clock distribution, cap and ceiling hits, funnel event `free_first` (existing `trackFunnel`); dark run with flag `admin` over at least 20 real repositories, results recorded in `docs/proofs/` | Fills the unmeasured row 13 |
| 5 (Craig) | Flag to `1`; all four surfaces; CLAUDE.md PRICING and VERSION; decision entry | His go, his copy approval, his listing paste |
| 6 | After 14 days of data: tune the ceiling, the age rule and the lane share from the measurements | Nothing |

**Rollback:** set the flag to `0`. The route answers 404, the card disappears (it renders from the flag), stored results stay readable by their owners, and no grant is lost.

## 9. Tests to add

- Control pair for the claim: two concurrent claims for one account, exactly one `won` (real Postgres, heavy suite); a released grant is claimable again; a fourth attempt is refused.
- Identity: a Google or e-mail session is refused with the typed code; a session without a host id is asked to sign in again; a renamed login with the same host id is still "used".
- Organisation key: two members of one installation account, private repository, second is refused; the same two on a public repository are both served.
- Zero model spend: the job's tier is `deterministic`, its skip list contains every entry of `AI_ENGINE_MODULES`, it never runs inside `withPaidRun(true)`, and a run writes no `usage_events` row with model calls.
- Visibility: `private === false` is public; `true`, missing, a failed read and a malformed answer are each private; a private result is absent from share, badge, grade page and public stats.
- Capacity: with one free-first row running, a second is not claimed while a paid or merge-gate row waits; the daily ceiling refuses the 101st with the "busy" code and spends nothing.
- States: one render test per row of section 5; the could-not-judge row releases the grant.
- Sales pause: with sales paused the panel shows the paused line and no price; `tests/public-copy-vendor-neutral.test.js` covers the new copy.
- Flag: unset is 404; `admin` refuses a customer session; `tests/feature-switch-guard.test.js` passes with the annotation.
- Sync: `tests/module-count-sync.test.js` and `tests/marketplace-sync.test.js` unchanged and green; the free card's count is imported.

## 10. Cost

| Item | Per 1000 free scans | Basis |
|---|---|---|
| Model spend on our key | $0.00 | By construction (section 9 pins it) |
| Compute | No new invoice. At most 66.7 lane-hours of the existing box (1000 x 240 s worst case); real figure unmeasured until Stage 4 | Rows 7, 13. An estimate |
| Git-host API | Reads on the customer's token or anonymous; no cost | Section 4.3 |
| Storage | 1000 result rows; size unmeasured | Row 13 |
| Payments | $0, no Stripe call | Section 7 |
| For comparison, option (b) as the paid `full` tier | Roughly $440 for the `aiReview` module alone at its worst case (10 files of up to 50 KB is about 125,000 input tokens plus 4,096 output, at the default $3 and $15 per million tokens in `src/core/budget-tracker.js`), two further model modules unmeasured, no ceiling set | An estimate, upper bound for one module |

The real limit is capacity, not money: at the ceiling of 100 a day the free scans can use at most 14% of the two lanes. A higher ceiling needs the ADR-013 runner or a larger box.

## 11. Alternatives rejected

- **Keying on e-mail, cookie or IP.** All three are free to rotate and none proves a git-host account; the mandate's "first" would mean nothing.
- **Free scan as a 100%-off Stripe coupon.** Puts a card form in front of a free offer, creates Stripe objects (Boss Rule 6), and cannot run while sales are paused.
- **Free scan with model review included, capped by the daily ceiling.** The ceiling is unset, the guard gap is open (GT-F.104), and D-3 forbids depending on paid model calls.
- **Unlimited free whole-repository scans.** Each can hold a lane for 240 s; unlimited use starves merge gates on a 2 vCPU box. The unlimited free path is the App, which is diff-scoped.
- **Running the free scan inside the request, as the playground does.** Quality bar 6; the playground's 60-file read fits a request, 4000 files does not.
- **A second free suite.** One definition: the tier key that already runs for every App push.
- **Requiring an App install for every free scan.** That is today's state and the step the mandate removes; it stays required only for private repositories, where it is the proof of access.

## 12. Craig's steps, and the questions for him

**Steps that need his hands (none before Stage 5):**
1. Answer the questions below.
2. Approve the pricing-card and result-page wording (Boss Rule 8) and the PRICING row (Boss Rule 3).
3. At Stage 5, set `GATETEST_FREE_FIRST_SCAN` to `1` in the secrets panel.
4. Paste the listing paragraph into the live Marketplace listing.
5. Only if the daily ceiling is hit often: the capacity order already on his list (`estate-uncapped-scan-capacity`).

No Stripe step, no DNS step, no new dependency, no new external service.

**Questions, each with the recommended answer:**
1. Is the free first scan the {N}-check repository scan without model review? Recommended: yes. It costs us no model spend and is what the App already gives free.
2. One free scan per person, or per organisation? Recommended: per git-host account for public repositories, per organisation for private ones.
3. Do private repositories get it? Recommended: yes, through an App install, which is how we prove the person may read it.
4. Do we stop selling Quick Scan at $29? Recommended: yes, when the free scan goes public. Its checks are inside the free scan, so nobody should be asked to pay for it. This is your pricing call.
5. Does the free scan show No-Slop Gate findings? Recommended: no. Show the count held back, as the free pull-request comment does.
6. Must an account be 14 days old to claim? Recommended: yes.
7. Is 100 free scans a day the right ceiling on today's box? Recommended: yes, until the bigger runner exists.
8. May the home page lead with "first scan free"? Recommended: yes, at Stage 5 and not before.
9. When does it go public? Recommended: after the dark run on 20 real repositories reads clean, on your word. It can go public while paid sales are still paused.

**Proposed plan entries for the orchestrator** (phase D): one item per Stage 1 to 4 and 6; one item for Stage 5 blocked on a new decision "Is the first whole-repository scan free, and on what terms?" (decided 2026-11-22 in principle by the mandate above, terms open until the questions are answered), recorded as amending D-2 for this entitlement only. Owner-queue entries for steps 1 to 4 go into `docs/ops/blocking-on-craig.json` in the same edit.

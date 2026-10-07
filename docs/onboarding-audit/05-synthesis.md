# Onboarding audit 05: synthesis

Date 2026-10-07. Code: `origin/main` `10bdbc5f`. Inputs: `01-measure.md`, `02-benchmark.md`, designers A, B and C, `04-judges.md`, and the critic pass on this file (22 gaps; section 9 records what each one changed). Mock: `mock-final.html` (sample data only; every repository in it is fictional).

**Base: Designer A** (two of three judges): hero scan box, four result states, Vercel-style import, grade only at full coverage. **Grafted:** C's activation record, unbound-install state and owner row-click; B's honest Gluecron tile, visitor-safe errors, "Prove the gate", baseline transcript and sales-pause test. **Removed:** every invented number (A's per-rule decimals, B's "0 on 5 repos", C's "94.1 percent"), every live-looking dead door (A's Gluecron button, C's copyable Action line, C's GitLab kicker), "Failed" as a heading for warnings, and (critic) every printed duration nobody measured, the teammate-invite row and CLI as a dashboard source.

North star: **time to first honest result (TTFHR)**: a result about your own code that names what was not checked.

---

## 1. Final journey per entry path

Fixed order on every path: **result, save, connect, baseline, gate, upgrade.** Sign-in is never step 1. Every door writes the same activation record (section 5).

The **Target** column is an internal goal for the admin funnel. It is never printed on a public page: a page shows the measured admin p50 for that door, or "not measured" (copy rule 3).

| Door | Steps | First honest result | Target (internal) | What the card says it cannot see |
|---|---|---|---|---|
| **Hero scan box** (repo or URL) | paste, Enter | `/scan`, streamed per module | repo < 10 s, site < 60 s | private code, files past the cap, PRs, your ESLint config |
| **GitHub App** | Install, pick repos, land on `/github/installed` | done page: queued, results, skip reasons | < 3 min | repos beyond the first 3 until asked |
| **Gluecron** (header "Install Gluecron") | on-site `/connect/gluecron` | none yet; says so; Notify me | when Gluecron ships an install path | everything, until the door opens |
| **CLI** | `npx -p @gatetest/cli gatetest --suite quick` | report ending in a Not checked block (stays on the machine) | < 60 s, no account; **unmeasured**: the 01 run gave 300 s with no output | PRs, history, badge |
| **GitHub Action** | `/connect/action` | none yet: "Not yet public", no copyable `uses:` | first CI run once public | everything, until public |
| **VS Code / MCP** | install from listing | inline findings with Not checked | **not walked** in 01; no target until measured | repo-wide state; no gate |
| **Sign in** | "Save this scan" on a result | dashboard already holding that scan | < 20 s | n/a |
| **Baseline** | "Capture baseline" or `gatetest baseline --init` | baseline PR, parked count, report-only date | < 1 day | n/a |
| **First gate** | "Prove the gate" demo PR, or a real PR | one status, one comment ending "Not checked on this PR" | < 7 days | n/a |
| **Paid** | prompt on the gate as the grace window ends | checkout, or the sales-paused line | n/a | n/a |

Today (01-measure): 3.1 s on `/playground` but not from the hero; the App ends on a static "live"; Gluecron, the Action and curl are dead ends; free dashboards are always empty.

Rule: nobody leaves gatetest.io without a result or a named reason. A closed door renders **unavailable**, never a live-looking link or a button over a 503.

## 2. IA and URLs

```
/                    hero = scan box + precision line; Connect row of equal-weight doors
/scan                one scanner; ?repo= ?url= ?s=   (/playground, /scan/preview, /scan/url, /web → 308, query kept)
/connect             door chooser, sorted by what we know (GitHub session, Gluecron session, nothing)
/connect/github      permission sentence + Install; repo table only after install   (/github/setup → 308)
/connect/gluecron    better-together page; unavailable + Notify me until the install path exists
/connect/cli         scan → baseline --init → --diff gate line
/connect/action      "Not yet public" until the public Action repo resolves
/connect/editor      VS Code and MCP
/github/installed    done page reading the activation record (five states)
/login?next=         the only sign-in screen
/dashboard           checklist, scans from every account source, connected repos, baseline
/admin → Onboarding  website/app/admin/tabs/OnboardingTab.tsx inside AdminPanel (no new route)
```

Header: **Scan free** (primary), Connect, Pricing, **Install Gluecron** (agreed label, now on-site to `/connect/gluecron`), Sign in (to `/login`; the avatar once `/api/auth/me` answers). The hero keeps **Install the GitHub App** as the secondary action. Any new Gluecron copy is agreed with Gluecron and approved by Craig before merge.

Retired APIs: `/api/scan/preview` and `/api/scan/url` still answer today and their `nextStep` still sells "Upgrade to Quick ($29)". PR6 deletes them, or routes them through `useSalesStatus`'s server check, so no API sells while sales are paused.

## 3. Screens and states

**Vocabulary.** A module is **queued, running, passed, found, failed to run** or **not checked (reason)**. *Failed* means only a module that did not run. Findings sit under **Found** by shape: ■ blocking, ▲ warning, ◇ info. Passed is a check stroke; not checked a dashed ring; failed to run a crossed square. Every shape differs in outline, not just fill, and always carries a label. Progress is `role="progressbar"` with `aria-valuenow` = completed modules; no timers, no percentages.

**Landing.** Idle: one input ("Repository or website URL"), one button, the precision line. Example chips use public repositories only (the private `crclabs-hq/gatetest` chip at `playground/page.tsx:130` and `scan/preview/page.tsx:27` goes), and a chip click starts the scan. Running: the box becomes the named module list. Invalid: "Not a GitHub repository or a reachable site." Private (cannot tell): "We could not read this repository. Sign in with GitHub, or run `npx -p @gatetest/cli gatetest --suite quick` locally; nothing leaves your machine." Door cards show the measured p50 per door from the admin, or "not measured"; no typed durations. The hero H1, lede and precision-line wording are brand copy and wait on Craig (Boss Rule #8).

**Result (`/scan?s=`).** Header: repo, commit, engine version, report id, server and browser time. Three columns: **Checked**, **Found**, **Not checked**.

- **Coverage line**, rendered from `site-stats.json` (`total`, `suites.full`) and the stream, never typed. The free scan runs 4 modules; an account runs the `full` suite (89 today), so an account adds **at most 85**; the other **33** never run on a repository scan (live-site, WordPress, CI-only). Copy: "4 of 122 modules ran. 118 did not: up to 85 more run with an account; 33 never run on a repository scan." Saying how many of the 85 apply to *this* repo needs an applicability field on each `module:locked` event, which the stream does not carry today; that engine work is PR7. Until it lands, the line says "applicability to this repo not yet known", never a split we did not compute.
- **Lint is labelled for what it is.** The hosted `lint` (`lib/scan-modules/static-quality.ts:140`) is pattern rules over fetched text: no imports, no child process, no ESLint, so it does not execute repository config (critic gap 5, checked in code on 2026-10-07). The engine's `lint` (`src/modules/lint.js`) does run the repo's ESLint config and never runs on our host. The Checked row reads "lint (pattern rules)"; Not checked adds "your ESLint config: runs in the CLI and the Action, not on our host". PR6 keeps the hosted runner and adds a control pair as a regression guard.
- **Grade.** A letter grade appears **only at full module coverage and 0 blocking findings**. Partial coverage: the headline is count and scope ("0 blocking, 71 warnings in 50 of 214 files") and a dashed ring with an inner coverage arc reads "Score on scanned files: 85 / 100. Not a grade for the repo." Full coverage with blocking findings: "Grade withheld: 2 blocking", never "Grade B" beside "2 blocking".
- **Sharing.** "This link keeps the result 48 h" and Copy link render **only for public targets**. A result for a private repository (every App first scan) opens only for a session that owns the installation; `?s=` alone returns 404 or the cannot-tell state, so file paths and findings never travel with a link.
- **States: partial, full, failed, rate-limited, cannot tell.** Failed shows the visitor "GateTest's own git-host read failed. Your code was not at fault. Incident inc_… is open. Not checked: everything." Rate-limited is separate: the archive fallback allows 60 anonymous reads per hour per IP, and moving the scan into the hero sends more traffic through it, so the visitor sees "Not checked: the git host's rate limit for anonymous reads. Retry at HH:MM", no incident, and the admin counts `git-host-rate-limit`. The operator sees the 401 in the admin.
- Under Not checked: "Run the same checks locally, free: `npx -p @gatetest/cli gatetest --suite full`." Trust line: "A result with nothing in this column is one we would not trust either." The badge snippet renders only on account scans (a free scan does not update a badge; 01 §1.2 #4). Paid prompts render only when `useSalesStatus().paused === false`.

**Sign in (`/login`).** "Your scan is kept. Sign in to attach it. GitHub sign-in reads your profile and email; it reaches no repository unless the GateTest App is installed there." (The old line "No repository access is requested at sign-in" becomes false if sign-in moves onto the App, because an App user token carries the App's repository permissions; the new line is true under both options in section 4.) Rows come from `/api/auth/providers`: GitHub, Google, **Gluecron sign-in: not yet available** (a disabled, unfocusable row), "Email instead". GitLab is absent while false. States: provider error (`role="alert"`, `next` kept), email sent, "Mail is not configured on this deployment; use GitHub or Google." One sentence: "Your first sign-in creates your account." `/register` loses "Create an account" (it contradicts "no separate sign-up") and its back link names Gluecron with the other providers.

**Connect.** Each door card: measured time or "not measured", what it cannot see, one action. Before install, the GitHub card shows only the permission sentence and Install; the repository table (names, languages, file counts) appears after install, read from the installation's own repository list, because sign-in grants no access to read it. App permission sentence, imported from `src/core/github-app-permissions.js`: "Reads: contents, pull requests, checks. Writes: one commit status and one PR comment per push. Never stored: your source." The write actions in PR3b extend it in the same PR. Gluecron at equal weight: "Better together: a native merge check, one install. Not available yet. We will not send you off-site to a dead end." with Notify me, which states its storage under the button: "We keep this email only to send one message when the door opens. Unsubscribe in that message." Action: "Not yet public." `/connect/cli`: a three-step strip.

**Installed (`/github/installed`).** Five states from the record:
1. **bound**: "3 of 27 repositories queued; 24 on demand", each repo queued, running, result or skipped (`empty-repo`, `head`, `enqueue` in plain words); "live" only after a status posts; webhook off reads "PR gating is not switched on yet"; "Open result" works only for the owning session and offers no share link;
2. **partial**: "2 of 3 queued; 1 skipped: empty repository";
3. **failed:token**: "Install recorded. Scans not queued: we could not get a token for this installation. Retry";
4. **unbound**: "Install recorded on GitHub. 3 repositories queued. Confirm with GitHub that you can access this installation to see names and results." The action runs the GitHub App's own user authorization (section 4), not the sign-in OAuth App;
5. **unknown**: "We cannot tell which installation this is."

Below: the **baseline card** (real `gatetest baseline --init` transcript, or "Capture baseline" opening a baseline PR, report-only 14 days) and the opt-in **"Prove the gate"** card (a demo PR with one known error-severity finding from a non-secret rule; permission line adds "creates one branch and one PR"). Both write actions ship in PR3b with their permissions declared. No upsell while paused.

**Dashboard.** Checklist on top (four rows, section 5). Scans from every **account** source: paid, App first scans, push, claimed anonymous. CLI reports are not a source until the opt-in upload in PR11 exists; telemetry forbids repo names and findings and is never the carrier. Each row ends in its Not checked count; every Details control has `aria-controls` and `aria-expanded`. Connected installations; baseline burn-down. Load failure: "The dashboard API answered HTTP 500 at 09:21 UTC. This is not 'no scans'; we do not know. Retry." Empty: one sentence plus the scan box. The leftover POST `{email}` body and the GitHub-only fallback sign-in screen are removed (`/login` is the only sign-in screen).

## 4. Engineering corrections every PR inherits

- **Ownership, not existence.** The callback checks `installation_id` exists with the App JWT (`GET /app/installations/:id`); junk ids write nothing. `installation-store.js:90-94` never overwrites a non-null `customer_email`. Redirect first; queue in `after()`.
- **Prove ownership with the GitHub App's own user token.** `GET /user/installations` accepts only a GitHub App user-to-server token. Today's GitHub sign-in is a separate OAuth App (`api/auth/github/route.ts:51`, scope `read:user user:email`; the critic reports its client id has the `Ov23` OAuth-App prefix), so its token can never list installations and an unbound claim could never be proven. Two options; PR2b picks one and records why:
  - **(a)** keep sign-in on the OAuth App; run "claim" and install-time binding through the **GitHub App's user authorization** (the App's client id, a `state` nonce, the App callback URL), then `GET /user/installations` with that token;
  - **(b)** move GitHub sign-in onto the GitHub App. Then every sign-in token carries the App's repository permissions on installed repos, which the sign-in copy in section 3 already allows for.
- **No cross-account binding (CSRF).** With "Request user authorization during installation" ticked, an attacker can send a victim a callback URL carrying the attacker's `code` and `installation_id`. Binding therefore requires: the GitHub user id from the code exchange **equals** the GitHub identity of the signed-in session (or the session is new and takes that identity), and a `state` nonce bound to the session whenever the flow started on gatetest.io. A mismatch stores the install unbound and binds nothing.
- **Persist the outcome.** `enqueueFirstScans`'s `{queued, skipped[{repository, reason}], reason}` (today only logged, `callback/route.ts:113-118`) is written server-side as activation facts keyed by installation. `scan_queue` has no installation column; join on the `install-<id>-` event-id prefix.
- **No client-written facts**; no public POST `/api/activation`.
- **Owned status reads.** Repo names go only to the session that owns the installation; anyone else gets counts and the unbound copy (closes the IDOR).
- **Private results are owned too.** `/scan?s=` for a private target also requires a session that owns the installation; the signature alone is not enough. Share actions render for public targets only.
- **Claims never move owned data.** Claiming an anonymous scan rewrites `subject` only while it is still the anonymous token. A scan already owned by an account is **copied** to the second account, never moved.
- **Sync Rule for new App calls.** Any new write (branch, PR, contents) is declared in `src/core/github-app-permissions.js` in the same PR, with the Marketplace listing and install page, so `tests/marketplace-sync.test.js` passes. The live App config (surface 4) is a Craig item.
- **No migration framework**: `CREATE TABLE IF NOT EXISTS` in `lib/`, as today. **Redirects are 308** (`permanent: true`).
- **Baseline CI line.** `bin/gatetest-baseline.js:64` prints `node bin/gatetest.js …`, which works only inside this repo; customers get `npx -p @gatetest/cli gatetest …`.
- **CLI help count.** `bin/gatetest.js:115` says "88-module" for `--suite full`; the registry says 89. Generate the number from the registry suite, and extend `tests/module-count-sync.test.js`, which matches only three-digit counts, to two-digit suite counts.

## 5. Activation checklist and the owner view

**Record.** `activation_facts(subject, fact, source, source_id, at, not_checked jsonb, detail jsonb)`, unique on `(fact, source, source_id)`. `subject` is the account email, or the anonymous scan token until claimed; a claim rewrites the subject only while it is still that token (section 4). Anonymous facts are visitor data: they get a retention period for unclaimed rows and are disclosed on the privacy page (PR7b).

**Customer checklist.** Stripe-style, top of the dashboard until done, dismissible, never blocking; each row shows date, source door, what it unlocked, and one action when open.

| # | Fact | Evidence | Unlocks |
|---|---|---|---|
| 1 | First honest result seen | report id with non-empty `not_checked` | share (public targets), save |
| 2 | Repository connected | proven installation, or Action first run once public | push scans |
| 3 | Baseline captured | `.gatetest/baseline.json` seen by a scan; parked count, report-only date | green day one |
| 4 | First PR gated | first status on a PR, advisory or strict; offers "Prove the gate" | earned blocking |

"Teammate invited" is dropped: there is no invite system. It returns as row 5 in the PR that builds invites. "CLI token" is not evidence until PR11 ships an opt-in upload.

While paused, an extra line: "Paid plans are not on sale yet. Free scans, the App and the CLI are complete on their own."

**Owner view: Onboarding tab** in `AdminPanel`, same white and black tokens as the admin:
- per-door funnel (7 and 30 days): started, first result, connected, baseline, gated; conversion, p50 and p90 TTFHR, share of first results with a non-empty Not checked. The CLI row reads "not tracked: reports stay on the machine" until PR11. These p50 values are what public door cards render;
- stuck list (connected with no result after 15 min; result with no save after 24 h), each with the failing step word from the record; each row is a `role="button"` with `aria-expanded` and opens **that** account's checklist, read-only, as the customer sees it;
- errors by name (a table with headers): `token`, `list-repos`, `empty-repo`, `enqueue`, `no-eligible-repos`, `git-host-401`, `git-host-rate-limit`, and **`paywall-while-paused`, which must be 0**;
- dead-end prober (hourly fetch of every outbound onboarding href, 404s with the owning file) and git-host credential health ("token rejected since 09:02 UTC");
- last 50 installs (id, account or "unclaimed", queued, skipped with reason, first status at) and door state (Gluecron "door not open", Action "not yet public").

## 6. Copy rules

1. Three states everywhere. Never "live" without a posted status; never "secure", "battle-tested", "all set".
2. Number, then scope: "0 blocking in 50 files", never "Grade B" on partial coverage or beside a blocking finding.
3. **Numbers are rendered, never typed.** Counts from `site-stats.json`; the precision line from `precision.json` at build time (current draft: "Blocking findings held to a measured ceiling on 19 pinned repositories we do not control, plus a recall floor of 40 on OWASP NodeGoat. Regenerated nightly · engine v1.62.0."; final wording is Craig's). Never call it a false-block rate; no per-rule percentages until the calibration block carries them. **Durations too:** a time on a public page is the admin p50 for that door, or "not measured". A test fails on a typed percentage, repo count or duration in onboarding copy.
4. No vendor or model names on public pages; optional AI is "bring your own key" under Advanced (renaming the key wording is Craig's call).
5. Gluecron is "better together", never "needs". No GitLab in public copy while its provider is false.
6. Every empty state: one sentence, one action.
7. Design law: identical DOM in white and black, Geist and Geist Mono, no red/orange/amber/yellow/green, severity by shape, no emoji or dingbats, targets ≥ 24 px (44 px on mobile, small buttons included).
8. Every place that stores visitor data says so where the data is entered (Notify me, anonymous scans), and the privacy page matches.

## 7. Metrics

| Metric | Target | Today |
|---|---|---|
| Landing → first honest result, anonymous | p50 < 10 s repo, < 60 s site | 3.1 s playground (not hero), 43.7 s web |
| Install → first result shown on gatetest.io | < 3 min | never shown |
| Install → baseline / → first gated PR | < 1 day / < 7 days | not measured |
| CLI first result, cold `npx` | < 60 s | inconclusive: 300 s, no output (01); rerun pending |
| First results with non-empty Not checked | 100 % | playground and web yes, App no |
| Dead-end CTAs | 0 | 5 |
| Paid prompt rendered while paused | 0 | 6 surfaces |
| Accounts with a scan shown "No scans yet" | 0 | every free user |
| Private results readable from a link alone | 0 | not measured; App first scans are private |
| Checklist completion per door; first-week return | tracked | unknown |

## 8. Ranked PRs

Each PR is small, ships alone, and carries its own proof:
- **Journeys:** Playwright in four projects, **white-1440, black-1440, white-390, black-390** (black = `colorScheme: "dark"` plus `data-theme="dark"`). Every journey also asserts no horizontal scroll, tap targets ≥ 24 px (44 px at 390), and the same DOM outline in both themes.
- **Ownership:** a browser journey cannot prove who owns what, so PR2a, 2b, 2c, 3, 3b and 9 also carry **node route tests with control pairs**: a junk installation id writes 0 rows; a non-owner cannot bind; a mismatched code exchange (the CSRF case) binds nothing; a non-null email is never overwritten; the status route returns counts only to a non-owner; a private result opened without an owning session returns 404 or cannot-tell; a claim of an already-owned scan copies, never moves; the admin tab returns 401 or 403 to a non-admin.
- **Link checks over live hrefs** run as a separate scheduled job (or an allowed-to-fail step), never the PR gate, because a live 404 elsewhere would turn every PR red.

Order is fastest activation: the install path (audit blocker 1), then the record and dashboard, then the hero.

1. **onboarding-e2e-matrix**: four Playwright projects; `e2e/helpers/onboarding.ts`; node route-test helpers; `tests/onboarding-copy-guard.test.js` (colour utilities, vendor names, typed percentages, repo counts and durations; a baseline count that only ratchets down). Deps: none.
2a. **install-callback-existence**: App-JWT existence check, `after()` redirect, no email overwrite, junk ids write nothing. Deps: 1.
2b. **install-binding**: user-to-server proof through the GitHub App's user authorization (option a or b, section 4), `state` nonce, code-exchange user id must match the session identity; CSRF control pair. Deps: 2a, and Craig's App OAuth settings.
2c. **activation-record**: `lib/activation.js` persisting the enqueue outcome; claim rewrites only an anonymous subject, otherwise copies. Deps: 2a.
3. **live-installed-page**: five states, owned status route, claim flow, private-result permalink guard, baseline card as transcript only. Deps: 2b, 2c.
3b. **app-write-actions**: "Prove the gate" (one branch, one PR, one non-secret error-severity finding that trips neither push protection nor secret scanning) and "Capture baseline (opens a PR)"; `contents: write` and `pull_requests: write` plus the new calls declared in `src/core/github-app-permissions.js`; listing and install page in the same PR; `tests/marketplace-sync.test.js` green. Deps: 3; Craig accepts the permission change on the live App.
4. **dashboard-every-source**: union of account sources (no CLI), `results` selected, error surface, `ActivationChecklist` (four rows), `aria-expanded`; POST `{email}` leftover and the GitHub-only fallback sign-in removed. Deps: 2c.
5. **hero-scan-box**: one primary action, generated precision line, header on-site; `LiveRun` removed (it still says "running" and "queued" and uses red), `preview/_components/Runs.tsx` removed or fixed (18 px links, 404 Marketplace link); a copy button on the `npx` line; `<title>` matches the H1; the chat bubble moves off the replay at 390. Submits to `/scan`. Deps: 1 and 6 (or it points at `/playground` until 6 merges). Hero H1, lede and precision line merge only after Craig signs the wording.
6. **one-scanner-and-pause**: `/scan` with 308s; the module set is the hosted pattern runners, with a control pair (a repo whose `eslint.config.js` writes a marker file: the marker never appears); timer loop and dead `lockedDelay` deleted; `useSalesStatus` on the six surfaces that ignore it; `/api/scan/preview` and `/api/scan/url` deleted or paused; private example chip removed and chips start the scan; `/web` free rows show the rule id, one module count ("20-module" vs "90+ live checks" resolved from `site-stats.json` `suites.web`), phantom `memory` row removed. Deps: 1.
7. **three-state-result-and-save**: coverage line from `site-stats.json` plus an applicability field on `module:locked` (engine work); grade rule (full coverage and 0 blocking); Found and Not checked columns; visitor-safe failed state and a separate rate-limited state (`git-host-rate-limit` counted); share actions for public targets only; badge snippet on account scans only; `next=` permalink claimed through OAuth; provider-driven sign-in rows; `/register` copy and back link. Deps: 6, 2c.
7b. **privacy-and-retention**: privacy page and `website/app/legal/_facts.js` disclose anonymous activation facts, the admin funnel and Notify me; a retention period for unclaimed facts; "We store nothing from playground scans" (`playground/page.tsx:929`) deleted; Notify me gets a store, an unsubscribe and a privacy line. Deps: 2c. **Merges only with Craig's sign-off (Boss Rule #9: users' data).**
8a. **connect-pages**: `/connect/*` with unavailable and not-yet-public states; repo table only after install; Notify me wired to 7b's store. Deps: 1, 7b.
8b. **quickstart-and-cli-lines**: quickstart rewrite (npx, baseline, demo finding verified error-severity). The deterministic path needs no key, so the `ANTHROPIC_API_KEY` step leaves the critical path and moves under Advanced as bring-your-own-key; only the env-var wording waits on Craig. Baseline CI line fixed; CLI help count generated; `module-count-sync` extended to two-digit suite counts; the onboarding link check added as a scheduled job. Deps: 1.
9. **admin-onboarding-tab**: `OnboardingTab.tsx` funnel (CLI "not tracked"), stuck list with per-account panels, errors by name with headers, prober, credential health; 401/403 route test for non-admins. Deps: 2c, 4.
10a. **geist-and-severity**: Geist via `next/font`, the `Severity` component. Deps: 1.
10b–10f. **colour-token sweep, one surface per PR**: playground, web, dashboard, scan, installed. Deps: 10a.
10g. **design-law-remainder**: "Ct" initials for Tallrig (`components/StackBar.tsx:40`, `stack/page.tsx:313`); `SiblingProducts` hard-coded `bg-white` (`:30`, `:47`); `border-warning` and the red/amber/green window dots on `/github/setup`; the 🔒 emoji at `/github/setup:162`; vendor names on `/developers:46` and `/mcp:51`; `claudeCompliance` by display name; npm keyword. Deps: 10a.
11. **cli-upload-opt-in**: an explicit `gatetest login` plus `--upload` that sends one signed report to the signed-in account, separate from telemetry and off by default; only then do CLI reports become a dashboard source and a funnel row. Deps: 2c. Design signed by Craig first (users' data).

**Craig-only (not code):**
- delete the stray `installations` row (`installation_id='1'`, `customer_email IS NULL`);
- rotate the git-host credential returning 401;
- GitHub App OAuth settings for PR2b: tick "Request user authorization (OAuth) during installation", set the App callback URL, and choose option (a) or (b) in section 4;
- accept the PR3b permission change (`contents: write`, `pull_requests: write`) on the live App config;
- make the Action repository public or mirror it;
- rule on the `ANTHROPIC_API_KEY` wording;
- agree the Gluecron copy with Gluecron;
- sign the hero H1, lede and precision-line wording (Boss Rule #8);
- pricing: `/pricing` sells "Quick Scan $29" for the same 4 modules the free scan runs; keep, change or retire it (Boss Rule #3);
- sign off PR7b (privacy copy, `_facts.js`, retention period) and the PR11 upload design (Boss Rule #9);
- confirm whether the App is still private (the API serves it publicly).

**Craig or an agent (measurement before any time is printed):**
- rerun `npx -y -p @gatetest/cli@1.62.0 gatetest --suite quick` cold on a healthy machine and record wall-clock (01 got 300 s with no output on a loaded desktop);
- walk the VS Code and MCP doors to a first finding and record the time.

## 9. Critic pass (2026-10-07): what each gap changed

| # | Gap | Where it landed |
|---|---|---|
| 1 | Claim needs an App user token; sign-in is an OAuth App | §4 options a/b; PR2b; Craig-only; sign-in copy rewritten |
| 2 | Install-callback CSRF | §4 identity match + `state`; PR2b control pair |
| 3 | Private results via `?s=` | §3 sharing; §4; PR3 and PR7; metric row |
| 4 | Claim can take an owned scan | §4 copy-not-move; §5; PR2c test |
| 5 | Playground `lint` running repo code | Checked in code: hosted lint is pattern-only and runs no config; PR6 keeps it with a control pair; labelled in the result |
| 6 | Anonymous facts vs "We store nothing" | PR7b, Craig sign-off; copy rule 8; Notify me line |
| 7 | App write actions undeclared | PR3b with permissions sync; non-secret demo finding |
| 8 | PRs too big | 2a/2b/2c, 3/3b, 8a/8b, 10a–10g |
| 9 | Playwright cannot prove ownership | §8 node route tests; link check off the PR gate |
| 10 | Unmeasured timings | §1 internal-only targets; copy rule 3; measurement tasks |
| 11 | "98 need an account" | §3 coverage line from `suites.full`; applicability in PR7 |
| 12 | CLI help "88-module" | §4; PR8b |
| 13 | Unowned measured items | PR4, PR6, PR7 |
| 14 | Home page components | PR5 |
| 15 | Design-law items | PR10g |
| 16 | Invite and CLI upload not built | Row 5 dropped; CLI out of sources until PR11 |
| 17 | Import table before install | §3 Connect; PR8a |
| 18 | Hero copy and Quick Scan pricing | Craig-only |
| 19 | Anonymous rate limit | §3 rate-limited state; admin errors |
| 20 | Dependencies | PR5 deps 6; PR3 deps 2b |
| 21 | Mock defects | `mock-final.html` fixed (44 px small buttons, Details wiring, per-row stuck panels, table headers, fictional repos, ceiling sentence, grade withheld) |
| 22 | Quickstart key step | PR8b |

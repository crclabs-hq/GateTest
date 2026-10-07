# Onboarding audit 05: synthesis

Date 2026-10-07. Code: `origin/main` `10bdbc5f`. Inputs: `01-measure.md`, `02-benchmark.md`, designers A, B and C, `04-judges.md`. Mock: `mock-final.html` (sample data only).

**Base: Designer A** (two of three judges): hero scan box, four result states, Vercel-style import, grade only at full coverage. **Grafted:** C's activation record, unbound-install state and owner row-click; B's honest Gluecron tile, visitor-safe errors, "Prove the gate", baseline transcript and sales-pause test. **Removed:** every invented number (A's per-rule decimals, B's "0 on 5 repos", C's "94.1 percent"), every live-looking dead door (A's Gluecron button, C's copyable Action line, C's GitLab kicker), and "Failed" as a heading for warnings.

North star: **time to first honest result (TTFHR)**: a result about your own code that names what was not checked.

---

## 1. Final journey per entry path

Fixed order on every path: **result, save, connect, baseline, gate, upgrade.** Sign-in is never step 1. Every door writes the same activation record (section 5).

| Door | Steps | First honest result | Target | What the card says it cannot see |
|---|---|---|---|---|
| **Hero scan box** (repo or URL) | paste, Enter | `/scan`, streamed per module | repo < 10 s, site < 60 s | private code, files past the cap, PRs |
| **GitHub App** | Install, pick repos, land on `/github/installed` | done page: queued, results, skip reasons | < 3 min | repos beyond the first 3 until asked |
| **Gluecron** (header "Install Gluecron") | on-site `/connect/gluecron` | none yet; says so; Notify me | when Gluecron ships an install path | everything, until the door opens |
| **CLI** | `npx -p @gatetest/cli gatetest --suite quick` | report ending in a Not checked block | < 60 s, no account | PRs, history, badge |
| **GitHub Action** | `/connect/action` | none yet: "Not yet public", no copyable `uses:` | first CI run once public | everything, until public |
| **VS Code / MCP** | install from listing | inline findings with Not checked | first save | repo-wide state; no gate |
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
/connect/github      import: installation, repos, detection   (/github/setup → 308)
/connect/gluecron    better-together page; unavailable + Notify me until the install path exists
/connect/cli         scan → baseline --init → --diff gate line
/connect/action      "Not yet public" until the public Action repo resolves
/connect/editor      VS Code and MCP
/github/installed    done page reading the activation record (five states)
/login?next=         the only sign-in screen
/dashboard           checklist, scans from every source, connected repos, baseline
/admin → Onboarding  website/app/admin/tabs/OnboardingTab.tsx inside AdminPanel (no new route)
```

Header: **Scan free** (primary), Connect, Pricing, **Install Gluecron** (agreed label, now on-site to `/connect/gluecron`), Sign in (to `/login`; the avatar once `/api/auth/me` answers). The hero keeps **Install the GitHub App** as the secondary action. Any new Gluecron copy is agreed with Gluecron and approved by Craig before merge.

## 3. Screens and states

**Vocabulary.** A module is **queued, running, passed, found, failed to run** or **not checked (reason)**. *Failed* means only a module that did not run. Findings sit under **Found** by shape: ■ blocking, ▲ warning, ◇ info. Passed is a check stroke; not checked a dashed ring; failed to run a crossed square. Every shape differs in outline, not just fill, and always carries a label. Progress is `role="progressbar"` with `aria-valuenow` = completed modules; no timers, no percentages.

**Landing.** Idle: one input ("Repository or website URL"), one button, the precision line. Running: the box becomes the named module list. Invalid: "Not a GitHub repository or a reachable site." Private (cannot tell): "We could not read this repository. Sign in with GitHub, or run `npx -p @gatetest/cli gatetest --suite quick` locally; nothing leaves your machine."

**Result (`/scan?s=`).** Header: repo, commit, engine version, report id, server and browser time, "This link keeps the result 48 h." Three columns: **Checked**, **Found**, **Not checked**. The coverage line comes from `site-stats.json` and the stream only: "4 of 122 modules ran. 118 did not: 98 need an account, 20 do not apply to this repo." The locked modules collapse into that line. Under Not checked: "Run the same checks locally, free: `npx -p @gatetest/cli gatetest --suite full`." A letter grade appears **only at full module coverage**; otherwise the headline is count and scope ("0 blocking, 71 warnings in 50 of 214 files") and a dashed ring with an inner coverage arc reads "Score on scanned files: 85 / 100. Not a grade for the repo." States: **partial, full, failed, cannot tell**. Failed shows the visitor "GateTest's own git-host read failed. Your code was not at fault. Incident inc_… is open. Not checked: everything." The operator sees the 401 in the admin. Trust line: "A result with nothing in this column is one we would not trust either." Paid prompts render only when `useSalesStatus().paused === false`.

**Sign in (`/login`).** "Your scan is kept. Sign in to attach it. No repository access is requested at sign-in." Rows come from `/api/auth/providers`: GitHub ("reads your email"), Google, **Gluecron sign-in: not yet available** (a disabled, unfocusable row), "Email instead". GitLab is absent while false. States: provider error (`role="alert"`, `next` kept), email sent, "Mail is not configured on this deployment; use GitHub or Google." One sentence: "Your first sign-in creates your account."

**Connect.** Each door card: time to first result, what it cannot see, one action. App permission sentence: "Reads: contents, pull requests, checks. Writes: one commit status and one PR comment per push. Never stored: your source." Gluecron at equal weight: "Better together: a native merge check, one install. Not available yet. We will not send you off-site to a dead end." with Notify me. Action: "Not yet public." `/connect/cli`: a three-step strip.

**Installed (`/github/installed`).** Five states from the record:
1. **bound**: "3 of 27 repositories queued; 24 on demand", each repo queued, running, result or skipped (`empty-repo`, `head`, `enqueue` in plain words); "live" only after a status posts; webhook off reads "PR gating is not switched on yet";
2. **partial**: "2 of 3 queued; 1 skipped: empty repository";
3. **failed:token**: "Install recorded. Scans not queued: we could not get a token for this installation. Retry";
4. **unbound**: "Install recorded on GitHub. 3 repositories queued. Sign in with GitHub to claim it and see names and results" (names only after proof, section 4);
5. **unknown**: "We cannot tell which installation this is."

Below: the **baseline card** (real `gatetest baseline --init` transcript, or "Capture baseline" opening a baseline PR, report-only 14 days) and the opt-in **"Prove the gate"** card (a demo PR with one known error-severity finding; permission line adds "creates one branch and one PR"). No upsell while paused.

**Dashboard.** Checklist on top. Scans from every source (paid, App first scans, push, claimed anonymous, CLI reports), each row ending in its Not checked count, `aria-expanded` rows. Connected installations; baseline burn-down. Load failure: "The dashboard API answered HTTP 500 at 09:21 UTC. This is not 'no scans'; we do not know. Retry." Empty: one sentence plus the scan box.

## 4. Engineering corrections every PR inherits

- **Ownership, not existence.** The callback checks `installation_id` exists with the App JWT (`GET /app/installations/:id`); junk ids write nothing. Binding to an account needs **user-to-server proof**: App user authorization during install (the callback `code`), then `GET /user/installations` contains the id. Otherwise the row is stored unbound. `installation-store.js:90-94` never overwrites a non-null `customer_email`. Redirect first; queue in `after()`.
- **Persist the outcome.** `enqueueFirstScans`'s `{queued, skipped[{repository, reason}], reason}` (today only logged, `callback/route.ts:113-118`) is written server-side as activation facts keyed by installation. `scan_queue` has no installation column; join on the `install-<id>-` event-id prefix.
- **No client-written facts**; no public POST `/api/activation`.
- **Owned status reads.** Repo names go only to the session that owns the installation; anyone else gets counts and the unbound copy (closes the IDOR).
- **No migration framework**: `CREATE TABLE IF NOT EXISTS` in `lib/`, as today. **Redirects are 308** (`permanent: true`).
- **Baseline CI line.** `bin/gatetest-baseline.js:64` prints `node bin/gatetest.js …`, which works only inside this repo; customers get `npx -p @gatetest/cli gatetest …`.

## 5. Activation checklist and the owner view

**Record.** `activation_facts(subject, fact, source, source_id, at, not_checked jsonb, detail jsonb)`, unique on `(fact, source, source_id)`. `subject` is the account email, or the anonymous scan token until claimed; claiming rewrites the subject, never duplicates.

**Customer checklist.** Stripe-style, top of the dashboard until done, dismissible, never blocking; each row shows date, source door, what it unlocked, and one action when open.

| # | Fact | Evidence | Unlocks |
|---|---|---|---|
| 1 | First honest result seen | report id with non-empty `not_checked` | share, save |
| 2 | Repository connected | proven installation, CLI token or Action first run | push scans |
| 3 | Baseline captured | `.gatetest/baseline.json` seen by a scan; parked count, report-only date | green day one |
| 4 | First PR gated | first status on a PR, advisory or strict; offers "Prove the gate" | earned blocking |
| 5 | Teammate invited | invite accepted | shared history |

While paused, an extra line: "Paid plans are not on sale yet. Free scans, the App and the CLI are complete on their own."

**Owner view: Onboarding tab** in `AdminPanel`, same white and black tokens as the admin:
- per-door funnel (7 and 30 days): started, first result, connected, baseline, gated; conversion, p50 and p90 TTFHR, share of first results with a non-empty Not checked;
- stuck list (connected with no result after 15 min; result with no save after 24 h), each with the failing step word from the record; row click shows that account's checklist read-only, as the customer sees it;
- errors by name: `token`, `list-repos`, `empty-repo`, `enqueue`, `no-eligible-repos`, `git-host-401`, and **`paywall-while-paused`, which must be 0**;
- dead-end prober (hourly fetch of every outbound onboarding href, 404s with the owning file) and git-host credential health ("token rejected since 09:02 UTC");
- last 50 installs (id, account or "unclaimed", queued, skipped with reason, first status at) and door state (Gluecron "door not open", Action "not yet public").

## 6. Copy rules

1. Three states everywhere. Never "live" without a posted status; never "secure", "battle-tested", "all set".
2. Number, then scope: "0 blocking in 50 files", never "Grade B" on partial coverage.
3. **Numbers are rendered, never typed.** Counts from `site-stats.json`; the precision line from `precision.json` at build time: "Blocking findings held to a measured ceiling on 19 pinned repositories we do not control, plus a recall floor of 40 on OWASP NodeGoat. Regenerated nightly · engine v1.62.0." Never call it a false-block rate; no per-rule percentages until the calibration block carries them. A test fails on a typed percentage or repo count in onboarding copy.
4. No vendor or model names on public pages; optional AI is "bring your own key" under Advanced (renaming the key wording is Craig's call).
5. Gluecron is "better together", never "needs". No GitLab in public copy while its provider is false.
6. Every empty state: one sentence, one action.
7. Design law: identical DOM in white and black, Geist and Geist Mono, no red/orange/amber/yellow/green, severity by shape, no emoji or dingbats, targets ≥ 24 px (44 px on mobile).

## 7. Metrics

| Metric | Target | Today |
|---|---|---|
| Landing → first honest result, anonymous | p50 < 10 s repo, < 60 s site | 3.1 s playground (not hero), 43.7 s web |
| Install → first result shown on gatetest.io | < 3 min | never shown |
| Install → baseline / → first gated PR | < 1 day / < 7 days | not measured |
| First results with non-empty Not checked | 100 % | playground and web yes, App no |
| Dead-end CTAs | 0 | 5 |
| Paid prompt rendered while paused | 0 | 6 surfaces |
| Accounts with a scan shown "No scans yet" | 0 | every free user |
| Checklist completion per door; first-week return | tracked | unknown |

## 8. Ranked PRs

Each PR is small, ships alone, and proves itself with Playwright journeys in four projects: **white-1440, black-1440, white-390, black-390** (black = `colorScheme: "dark"` plus `data-theme="dark"`). Every journey also asserts no horizontal scroll, tap targets ≥ 24 px, and the same DOM outline in both themes. Order is fastest activation: the install path (audit blocker 1), then the record and dashboard, then the hero.

1. **onboarding-e2e-matrix**: four Playwright projects; `e2e/helpers/onboarding.ts`; `tests/onboarding-copy-guard.test.js` (colour utilities, vendor names, typed percentages and repo counts; a baseline count that only ratchets down). Deps: none.
2. **safe-install-callback**: App-JWT existence check, `after()` redirect, user-to-server binding, no email overwrite, `lib/activation.js` persisting the outcome. Deps: 1.
3. **live-installed-page**: five states, owned status route, claim flow, baseline card, "Prove the gate". Deps: 2.
4. **dashboard-every-source**: union of sources, `results` selected, error surface, `ActivationChecklist`, `aria-expanded`. Deps: 2.
5. **hero-scan-box**: one primary action, generated precision line, header on-site. Deps: 1.
6. **one-scanner-and-pause**: `/scan` with 308s, timer loop deleted, `useSalesStatus` on the six surfaces that ignore it. Deps: 1.
7. **three-state-result-and-save**: coverage-first headline, Found and Not checked columns, visitor-safe errors, `next=` permalink claimed through OAuth, provider-driven sign-in rows. Deps: 6.
8. **zero-dead-ends**: `/connect/*` with unavailable and not-yet-public states, quickstart rewrite (npx, baseline, a demo finding verified error-severity), baseline CI line fixed, link check over every onboarding href. Deps: 1.
9. **admin-onboarding-tab**: `OnboardingTab.tsx` funnel, stuck list, errors by name, prober, credential health. Deps: 2, 4.
10. **onboarding-design-law**: Geist via `next/font`, `Severity` component, tokens replace colour utilities on onboarding paths, emoji out, `claudeCompliance` by display name, npm keyword. Deps: 1.

**Craig-only (not code):**
- delete the stray `installations` row (`installation_id='1'`, `customer_email IS NULL`);
- rotate the git-host credential returning 401;
- tick "Request user authorization (OAuth) during installation" on the GitHub App;
- make the Action repository public or mirror it;
- rule on the `ANTHROPIC_API_KEY` wording;
- agree the Gluecron copy with Gluecron;
- confirm whether the App is still private (the API serves it publicly).

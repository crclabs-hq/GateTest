# Onboarding audit 05: synthesis (re-run)

Date 2026-10-08. Code: `origin/main` `14d6696c`, which is what is live. It is a docs-only merge on top of `3d6650a8`, so no onboarding file differs. Inputs: `01-measure.md`, `02-benchmark.md`, designers A, B and C, and `04-judges.md`. Mock: `mock-final.html` (sample data).

**Correction to 01.** The `/web` provenance SHA `14d6696c` does resolve: it is today's `origin/main`. The measuring clone had not been fetched. That fix is dropped. What the correction does not explain is why the two provenance fields differed at measure time (`/api/platform-status` said `3d6650a8`, the `/web` `build` field said `14d6696c`). Both use the same precedence (`GIT_COMMIT`, then `build-info.json`), but `platform-status/route.ts:17` reads it once at module load and `lib/engine-build.js` reads it per call. PR 13 makes both import `engineBuild()`.

**Revision 2 (critic pass, same day).** Nineteen gaps were accepted. The biggest: the install callback design in revision 1 let a visitor claim someone else's installation (§3 Installed, PR 2). Others: false "nothing leaves your machine" copy, three mocked controls with no backend, a hand-typed permission sentence, the untouched replay on `/`, and an unowned CLI speed and severity problem. Each is folded in below. §9 lists the resolutions.

**Base: Designer A.** The judges split 1-1-1, with summed means of 22.5, 22.3 and 22.3. A is the only design that withholds the grade at partial coverage and accounts for every module that did not run, and all three judges grafted from it most.
- **From C:** one activation record, read by both the customer and the owner, and **derived on read** (no client writes).
- **From B:** the sales-pause gate, the `actionPublic` flag, the error-code map, the precision line, the demo PR and "Strict mode on". The demo PR and the strict switch show as **not available yet** until PR 14 builds their backend.

**North star.** Time to first honest result (TTFHR).

## 1. Final journey per entry path

Every path follows the same order: **result, then save, connect, baseline, gate, upgrade.** Sign-in is never the first step. A closed door shows **unavailable** with a reason. It never looks like a working link.

| Door | Steps | First honest result | Card says it cannot see | Today |
|---|---|---|---|---|
| **Hero scan box** | paste, Enter | streamed result (`/playground` for repos, `/web` for sites) | private code, files past cap, PRs, your ESLint config | no hero box |
| **Install the GitHub App** (hero, second button) | consent (with user authorization), then `/github/installed` | done page: queued repos, results, skip reasons | repos beyond the first 3 | static "GateTest is live." |
| **Install Gluecron** (header) | on-site `/connect/gluecron` | none yet. The page says so; Notify me | everything until it opens | off-site dead end |
| **CLI** | `npx -p @gatetest/cli gatetest --suite quick` | report ending in Not checked | PRs; git-history modules on a shallow clone | works, next steps stale, quick takes 17 s |
| **GitHub Action** | hidden while `actionPublic=false` | one line on `/connect`: "not yet public, use the App or CLI" | n/a | 404 |
| **VS Code / MCP** | listing, or `npx @gatetest/mcp-server` | **not walked yet** | **not walked yet** | not walked |
| **Sign in** | "Save this scan" on a result | dashboard holding that scan | n/a | empty dashboard |
| **Baseline** | card, or `gatetest baseline --init` | parked count, report-only date | n/a | wizard prints `node bin/gatetest.js` |
| **First gate** | a real PR. "Open a demo PR" is **not available yet** (PR 14) | status plus comment ending "Not checked on this PR" | n/a | not shown |
| **Paid** | only when `/api/sales-status` says `paused:false` | checkout | n/a | pause ignored on 6 surfaces |

Door cards show the admin-measured p50, or "not measured". Each card is tagged **No account** or **Account after result**. A card for a door nobody has run end to end says **not walked yet** instead of a "Cannot see" line. The VS Code and MCP first runs, the 390 px black walk and the remaining black pages are owned by the PR 1b author before PR 1b merges, and are recorded in `01-measure.md`.

**Local doors and telemetry.** The CLI and MCP send anonymous module and rule counts by default (`TELEMETRY_DEFAULT = 'on'`, `src/core/scan-telemetry.js:118`). No local card may say "nothing leaves your machine" or "results stay on your machine". The line is: "Your code stays on your machine. Anonymous module counts are sent unless `GATETEST_NO_TELEMETRY=1`."

## 2. IA and URLs

```
/                    hero: scan box + "Install the GitHub App" + npx copy; Connect row; static captured replay
/playground, /web    engines kept; hero routes repo → /playground, URL → /web; both called "free suite"
/scan/preview, /scan/url → 308 /playground; their APIs stop selling
/connect             chooser, permission sentence (rendered from github-app-permissions.js), advisory-mode line, precision table
/connect/gluecron    better together; unavailable + Notify me
/github/setup        308 → /connect ("private beta" goes: the App is public)
/github/installed    done page; shows findings only for an installation bound to the session
/login?next=&s=      the only sign-in screen
/dashboard           checklist, scans, installations, baseline
/docs/baseline       baseline → report-only until <date> → strict
/admin → Onboarding  admin/tabs/OnboardingTab.tsx
```

**Header:** Scan free (primary), Connect, Docs, **Install Gluecron** (now on-site), and Sign in (`/login`, or the avatar from `/api/auth/me`). Pricing shows only when sales are open. No link anywhere points to the private repo. No Tallrig chrome on onboarding routes: `StackBar` (with its stale "Ct" mark) and `SiblingProducts` leave `/checkout`, `/login` and `/github/installed` (PR 2 and PR 6).

## 3. Screens and states

**Legend.** Shapes differ in outline, not only fill, and each has a word beside it:
- ✓ passed
- ■ blocking
- ▲ warning
- ◇ info
- dashed ring: not checked, with a reason
- ⊠ failed to run
- dash: queued
- slashed circle: unavailable (a closed door or control). It is not the not-checked ring.

"Failed" means a module that did not run, so a result with only warnings is never headed Failed. Progress is a `role="progressbar"` element with the count of finished modules: no timer and no percentage. The module list is a **sibling** of the progressbar, referenced by `aria-describedby`, because a progressbar's children are presentational and would never be announced. Spinners stop under reduced motion.

**Landing.**
- One input, "Repository or website URL", and one Scan button. The label covers both because the hero routes URLs to `/web`. The playground's own label stops promising website URLs (PR 3).
- Example chips are public repos and start the scan.
- When running, the box becomes the named module list.
- The H1 and lede wait on Craig (Boss Rule #8).
- **The replay** (`LiveRun.tsx`, PR 1c) is a captured run and says so: "captured run, finished", no "running" or "queued" labels, the measured duration or none (not `Time: 1608ms` beside a measured 17 s), the glyph set instead of `.bad` red and `.gh-dot` amber, and the chat bubble moved clear of its label at 390.

**Result.**
- **Header:** repo, commit, engine, report id, server and browser time.
- **Headline:** coverage, then counts, e.g. "0 blocking, 71 warnings in 50 of 214 files". There is **no grade at partial coverage**. A grade appears only at full coverage with 0 blocking.
- **Three columns:**
  - Checked. A module counts as checked only if it wrote check records.
  - Found, by shape. Each finding is titled by its rule, never a generic "Accessibility issue" (PR 4a). Each has a "wrong?" control. Until PR 4c ships its backend, "wrong?" only shows the `.gatetestignore` line to copy and records nothing.
  - Not checked: the 118 modules not run, **summing exactly**, grouped by reason (free suite, needs git history, CI runner only, optional key, wrong stack, runtime worker off), plus the files past the cap and the local `npx` line with the telemetry sentence. A module that streams but leaves no result row (today: `memory`) is listed as not checked with that reason.
- **Below:** one precision line from `precision.json`, linking to `/precision`.
- **Retention:** "This link keeps the result for 48 h" (true per `api/playground/share/route.ts`). The old "We store nothing" line beside a report id is removed (PR 3).
- **States:** running, partial, full, failed, rate-limited, cannot tell.

**Errors.** Each error is one sentence, one next step with a Copy button, and its code in small type, under `role="alert"`. Raw JSON never reaches the visitor.

| Code | Sentence |
|---|---|
| `private-or-missing` | "Private repos need the GitHub App, or run it locally." |
| `host-credential` | "Our git-host read failed, not your repository." |
| `rate-limit` | Gives a retry time. |
| `timeout` | "Nothing was scored." |

No error claims that someone has been paged.

**Sign in.**
- Copy: "Signing in creates your account. Scan `scn_…` comes with you."
- Rows come from `/api/auth/providers`: GitHub, Google, and email + password, which is kept.
- Gluecron shows disabled: "Gluecron sign-in is not switched on yet." The register page's back-link names Gluecron with the same state (PR 6).
- GitLab is hidden.

**Connect.**
- Permissions: the sentence is **rendered from `src/core/github-app-permissions.js`**, never typed (Sync Rule). `tests/marketplace-sync.test.js` adds `/connect` to the pages it checks. The mock shows the shape of the rendered sentence only.
- Storage: "Never stores your source" is dropped. Findings carry file and line, and `lib/fix-recipe-store.js` keeps up to 2 KB before/after snippets from fix PRs. The replacement, "Keeps findings (file, line, rule), not a copy of your repository", ships only after PR 8a checks the `scans.results` and PR-comment payloads and the fix-recipe store, and names any snippet it finds.
- Then: "Starts in advisory mode. Nothing blocks until you set `mode: strict`."

**Installed.** This page must not trust the redirect. Revision 1 verified only that `installation_id` existed (App JWT) and minted its own signed token in the still-unauthenticated callback. Anyone could send `?installation_id=<another org's id>&setup_action=install`, get a valid token, claim that unbound install and read first-scan findings on private code. The forged request also enqueued scans on that installation's token. The design is now:
- **Binding.** An installation is bound to an account only through a user token that lists it. "Request user authorization during installation" is on, and the callback calls `GET /user/installations` with the user's token. If the id is not in that list, the result is 403, and nothing is written or enqueued.
- **Queueing.** First scans are queued from the HMAC-signed `installation.created` webhook (`lib/onboarding.js` moves there), never from the redirect.
- **Unbound view.** An installation not bound to the session shows only its repository count. No repository names, no findings, no result ids.
- **Bound view.** Reads `scan_queue` rows with `event_id` `install-<id>-*` (`lib/onboarding.js:69`). No upsell. The next card is Baseline. It is never "live" without a result id.

| State | What it says |
|---|---|
| queued | |
| partial | "2 of 3 queued; `empty-repo` skipped" |
| done | "N modules ran, k not checked" |
| failed | "scans not queued: token. Retry" |
| unbound | "3 repositories. Sign in with the GitHub account that installed it to see results." |
| no id | |

**Dashboard.** Order: checklist, then scans from every account source, then installations, then baseline.
- Each scan row has a `<button aria-expanded>` in its first cell over real `results`. Rows keep table semantics: no `role="button"` on a `<tr>`.
- Each row shows its not-checked count and its source (`stripe`, `claim` or `install`).
- Empty: the scan box inline, or "Your install queued 3 scans → view".
- Failure: "Could not load your scans (HTTP 500). Retry". It is never "No scans yet".
- The dead `{email}` body is removed (PR 7). Nothing on the dashboard uses `bg-white`; `SiblingProducts` reads tokens (PR 7).

**Baseline and gate.**
- One vocabulary.
- Burn-down: "9 parked, 7 remaining, report-only until 2026-10-22". "Switch to strict now" shows **not available yet**; today strict is set by editing `mode: strict` in config (PR 14 adds the button).
- The wizard prints the npx line.
- The PR comment ends "Would have blocked X · baselined Y · not checked Z".

**Paid.** Every upsell reads `useSalesStatus`. While sales are paused the copy is "Paid scans are paused. The free scan, App and CLI keep working.", with no `$`, no "Sign in to fix" and no "See pricing". The `/pricing` lede "charged upfront at checkout" is gated the same way (PR 5).

## 4. Activation record, checklist, owner view

`lib/activation.js` computes the record on read. Producers write only their own tables. No browser writes a fact.

| Fact | Derived from | Unknown state |
|---|---|---|
| `first_result_at` | claimed scans in `scans` (`source='claim'`); queue results for **bound** installations | n/a |
| `repo_connected_at` | `installations` bound through `GET /user/installations` | unbound: "sign in to see results" |
| `baseline_at` | push webhook sees `.gatetest/baseline.json` on the default branch | "cannot tell: no push yet" |
| `first_gate_at` | first queue row with `pull_request_number` | n/a |
| `strict_at` | `mode: strict` in config on a default-branch push | "cannot tell" |

Each fact carries `source` (the door), `result_id` and `not_checked[]`. There is no teammate fact and no CLI-upload fact, because neither has a backend.

**`scans.source`.** PR 6 is the first writer of `scans` other than the Stripe webhook. It adds `source` (`stripe` | `claim` | `install`, default `stripe` for existing rows), and every billing, usage and refund reader filters on `source='stripe'`. A claimed scan never appears in `/dashboard/usage` spend.

**Checklist.** Five rows. Each is done, pending, not applicable or cannot tell, with a date and one action:
1. First result seen.
2. Repo connected.
3. Baseline captured.
4. First PR gated. Action: "Open a PR". "Open a demo PR" is shown as not available yet until PR 14.
5. Strict mode on.

While sales are paused, a sixth line reads "Paid plans: not on sale yet". The checklist collapses once all five are done.

**Owner: Admin → Onboarding.** Same two themes, same DOM. It shows:
- A 7- and 30-day funnel per door: landing, result, sign-in, connected, baseline, gate, strict. Each step shows count, conversion, p50 and p90.
- A row click that opens the customer's checklist read-only.
- A stuck list (connected, no result after 15 minutes), named by the word the customer saw: `token`, `enqueue`, `empty-repo`, `git-host-401`.
- A dead-end prober that reports each 404 with its owning file. It runs on a schedule against live hosts; it is not a merge proof.
- Git-host credential health. Today's 401 shows here, not to visitors.
- The Gluecron Notify-me count, as demand evidence.
- Sales-pause compliance.

Any table it cannot reach shows "cannot tell".

## 5. Copy rules

1. Number, then scope. No grade at partial coverage.
2. Every result says what was not checked. A module with no check records is **not checked**.
3. Durations come from the admin p50 or read "not measured". Counts come from `site-stats.json`, precision from `precision.json`, permissions from `github-app-permissions.js`. No "N-module" or "N+" count is typed anywhere.
4. Banned: "live", "battle-tested", "private beta", emoji icons, vendor or model names. The key is called "model provider key" and is optional.
5. Gluecron is "better together", never "needs". New Gluecron copy needs Gluecron's agreement and Craig's approval. No Tallrig on onboarding pages.
6. One rule has one severity everywhere, and "quick" means one thing. The hosted free web suite is called "free suite"; "quick" is the CLI suite only. Owner: PR 12.
7. Every empty state has one sentence and one action, and never pricing.
8. No red, orange, amber, yellow or green. Meaning comes from shape plus word.
9. A local door never claims nothing leaves the machine while telemetry defaults on.
10. A control with no backend shows "not available yet" with the unavailable glyph. It is never a working-looking button.

## 6. Metrics

| Metric | Target | Today |
|---|---|---|
| TTFHR anonymous, p50/p90 per door | repo < 10 s, site < 60 s | 1.1 s playground, 41.5 s web, none from hero |
| CLI `--suite quick` wall-clock, 1-commit repo | < 15 s (Bible §9) | 17 s measured on an unhealthy machine; re-measure owed |
| Install to first result viewed | < 3 min | never |
| Results with a complete Not checked block | 100% | web counts 13 no-op modules as checked |
| Same rule, same severity on CLI, `/playground`, PR comment | 100% | console.log is error, warning or info by surface |
| Dead-end CTAs | 0 | 9, plus 4 footer links |
| Raw-JSON errors | 0 | every SSE error |
| Paid copy while paused | 0 surfaces | 6, plus late `/checkout`, plus the `/pricing` lede |

The TTFHR median is published on `/status` beside precision.

## 7. Ranked PRs

Every proof is a Playwright spec in `website/e2e/` that loops over **white and black × 1440x900 and 390x844**, and runs against **fixtures, not live hosts**. Each also asserts:
- no horizontal scroll;
- targets of at least 24 px;
- no computed warm or green colour;
- a word beside every glyph;
- **in black, no element outside `.btn.primary` has a computed background lighter than `--soft`** (this is what catches `bg-white` breaks; the colour check cannot).

Accessibility: each PR gets one manual NVDA pass recorded in its description. `@axe-core/playwright` would replace that, but it is a new dependency and waits on Craig (§8).

PRs that touch the same file merge serially, never through "Update branch".

1a. **private-links-hidden.**
   - Change: `actionPublic` flag. Hides every link to the private repo: footer, curl, `uses:`, Marketplace, sample report (`lib/sample-report.ts:17` 404).
   - Proof: with `actionPublic=false`, no rendered href on `/`, `/connect`, `/quickstart` or the footer matches the private repo, the Marketplace action or the sample-report path. Hrefs are checked against a fixture list of known routes, not fetched live.
1b. **landing-scan-box** (needs 1a).
   - Change: scan box, App button and npx Copy in the hero. Public chips start a scan. Sign in goes to `/login`. Delete `Hero.tsx` and the dead `HeroScanTabs`. Add `StateGlyph`. Remove "Nothing to log in to" (`page.tsx:90`).
   - Proof: at 390 the input is above the fold, with one primary button. A fixture scan reaches the result.
1c. **landing-replay** (needs 1b).
   - Change: `LiveRun.tsx` as in §3 Landing.
   - Proof: no warm colour on `/` (the PR 1 proof, now met rather than waived); the replay contains no "running" or "queued" text; its duration equals the fixture's or is absent; at 390 the bubble does not overlap the replay label.
2. **install-callback-and-done-page** (needs 1b and Craig's App setting, §8).
   - Change: §3 Installed. Bind only through `GET /user/installations`. First scans move to the `installation.created` webhook. Unbound shows the repository count only. Never overwrite a non-null email. Drop `StackBar` and `SiblingProducts` from `/github/installed`.
   - Proof: a **real foreign id** (fixture: the user token's list does not contain it) with a valid session returns 403, writes no row and enqueues nothing. `callback?installation_id=1` returns 403. Replaying the redirect with no webhook enqueues nothing. Fixtures cover all six states; the unbound fixture renders no repository name.
3. **scanner-progress-and-errors** (needs 1b).
   - Change: progress counts only `module:end`. The handler moves outside the parse try. Errors map to sentences. "Sign in to fix" is pause-gated. Progressbar beside the list with `aria-describedby`. Playground fixes: emoji icons ⚡🎯🔒 become glyphs; "battle-tested" (`:579`, `:838`) goes; the badge copy contradiction (`:776-783` vs `:891`) resolves to one statement; "We store nothing" is replaced by the 48 h line; the label stops promising website URLs.
   - Proof: `aria-valuenow` never exceeds finished modules and never decreases. An error fixture shows no `{`. The module names are in the accessible description of the progressbar.
4a. **web-not-checked** (needs 3).
   - Change: `/web` marks no-record modules as not checked and skips runtime modules while the worker is off. Issues are titled by rule. `memory` gets a result row or is listed as not checked. The scan ticker drops `bg-white` (`url-scan-flow-progress.tsx:9,91`).
   - Proof: a **recorded SSE fixture** of example.com; the asserted checked count equals the number of modules with check records in that fixture (5 at measure time), not a typed 6.
4b. **not-checked-grouping** (needs 4a).
   - Change: the 118 grouped by reason from module metadata. No partial grade. The precision line.
   - Proof: the groups sum to `122 − ran`. The partial fixture shows no "of 100" and no grade.
4c. **dispute-link** (needs 4b).
   - Change: "wrong?" and its backend, `POST /api/findings/dispute` writing `finding_disputes` (rule id, result id, ignore line), read by the admin noise view.
   - Proof: a dispute fixture writes one row and the result shows "recorded". Until this merges, "wrong?" only shows the ignore line.
5. **sales-pause-single-gate.**
   - Change: `useSalesStatus` on all six surfaces, `/checkout` and the `/pricing` lede. The CLI upsell is gated. The retired APIs stop selling.
   - Proof: with `paused:true`, no `$`, "Unlock", "See pricing", "charged upfront" or "Sign in to fix" appears on 8 pages. With `paused:false`, the prices return.
6. **signin-saves-the-scan.**
   - Change: the callback honours `next` and claims `?s=` into `scans` with `source='claim'`. Billing and usage readers filter `source='stripe'`. One sign-in sentence. Gluecron listed with its reason, on `/login` and the register back-link. Header avatar. Drop `StackBar` and `SiblingProducts` from `/login` and `/checkout`.
   - Proof: mocked OAuth from a result returns to that result, and the dashboard lists it. A claimed scan never appears in `/dashboard/usage` spend.
7. **dashboard-activation-checklist** (needs 2 and 6).
   - Change: `lib/activation.js`. The dashboard route selects `results`, unions scans and queue rows, and returns installations. Checklist, error state, first-cell `<button aria-expanded>`. Remove the dead `{email}` body. `SiblingProducts` and the dashboard use tokens, not `bg-white`.
   - Proof: fixtures for 0/5, 401, 500 ("Could not load"), 2/5 with an unbound install, and 5/5 collapsed. The black-background assertion passes on `/dashboard`.
8a. **copy-sync-website.**
   - Change: quickstart order is npx, connect, `baseline --init`, PR; its title loses "first fix PR in 5 minutes" and the "CI goes red" line. The key moves to an optional step. Dead curl and "private beta" are removed. Add `/docs/baseline`. The `/connect` permission sentence renders from `github-app-permissions.js`. `/web` and `UrlScanFlow` import counts from `site-stats.json` ("20-module" vs "90+"). `/mcp` FAQ (`mcp/page.tsx:31,51`) loses vendor names and its 11 emoji. The `claudeCompliance` locked chip shows a neutral display name. `/developers` Copy buttons reach 24 px. `/stack` drops the Gluecron claim at `stack/page.tsx:243-245` pending approved copy.
   - Proof: `/docs/baseline` renders. No `--baseline `, `bin/gatetest.js` or unknown-route href. `tests/marketplace-sync.test.js` covers `/connect`. `tests/module-count-sync.test.js` extends to "N-module" and "N+" claims. `tests/public-copy-vendor-neutral.test.js` covers `/mcp` and the chip.
8b. **copy-sync-cli.**
   - Change: CLI "What now?" and the wizard print the npx line. CLI help imports the count instead of "88-module" (`bin/gatetest.js:115`). npm keywords `claude` and `gatecode` leave `package.json:56-57`. Local-door copy uses the telemetry sentence.
   - Proof: a **snapshot test** of help, "What now?" and wizard output. It takes effect for customers only after an npm publish (Craig: "publish npm"), so there is no live proof.
9. **gluecron-door** (needs 1b).
   - Change: `/connect/gluecron` with `NotifySignup`. `/api/notify` has no removal path today (`lib/notify-store.js` exports only `addSignup` and `listSignups`), so this PR adds `removeSignup` and a removal route **before** topic `gluecron` joins `VALID_TOPICS`. The line under the form: "Stored only to send this one email; reply to remove." Copy approved.
   - Proof: the header link stays on-site. The page shows unavailable with Notify me and no install button. A stubbed submit confirms. A removal fixture deletes the row.
10. **onboarding-admin-tab** (needs 7).
    - Change: `OnboardingTab.tsx` and `lib/admin-onboarding.ts`. The prober runs on a schedule, not in CI.
    - Proof: identical DOM in both admin themes. A row click opens the read-only checklist. A recorded prober fixture lists the Marketplace 404 with its file. An unreachable table shows "cannot tell".
11. **cli-quick-speed.**
    - Change: when git depth is under 2, `fakeFixDetector`, `prSize` and `prQuality` are skipped and reported as "not checked: needs history". Today they take about 15 s on a 1-commit repo inside `quick`. The estimate comes from a measured p50 or is not printed (today "~0.5–1.6 s" against 17 s). "Fixable" counts only findings that have a fixer, not every warning.
    - Proof: on a 1-commit fixture, the three modules appear as not checked and `quick` finishes under 15 s, measured before and after on a healthy machine (Doctrine #14). The fixable count equals the fixture's fixer-backed findings.
12. **one-severity-map.**
    - Change: the hosted scanners import the CLI's severity map (Doctrine #4). The free web suite is called "free suite" everywhere; "quick" is the CLI suite only.
    - Proof: the same fixture through the CLI, `/playground` and the PR-comment renderer gives the same severity per rule. Secrets on the express fixture give the same count on `/playground` and the preview.
13. **one-build-stamp.**
    - Change: `/api/platform-status` imports `engineBuild()` instead of reading `GIT_COMMIT` at module load.
    - Proof: `platform-status.commit === complete.build` on a fixture build.
14. **demo-pr-and-strict-switch** (needs 7).
    - Change: "Open a demo PR" (one known blocking finding) and "Switch to strict now", with their routes. The demo PR writes a branch to the customer repo, so `contents: write` for that call is declared in `src/core/github-app-permissions.js` in the same commit (Sync Rule).
    - Proof: `tests/marketplace-sync.test.js` passes with the new call declared. A stubbed GitHub client receives exactly one branch, one file and one PR. Until this merges, both controls show "not available yet".

## 8. Craig-only

- **Make the Action public.** This flips `actionPublic`.
- **Fix the production git-host credential.** It returns 401.
- **Delete the 10-07 audit row:** `DELETE FROM installations WHERE host='github' AND installation_id='1' AND customer_email IS NULL;`
- **Approve copy:** the H1, lede and precision line; the Gluecron page (Gluecron agrees first); the key wording.
- **Edit the App description on github.com.** It says "121-module". Surface 4 cannot be edited from the repo.
- **Publish npm** after PR 8b, so the CLI copy reaches customers.
- **Approve `@axe-core/playwright`** (new dependency), or keep the manual NVDA pass per PR.
- **Decide on site-wide Geist and a `#000` black theme.** The public restyle is parked. These PRs remove banned hues and add shapes only.

**Moved off this list:** "Request user authorization during installation" is now a **prerequisite of PR 2**, not an optional Craig item. PR 2 cannot be secure without it. It is a setting on the App, so Craig turns it on, and PR 2 does not merge before it is on.

## 9. Critic resolutions (revision 2)

| # | Gap | Resolution |
|---|---|---|
| 1 | Foreign `installation_id` claim | §3 Installed, PR 2; App setting is a prerequisite |
| 2 | "Nothing leaves your machine" | §1 telemetry sentence; mock fixed; copy rule 9 |
| 3 | Demo PR, strict switch, dispute with no backend | Mock shows not available yet; PR 4c and PR 14 |
| 4 | Hand-typed permission sentence; "never stores" | PR 8a renders it; "never stores" dropped pending payload check |
| 5 | Replay on `/` | PR 1c |
| 6 | CLI speed, estimate, fixable count | PR 11; re-measure owed |
| 7 | Three severities, three "quick"s | PR 12 |
| 8 | Count drift | PR 8a and 8b; App description to Craig |
| 9 | Vendor names and emoji | PR 3, 8a, 8b; key wording stays with Craig |
| 10 | Tallrig chrome on onboarding | PR 2, 6, 7 |
| 11 | Dark proof cannot see `bg-white` | §7 black-background assertion; PR 4a ticker |
| 12 | Unowned measured findings | PR 1a, 1b, 3, 4a, 5, 6, 7, 8a |
| 13 | Claimed scans mix with paid | `scans.source`, PR 6 |
| 14 | Mock accessibility | Mock fixed; legend glyph; NVDA pass or axe (Craig) |
| 15 | Oversized PRs | 1 → 1a/1b/1c, 4 → 4a/4b/4c, 8 → 8a/8b |
| 16 | Fragile proofs | Fixtures everywhere; live prober on a schedule only |
| 17 | Notify-me storage | PR 9 adds removal first, plus the line |
| 18 | Unwalked doors | "not walked yet"; walk owner in §1 |
| 19 | Two provenance sources | PR 13 |

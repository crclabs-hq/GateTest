# Onboarding audit 01: measure (re-run)

Date: 2026-10-08. Code: `origin/main` at `3d6650a8`. Live: https://gatetest.io, and `/api/platform-status` reports commit `3d6650a8`, so the code and the live site match. No onboarding file has changed since the 2026-10-07 run at `10bdbc5f`; `git diff --stat 10bdbc5f origin/main` over every onboarding path is empty. This run re-checks the earlier findings against the live site, corrects the ones that were wrong, and fills four gaps the earlier run could not reach: CLI time to first result, the `baseline --init` wizard, a dark-theme walk, and `/github/setup`, `/quickstart` and `/scan/preview` at 390.

**Method.** The code was read from `origin/main`, extracted with `git archive`. The live site was walked with curl, and with headless Chromium (Playwright) at 1440x900 and 390x844 in light, plus 1440 in dark. No sign-ups, no OAuth completions and no form posts with personal data. The only scan inputs were public repositories (`expressjs/express`, plus the site's own example chip `crclabs-hq/gatetest`), `https://example.com`, and a throwaway 3-file local repo for the CLI. `/api/github/callback` was **not** called this run.

**Carry-over side effect.** The 10-07 run called `GET /api/github/callback?installation_id=1&setup_action=update`, which writes to the database without authentication. It was not re-checked here because there is no database access from a read-only audit. If nobody has cleaned it up: `DELETE FROM installations WHERE host='github' AND installation_id='1' AND customer_email IS NULL;`

**Machine caveat.** The measuring PC sat at 100% CPU with about 0.45 GB free RAM throughout (see `craig-pc-unstable`). So:
- Browser and CLI wall-clock times are **upper bounds**.
- Server-side numbers (curl TTFB, SSE event timestamps, engine time the page reports) are reliable.

North star: **time to first honest result (TTFHR)**. That means the time from landing on gatetest.io until the visitor sees a result about their own code that also says what was not checked.

---

## 0. Summary

| Entry path | Clicks from `/` | TTFHR measured | Verdict |
|---|---|---|---|
| Free repo scan `/playground` | Desktop: 2 (header "Scan free", "Scan Now") + paste. Mobile: 3 (menu, "Scan free", "Scan Now") + paste | **1.1 s click to result at 390**. 3.5 s from navigation. The page says "1.0s on the server, 1.7s in your browser" at 1440 | **Works, and states its coverage** ("scanned 50 of 214 files … file cap reached"). Still the only fast honest path. The progress bar is fake (§1.2), and errors now show raw JSON (§1.2). |
| Second repo scanner `/scan/preview` | Only reachable from `/developers` | 1.6 s click to result (4.1 s from navigation) | **Different numbers for the same repo**, numbers that disagree with each other on one card, timer-driven ticks, a "$29" upsell while sales are paused, and a dead curl installer. |
| Free website scan `/web` | 3 (Solutions, Websites, "Scan my site") + paste | **41.5 s** for example.com (one page). Ten fast modules finish at 3.8 s on the server, then 13 runtime-class modules take 37 s | Says "1 of 20 not checked", but **counts 13 modules that produced no check records as "checked"** (§1.4). Paywall "Unlock for $29" while sales are paused. |
| GitHub App | 1 (hero) + 2-5 on github.com | **No result ever appears on gatetest.io.** `/github/installed` is a static page | First scans are queued (`lib/onboarding.js`), but no customer surface reads them. |
| "Install Gluecron" (header + hero **primary**) | 1 | **Not reachable.** gluecron.com says it "is in pre-launch preview and is not yet operating as a customer service", and has no GateTest install path | Dead end |
| GitHub Action `uses: crclabs-hq/GateTest@v1` | copy and paste | **Fails outside the org**: the repo is private (`api.github.com/repos/crclabs-hq/GateTest` returns 404) and the Marketplace page returns 404 | Dead end |
| curl installer (Quickstart step 1, `/developers`, `/scan/preview`, `/github/setup`) | copy and paste | **404** on raw.githubusercontent.com. The script would also curl two more files from the same private repo (`integrations/scripts/install.sh:23-41`) | Dead end |
| CLI `npx -p @gatetest/cli gatetest --suite quick` | copy (no copy button in the hero) | **Works.** Warm npx cache: 70.7 s wall on the overloaded PC, 17.4 s engine time, for a 3-file repo. The CLI itself estimated "~0.5-1.6 s" | Honest. It names deferred modules (`security`). The next steps it suggests are stale (§1.6). |
| `gatetest baseline --init` | from docs only | 148 s wall (standard suite, 3 files, overloaded PC) | The wizard works, but **prints a CI line that does not exist in a customer repo** (`node bin/gatetest.js …`) |
| VS Code / Open VSX | 1 | Listings are live at 1.1.4 (2026-10-04). Not installed | Not walked |
| MCP `npx @gatetest/mcp-server` | copy and paste | Package is live. Not run | Not walked |
| Sign in | 1 ("Sign in" goes to `/dashboard`, then a 307 to `/login?next=/dashboard`) | GitHub and Google send a 307 to the provider. Gluecron and GitLab return 503. Email + password needs email confirmation | Partial |
| Dashboard | n/a | Reads only Stripe-written `scans`. Sales are paused, so **every new account sees "No scans yet"** | Dead end for every new user |
| Baseline / first gate on a PR | docs only | n/a | Three vocabularies. No surface shows a first gated PR. |
| Paid tier | n/a | `/api/sales-status` returns `paused: true` | Honoured on 4 surfaces, ignored on 6 (§1.10) |

Of eleven entry points, **one** (`/playground`) gives a fast, honest result with no account. The CLI gives an honest result but slowly, and its next steps are wrong. Both primary CTAs on the home page end in nothing a visitor can see on gatetest.io.

**What changed since the 10-07 report (corrections).**
1. `/pricing` **does** show the sales-pause notice. It is rendered client-side by `SalesPausedNotice` (`components/v2/Pricing.tsx:32`), which curl cannot see. The page lede still says "Everything is charged upfront at checkout" (`pricing/page.tsx:122-123`).
2. `/checkout?tier=quick` with no `repo` does **not** say "paused" up front. It renders "$29 · Which repository should we scan? · Continue to checkout", and the pause appears only after the POST (`checkout/page.tsx:48-52`). With `?repo=` or `?url=` it auto-starts and shows the pause right away.
3. The quickstart's "console.log is error-severity" claim is **true in the CLI** (it blocked on `src/index.js:3`). It is false on both free web scanners, which label the same finding in the same file `warning` (playground) and `info` (`/scan/preview`).
4. New this run: the playground shows errors as **raw JSON**. The footer's four Resources links all return 404. `/web` counts no-op modules as checked. The scan provenance SHA cannot be resolved. The CLI and wizard print wrong next steps. The dark theme is a tinted near-black, not black.

---

## 1. Step by step

### 1.1 Arrival: `/` (`website/app/page.tsx`)

**What the visitor sees.** Measured TTFB 0.62 s, total 1.26 s, 132 KB HTML. Page height is 8,608 px at 1440 and 11,640 px at 390.
- At 1440: the kicker `v1.62.0 · 122 modules · beta · github · gitlab · circleci · gluecron`, the H1 "122 checks, one CI gate. Fails on the diff, not the backlog.", and a lede.
- CTAs: **Install Gluecron** (primary, black), Install the GitHub App, "Quickstart, four steps", and a plain-text `npx` string (`page.tsx:59-65`).
- Header: Sign in, Install Gluecron again (`site-nav.ts:58`), and **Scan free →**.
- At 390 the above-fold CTAs are only Install Gluecron, Install the GitHub App and Quickstart. "Scan free" is inside the hamburger menu.

**Problems**
- **The hero offers no free scan.** The one fast honest path is in the header only, and on mobile it is in the menu. `components/Hero.tsx` and `HeroScanTabs` are no longer imported by any page (dead code), and the playground comment about "the home hero's 'Repository' tab" refers to a hand-off that no longer exists.
- **"Install Gluecron" is the primary CTA twice above the fold**, and goes off-site to a pre-launch product. gluecron.com links back to GateTest once, in the footer ("GateTest — CI quality gate"), and has no install path. `gluecron.com/docs/gatetest`, `/integrations/gatetest` and `/gatetest` all return 404. On gatetest.io, `/stack` says "Add GateTest to Gluecron: a push to a Gluecron repo lands on the same Signal Bus queue…" (`stack/page.tsx:243-245`) but gives no steps. The quickstart, `/developers`, `/github/setup` and the "Where it runs" table (`preview/_components/Runs.tsx:14-22`) have no Gluecron row. In practice this breaks "better together": the primary CTA sends the visitor away and nothing brings them back.
- **The lede promises "a baseline file you commit"** (`page.tsx:55`). No hero CTA leads to baseline setup.
- **The `npx` string is plain text** with no copy button (`page.tsx:64`).
- "Three artifacts. **Nothing to log in to.**" (`page.tsx:90`) sits above a header whose "Sign in" leads to a dashboard that says "Your scan history, results and usage are behind the sign-in" (`/login`).
- **The replay is honestly labelled** ("Terminal output captured 2026-09-22 …", `LiveRun.tsx:185`). Its header still says "running" (`LiveRun.tsx:119`), the PR panel says "GateTest Quality Gate — queued" (`:105`), and it shows `Time: 1608ms`, where our real quick run took 17 s of engine time. At 390 the teal chat bubble covers the "running" label.
- **"Where it runs" links to dead ends.** The GitHub Action row says "free, public and private" and links to a Marketplace URL that returns 404 (`Runs.tsx:16`).
- **Design law.** Computed `h1` font is `-apple-system, … Inter`. `document.fonts` has no Geist; the only `next/font` face is Bricolage Grotesque, opt-in via `.font-display` (`layout.tsx:14-33`). Warm colours on `/`: the replay's `.bad` red `rgb(220,38,38)` and the `.gh-dot` amber `rgb(217,119,6)`.
- The `<title>` is "CI quality gate for AI-written code"; the H1 says "122 checks, one CI gate".

### 1.2 Free repo scan: `/playground` (`website/app/playground/page.tsx`)

**Flow.** Paste a URL and press Scan Now. That sends `POST /api/playground/scan/stream` and receives SSE events (`start`, 4× `module:end`, 118× `module:locked`, then `complete`). The result renders, and a signed `?s=` permalink is pushed to the address bar.

**Measured**
- **expressjs/express at 390:** loaded at 1.92 s, click at 2.34 s, **result at 3.48 s** (1.14 s from click).
- **At 1440:** the page reported "Scan took 1.0s on the server, 1.7s in your browser".
- **Result:** "B 85/100", 0 blocking, 71 warnings. "scanned 50 of 214 files from the public default-branch archive read over HTTPS (no clone) · … file cap reached — findings in the remaining files are not reported". Also `expressjs/express @ 9efc29e (master) · scanned … · report scn_…`.

**What is good.** Real streamed events, a commit SHA, a stated scope, separate server and browser time, and signed share links. The badge snippet carries "(partial coverage)" in its own alt text when the file cap is hit (`:884-899`).

**Problems**
1. **The progress bar is fake.** `ProgressBar completed={liveModules.length + lockedModules.length}` (`:662`) counts the 118 locked modules as completed. Sampled live at 1440:
   - +0.5 s after click: "118/122 modules".
   - +1.0 s: "**122/122 modules**" (100%).
   - Then, when the result lands: "4/122 modules 3%".

   The bar fills to 100% and then drops to 3%. That is failure read as success, in miniature.
2. **Errors are shown as raw JSON.** Clicking the site's own example chip `crclabs-hq/gatetest` (`:130`) shows `{"error":"Cannot access crclabs-hq/gatetest (Could not read the file tree … GateTest's git-host credential was rejected (401 Bad credentials) — this is our configuration, not your repository; fallback git host returned 404; public archive … not foun…` in both the terminal and the error box.

   **Root cause:** `consumeSseStream` wraps the callback in its `JSON.parse` try (`components/url-scan-flow-sse.ts:17-25`). The playground's `error` handler throws on purpose (`playground/page.tsx:513-514`). The catch then re-dispatches the *raw string*, and `sseErrorReason` returns it verbatim, truncated at 300 characters. `/web` shares the same parser, so every SSE error on both scanners reaches the visitor as JSON.

   Two other problems follow:
   - **The production git-host credential returns 401.** This was confirmed again with curl. Public scans work only through the archive fallback.
   - **The visitor gets an operator diagnostic, not a next step.** The error does not say "private repos need the GitHub App".
3. **The grade is the headline on partial coverage.** "B 85/100" in a large ring; the "50 of 214 files" caveat is 11 px mono text and a trailing clause ("… on 50 of 214 files").
4. **The locked list contradicts the upsell.** 118 locked chips render, including `claudeCompliance` (a vendor name), `aiHallucination` and the `wp*` modules, on a Node repo. The copy says "A full scan would check 118 more", while the paid card says "the 89-module repository suite (of the 122-module engine)".
5. **The badge copy contradicts itself.** "This free scan doesn't update a badge — an account scan does." (`:776-783`) sits beside "Shows your live GateTest grade — updates after every scan." (`:891`).
6. **"Sign in to fix" appears on every finding while sales are paused.** Six were seen on this result. "Fix This PR" is correctly gated on `!salesPaused` (`:807`), but the sign-in link next to it is not (`:816-823`). It points at `/api/auth/github` with no `next`, so after OAuth the visitor lands on `/dashboard` (`api/auth/callback/route.ts:31`), sees "No scans yet", and the result is gone.
7. **"We store nothing from playground scans"** (`:929`) sits next to `report scn_…`. The report can be recovered only through the signed URL, and the page does not say so.
8. **The label says "GitHub repository or website URL to scan"** (`:587`), but validation rejects anything that is not github.com (`:434-436`), and the error does not point to `/web`.
9. **Example chips fill the field but do not scan** (`:626`), which costs one extra click.
10. **"battle-tested" appears twice** (`:579`, `:838`).
11. **Accessibility.**
    - The only live region is the sales-pause `role="status"` (`:842`). The terminal, the result and the error box are never announced.
    - The progress bar has no `role="progressbar"` (`:289-305`).
    - The emoji card icons ⚡🎯🔒 (`:917-927`) are read aloud.
    - The three footer links are 14 px tall at both widths.
12. **Design law.** 28 red, amber, green or semantic-status utility uses in this file.
13. **Mobile.** No horizontal scroll. Height 4,011 px.

### 1.3 Second repo scanner: `/scan/preview` (`scan/preview/page.tsx`, `api/scan/preview/route.ts`)

The only links to it are on `/developers` ("Free preview scan" is that page's *primary* CTA, `developers/page.tsx:114,172`). On expressjs/express the click-to-result time was 1.6 s.

- **Fake progress.** The module list ticks on a timer spread across 10 s (`:84-93`), and `finally` marks every module done (`:103-107`).
- **The numbers disagree with each other on one card.** The header says "quick tier · 4 modules", but `modulesRun` is `["syntax","secrets","codeQuality"]` (3). The module rows say secrets "3 issues [PASS]" and codeQuality "1 issue", which sums to 4, under a headline of "**40** issues found". The top 5 shown include two codeQuality findings, not one. "[PASS]" sits next to "3 issues". `syntax` shows "[ -- ]" with no reason, although the API says `skipped`. No file-coverage line is shown.
- **Same repo, different answer from the playground.** Playground: secrets PASS (650 checks, 0 issues), lint 43 warnings, 71 warnings in total. Preview: secrets 3 issues (`.gitignore missing pattern: .env/*.pem/*.key`), 40 issues in total. One finding gets two severities: `examples/auth/index.js` console.log is **WARNING** in the playground and **INFO** here.
- **Upsells while paused.** "Showing top 5 of 40. Upgrade to Quick ($29) …" and "See full results — from $29 →" (`api/scan/preview/route.ts:257-261`). The throttle hint also says "Upgrade to Quick ($29) to remove the limit" (`:72`).
- **The "add to your CI" card offers the dead curl installer.** Its badge card repeats "updates after every scan" next to "It reads 'not scanned' until a full scan is on record".
- The example list includes the private `crclabs-hq/gatetest` (`:27`).

### 1.4 Free website scan: `/web` (`components/UrlScanFlow.tsx`, `/api/web/scan/stream`)

**Measured on https://example.com at 390:** click to "Scanned https://example.com in 41.5s". The SSE timeline from curl, timestamps from request start:
- 1.1 s: `start`.
- 3.8 s: ten modules start and end together (memory, webHeaders, tlsSecurity, cookieSecurity, accessibility, seo, performance, liveCrawler, links).
- Then the runtime-class modules run one after another: runtimeErrors 4.9 s, explorer 0 s, visualRegression 3.8 s, interactiveElements 1.4 s, apiHealth 7.6 s, performanceBudget 4.7 s, mobileRendering 5.9 s, formTesting 0.8 s, consoleErrors 1.3 s, designSystemCompliance 0.8 s, crossBrowser 6.0 s.
- 41.2 s: `complete`.

**What is good.** The progress list is driven by real stream events. "1 of 20 modules not checked: tlsSecurity" comes with a precise reason. "Runtime checks (real-browser errors, headers under load) were not run: the live-browser worker is not switched on for this deployment yet."

**Problems**
- **No-op modules count as "checked".** `complete.moduleChecks` holds check records for only 5 modules (webHeaders, cookieSecurity, accessibility, seo, links). Thirteen runtime-class modules report `status:"checked"`, 0 errors and 0 warnings, and no check records, after 37 s of work. `runtime.status` is `"unavailable"`, `reason` is `"not-configured"`. The headline nevertheless says "Score computed over **19 of 20** modules". This is the three-state honesty failure: the page says runtime checks did not run, while counting 13 runtime modules as clean. The visitor also waits about 37 of the 41 seconds for them.
- **The paywall shows during the sales pause.** "16 more issues hidden behind the full report … **Unlock for $29**" (`components/url-scan-flow-cards.tsx:323-339`). It links to `/checkout?tier=web_scan&url=…`, which auto-starts and only then says "paused". UrlScanFlow never calls `useSalesStatus`.
- **The free top issues are generic** ("Accessibility issue", "SEO issue"), even though the free checklist above them names the exact rule (`a11y:html-lang`).
- **The counts disagree:** "20-module live-site suite" vs "Powered by the GateTest engine — 90+ live checks" (`UrlScanFlow.tsx:566`). The `memory` module streams in progress but is not a result row.
- **The provenance SHA cannot be resolved.** `complete.build` is `14d6696cbc95…`, from `engineBuild()` = `process.env.GIT_COMMIT` (`lib/engine-build.js:19`). That object does not exist in the GitHub repo (`git log` reports "bad object"), while `/api/platform-status` says `3d6650a8`. A report's provenance line should name a commit the reader can find.
- **Design law.** 16 red/amber elements in the result ("Why it matters:" in `--v2-bad` red), and amber/emerald ticks in the live ticker (`url-scan-flow-progress.tsx`, 12 uses). The ticker is hard-coded `bg-white` (`url-scan-flow-progress.tsx:9,91`), which breaks the dark theme while a scan runs.
- **There is a fourth, orphaned scanner.** `/scan/url` answers 200 and nothing links to it.

### 1.5 GitHub App: hero, then github.com/apps/gatetest-hq, then `/api/github/callback`, then `/github/installed`

**Code path** (`api/github/callback/route.ts:131-150`).
1. On `setup_action=install`, it **awaits** `storeInstallation()`, an upsert into `installations`. That upsert carries a customer email only if one is already signed in (`:36-46`).
2. It then **awaits** `startFirstScans()`. That makes one token call and one list call, then two GitHub calls for each of up to 3 repos, plus `ensureScanQueueTable`.
3. Only after both does it send a 307 to `/github/installed`.

`lib/onboarding.js:18` says "NEVER BLOCK THE REDIRECT", but the redirect waits for up to about 8 sequential GitHub round trips. Not measured live, because that needs a real install.

**What the visitor gets: `/github/installed`.**
- A fully static page: "GateTest is live." (`:24`), four ✓ steps (emerald, `:46`), "Want auto-fixes too? … From $199 per scan." (`:58`), and "See Pricing" (`:64`).
- **No scans, no repo names, no link to the dashboard.** This contradicts `onboarding.js:13-14` ("results are already waiting when they land on the confirmation page").
- **Failure reads as success.** The same page appears when persistence fails, when enqueueing fails (the reason is only logged, `:114-115`), and when anyone opens `/github/installed` directly (200).
- **The upsell ignores the sales pause.**

**Results are invisible to the customer.** First scans go to `scan_queue` and come back as a commit status. `/api/dashboard` selects only from `scans` (`api/dashboard/route.ts:61-69`), and the only `INSERT INTO scans` is in `api/stripe-webhook/route.ts`. Nothing on a customer surface reads `installations` or `scan_queue`; the readers are admin, health, status and launch-metrics only.

**The install is not tied to an account.**
- The hero sends visitors straight to GitHub with no sign-in, so the normal path stores `customer_email = NULL` permanently.
- Ownership is never proven. The upsert does `COALESCE(EXCLUDED.customer_email, installations.customer_email)` (`lib/installation-store.js:84-94`), so a signed-in visitor who sends an arbitrary `installation_id` attaches it to their own email.
- `setup_action=install` with someone else's id also makes GateTest enqueue first scans using that installation's token. These are idempotent per SHA (`onboarding.js:25-28`), but unauthenticated.

**The App is public, but the site says "private beta".**
- `api.github.com/apps/gatetest-hq` returns 200 unauthenticated, created 2026-05-19. Permissions: contents, issues, pull_requests and statuses write, metadata read.
- `github.com/apps/gatetest-hq/installations/new` redirects to GitHub login, which is the normal public-App behaviour. A private App would return 404.
- Yet the site still says private beta in three places:
  - `/github/setup`: "**Private beta.** … install button currently completes only for our own organisation" (`github/setup/page.tsx:111-120`).
  - `/developers:262`.
  - The nav description: "GitHub App (private beta)" (`site-nav.ts:30`).
- The fallback that warning recommends is dead: the Marketplace Action returns 404, and the "one-line CI installer" returns 404.
- The App's public description says "**121**-module" (the site says 122).

**Two GitHub consents.** Sign-in uses an OAuth App (`client_id=Ov23…`, scope `read:user user:email`) and the install uses the GitHub App (`Iv23…`).

**Design.**
- `/github/setup` has warning/danger/success window dots (`:96-98`), a `border-warning` beta box (`:111`) with amber "Private beta." text, a 🔒 emoji (`:162`), and links under 24 px: "one-line CI installer" and "support@…" are 16 px tall.
- `/github/installed` uses emerald.
- Neither page overflows at 390.

### 1.6 CLI, baseline wizard and quickstart

**CLI, measured.** Run on a 3-file git repo containing a fake `sk_live_` string and a `console.log`.
- `npx -y -p @gatetest/cli@1.62.0 gatetest --suite quick` printed `Scanning 3 files … across 42 modules … estimated ~0.5-1.6 s`. The actual engine time was **16.6 s** cold and 17.4 s warm. The slowest were `fakeFixDetector` (6.6 s), `prSize` (5.3 s) and `prQuality` (3.3 s), all git-history modules, on a 1-commit repo.
- Warm-cache wall time was 70.7 s on the overloaded PC. The verdict was `GATE: BLOCKED`, exit 1, with `secrets` (src/index.js:1) and `codeQuality` console.log (src/index.js:3) as **errors**, plus 6 warnings.
- **Honest:** "Deferred: security — … Runs in: `gatetest --suite standard`", and `wrong? add to .gatetestignore: …` on every finding.
- **"quick" means three different things:** 42 modules in the CLI, 4 in the playground, 3 in `/scan/preview`.

**What the CLI tells the visitor to do next is stale or blocked.**
- "What now? Pick one: `gatetest --baseline` …" (`src/core/plain-summary.js:111`) uses the old vocabulary, not `gatetest baseline --init`.
- "GateTest found 8 fixable issues … → https://gatetest.io (Scan + Fix, one verified PR)" (`src/reporters/console-reporter.js:501`) is an upsell while sales are paused. The run reported 2 errors and 6 warnings; "8 fixable" counts every warning as fixable.
- "Already have an ANTHROPIC_API_KEY? Fix locally" (`:503`) and "`gatetest fix --apply` … (needs ANTHROPIC_API_KEY)" put a vendor name in the terminal output of the onboarding path.

**`gatetest baseline --init`, measured: 148 s wall.**
- **Output is good:** "Baseline captured: 9 finding(s) grandfathered", a per-module count, "Commit .gatetest/baseline.json", and a dated `{"reportOnlyUntil": "2026-10-22"}` snippet.
- **The CI line it prints does not exist in a customer repo:** `node bin/gatetest.js --suite standard --sarif --junit --parallel --project .` (`bin/gatetest-baseline.js:64`). It should be the npx form.
- **The baseline count does not match the run it is based on.** It baselined 9 findings, including `unitTests`, from a standard-suite run, while the quick run the visitor just saw showed 8.

**Quickstart: `/quickstart` (`quickstart/page.tsx`).**
- **The title promises "install to first fix PR in 5 minutes"** (`:26`). The H1 says "Add the gate to CI in four steps." A fix PR needs either a paid tier (paused) or a third-party key.
- **Step 1 returns 404:** the curl installer (`:52`). The repo is private, and the script fetches two more files from it.
- **Step 2 is "Add the ANTHROPIC_API_KEY secret"**, linking to console.anthropic.com (`:62-110`), with an amber "⚠ This is the step most people skip." (`:69`). That is a vendor name, and it makes a third-party paid key the critical path to a "first result", even though the deterministic gate needs no key. `tests/public-copy-vendor-neutral.test.js` allowlists these strings as bring-your-own-key names, so no test fails. Whether to change them is Craig's call.
- **Step 3's "console.log … error-severity. CI goes red."** (`:124-130`) holds in the CLI on `src/`. It does not hold on the free web scanners (warning or info), and App installs run in advisory mode (`github/setup/page.tsx:129`), so the check stays green.
- **The baseline section documents `gatetest --baseline`** (`:227`, `:245`), not `baseline --init`, and never mentions `report-only-until`. Across the website, `baseline --init` and `reportOnlyUntil` appear only in `/docs/configuration`. `/docs/baseline` returns 404.
- **"You're live. What's next?"** then "See pricing →" (`:264`), while sales are paused. Gluecron is never mentioned.
- **390:** no overflow. No CTA above the fold (H1 only). Height 7,178 px.

**`/developers`** repeats the dead installer (`:16`), `uses: crclabs-hq/GateTest@v1` (`:39`) and `ANTHROPIC_API_KEY` (`:46`). Its five "Copy" buttons are 16 px tall at both widths, below the 24 px minimum in WCAG 2.5.8.

### 1.7 Sign in: `/login`, `/login/password/*`, `/api/auth/*`

**Live.** `/api/auth/providers` returns `{"github":true,"gitlab":false,"google":true,"gluecron":false}`.
- GitHub: 307 to the github.com OAuth App.
- Google: 307 to accounts.google.com with `prompt=select_account`.
- `/api/auth/gluecron` and `/api/auth/gitlab`: 503.
- `/signup`: 301 to `/login`.
- `/login` lists "Sign in with Gluecron — coming soon". That is honest, but the product promoted first cannot be used to sign in.

**What works.** `next` is carried through to the provider. The 390 layout is clean.

**Problems**
- "There is no separate sign-up: the first sign-in with any provider is how an account starts" (`login/page.tsx:93-95`) sits above "Email and password", which leads to "**Create an account**" (`login/password/register/page.tsx:38`).
- The register back-link says "Sign in with GitHub or Google instead" (`:49`) and leaves out Gluecron.
- The header "Sign in" points at `/dashboard` (`site-nav.ts:54`), which costs an extra 307 (0.47-0.80 s). The header never shows a signed-in state.
- "← Back to GateTest" is 19 px tall, below the 24 px target.

### 1.8 Dashboard: `/dashboard` (`dashboard/page.tsx`, `api/dashboard/route.ts`)

Reached only after sign-in, so read from code. Live, `/dashboard`, `/dashboard/usage` and `/dashboard/intelligence` all send a 307 to `/login?next=…`, and `/account` sends a 307 to `/dashboard`.

- **Empty for every new user.** It lists only `scans` rows, which only the Stripe webhook writes. Playground, web, App first-scan, push and CLI results never appear.
- **The empty state sells plans that are not on sale.** "Scan Your First Repo" and "New Scan" go to `/#pricing` (`:149`, `:204`), not `/playground`.
- **A load failure looks like "No scans yet".** It is swallowed: "this page has no error surface" (`:77-79`, and `:62`).
- **Expanded rows are always empty.** The route's `SELECT` omits `results` (`route.ts:61-69`), and the page reads `scan.results.modules` (`:220-224`), so expanding a row always shows "Detailed module results not available" (`:335`).
- **Dead request body:** `{ email }` (`:71`), which the server ignores.
- **Nothing tells the user what is connected or what to do next:** no installations, connected repos, baseline status, API keys or next step.
- **Design and accessibility.** Light-only `bg-green-50`, `bg-red-50`, `bg-yellow-50`, `green-100` and `red-200` (`:242-245`, `:293-304`). No `aria-expanded` on the row toggles. `SiblingProducts` hard-codes `bg-white` (`components/SiblingProducts.tsx:30,47`). The Tallrig tile still shows the initials "Ct" (`components/StackBar.tsx:40`), which also renders on `/checkout`, `/login` and `/github/installed`.

### 1.9 Baseline and first gate on a PR

There are three vocabularies for "don't block yet", and no page puts them in order:
1. **`mode: strict`** to opt in to blocking. Advisory is the App default (`github/setup/page.tsx:23,129`, `github/installed/page.tsx:14`).
2. **`gatetest --baseline`** (quickstart `:227`, CLI "What now?").
3. **`gatetest baseline --init` + `reportOnlyUntil`** (the CLI wizard, and `/docs/configuration` only).

The recommended order would be: install, then the baseline wizard, then the report-only grace period, then strict.

No onboarding surface shows a first gated PR. The App path depends on the webhook and has no customer read-back. The Action and curl paths are dead.

### 1.10 Paid tier: `/api/sales-status` returns `paused: true`

| Surface | Honours the pause? |
|---|---|
| `/` pricing table (`components/v2/Pricing.tsx:32`) | **yes** (client-rendered notice) |
| `/pricing` table | **yes**. The lede "Everything is charged upfront at checkout" is not changed. The table has no buy buttons at all. |
| `/playground` upgrade card (`:841-843`) | **yes**, but "Sign in to fix" is still shown on every finding |
| `/mcp` hosted endpoint button ("not on sale yet") | **yes** |
| `/checkout?tier=…` with no repo | **late**: "$29 · Continue to checkout", then "paused" after the POST |
| `/web` "Unlock for $29" | **no**: the user finds out one click later |
| `/scan/preview` "Upgrade to Quick ($29)" / "from $29 →" | **no** |
| `/github/installed` "From $199 per scan … See Pricing" | **no** |
| `/quickstart` "See pricing →" | **no** |
| `/dashboard` "Scan Your First Repo" → `/#pricing` | **no** |
| CLI "→ gatetest.io (Scan + Fix, one verified PR)" | **no** |

The `/pricing` "See … our own repository's current full-scan findings" link (`lib/sample-report.ts:17`) goes to the private repo's Actions page, which returns 404.

---

## 2. Cross-cutting findings

**Dead links to the private repo, on every page.**
- The footer's "Resources" column: Documentation, GitHub, Changelog, Report Issue (`components/Footer.tsx:61-64`).
- Elsewhere: the curl installer in 4 places, `uses: crclabs-hq/GateTest@v1`, the Marketplace Action, and the sample report.
- `github.com/crclabs-hq/GateTest` returns 404 to the public, and so does the other owner name (`github.com/ccantynz-alt/gatetest`, and its raw `install.sh`).

**Dishonest states.**
- The playground progress goes 118 → 122/122 (100%) → 4/122.
- `/scan/preview` ticks modules on a timer.
- `/web` counts 13 no-op modules as "checked" ("19 of 20").
- `/github/installed` always says "GateTest is live."
- The dashboard shows "No scans yet" when the request failed.
- The grade is the headline at 50/214 files.
- Paywalls appear while sales are paused.
- The quickstart says "CI goes red" while App installs default to advisory.
- The `/web` provenance SHA does not exist in the repo.

**Severity drift.** One rule, three severities: console.log is an **error** in the CLI, a **warning** in the playground and **info** in `/scan/preview` (the last two on the same file, `examples/auth/index.js`). Secrets on express: 0 issues in the playground, 3 in the preview.

**Count drift.**
- "122 modules" (site).
- "121-module" (the GitHub App's own description).
- "88-module" full (CLI help, `bin/gatetest.js:115`).
- "89-module" (playground card).
- "quick" = 42 (CLI), 4 (playground), 3 (preview, which labels itself "4 modules").
- "20-module" vs "90+ live checks" (`/web`).

**Vendor names on the onboarding path.**
- Quickstart step 2 and `/developers` (`ANTHROPIC_API_KEY`, console.anthropic.com).
- `/mcp` FAQ (`mcp/page.tsx:31,51`).
- The playground locked chip `claudeCompliance`.
- The CLI end-of-run hint.
- The npm keywords `claude` and `gatecode` on `@gatetest/cli`.

**Design law.**
- **No Geist** on any public page: computed fonts are the system stack, and only Bricolage Grotesque is loaded (opt-in). Open PR #991 adds Geist for admin only.
- **Banned-hue utility uses per file:** playground 28, dashboard 14, url-scan-flow-progress 12, url-scan-flow-cards 10, github/setup 9, scan/preview 8, github/installed 7, UrlScanFlow 4, quickstart 4.
- **Severity is shown by colour and text, never by shape.**
- **Dark theme (walked this run at 1440):**
  - Structure holds on `/`, `/playground`, `/web`, `/quickstart`, `/github/*`, `/login`, `/scan/preview`, `/pricing` and `/checkout`. The only light backgrounds are the deliberately inverted primary buttons.
  - The background is `rgb(11,18,16)`, a green-tinted near-black, not black.
  - The red and amber accents carry over unchanged.
  - Light-only utilities remain in the scan ticker (`bg-white`) and on the dashboard.

**Accessibility.**
- Targets under 24 px:
  - "Copy" buttons 46x16 on `/developers`.
  - Playground footer links 14 px.
  - Setup inline links 16 px.
  - "← Back" links 19 px.
  - The home "Every repository…" link 20 px.
- Live regions: the playground has none for its result or errors. `/web`'s ticker has `role="status" aria-live="polite"`, which is good.
- No `progressbar` role anywhere.
- Emoji are read aloud: 11 on `/mcp`, 4 each on `/playground` and `/github/setup`.
- What works:
  - Real `<label>`s on the scan inputs.
  - 0 unlabelled inputs on any walked page.
  - `role="alert"` on login errors.
  - No console errors on any walked page.

**Mobile (390).**
- No horizontal page scroll on any of the 13 walked pages.
- Page heights:

  | Page | Height at 390 |
  |---|---|
  | `/` | 11,640 px |
  | `/mcp` | 10,150 px |
  | `/developers` | 9,286 px |
  | `/web` | 7,506 px |
  | `/quickstart` | 7,178 px |

- The home page has no scan CTA above the fold.
- The chat bubble overlaps the replay's status label.

---

## 3. COVERAGE

**Covered**
- **Code** (`origin/main` `3d6650a8`, extracted with `git archive`):
  - Home and nav: `page.tsx`, `components/site-nav.ts`, `components/Footer.tsx`, `layout.tsx`.
  - Home components: `preview/_components/{LiveRun,Runs,Pricing}.tsx`, `components/v2/{Pricing,SalesPausedNotice}.tsx`.
  - Free scanners: `playground/page.tsx` (scan handler, progress, result, CTAs), `components/url-scan-flow-sse.ts`, `components/sse-error-reason.js`, `api/playground/scan/stream/route.ts` (error events), `scan/preview/page.tsx`, `api/scan/preview/route.ts`.
  - Website scan: `components/UrlScanFlow.tsx`, `components/url-scan-flow-{cards,progress}.tsx`, `lib/engine-build.js`.
  - GitHub App: `github/{setup,installed}/page.tsx`, `api/github/callback/route.ts`, `lib/onboarding.js`, `lib/installation-store.js`.
  - Quickstart and docs: `quickstart/page.tsx`, `developers/page.tsx`, `mcp/page.tsx`, `stack/page.tsx`.
  - Sign in: `login/page.tsx`, `login/password/register/page.tsx`, `api/auth/callback/route.ts`.
  - Dashboard: `dashboard/page.tsx`, `api/dashboard/route.ts`, `api/dashboard/usage/route.ts` (source table).
  - Paid tier: `pricing/page.tsx`, `checkout/page.tsx`, `lib/sales-pause.js`, `lib/distribution.ts`, `lib/sample-report.ts`.
  - CLI: `bin/gatetest.js` (help, baseline dispatch), `bin/gatetest-baseline.js:64`, `src/core/plain-summary.js`, `src/reporters/console-reporter.js`, `integrations/scripts/install.sh`.
- **Live, HTTP status and timing:** 39 routes, including all `/api/auth/*` initiators.
- **Live, headless walk** (title, H1, CTAs above the fold, overflow, targets under 24 px, warm and green colour audit, fonts, emoji, vendor strings, live regions, console errors, screenshots):
  - 13 pages at 1440 and 390 in light.
  - 10 pages at 1440 in dark.
- **Live, scans:**
  - `/playground` expressjs/express at 1440 and 390, with sampled progress.
  - `/playground` private example chip, error path.
  - `/scan/preview` expressjs/express (UI and API).
  - `/web` example.com: UI at 390, plus the SSE timeline and completion payload from curl.
  - Raw SSE capture of the playground error.
- **CLI:** `@gatetest/cli@1.62.0` `--suite quick`, cold and warm, and `baseline --init`, on a local 3-file repo.
- **External:**
  - github.com/apps/gatetest-hq and api.github.com (public App record, permissions, description).
  - Repo visibility: 404.
  - Marketplace Action: 404.
  - raw install.sh: 404.
  - npm `@gatetest/cli` 1.62.0: deps, keywords, size.
  - VS Code Marketplace and Open VSX: 1.1.4.
  - gluecron.com: homepage text, GateTest links, 404 on `/docs/gatetest`, `/integrations/gatetest` and `/gatetest`.

**Not reached, and why**
- **Installing the GitHub App, the callback's real latency, and the first commit status / PR comment.** These need a GitHub account and an install. Not done on production by rule.
- **Completing GitHub, Google or password sign-in, and the signed-in dashboard, `/dashboard/usage`, `/dashboard/intelligence` and `/billing` content.** No account creation on production. The dashboard findings come from code.
- **Cleanup of the 10-07 `installations` row.** No database access in a read-only audit.
- **The playground "Sign in to fix" round trip.** It would start a real OAuth flow.
- **Clicking "Continue to checkout" or "Unlock for $29".** That would POST to `/api/checkout`. The pause behaviour comes from code (`checkout/page.tsx:48-52`) and from `/api/sales-status`.
- **VS Code extension first run and MCP server first run.** Not installed. Local load was already at 100% CPU.
- **Email delivery for register, verify and forgot.** No submission.
- **Dark theme at 390, and every page beyond the 10 walked in dark.**
- **Trustworthy CLI wall-clock.** The PC was at 100% CPU. Rerun on a healthy machine: `npx -y -p @gatetest/cli@1.62.0 gatetest --suite quick` in a fresh 3-file repo.
- **Screen-reader pass.** Only attributes were checked; no assistive technology was run.

---

## 4. Top 10 problems, ranked by damage to time-to-first-honest-result

1. **Neither primary home CTA leads to a result.**
   - "Install Gluecron" (primary, twice above the fold, `page.tsx:61`, `site-nav.ts:58`) goes to a pre-launch site with no GateTest install path. gatetest.io has no Gluecron steps (`stack/page.tsx:243-245` asserts it works and gives no steps).
   - "Install the GitHub App" ends on a static "GateTest is live." page (`github/installed/page.tsx:24`). It shows no scans, even though `lib/onboarding.js` queues them.
   - The fastest honest path, `/playground`, is not in the hero, and on mobile it is inside the menu.
2. **The self-serve CI paths are dead because the repo is private.**
   - Quickstart step 1 curl returns 404, in 4 places (`quickstart:52`, `developers:16`, `/scan/preview`, `github/setup:169`).
   - `uses: crclabs-hq/GateTest@v1` cannot resolve (`developers:39`, `Runs.tsx:16`).
   - The Marketplace Action returns 404.
   - The sample report returns 404 (`lib/sample-report.ts:17`).
   - Footer Documentation, GitHub, Changelog and Report Issue return 404 on every page (`Footer.tsx:61-64`).
   - The site's "private beta" warning sends visitors to these same dead fallbacks, while the App itself is publicly installable.
3. **Installs and results never reach the customer.**
   - The dashboard reads only Stripe-written `scans` (`api/dashboard/route.ts:61-69`), so every new account sees "No scans yet". The CTA goes to `/#pricing` (`dashboard/page.tsx:149,204`).
   - Load failures look the same as empty (`:77-79`).
   - Expanded rows are always empty because `results` is never selected.
   - App installs are stored with `customer_email = NULL` and never read on a customer surface.
4. **Progress and coverage misstate what ran.**
   - The playground bar counts locked modules as done: 118 → 122/122 → 4/122 (`playground/page.tsx:662`).
   - `/scan/preview` ticks on a timer (`:84-93`).
   - `/web` counts 13 runtime modules that recorded no checks as "checked" and says "19 of 20". The visitor waits 37 of the 41 s for them, while the page says runtime checks did not run.
   - The grade is the headline at 50/214 files.
5. **Errors reach the visitor as raw JSON with operator internals, and production's git-host credential is broken.**
   - `url-scan-flow-sse.ts:17-25` re-dispatches the raw string when a handler throws, so every SSE error on `/playground` and `/web` shows `{"error":"…"}`, truncated.
   - The site's own example chip `crclabs-hq/gatetest` fails with "GateTest's git-host credential was rejected (401 Bad credentials) — this is our configuration…".
   - Public scans quietly fall back to anonymous archive reads.
6. **The quickstart's critical path is wrong.**
   - The title promises "first fix PR in 5 minutes".
   - Step 1 returns 404.
   - Step 2 makes a third-party `ANTHROPIC_API_KEY` (console.anthropic.com) the step "most people skip". It is allowlisted in tests; changing it is Craig's call.
   - Step 3's "CI goes red" holds only in the CLI, not in App advisory mode or the web scanners.
   - Baseline uses the old `--baseline` vocabulary and never mentions `report-only-until`.
7. **The sales pause is honoured on 4 surfaces and ignored on 6, plus 1 late.** Ignored: `/web` "Unlock for $29", `/scan/preview` "$29", `/github/installed` "$199", `/quickstart` "See pricing", `/dashboard` → `/#pricing`, and the CLI "Scan + Fix" upsell. Late: `/checkout` without a repo shows "Continue to checkout" before saying "paused". The playground also still shows "Sign in to fix" on every finding (`:816-823`).
8. **The install callback writes without authentication.** `GET /api/github/callback` upserts any `installation_id`. A signed-in visitor can attach someone else's installation to their email (`installation-store.js:84-94`, `COALESCE`). An `install` action also triggers first-scan enqueues using that installation's token. The redirect waits on about 8 GitHub calls, despite "NEVER BLOCK THE REDIRECT".
9. **Four free scanners and the CLI disagree on what a first result is.**
   - "quick" is 42, 4 or 3 modules.
   - console.log is error, warning or info.
   - express secrets: 0 issues in the playground vs 3 in the preview.
   - The preview's own card contradicts itself: "4 modules" with 3 run, rows summing to 4 under "40 issues", "[PASS]" next to "3 issues".
   - "118 more" vs "89-module" vs CLI "88-module" vs App "121-module".
   - The CLI estimate is "~0.5-1.6 s"; the measured engine time was 17 s.
   - The baseline wizard prints a CI line, `node bin/gatetest.js`, that does not exist in a customer repo (`bin/gatetest-baseline.js:64`).
10. **Design-law violations on every onboarding surface.**
    - No Geist.
    - Red, amber, yellow and green severity and status colours: 96 utility uses across the onboarding files, plus the replay `.bad` and `.gh-dot`.
    - Severity is shown by colour, not shape.
    - The dark theme is a tinted near-black, not black.
    - Light-only `bg-white` and `bg-*-50` in the scan ticker and dashboard.
    - Emoji icons are read aloud.
    - Targets under 24 px: the `/developers` Copy buttons and the footer links.
    - Vendor names: quickstart, `/developers`, `/mcp`, the `claudeCompliance` chip, the CLI hint, the npm keywords.
    - The stale "Ct" mark for Tallrig.

Also noted:
- "No separate sign-up" sits above a "Create an account" form.
- The header "Sign in" costs an extra redirect and never shows a signed-in state.
- The playground label promises website URLs, then rejects them.
- "We store nothing" sits next to a report id.
- Two GitHub consents: an OAuth App for sign-in and the GitHub App for install.
- `/scan/url` is orphaned, and `components/Hero.tsx` / `HeroScanTabs` are dead code.

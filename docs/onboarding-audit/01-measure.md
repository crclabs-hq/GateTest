# Onboarding audit 01: measure

Date: 2026-10-07. Code: `origin/main` at `10bdbc5f` (worktree `GateTest-wt-onb-docs`, branch `docs/onboarding-audit`, not committed). Live: https://gatetest.io, walked with curl and a headless browser at 1440x900 and 390x844. No sign-ups and no form posts with personal data. The only inputs were public repositories (`expressjs/express`, plus the site's own example `crclabs-hq/gatetest`) and `https://example.com`.

**Side effect to clean up.** One probe, `GET /api/github/callback?installation_id=1&setup_action=update`, writes to the database. That route calls `storeInstallation()` (`website/app/api/github/callback/route.ts:147-149`) with no authentication. Production now probably has an `installations` row with `installation_id='1'`, `setup_action='update'` and no customer. Delete it with `DELETE FROM installations WHERE host='github' AND installation_id='1' AND customer_email IS NULL;`. The same open write is problem 5 in the top 10 below.

North star: **time to first honest result (TTFHR)**. That means the time from landing on gatetest.io until the visitor sees a result about their own code that also says what was not checked.

---

## 0. Summary

| Entry path | Clicks to start | TTFHR (measured) | Verdict |
|---|---|---|---|
| Free repo scan (`/playground`) | desktop: 1 (header "Scan free") + paste + 1. Mobile: 2 (menu, then "Scan free") + paste + 1 | **3.1 s** from navigation (server 0.8 s, browser 1.1 s from click) | **Works and is honest about coverage** (50 of 214 files, file cap). The best path on the site. |
| Free repo scan, second implementation (`/scan/preview`) | reached only from `/developers` | 1.6 s API | Different engine and module list, so it returns **different numbers for the same repo**. Progress is fake. |
| Free website scan (`/web`) | 2 (Solutions > Websites) + paste + 1 | first module at 4.7 s, **full result at 43.7 s** | Honest "not checked" (tlsSecurity, runtime pass off). Shows an "Unlock for $29" paywall while sales are paused. |
| GitHub App | 1 (hero) then 3-5 on GitHub | **No result on gatetest.io at all.** The confirmation page is static. | First scans are queued, but no customer surface can show them. |
| Install Gluecron (header and hero **primary**) | 1 | **Not reachable.** Sends the visitor off-site to a pre-launch product that has no GateTest install path. | Dead end |
| GitHub Action (`uses: crclabs-hq/GateTest@v1`) | copy and paste | **Fails for everyone outside the org.** The repo is private and the Marketplace link returns 404. | Dead end |
| curl installer (Quickstart step 1, `/developers`) | copy and paste | **404**: raw.githubusercontent.com on a private repo | Dead end |
| CLI `npx -p @gatetest/cli gatetest --suite quick` | copy and paste | Not measured. The local machine was overloaded and the npx run printed nothing in 300 s, so the result is inconclusive. Package 1.62.0 is live on npm (4.7 MB, 361 files). | Unverified |
| VS Code / Open VSX | 1 | Listings are live (1.1.4). The extension was not installed. | Not walked |
| MCP `npx @gatetest/mcp-server` | copy and paste | Package 1.2.1 is live. Not run. | Not walked |
| Sign in | 1 ("Sign in" goes to /dashboard, which redirects 307 to /login) | GitHub and Google send you to the provider. **Gluecron says "coming soon"** (503). Email + password needs email confirmation first. | Partial |
| Dashboard after sign-in | n/a | Shows only paid scans from Stripe. **A free user always sees "No scans yet".** | Dead end for free users |
| Baseline / first gate on a PR | docs only | n/a | Three different vocabularies for one idea |
| Paid tier | n/a | `/api/sales-status` returns `paused: true` | Only some surfaces say so |

Out of ten entry points, **one** (`/playground`) gives a fast, honest result with no account. The two primary CTAs on the home page (Install Gluecron, Install the GitHub App) end in nothing a visitor can see on gatetest.io.

---

## 1. Step by step

### 1.1 Arrival: `/` (`website/app/page.tsx`)

**What the visitor sees at 1440.** A kicker line (`v1.62.0 · 122 modules · beta · github · gitlab · circleci · gluecron`), the H1 "122 checks, one CI gate. Fails on the diff, not the backlog.", and a lede. Then four calls to action: **Install Gluecron** (primary, black), Install the GitHub App, "Quickstart, four steps", and an `npx` string that is not a link. Below them sits the LiveRun replay. The header adds Sign in, Install Gluecron again, and "Scan free →".

**Measured.** TTFB 0.76 s, total 1.32 s, 132 KB HTML. Page height is 8,622 px at 1440 and 11,723 px at 390.

**Problems**

- **The hero has no free-scan field.** "Scan free" exists only in the header (`components/site-nav.ts:59`), and on mobile it is inside the hamburger menu. The fastest honest result on the site is not offered in the hero (`page.tsx:59-65`). The playground comment says "the home hero's 'Repository' tab hands off here" (`playground/page.tsx:537-539`), but `HeroScanTabs` and `components/Hero.tsx` are no longer imported anywhere. The hand-off is dead code.
- **"Install Gluecron" appears twice above the fold and is the primary action** (`page.tsx:61`, `site-nav.ts:58`). It goes to https://gluecron.com. That site's footer calls itself "in pre-launch preview and is not yet operating as a customer service". It mentions GateTest once, in the footer, and has no path to install GateTest. No GateTest page (quickstart, developers, github/setup, dashboard) explains how to use GateTest with Gluecron. This breaks the "better together" rule in practice: the primary CTA takes a visitor away from the product and does not bring them back.
- **The hero copy promises "scored against a baseline file you commit"**, but none of the hero CTAs lead to baseline setup.
- **The `npx` string is plain text** (`page.tsx:64`). It has no copy button and is not a link.
- **LiveRun is labelled as a replay** ("Terminal output captured 2026-09-22 …", "replay"), which is honest. But its header still says "running", and the PR panel says "GateTest Quality Gate — queued".
- The **"Where it runs"** table (`preview/_components/Runs.tsx:15-21`) is the real path selector, and every link in it is **18 px tall at 390**, below the 24 px minimum target size in WCAG 2.5.8. Its GitHub Action row says "free, public and private" and links to a Marketplace URL that returns **404** (`Runs.tsx:16`).
- **Design law.** No Geist anywhere: the computed font on `h1` and `.v2-btn` is `-apple-system … Inter`, and `document.fonts` has no Geist face. The replay uses red (`.bad`, `.gh-dot`, diff `.del`).
- The page `<title>` is "CI quality gate for AI-written code"; the H1 says "122 checks, one CI gate". Minor mismatch.
- On mobile the chat bubble covers the top-right of the replay terminal, where the "running" label sits.

### 1.2 Free repo scan: `/playground` (`website/app/playground/page.tsx`)

**Flow.** Paste a URL, then Scan Now. `POST /api/playground/scan/stream` returns SSE events (`start`, `module:end` ×4, `module:locked` ×118, `complete`). The result renders and a signed permalink `?s=` is pushed to the address bar (`:174-183`).

**Measured on expressjs/express (via `?repo=`):**
- 3.06 s from navigation start to rendered result. The page reports "Scan took 0.8s on the server, 1.1s in your browser".
- Result: Grade B, 85/100, 0 blocking, 71 warnings, "scanned 50 of 214 files … file cap reached — findings in the remaining files are not reported". This is an honest scope line.

**What is good.** It streams real events rather than timers. It gives a commit SHA, timestamp and report id (`resultHeader`). It states coverage, separates server time from browser time, and uses signed share links.

**Problems**

1. **The grade is shown big on partial coverage.** "B 85/100" is the visual headline. The "50 of 214 files" caveat is 11 px mono text above it (`:690-692`) and a clause at the end of `gradeSummary`. The grade ring has no coverage state.
2. **One example repo is dead, and the error leaks internals.** The example chip `crclabs-hq/gatetest` (`:130`) is a private repo. `/scan/preview` lists it too (`scan/preview/page.tsx:27`). Live, the stream first emits all 118 `module:locked` events, so the progress bar fills, and then it errors with: *"GateTest's git-host credential was rejected (401 Bad credentials) — this is our configuration, not your repository; fallback git host returned 404; public archive … not found (404) …"*. Two problems:
   - The **production git-host credential is returning 401**. Public scans still work through the archive fallback, which hides the breakage. Anonymous tree reads are limited to 60 per hour per IP.
   - The visitor gets an operator diagnostic, not a next step.
3. **The locked list is noise, and it contradicts the paid copy.** After the result, 118 locked chips render, including `claudeCompliance` (a vendor name, against the design law), `aiHallucination`, eleven `wp*` modules and nine languages on a Node repo. The upgrade copy says "A full scan would check 118 more", but the card three lines below says paid scans run "the 89-module repository suite (of the 122-module engine)" (`:924`). One of those numbers is wrong.
4. **The badge copy contradicts itself.** "This free scan doesn't update a badge — an account scan does." (`:778-783`) sits next to "Shows your live GateTest grade — updates after every scan." (`:891`) and a ready-to-paste badge snippet for the repo that was just scanned (`:896-900`).
5. **"Sign in to fix" loses the result.** It links to `/api/auth/github` with no `next` (`:817-823`), so after GitHub OAuth the visitor lands on `/dashboard` (`api/auth/callback/route.ts:31`) with "No scans yet". The 48 h result is gone unless they copied the link. It is also offered while sales are paused, so there is nothing to fix with after signing in.
6. **"Nothing stored" vs "report id".** The empty-state card says "We store nothing from playground scans" (`:928-929`). The result shows `report scn_…`, which implies the report can be retrieved. It can only be recovered through the signed URL, and the page does not say that.
7. **The label promises URLs it rejects.** The accessible name is "GitHub repository or website URL to scan" (`:587-589`), but validation rejects anything that is not github.com (`:434-436`). The error does not point to `/web`.
8. **Example chips fill the field but do not scan** (`:626`). That is one more click than needed.
9. **"battle-tested" appears twice** (`:579`, `:838`). That is marketing copy on the one honest surface.
10. **Design law.** 27 red, amber, yellow, green or emerald colour uses (`:145-150` severity map, `:236-240` module cards, `:314-319` terminal, `:336-338` window dots). Severity is shown by colour plus a text label, not by shape. The cards use emoji icons (⚡🎯🔒) without `aria-hidden`.
11. **Accessibility.** The progress bar has no `role="progressbar"` or values (`:289-305`). The terminal does not announce lines; there is one live region on the page. The 4 example chips are 26 px tall at 390, and the related links are 14 px.
12. **Mobile (390).** No horizontal scroll. The input sits at 484 px, so it is above the fold. Page height 3,985 px.
13. **Dead code.** `lockedDelay` is incremented and never read (`:464`, `:495`).

### 1.3 Second free repo scanner: `/scan/preview` (`website/app/scan/preview/page.tsx`)

The only links to it are on `/developers` (`developers/page.tsx:114,172`).

- **Fake progress.** It ticks module names on a timer spread over 10 s, whatever the server is doing (`:84-93`). The `finally` block marks every module "done" even when the scan failed (`:106`). The panel is hidden once `loading` ends (`:197`), so the failure does not show as green afterwards, but during the request the ticks are invented.
- **Same repo, different answer.** On expressjs/express the API (1.6 s) returned 3 modules (`syntax` **skipped**, secrets, codeQuality), `total: 40`, "Showing top 5 of 40". The playground said 4 modules, syntax "184 checks passed", 71 warnings. The preview API explains that `lint` is not run on the host because it "loads your ESLint config, which is code". The playground does run a module called `lint` on the host. A developer who tries both gets two first impressions that cannot both be right.
- **Upsells while sales are paused.** The response's `nextStep` reads "Upgrade to Quick ($29) to see them all". `/api/sales-status` says paused.

### 1.4 Free website scan: `/web` (`components/UrlScanFlow.tsx`, `/api/web/scan/stream`)

**Measured on https://example.com at 390.** First module result streamed at about 4.7 s. Full result at **43.7 s** ("Scanned https://example.com in 43.7s"). Health 46/100 D, 4 errors, 15 warnings, 19 root causes.

**What is good.** "1 of 20 modules not checked: tlsSecurity" comes with a reason, and it says "Runtime checks … were not run: the live-browser worker is not switched on for this deployment yet." This is the three-state honesty the design law wants.

**Problems**

- **The paywall shows during the sales pause.** "16 more issues hidden behind the full report … **Unlock for $29**" (`components/url-scan-flow-cards.tsx:338`). UrlScanFlow never calls `useSalesStatus`, unlike the playground (`playground/page.tsx:375`). The checkout page does say "paused" after the click, so the visitor finds out one step too late.
- **The free top issues are generic.** The free rows say only "Accessibility issue" and "SEO issue", even though the free checklist above them names the exact rule (`a11y:html-lang`).
- **The module counts disagree with each other.** "20-module live-site suite" and "Powered by the GateTest engine — 90+ live checks" appear on the same page. The progress list also shows a `memory` module that is not in the results.
- **There is a third, orphaned URL scanner.** `/scan/url` (`scan/url/page.tsx`, `POST /api/scan/url`) answers 200, and no page links to it. That makes four free-scan implementations in total: `/playground`, `/scan/preview`, `/web`, `/scan/url`.
- `/web` is reached through Solutions > Websites. The header's "Scan free" goes to the repo-only playground.

### 1.5 GitHub App: hero, then github.com/apps/gatetest-hq, then `/api/github/callback`, then `/github/installed`

**Code path.** GitHub redirects to `/api/github/callback?installation_id&setup_action=install`. That calls `storeInstallation()` (an upsert into `installations`, tied to the signed-in customer only if one exists). It then **awaits** `startFirstScans()`, which makes 1 token call, 1 list call and 2 GitHub calls for each of up to 3 repos, plus a DB `CREATE TABLE IF NOT EXISTS`. Only then does it redirect 307 to `/github/installed` (`api/github/callback/route.ts:135-143`). `lib/onboarding.js:18` says "NEVER BLOCK THE REDIRECT", but the redirect waits for up to about 8 sequential GitHub API round trips. From the code, expect a 2-5 s blank wait after the visitor clicks Install on GitHub. Not measured live, because it needs an install.

**What the visitor gets: `/github/installed` (`github/installed/page.tsx`).** It is a fully static page: "GateTest is live." with a green check, four "what happens next" steps, and the upsell "Want auto-fixes too? … From $199 per scan." with See Pricing.
- `lib/onboarding.js:13-14` promises "results are already waiting when they land on the confirmation page." **The page shows no results, no queued scans, no repo names and no link to the dashboard.** It is the same "upsold auto-fixes" page that `onboarding.js:7-11` says it replaced.
- **"Live" is shown whatever happened.** Persistence failure, `enqueueFirstScans` failure (`reason` is only logged, `route.ts:114-115`), and the webhook not being live all produce the same page. Anyone can open `/github/installed` directly (200) and see "GateTest is live." This is failure read as success.
- **The upsell ignores the sales pause.** `/api/sales-status` says paused.
- The first-scan results go to the scan queue and come back as a commit status on the default-branch HEAD. **The customer's dashboard never reads them.** `/api/dashboard` selects only from `scans` (`api/dashboard/route.ts:61-70`), and the only `INSERT INTO scans` is in `api/stripe-webhook/route.ts:369`.

**Installation-to-account link.** The installation is tied to a customer only if they were signed in *before* clicking Install (`route.ts:36-46`). The home hero goes straight to GitHub with no sign-in, so the normal path stores `customer_email = NULL`. Nothing in the code ever fills it in later or reads `installations` on a customer surface: the only readers are admin health and db/init. **The install is not tied to any GateTest account.**

**Status unclear: is the App still private?** `/github/setup` says the install "currently completes only for our own organisation" (`github/setup/page.tsx:111-120`), and `/developers:262` and the nav description ("GitHub App (private beta)") say the same. But `GET https://api.github.com/apps/gatetest-hq` **unauthenticated returns 200** with the App record, and `github.com/apps/gatetest-hq` is publicly reachable. GitHub returns 404 for a private App, so the App looks public now and the private-beta warning is probably stale. Confirm with a GitHub account outside the org. The home hero shows no warning in either case.

**The fallback in that warning is dead too.** "GateTest Quality Gate Action on the GitHub Marketplace" returns **404**, and the "one-line CI installer" is the curl script that also 404s (see 1.6).

Design: `/github/setup` uses `bg-danger/80`, `bg-warning/80` and `bg-success/80` window dots (`:96-98`) and a `border-warning` beta box (`:111`). `/github/installed` uses emerald checks and window dots (`:38-46`). There is a 🔒 emoji at `:162`.

### 1.6 Quickstart: `/quickstart` (`website/app/quickstart/page.tsx`), reached from the hero's "Quickstart, four steps"

- **Step 1 is dead.** `curl -sSL https://raw.githubusercontent.com/crclabs-hq/gatetest/main/integrations/scripts/install.sh | bash` (`:52`, also `developers/page.tsx:16`) returns **404**. `crclabs-hq/GateTest` is **private** (`gh api` reports `visibility: private`). Every visitor fails at step 1.
- **Step 2 names the vendor and makes a key the critical path.** The title is "Add the ANTHROPIC_API_KEY secret", with a link to console.anthropic.com (`:62-110`). The trouble-shooting section repeats it (`:178`), and so do `developers/page.tsx:46` and `mcp/page.tsx:51`. These strings are deliberately allowlisted in `tests/public-copy-vendor-neutral.test.js:26,143` as bring-your-own-key names, so no test is broken. They still conflict with the onboarding design law ("no vendor/model names"), and changing that is a product decision for Craig. The bigger problem is structural: this is the step the page itself calls "the step most people skip". For a "first honest result" path, step 2 should not be a third-party paid key; the deterministic gate needs no key.
- **Step 3's demo bug does not do what it claims.** It says a stray `console.log` is "error-severity. CI goes red." (`:124-130`). Live, the playground reports `console.log/debug/info` as a **warning** (codeQuality), and `/scan/preview` reports it as `info`. On top of that, `/github/setup:129` says fresh installs run in advisory mode. The documented "see it work" test would most likely leave CI green with no PR, so the visitor concludes the product is broken. That is the exact failure the header comment (`:10-12`) set out to prevent.
- **The baseline section uses the old command.** It documents `gatetest --baseline` (`:226-231`), not the onboarding wizard `gatetest baseline --init` (`bin/gatetest.js:105-111`, `bin/gatetest-baseline.js`). The wizard is the one that prints the per-module count, the `reportOnlyUntil` snippet and the CI line. `report-only-until` is not mentioned on the quickstart at all. It appears only in `/docs/configuration` and the changelog.
- **"You're live. What's next?"** (`:256`) assumes success. The next CTA is "See pricing" while sales are paused.
- **Gluecron is never mentioned**, even though the header and hero sell it first.
- The CLI help says `"full" is the 88-module engine` (`bin/gatetest.js` OPTIONS). The site says 89 (`site-stats.json` suites.full) and 122 total.

### 1.7 Sign in: `/login`, `/login/password/*`, `/api/auth/*`

**Live.** `/api/auth/providers` returns `{"github":true,"gitlab":false,"google":true,"gluecron":false}`.

| Provider | Live result |
|---|---|
| GitHub | `/api/auth/github` returns 307 to github.com OAuth (scope `read:user user:email`). Uses an **OAuth App** (`Ov23…`), not the GitHub App, so sign-in and install are two separate GitHub consents. |
| Google | 307 to accounts.google.com |
| Gluecron | Listed as "Sign in with Gluecron — coming soon". `/api/auth/gluecron` returns **503**. This is honest, but the product promoted first cannot be used to sign in. |
| GitLab | Hidden; `/api/auth/gitlab` returns 503 |
| Email + password | `/login/password` → register. A confirmation email is required before the password works (`register/page.tsx:39`). Not submitted. Route answers 503 `mail_unavailable` if the mailer is unset (`api/auth/password/register/route.ts:43-44`). |

**What works.** `next` is carried through (`/login?next=/dashboard/usage` gives `/api/auth/github?next=…`). Errors use `role="alert"`. The 390 layout is clean, with 48-50 px buttons and no overflow.

**Problems**
- "**There is no separate sign-up**: the first sign-in with any provider is how an account starts" (`login/page.tsx:92-95`) sits above an "Email and password" link that leads to "**Create an account**" (`login/password/register/page.tsx:38`). The two statements contradict each other.
- The header "Sign in" points at `/dashboard` (`site-nav.ts:54`), which costs an extra 307 hop of about 1.1 s. The header never changes to show a signed-in state, because Navbar never calls `/api/auth/me`.
- The dashboard has its own sign-in fallback with **GitHub only** (`dashboard/page.tsx:100-124`). It cannot normally be reached now that the proxy redirects, but it is a second copy of the sign-in screen.
- The register page's back link says "Sign in with GitHub or Google instead" and leaves out Gluecron.

### 1.8 Dashboard: `/dashboard` (`website/app/dashboard/page.tsx`, `api/dashboard/route.ts`)

- **Free users always see an empty dashboard.** It lists only rows in `scans`, which only the Stripe webhook writes. Free playground scans (not stored), web scans, GitHub App install scans, push scans and CLI runs never appear. With sales paused, **every new account sees "No scans yet"**.
- **The empty-state CTA points at paid plans.** "Scan Your First Repo" and the header's "New Scan" link to `/#pricing` (`:149`, `:204`), not `/playground`. Those are paid tiers that are not on sale.
- **Load failure looks like "No scans yet".** A failed `/api/dashboard` call is swallowed (`:77-79`, "this page has no error surface"), and `data` stays null, so the page shows the same empty state. A 500 or 401 reads as "you have nothing".
- **Expanded details are always empty.** The route's `SELECT` does not include `results` (`api/dashboard/route.ts:62-65`), while the page reads `scan.results.modules` (`:220-224`). So expanding any scan always shows "Detailed module results not available for this scan."
- **Stale request body.** The page still POSTs `{ email }` (`:71`). The server rightly ignores it (`route.ts:5-9`), but the dead body suggests otherwise to anyone reading the client.
- **No installations, connected repos, baseline status, API keys or next step.** Nothing tells the user what is connected or what to do next.
- **Design and accessibility.** Status pills use `bg-green-50`, `bg-red-50` and `bg-yellow-50`, and the module grid uses `green-100` and `red-200` (`:240-246`, `:291-306`). These are light-only colours, so dark mode has no matching structure. Expand rows have no `aria-expanded` (`:229-233`). `SiblingProducts` hard-codes `bg-white` (`components/SiblingProducts.tsx:30,47`), which breaks dark theme. The sibling tile still shows the "Ct" initials for Tallrig (`components/StackBar.tsx:40`, `stack/page.tsx:313`).

### 1.9 Baseline and first gate on a PR

There are three vocabularies for "don't block yet":

1. **`mode: strict` in `.gatetest.json`**, with advisory as the default for App installs (`github/setup/page.tsx:23,129`, `github/installed/page.tsx:14`).
2. **`gatetest --baseline`** (quickstart `:226-231`).
3. **`gatetest baseline --init` plus `reportOnlyUntil` or `--report-only-until`** (the CLI wizard; only in `/docs/configuration`).

The home hero sells #2's idea ("a baseline file you commit"). The App install path uses #1. No page lays out the recommended order: install, then the baseline wizard, then the report-only grace period, then strict.

No onboarding surface shows a first gate on a PR. The App path depends on the webhook. The Action path is dead (private repo). The curl path is dead.

### 1.10 Paid tier

`/api/sales-status` returns `{"paused":true,"message":"Paid plans are not on sale yet …"}`.

| Surface | Respects the pause? |
|---|---|
| `/playground` upgrade card (`:841-843`) | yes |
| `/checkout?tier=…` | yes: shows the message and "Run the free scan" |
| `/pricing` | **no**: "Everything is charged upfront at checkout" over 9 tiers with no pause notice |
| `/web` result paywall "Unlock for $29" | **no** |
| `/api/scan/preview` `nextStep` "Upgrade to Quick ($29)" | **no** |
| `/github/installed` "From $199 per scan" | **no** |
| `/quickstart` "See pricing →" | **no** |
| `/dashboard` "Scan Your First Repo" → `/#pricing` | **no** |

`/pricing` also lists "Quick Scan $29" for the same 4 modules the playground runs free. "See … our own repository's current full-scan findings" links to `github.com/crclabs-hq/GateTest/actions/...`, which is **404** for the public (`lib/sample-report.*:17`, used by playground `:873` and `/pricing`).

---

## 2. Cross-cutting findings

**Honesty (dishonest states).**
- `/github/installed` always says "GateTest is live."
- The dashboard shows "No scans yet" when the request failed.
- `/scan/preview` ticks modules on a timer.
- The playground progress bar fills to 118/122 before an error.
- The playground's big grade on 50/214 files.
- Paywalls are shown while sales are paused.
- The quickstart promises "CI goes red", but the finding is a warning.

**Vendor names.**
- Quickstart and `/developers`: `ANTHROPIC_API_KEY`, console.anthropic.com.
- `/mcp` FAQ.
- The playground locked chip `claudeCompliance`.
- The npm package `@gatetest/cli` keywords include `"claude"` (`package.json:57`), shown on npmjs.com.

**Design law.**
- No Geist anywhere: not in `globals.css` or the layout, and computed fonts are the system stack.
- Red, amber, yellow, green and emerald appear across every onboarding file: playground 27 uses, url-scan-flow-progress 12, dashboard 11, scan/preview 6, installed 5, UrlScanFlow 4.
- Severity is shown by colour and text, never by shape.
- Light-only utility colours (`bg-*-50`, `bg-white`) break the matching dark theme.

**Fragmentation.**
- 4 free-scan implementations.
- 2 sign-in screens.
- 3 baseline vocabularies.
- 3 module counts: 88 in the CLI help, 89 for the site's full suite, 122 total. Plus "90+ live checks" vs "20-module live-site suite".

**Accessibility.**
- Progress bars have no `progressbar` role.
- Expandable rows have no `aria-expanded`.
- Emoji icons are announced.
- Tap targets under 24 px: the "Where it runs" links (18 px), the playground footer links (14 px).
- What works: real `<label>`s on the scan inputs, and `role="alert"` on login errors.

**Mobile (390).**
- No horizontal page scroll on `/`, `/playground`, `/login` or `/web`.
- The home page has no scan CTA above the fold; it is in the menu.
- The home page is 11.7k px tall.
- The chat bubble covers the replay status.

---

## 3. COVERAGE

**Covered**
- Code read from `origin/main` (`10bdbc5f`):
  - `page.tsx`
  - `components/site-nav.ts`, `Navbar.tsx`, `SiteChrome.tsx`
  - `preview/_components/{LiveRun,Runs}.tsx`
  - `playground/page.tsx` (full)
  - `scan/preview/page.tsx`, `scan/url/page.tsx` (head), `scan/status` (grep)
  - `web/page.tsx` and `components/UrlScanFlow.tsx` (grep)
  - `github/setup/page.tsx`, `github/installed/page.tsx`
  - `api/github/callback/route.ts`, `lib/onboarding.js`, `lib/installation-store.js` (upsert)
  - `lib/scan-worker.js` (reporting section)
  - `quickstart/page.tsx` (full)
  - `login/page.tsx`, `login/password/register/page.tsx`
  - `api/auth/{providers,callback,github}/route.ts`, `api/auth/password/register/route.ts`
  - `dashboard/page.tsx` (full), `api/dashboard/route.ts`
  - `pricing/page.tsx`
  - `bin/gatetest.js` (help, baseline), `bin/gatetest-baseline.js` (grep)
  - `src/core/github-app-permissions.js` (slug)
- Live:
  - HTTP status and timing for 27 routes.
  - `/` at 1440 and 390, `/playground` scan at 1440 (TTFHR 3.1 s), `/web` scan at 390 (43.7 s), `/login` at 390, `/pricing`, `/checkout` (paused state).
  - APIs: `/api/auth/providers`, `/api/auth/me`, `/api/sales-status`, `/api/scan/preview` (GET and POST), `/api/playground/scan/stream` (private example repo).
  - OAuth initiators: GitHub and Google 307; Gluecron and GitLab 503.
  - External: github.com/apps/gatetest-hq and api.github.com/apps, the Marketplace Action (404), raw install.sh (404), repo visibility (private), the npm `@gatetest/cli` 1.62.0 and `@gatetest/mcp-server` 1.2.1 listings, the VS Code Marketplace and Open VSX listings (1.1.4), gluecron.com.

**Not reached, and why**
- **Actually installing the GitHub App, and the callback's wait.** Needs a GitHub account and an install. Not done on production by rule.
- **Completing GitHub, Google or password sign-in, and the signed-in dashboard.** No account creation on production. Dashboard behaviour comes from code.
- **The first gate on a real PR** (App webhook, Action, commit status, PR comment). Needs an install or workflow.
- **CLI time to first result.** The local `npx` run produced no output in 300 s on an overloaded machine. Inconclusive. Rerun on a healthy machine: `npx -y -p @gatetest/cli@1.62.0 gatetest --suite quick` in a 3-file repo, and `gatetest baseline --init`.
- **VS Code extension and MCP server first run.** Not installed.
- **Email delivery for password register, verify and forgot.** No submission.
- **Dark-theme walk of each page.** Checked from code only (light-only utilities).
- **The `/github/setup`, `/quickstart` and `/scan/preview` layouts at 390.** The browser tool timed out on those calls. Overflow was not checked; code shows `overflow-x-auto` on code blocks.
- **`/dashboard/usage`, `/dashboard/intelligence`, `/account/*`, `/billing`.** Not read.

---

## 4. Top 10 problems, ranked

1. **The two primary install CTAs do not lead to a result.** "Install Gluecron" (primary, ×2 above the fold) goes to a pre-launch site with no GateTest install path, and there are no GateTest docs for Gluecron. "Install the GitHub App" ends on a static "GateTest is live." page that shows no scans, even though `onboarding.js` queues them (`page.tsx:61-62`, `site-nav.ts:58`, `github/installed/page.tsx`).
2. **The self-serve CI paths are dead because the repo is private.** This holds under both owner names: `ccantynz-alt/gatetest` also returns 404. Quickstart step 1 curl returns 404. `uses: crclabs-hq/GateTest@v1` cannot resolve outside the org. The Marketplace Action link returns 404. The "sample full report" link returns 404. These are the fallbacks the site itself recommends (`quickstart:52`, `developers:16,39`, `Runs.tsx:16`, `github/setup:115`, `lib/sample-report:17`).
3. **The dashboard is always empty for free users and hides failures.** It reads only Stripe-written `scans`. It never shows installs, App or push scans. A failed load looks like "No scans yet". The CTA goes to paid pricing. Expanded rows never have details because `results` is not selected (`dashboard/page.tsx:77-79,204,220`, `api/dashboard/route.ts:62-65`).
4. **The quickstart's critical path is wrong.** Step 2 makes an `ANTHROPIC_API_KEY` and console.anthropic.com the critical step. The vendor-copy test allowlists those strings, but they still conflict with the design law. Step 3's "console.log is error-severity, CI goes red" is false live (it is a warning or info), and installs default to advisory mode. The visitor's proof-of-life test produces nothing (`quickstart:62-130`).
5. **The install callback can bind or overwrite installations without authentication, and installs are never tied to accounts.** `GET /api/github/callback` upserts any `installation_id` with no proof of ownership. A signed-in visitor can attach someone else's installation to their email (`COALESCE(EXCLUDED.customer_email, …)`, `installation-store.js:90-94`). Nothing ever reads the mapping for customers. A normal hero install stores `customer_email = NULL` for good. This was confirmed by accident during this audit (see the side-effect note at the top).
6. **The sales pause is honoured on only 2 of 8 surfaces.** `/pricing`, the `/web` "Unlock for $29" paywall, the `/scan/preview` upsell, `/github/installed`, `/quickstart` and `/dashboard` all sell plans that are not on sale.
7. **Four free scanners give inconsistent first results.** `/playground` and `/scan/preview` give different module sets and counts for the same repo, and the preview uses timer-driven fake progress. `/web` and an orphaned `/scan/url` add two more. The hero offers none of them; "Scan free" is header-only and inside the menu on mobile.
8. **The production git-host credential returns 401, and the error is shown to visitors.** The playground's own example `crclabs-hq/gatetest` fails with "GateTest's git-host credential was rejected (401 Bad credentials) …". Public scans quietly fall back to archive reads with anonymous rate limits. The progress bar fills to 118/122 before the error.
9. **Grades are shown as headlines on partial coverage, and counts contradict each other.** "B 85/100" over 50 of 214 files. "118 more" vs "89-module suite" vs CLI help "88". "20-module" vs "90+ live checks". The badge "updates after every scan" vs "this free scan doesn't update a badge".
10. **Design-law violations across every onboarding surface.** No Geist font loaded anywhere. Red, amber, yellow and green severity and status colours throughout (playground alone has 27 uses). Severity is shown by colour, not shape. Light-only utilities break the matching dark theme (`bg-*-50`, `bg-white`). Emoji icons. Vendor names in the quickstart, `/developers`, `/mcp`, the `claudeCompliance` chip and the npm keywords. Stale "Ct" mark for Tallrig.

Also noted: the "private beta, completes only for our own org" App warning looks stale, since the GitHub API serves the App publicly. "Sign in to fix" drops the scan result (no `next`). "No separate sign-up" sits above a "Create an account" form. The baseline guidance is split across three vocabularies, and the `baseline --init` wizard is missing from the quickstart.

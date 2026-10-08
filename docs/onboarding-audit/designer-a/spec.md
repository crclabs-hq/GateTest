# Onboarding spec, Designer A: fastest honest value

Date 2026-10-08. Built on `01-measure.md` (origin/main `3d6650a8`, live matches) and `02-benchmark.md`. Lens: results before sign-up, every path ends in a real result in under two minutes, zero dead ends. Borrowed: Vercel's import and Stripe's activation checklist. Mock: `mock.html`.

North star: **time to first honest result (TTFHR)**. A result counts only when it names what was not checked. Today one of eleven entry points does that quickly (`/playground`); both primary home CTAs end in nothing visible.

## 1. Journey map per entry path

Every path ends on one result page (`/scan/r/:id`) with the same three-state panel: **checked**, **found**, **not checked**.

| Path | Steps after landing | First honest result | Target | Today |
|---|---|---|---|---|
| **Hero scan box** (repo or URL) | paste, Enter | result page, streamed per module | 10 s repo, 45 s URL | 3.5 s `/playground`, 41.5 s `/web`; no box in the hero |
| **GitHub App** | Install, pick repos, `/github/installed` | live page: queued repos, results as they land, skip reasons | 90 s | static "GateTest is live." |
| **Gluecron** | `/connect/gluecron`, OAuth, pick repos | same live page; native merge check | 90 s | off-site to a pre-launch homepage |
| **CLI** | `npx -p @gatetest/cli gatetest --suite quick` | terminal report ending in "not checked" and a save link | 60 s | works (17 s engine); next steps stale |
| **GitHub Action** | copy YAML from `/connect/action` | status and PR comment on next push | next push | 404, private repo |
| **VS Code / MCP** | install, open repo | inline findings with "not checked" | 60 s | not walked |
| **Sign in** | from a result: "Save this scan" | dashboard already holding that scan | 20 s | dashboard empty for every new account |
| **Baseline** | `gatetest baseline --init`, or "Park findings" on the dashboard | baseline file plus dated report-only window | 60 s | wizard prints a CI line no customer has |
| **First gate** | open a PR | one status, one comment, ending "not checked on this PR" | next PR | undocumented, three vocabularies |
| **Paid** | prompt on the gate: "grace ends in 3 days" | checkout, or the sales-paused notice | n/a | pause ignored on 6 surfaces |

Rule: nobody leaves without a result or a named reason.

## 2. IA and URLs

```
/                  hero = scan box; row 2 = Connect chooser, equal weight, each with a time
/scan              the one scanner (absorbs /playground, /scan/preview, /scan/url, /web; 308s)
/scan/r/:id        signed permalink, 48 h anonymous, forever once claimed
/connect           chooser, ordered by what we know (GitHub session, Gluecron session, nothing)
/connect/github    import: installation, repos, detection, Import
/connect/gluecron  same screen, Gluecron host; "better together" copy lives here
/connect/cli       npx, then baseline --init, then the npx CI line
/connect/action    YAML, or "not yet public" until the Action resolves (never 404)
/connect/editor    VS Code and MCP
/github/installed  = /connect/github/done?installation=ID, live
/login?next=       the only sign-in screen
/dashboard         checklist, every scan source, installations, baseline
/admin/onboarding  owner funnel (section 6)
```

Header: **Scan free** (primary), Connect, Pricing, Sign in (reads `/api/auth/me`). "Install Gluecron" moves from header and hero to the Connect row and `/connect/gluecron`, where it can be explained. Footer links only answer 200.

## 3. Screens and states

Every screen has idle, running, result, failed and cannot-tell states, each naming its next action. A module is **queued**, **running**, **passed**, **found**, **failed to run** or **not checked (reason)**. No percentage bar.

**Landing.** Idle: one box, placeholder `github.com/org/repo or https://your-site`; example chips start the scan. Running: the box becomes the module list. Private repo: "Sign in with GitHub to scan it, or run `npx` locally; nothing leaves your machine." Host read failure (today's 401): "Our git-host read failed; your public archive was scanned instead." Raw JSON never reaches a visitor.

**Result page.** Header: repo, commit, engine version, report id, server and browser time, a provenance SHA that resolves. Three columns: **Checked** ("50 of 214 files, free cap; 4 of 122 modules"), **Found** (by shape: ■ blocking, ▲ warning, ● info, with published precision), **Not checked** (every module not run, grouped by reason: free cap, git history, wrong stack, worker off, CI runner, optional key). A module with no check records is "not checked", never "checked, 0 issues" (`/web` counts 13 such today). At partial coverage the headline is the coverage line; a grade appears only at full coverage. Failed lists what completed. Cannot-tell offers sign-in or the CLI. Actions: Save this scan (`next=` back here), Gate this repo, Share. Paused: no "Sign in to fix", no price.

**Sign-in.** One screen: GitHub, Google, Gluecron, email. A provider reported false by `/api/auth/providers` renders disabled as "not yet available", never a live button over a 503. Copy: "Signing in creates your account. Scan `scn_…` comes with you." Errors are `role="alert"` and keep `next`.

**Connect (import).** Hosts, then repos with detection and "3 of 27 queued now, the rest on demand"; an empty repo reads "not checked: empty repo". A panel states what we read, write and never store. The done page polls `scan_queue` by installation: queued, running, done or skipped, with the `lib/onboarding.js` skip reasons in plain words. "Live" appears only after a commit status is posted. Persistence failed: "We could not record this install. Retry."

**Dashboard.** Checklist on top. **Scans**: every source in one list, each row ending with its "not checked" count; expanded rows show modules. **Connected**: installations with host and repo count. **Baseline**: parked count, report-only date. Load failure: "Could not load your scans (HTTP 500). Retry." Empty: the scan box inline plus connect buttons, never pricing.

## 4. Activation checklist

Stripe-style, on the dashboard until all five are done, dismissible, never blocking. Each item shows its timestamp when done and one action when not.

1. **First result seen**: any rendered or claimed scan.
2. **Repo connected**: an `installations` row tied to the account.
3. **Baseline captured**: `.gatetest/baseline.json` on the default branch; parked count and report-only date.
4. **First PR gated**: a status posted on a PR; advisory or strict.
5. **Teammate invited**.

While sales are paused a sixth line reads "Paid plans: not on sale yet"; no upgrade card on the path.

## 5. Copy rules

Three states everywhere. Never "live", "secure", "battle-tested" or "all set". Counts come from `site-stats.json` only: reconcile 122, 121 (App), 89 (playground), 88 (CLI); "quick" gets one meaning. One rule, one severity across CLI, scanner and PR comment. No vendor or model names on public pages or in terminal output; AI modules are "optional, bring your own model-provider key" (the allowlisted quickstart strings are Craig's call). Gluecron is "better together: one sign-in, native merge check", never "needs". Severity by shape plus label; colour never carries meaning alone.

## 6. What the owner admin sees

`/admin/onboarding`, the admin's two themes. Funnel for 7 and 30 days: landing, first result, sign-in, connected, baseline, first gate, paid; per step count, conversion, median, p90. Side panels: dead-end prober (every onboarding CTA fetched hourly; 404s with the owning file), share of first results with a non-empty "not checked", host credential health (the 401 lives here), first-scan queue depth and age, sales-pause flag and which surfaces read it. Last 50 installs: id, account or "unclaimed", queued, skipped with reason, first status time.

## 7. Metrics

| Metric | Target | Today |
|---|---|---|
| Landing to first honest result, anonymous | < 90 s (repo < 10 s) | 3.5 s playground, 41.5 s web, none from the hero |
| Install to first result on gatetest.io | < 3 min | never shown |
| First results with a truthful "not checked" list | 100 % | playground yes; web counts 13 no-op modules as checked; App none |
| Dead-end CTAs (404, or off-site with no return) | 0 | 9, incl. 4 footer links |
| Errors shown as raw JSON | 0 | every SSE error on two scanners |
| Paid copy shown while sales are paused | 0 surfaces | 6, plus `/checkout` late |

## 8. Ranked shippable PRs

1. **Hero scan box, one primary CTA.** Files: `website/app/page.tsx:59-65`, `components/site-nav.ts:54-58`, new `components/HeroScan.tsx`; delete dead `components/Hero.tsx`, `HeroScanTabs`. Proof: Playwright at 1440 and 390 asserts the input is in the first viewport and `/` has one primary button; TTFHR on `expressjs/express` under 5 s.
2. **One scanner: honest progress, honest errors, pause honoured.** Files: `scan/page.tsx` (from `playground/page.tsx`; progress counts only `module:end`, `:662`; `:816-823` gated on `!salesPaused`), 308s for the four old URLs; delete the timer at `scan/preview/page.tsx:84-107`; `url-scan-flow-sse.ts:17-25` (callback outside the parse try); `/web` marks modules without check records `not checked`; `url-scan-flow-cards.tsx:323-339` and `api/scan/preview/route.ts:257-261` read the sales pause. Proof: one repo gives identical module sets and severities on both endpoints; `grep setInterval website/app/scan` is empty; a forced SSE error renders a sentence, not `{`; paused output contains no `$`.
3. **Live installed page, safe callback.** Files: `api/github/callback/route.ts:131-150` (verify `installation_id` via `GET /app/installations/:id` with the App JWT before `storeInstallation`; `startFirstScans` in `after()` so the redirect is immediate), `lib/installation-store.js:84-94` (never overwrite a non-null `customer_email`), new `api/onboarding/status/route.ts` (reads `scan_queue`), `github/installed/page.tsx` (client poll, four states, no upsell). Proof: `curl /api/github/callback?installation_id=1&setup_action=update` returns 403 and inserts no row; fixtures render queued, done, skipped, "not switched on". Delete the audit's stray `installation_id='1'` row.
4. **Dashboard that never lies.** Files: `api/dashboard/route.ts:61-69` (select `results`; union `scans`, `scan_queue` by the account's installations, claimed anonymous scans; return `installations`), `dashboard/page.tsx:77-79,149,204,220-224` (error surface, `aria-expanded`, CTA to `/scan`), new `components/ActivationChecklist.tsx`. Proof: 401 and 500 fixtures render the error, not "No scans yet"; expanded rows show modules; checklist snapshot in both themes.
5. **Quickstart, CLI next steps, dead links.** Files: `quickstart/page.tsx:26,52,62-110,227,245,264` (step 1 `npx`, step 2 `baseline --init` with `reportOnlyUntil`, step 3 a demo finding that is error-severity in every runner, key in an optional section), `bin/gatetest-baseline.js:64` (npx CI line), `src/core/plain-summary.js:111`, `src/reporters/console-reporter.js:501-503`, `developers/page.tsx:16,39,46`, `preview/_components/Runs.tsx:16`, `github/setup/page.tsx:111-120`, `components/Footer.tsx:61-64`, `lib/sample-report.ts:17`. Proof: a test runs the engine on the demo snippet and asserts `severity === "error"`; a link-check over every onboarding `href` asserts 200 (Action and curl rows read "not yet public" until the repo is); CLI snapshot has no `$` and no vendor string.
6. **Sign-in continuity.** Files: `api/auth/callback/route.ts:31` (honour `next`, claim the `?s=` token into a `scans` row), `login/page.tsx:93-95`, `login/password/register/page.tsx:38,49` (one shared sentence, Gluecron listed), `components/Navbar.tsx` (`/api/auth/me`; Sign in → `/login`). Proof: e2e with mocked OAuth lands on the result; the dashboard lists it.
7. **Design-law pass.** Files: `layout.tsx:14-33`, `globals.css` (Geist via `next/font`; dark background `#000`), new `components/Severity.tsx` (shape plus label), tokens replace colour utilities in `playground`, `dashboard`, `github/*`, `scan/*`, `UrlScanFlow`, `url-scan-flow-progress.tsx:9,91`, `LiveRun.tsx`; emoji removed; `claudeCompliance` chip by display name; `StackBar.tsx:40`; npm keywords. Proof: Playwright asserts `h1` font starts with Geist and dark `body` is `rgb(0,0,0)`; a CI grep gate fails on warm-hue utilities under onboarding paths.
8. **Owner funnel.** Files: new `admin/onboarding/page.tsx`, `lib/admin-onboarding.ts`. Proof: fixture funnel renders in both themes; the prober flags the Marketplace and footer 404s on first run.

PRs 1 to 4 deliver the two-minute promise; 5 ends the dead ends; 6 to 8 make the first week honest and visible.

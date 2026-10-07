# Onboarding spec, Designer A: fastest honest value

Date 2026-10-07. Built on `01-measure.md` (origin/main `10bdbc5f`) and the benchmark. Lens: results before sign-up, every path ends in a real result in under two minutes, zero dead ends. Borrowed: Vercel's import (pick host, pick repo, detect, go) and Stripe's activation checklist.

North star: **time to first honest result (TTFHR)**. A result counts only if it names what was not checked.

## 1. Journey map per entry path

Every path ends on the same result page (`/scan/r/:id`) with the same three-state panel: checked, found, not checked. Targets on a healthy network; measured values today in the last column.

| Path | Steps after landing | First honest result | Target | Today |
|---|---|---|---|---|
| **Hero scan box** (repo or URL, auto-detected) | paste, Enter | result page, streamed per module | 10 s repo, 45 s URL | 3.1 s on `/playground`, 43.7 s on `/web`, no box in the hero |
| **GitHub App** | Install, pick repos, land on `/github/installed` | live page: 3 queued repos, results as they land, skip reasons | 90 s | static "live", nothing shown |
| **Gluecron** | `/connect/gluecron`, OAuth once, pick repos | same live page; native merge check | 90 s | off-site dead end |
| **CLI** | `npx -p @gatetest/cli gatetest --suite quick` | terminal report ending in a "not checked" block and a save link | 60 s | unverified |
| **GitHub Action** | copy workflow from `/connect/action` | status + PR comment on next push | next push | 404, private repo |
| **VS Code / MCP** | install, open repo | inline findings with "not checked" | 60 s | not walked |
| **Sign in** | from a result: "Save this scan" | dashboard already holding that scan | 20 s | empty dashboard |
| **Baseline** | `gatetest baseline --init`, or "Park existing findings" on the dashboard | baseline PR plus a dated report-only window | 60 s | CLI only, three vocabularies |
| **First gate** | open a PR | one status, one comment, ending "not checked on this PR" | next PR | undocumented |
| **Paid** | prompt on the gate: "grace ends in 3 days" | checkout, or the sales-paused notice | n/a | pause honoured on 2 of 8 surfaces |

Rule: nobody leaves gatetest.io without a result or a named reason. Off-site links always return to a GateTest page that shows something.

## 2. IA and URLs

```
/                  hero = scan box; row 2 = Connect options, equal weight
/scan              the one scanner (absorbs /playground, /scan/preview, /scan/url, /web; old URLs 308)
/scan/r/:id        signed permalink, 48 h anonymous, forever once claimed
/connect           path chooser, sorted by what we know (GitHub session, Gluecron session, nothing)
/connect/github    import: pick installation, pick repos, detection, Import
/connect/gluecron  same screen, Gluecron host; "better together" copy lives here
/connect/cli       npx, then baseline --init, then the CI line
/connect/action    workflow YAML, or a "not yet public" state until the Action resolves (never a 404)
/connect/editor    VS Code and MCP
/github/installed  live page = /connect/github/done?installation=ID
/login?next=       the only sign-in screen; dashboard fallback deleted
/dashboard         activation checklist, every scan source, installations, baseline state
/admin/onboarding  owner funnel (section 6)
```

Header: `Scan free` (primary), `Connect`, `Pricing`, `Sign in` (reads `/api/auth/me`, becomes the avatar). "Install Gluecron" moves from the header to the Connect row and `/connect/gluecron`, where it can be explained. The hero keeps "Install the GitHub App" as a secondary button.

## 3. Screens and states

Every screen has idle, running, result, failed and cannot-tell states; each names its next action. A module is **queued**, **running**, **passed**, **found**, **failed to run** or **not checked (reason)**. No percentage bar, no timer-driven ticks.

**Landing.** Idle: one box, placeholder `github.com/org/repo or https://your-site`. Running: the box becomes the module list. Private repo: "Sign in with GitHub to scan it, or run `npx` locally; nothing leaves your machine." Invalid: "Not a GitHub URL or a reachable site". Host read failure (today's 401): "Our git-host read failed; your public archive was scanned instead", never the operator diagnostic.

**Result page.** Header: repo, commit, engine version, report id, server and browser time. Three columns: **Checked** ("50 of 214 files, free cap"), **Found** (by severity shape, ■ blocking, ▲ warning, ● info, each with its measured precision), **Not checked** (each module not run, with its reason: free cap, needs sign-in, wrong stack, needs a key, needs a CI runner, worker off). On partial coverage the headline is the coverage line and the score is "on scanned files"; a grade appears only on full coverage. Failed keeps the header and lists what completed. Cannot-tell (private, rate-limited) says so and offers sign-in or the CLI. Actions: Save this scan (sign-in with `next=` back here), Gate this repo, Share.

**Sign-in.** One screen: GitHub, Google, Gluecron, email; a provider `/api/auth/providers` reports false renders disabled as "not yet available", never a live button over a 503. Copy: "Signing in creates your account. Scan `scn_…` comes with you." Errors use `role="alert"` and keep `next`.

**Connect (import).** Hosts, then repos with detection (language, files, last push) and "3 of 27 queued, the rest on demand"; empty repos read "not checked: empty repo". A panel states what we read, write and never store. The done page polls `scan_queue` and shows each repo as queued, running, done or skipped, with the skip reasons (`empty-repo`, `token`, `list-repos`, `enqueue`, `no-eligible-repos`) in plain words. "Live" appears only after a commit status is posted. Webhook off: "PR gating is not switched on yet". Sales paused: no upsell card.

**Dashboard.** Activation checklist on top (section 4). **Scans**: paid, App, push, CLI uploads and claimed anonymous scans in one list, each row ending with its "not checked" count. **Connected**: installations with host and repo count. **Baseline**: parked count, report-only date, burn-down. Load failure: "Could not load your scans (HTTP 500). Retry." Empty: the scan box inline plus the connect buttons.

## 4. Activation checklist

Stripe-style, on the dashboard until all five are done, dismissible, never blocking. Each item shows its timestamp when done and one action when not.

1. **First result seen**: any rendered or claimed scan. Unlocks sharing.
2. **Repo connected**: an `installations` row tied to the account. Unlocks push scans.
3. **Baseline captured**: `.gatetest/baseline.json` on the default branch; shows parked count and report-only date. Unlocks a green day one.
4. **First PR gated**: a status posted on a PR; shows advisory or strict. Unlocks earned blocking.
5. **Teammate invited**: unlocks shared history.

While sales are paused a sixth line reads "Paid plans are not on sale yet"; no upgrade card.

## 5. Copy rules

Three states everywhere. Never "live", "secure", "battle-tested" or "all set". Counts come from `site-stats.json` only; reconcile the CLI help's 88 with the site's 89. No vendor or model names on public pages; AI modules are "optional, bring your own key" in a collapsed section. Gluecron is "better together: one sign-in, native merge check", never "needs". Severity by shape plus label; colour is never the only carrier.

## 6. What the owner admin sees

`/admin/onboarding`, same white and black themes as the admin. Funnel for 7 and 30 days: landing, first result, sign-in, connected, baseline, first gate, paid; per step count, conversion, median and p90. Side panels: dead-end prober (outbound CTAs fetched hourly, 404s listed with the owning file), share of first results with a non-empty "not checked", host credential health (the 401 lives here), first-scan queue depth and age, sales-pause flag. Last 50 installs: id, account or "unclaimed", queued, skipped with reason, first status posted at.

## 7. Metrics

| Metric | Target | Today |
|---|---|---|
| Landing to first honest result, anonymous | < 90 s (repo < 10 s) | 3.1 s playground, 43.7 s web, none from the hero |
| Install to first result on gatetest.io | < 3 min | never shown |
| Install to baseline | < 1 day | not measured |
| Install to first gated PR | < 7 days | not measured |
| First results with a non-empty "not checked" list | 100 % | playground and web yes, App no |
| Dead-end rate (CTA ends in 404 or off-site with no return) | 0 | 5 dead CTAs |
| Empty state shown to accounts that have a scan | 0 | all free users |
| First-week return | > 40 % | unknown |

## 8. Ranked shippable PRs

1. **Hero scan box, one primary CTA.** Files: `website/app/page.tsx`, `components/site-nav.ts`, new `components/HeroScan.tsx`; delete dead `components/Hero.tsx` and `HeroScanTabs`. Proof: Playwright at 1440 and 390 asserts the input is in the first viewport and `/` has one `.v2-btn-primary`; TTFHR on `expressjs/express` ≤ 5 s.
2. **One scanner, honest progress, pause honoured.** Files: `scan/page.tsx` (from `playground/page.tsx`), 308s for `/playground`, `/scan/preview`, `/scan/url`, `/web`; delete the timer loop at `scan/preview/page.tsx:84-106`; `components/UrlScanFlow.tsx` and `url-scan-flow-cards.tsx:338` read `useSalesStatus`; `api/scan/preview` `nextStep` reads `lib/sales-pause.js`. Proof: one repo posted to both endpoints returns identical module sets; `grep setInterval website/app/scan` is empty; with sales paused, rendered output contains no `$`.
3. **Live installed page, safe callback.** Files: `api/github/callback/route.ts` (verify `installation_id` via `GET /app/installations/:id` with the App JWT before `storeInstallation`; run `startFirstScans` with `after()` so the redirect is immediate), `lib/installation-store.js:90-94` (never overwrite a non-null `customer_email`), new `api/onboarding/status/route.ts` (reads `scan_queue` by installation), `github/installed/page.tsx` (client poll, four states). Proof: unit tests through `lib/onboarding.js` injected deps; `curl /api/github/callback?installation_id=1&setup_action=update` returns 403 and inserts no row; fixtures render queued, done and "not switched on". Delete the audit's stray `installation_id='1'` row.
4. **Dashboard that never lies.** Files: `api/dashboard/route.ts` (select `results`; union `scans`, `scan_queue` by the account's installations, claimed anonymous scans; return `installations`), `dashboard/page.tsx` (error surface, `aria-expanded`, CTA to `/scan`), new `components/ActivationChecklist.tsx`. Proof: 401 and 500 fixtures render the error, not "No scans yet"; an expanded row shows modules; checklist snapshot in both themes.
5. **Quickstart and dead links.** Files: `quickstart/page.tsx` (step 1 `npx`, step 2 `gatetest baseline --init` with `reportOnlyUntil`, step 3 a demo finding that is error-severity, API key moved to an optional section), `developers/page.tsx:16,39,46`, `preview/_components/Runs.tsx:16`, `github/setup/page.tsx:111-120` (stale private-beta box), `lib/sample-report.*:17`. Proof: a test runs the engine on the demo snippet and asserts `severity === "error"`; a link-check test over every onboarding `href` asserts 200, with the Action and curl rows in a "not yet public" state until the repo is public.
6. **Sign-in continuity.** Files: `playground/page.tsx:817-823` (`next=` to the signed permalink), `api/auth/callback/route.ts:31` (honour `next`, claim the `?s=` token into a `scans` row), `login/page.tsx:92-95` and `login/password/register/page.tsx:38` (one sentence on account creation), `components/Navbar.tsx` (`/api/auth/me`). Proof: e2e with mocked OAuth lands on the result and the dashboard lists it.
7. **Design-law pass on onboarding surfaces.** Files: `layout.tsx` and `globals.css:48-49` (Geist and Geist Mono via `next/font`), new `components/Severity.tsx` (shape plus label), colour utilities replaced with tokens in `playground`, `dashboard`, `github/*`, `scan/*`, `UrlScanFlow`; emoji removed; `claudeCompliance` chip by display name; `package.json:57` keyword. Proof: Playwright asserts `h1` computed `font-family` starts with Geist; a CI grep gate fails on `(red|orange|amber|yellow|green|emerald)-\d` under onboarding paths; `tests/public-copy-vendor-neutral.test.js` covers the chip.
8. **Owner funnel.** Files: new `admin/onboarding/page.tsx`, `lib/admin-onboarding.ts` (funnel from events, dead-end prober, host credential health). Proof: fixture funnel renders in both themes; the prober flags the Marketplace 404 on first run.

PRs 1 to 4 deliver the under-two-minutes promise on every path that works today; 5 ends the dead ends; 6 to 8 make the first week honest and visible.

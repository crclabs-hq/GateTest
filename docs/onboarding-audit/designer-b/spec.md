# Onboarding spec — Designer B (trust first)

Date 2026-10-08. Base `origin/main` 3d6650a8, measured in `../01-measure.md`. Not committed. Mock: `mock.html` (sample data only).

**Lens.** A developer trusts a gate after three things: a measured number, a list of what it did *not* look at, and proof it will not block them on day one. So every screen carries the published precision line (`/precision`: 19 pinned repos, ceilings, NodeGoat recall floor), a "Not checked" block in the same weight as the findings, and the baseline state. Sentry guarantees a first event; SonarCloud gates only new code. GateTest does both and adds the blind-spot list.

**North star.** TTFHR: landing → a result about the visitor's own code that names what was not checked. Today 3.5 s on `/playground`, never on either primary CTA. Targets: ≤5 s anonymous, ≤3 min after install, day-one CI green.

**Rule for every state.** Three outcomes: *checked*, *found*, *not checked (reason)*. Progress counts only work that happened. Failure never renders as success (today: `/github/installed`, the playground bar, `/web` "19 of 20", the dashboard's swallowed error).

---

## 1. Journey map per entry path

| Path | Today (measured) | Target first hour | Honest result at |
|---|---|---|---|
| **Hero scan box** (new primary) | No hero input; `/playground` header-only, in the menu at 390 | Paste → streamed result, real progress → "Keep this result" → sign-in with `next=` the signed `?s=` link | ≤5 s (3.5 s measured) |
| **GitHub App** | Static "GateTest is live.", `$199` upsell, queued scans invisible | Consent → `/github/installed?installation_id=…` shows the ≤3 queued repos live → Baseline step → dashboard | First repo result ≤3 min, same page |
| **Install Gluecron** (header, hero) | Off-site to a pre-launch site; no install path | `/connect/gluecron`: what the pair does ("better together"), "not yet available" stated, App and CLI as today's paths | Honest at 0 s; never 503 |
| **CLI** | Works, honest, 17 s engine; "What now?" stale, upsell while paused | Copy button in hero; output ends with `gatetest baseline --init` and the npx CI line; no upsell while paused | ~20 s + npx |
| **GitHub Action / curl** | 404 (private repo), 6 places | Hidden behind `distribution.actionPublic` until Craig makes the Action public; quickstart shows the CLI meanwhile | n/a |
| **VS Code / MCP** | Live listings, not linked from the flow | Chooser card "sees your editor, not your PRs" | n/a |
| **Sign in** | Before value; two surfaces; Gluecron 503 | After value, via Keep/Connect/Gate; one `/login`; unavailable providers shown, not hidden | n/a |
| **Dashboard** | "No scans yet" for every new account; CTA → `/#pricing`; errors look empty | Checklist + installation scans + kept scan; distinct *could not load* state | Never blank |
| **Baseline** | Three vocabularies; wizard prints `node bin/gatetest.js` | One word; `gatetest baseline --init` sets `reportOnlyUntil` +14 d; shown on installed page, dashboard, first PR comment | Day-one CI green |
| **First PR gate** | Not shown anywhere | Advisory PR comment: "would have blocked X · baselined Y · not checked Z" plus the `mode: strict` line | First PR |
| **Paid** | Honoured on 4 surfaces, ignored on 6, late on 1 | One `useSalesStatus` hook on every upsell; paused copy names what stays free | n/a |

## 2. IA and URLs

- `/` hero: one scan field (auto-routes to the repo or web engine) + chooser row: GitHub App · CLI · Gluecron · Editor/MCP · Action (hidden while private), each with time-to-result and "no account" / "account after result".
- `/playground` and `/web` stay as engines; the hero posts to them. `/scan/preview` and `/scan/url` → 301 to `/playground`.
- `/connect/gluecron` (new), `/connect/github` (= `/github/setup`), `/connect/cli` (= quickstart steps 1–3).
- `/github/installed?installation_id=…` becomes dynamic; without an id it says so.
- `/login` is the only sign-in surface; header "Sign in" → `/login?next=/dashboard`.
- `/dashboard`: Activation · Installations · Scans (all producers) · Baseline · Gate.
- `/docs/baseline` (now 404) documents the one vocabulary.

## 3. Screens and states

**Hero scan (S1).** Input, Scan, example chips that *run* on click. Progress counts only `module:end`; locked modules sit under "Not run in the free scan (118), by family" and are never counted. Result: coverage first ("50 of 214 files @ 9efc29e"), grade second, shape-coded findings, then **Not checked** at equal weight, then the precision line. Errors come from a code map (`private-or-missing` → "We could not read this repository. Private repos need the GitHub App."; `host-credential` → "Our git-host credential failed; your repository is fine."), never JSON. Cannot-tell: "Timed out after 30 s; nothing was scored."

**Sign-in (S2).** One list from `/api/auth/providers`; unavailable providers stay visible, disabled, "Not yet available". "Your result is kept: `scn_…`" when `next` carries a permalink. Copy: "Sign in to keep results and connect repositories. Scans never need an account." Email path: "Create an account or sign in".

**Install/connect (S3).** Three columns (one at 390): GitHub App (publicly installable; drop "private beta"), CLI, Gluecron. Each states what it sees, writes, cannot see, and time to first result. Mode line: "Starts in advisory mode. Nothing blocks until you set `mode: strict`."

**First results after install (S4).** `/github/installed` reads `scan_queue` rows with `event_id LIKE 'install-<id>-%'`. Per repo: *queued* (hollow circle), *running* (half circle), *done* (filled square, "N modules ran · k not checked"), *skipped* (dashed, `onboarding.js` reason), *failed* (`last_error`, "retry queued"). Page states: no id → "Open this page from the GitHub install"; no rows → "Nothing was queued: <reason>"; load error → "Could not read the queue (HTTP 500). Your install is recorded." Next card: Baseline.

**Dashboard (S5).** Checklist first, then installations, scans from every producer (`scan_queue`, kept playground results, Stripe `scans`), baseline and gate status. Load error is its own state.

**Baseline (S6).** Card mirrors `gatetest baseline --init`: "9 findings grandfathered · report-only until 2026-10-22 · commit .gatetest/baseline.json", CI line in npx form.

## 4. Copy rules

No vendor or model names; the fix-PR key is "model provider key", optional step 5. Gluecron is "better together", never "needs". Counts come from one generated source. Severity words: blocking · warning · info · not checked. Paused: "Paid scans are paused. The free gate, CLI and App keep working."

## 5. Activation checklist

Four items, done by doing, in order; each *done · pending · not applicable*:

1. **First result seen** — any scan the account can see (kept playground result, install scan, CLI upload).
2. **Baseline committed** — `.gatetest/baseline.json` seen on default branch by the App, or `reportOnlyUntil` present.
3. **First PR gated** — one PR comment posted (advisory counts).
4. **Strict mode on** — `mode: strict` read from config on the default branch.

Each row shows its sub-state ("2 of 3 install scans done, 1 skipped: empty repo") and one next action. Not a tour; it collapses to one line when all four are done.

## 6. What the owner admin sees

Admin → Overview gains an **Onboarding** tile (same white/black shell): 7-day funnel landings → first result → sign-in → install → baseline → first PR → strict, with counts and median time between steps; TTFHR p50/p95 anonymous and post-install; callbacks with `queued=0` and their reason; dead `install-*` queue rows (`admin-ops.js` already reads them); sales-pause compliance as a test result. Each number links to its rows; "cannot tell" when a table is unreachable.

## 7. Metrics

- **TTFHR anonymous**: `start` → `complete` on `/playground` and `/web` plus render, p50/p95; median published on `/status` beside precision.
- **TTFHR post-install**: callback time → first `completed_at` on `install-*` events.
- **Honesty ratio**: results with a non-empty "not checked" block ÷ all results (target 100%).
- **Activation**: % accounts at step 1/2/3/4 within 1 h, 24 h, 7 d.
- **Dead-end rate**: CTA clicks that hit a 404/503 (target 0).
- **Day-one green**: % repos whose first gated run passed because of baseline.

## 8. Ranked PRs (each one PR, each with proof)

1. **Progress and errors tell the truth on both free scanners.** `website/app/playground/page.tsx:662` count only live modules, add `role="progressbar"`; `components/url-scan-flow-sse.ts:17-25` call the handler outside the parse try; `components/sse-error-reason.js` map codes to sentences; `api/playground/scan/stream/route.ts` emit `code`; `components/url-scan-flow-cards.tsx` count a module as checked only when it has check records. *Proof:* Playwright asserts the bar never exceeds completed modules and an `error` event renders no `{`; `/web` on example.com reports "6 of 20 checked".
2. **`/github/installed` shows the queued scans.** New `api/installations/[id]/first-scans/route.ts` reading `scan_queue` by `event_id LIKE 'install-<id>-%'`, ownership checked against the session or a signed token in the redirect; `github/installed/page.tsx` polls it and renders the five per-repo states and the Baseline card; `api/github/callback/route.ts` fire-and-forget `startFirstScans` and put the `skipped` reasons in the redirect token. *Proof:* route test with queued/done/skipped fixtures; a static render of the page with no id shows the "open from install" state; callback test asserts the redirect is sent before the GitHub calls resolve.
3. **Dashboard that is never blank.** `api/dashboard/route.ts` unions `scans`, `scan_queue` (by installation email) and kept playground reports, selecting `results`; `dashboard/page.tsx` adds the checklist, a load-error state, CTA to `/playground` or the install; drops `bg-*-50`. *Proof:* fixtures for empty, failed and three-producer states; snapshots in both themes; `aria-expanded` on toggles.
4. **One sales-pause gate.** `useSalesStatus` in `UrlScanFlow.tsx`, `scan/preview/page.tsx`, `github/installed/page.tsx`, `quickstart/page.tsx`, `dashboard/page.tsx`, `checkout/page.tsx` (before the form); CLI `src/reporters/console-reporter.js:501` reads `/api/sales-status` or drops the upsell. *Proof:* a test that stubs `paused:true` and asserts no `$` string renders on the six pages.
5. **Hero scan box, chooser, Gluecron page.** `page.tsx` embeds the scan input (playground handler) and a chooser row with time-to-result; new `connect/gluecron/page.tsx`; `site-nav.ts` "Install Gluecron" → `/connect/gluecron`, "Sign in" → `/login?next=/dashboard`; `distribution.ts` `actionPublic=false` hides Action, curl and footer repo links (`Footer.tsx:61-64`, `Runs.tsx:16`, `quickstart:52`, `developers:16,39`, `github/setup:169`). *Proof:* link check of the built site finds no 404 to crclabs-hq; 390 screenshot shows the input above the fold.
6. **Quickstart and baseline, one vocabulary.** `quickstart/page.tsx`: steps install → see results → `gatetest baseline --init` → first PR → optional "model provider key"; `bin/gatetest-baseline.js:64` print `npx -p @gatetest/cli gatetest --suite standard …`; `src/core/plain-summary.js:111` "What now?" says `baseline --init`; add `docs/baseline/page.tsx`. *Proof:* grep test for `--baseline` and `bin/gatetest.js` in printed strings returns nothing; `/docs/baseline` 200.
7. **Design law on the onboarding files.** One shape-coded severity component (■ blocking, ◆ warning, ○ info, dashed ▢ not checked) replaces colour utilities in the nine files in `01-measure §2`; Geist stack in `layout.tsx`; dark background `#000`; `bg-white` out of `url-scan-flow-progress.tsx` and `SiblingProducts.tsx`; emoji → inline SVG; targets ≥24 px. *Proof:* a grep test fails on `red-|amber-|yellow-|orange-|emerald-|green-` under `website/app/{playground,dashboard,github,quickstart,scan,components/url-scan-*}`; axe reports zero target-size issues.
8. **Callback authentication.** `api/github/callback/route.ts` requires the `state` nonce set at `/github/setup` or a session before `storeInstallation`; `lib/installation-store.js:84-94` never overwrites `customer_email` unauthenticated. *Proof:* a bare `GET ?installation_id=1` writes nothing and returns the "open from install" page.

Craig-only: public Action repo or mirror, the "model provider key" wording, the production git-host credential (401), the 10-07 `installation_id=1` row.

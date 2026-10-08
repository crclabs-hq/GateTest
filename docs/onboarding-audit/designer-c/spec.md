# Onboarding spec, Designer C: many doors, one journey

Date 2026-10-08. Against `origin/main` `3d6650a8` (live matches) and the 10-08 re-run of 01-measure. Lens: every door (App, Gluecron, CLI, Action, VS Code, MCP, URL scan) lands on **one activation record** that the customer and the owner admin both read. Tone: Linear calm. Progress: a PostHog-style checklist, never a bar that reads 122/122 then 4/122. North star: time to first honest result (TTFHR); every step prints what was not checked.

## 1. The one idea

Today each door has its own ending: a static "GateTest is live." page, a Stripe-only dashboard, a pre-launch Gluecron homepage, a 404 curl, a CLI recommending a command that no longer exists. The fix is one ending, not seven. Introduce an **activation record** per account (per anonymous scan token until sign-in) with five dated facts:

| Fact | Set by | Unlocks |
|---|---|---|
| `first_result_at` | any scan from any door | share link, "Save this scan" |
| `repo_connected_at` | App or Gluecron install, Action first run, CLI with `GATETEST_TOKEN` | repo list |
| `baseline_at` | `gatetest baseline --init`, or the web "Capture baseline" step | report-only window, burn-down |
| `first_gate_at` | first commit status or merge check on a PR | strict-mode offer |
| `teammate_at` | invite accepted | nothing; social proof |

Each fact carries `source` (door), `result_id`, `engine_commit` (must resolve publicly; today `/web` reports `14d6696c`, which does not) and `not_checked[]` copied from the result.

## 2. Journey map per door

Every row ends at **First result** (4.2) and **Dashboard with checklist** (4.5). "Today" is from 01-measure.

| Door | Today | Target | Door card prints "cannot see" |
|---|---|---|---|
| Repo or URL scan | 1.1 s repo; 41.5 s site, 37 s of it on 13 no-op modules | < 10 s either | files past the cap, private code, PRs, runtime checks |
| GitHub App | no result ever shown | first result on the done page < 3 min | repos beyond the first 3 |
| Gluecron | dead end | same as App; native merge check | state `unavailable` + "Notify me" until an install URL exists |
| CLI | 17 s engine; estimate said 1.6 s | < 20 s; estimate within 2x | PRs, history, badge until `--report` |
| GitHub Action | 404 (private repo) | first CI run | nothing local |
| VS Code / MCP | not walked | first save or tool call | repo-wide state |
| Sign in first | 2 redirects; Gluecron 503 | one page | sign-in creates nothing; it saves what you have |

Fixed order: **result → save (sign in) → connect → baseline → gate → upgrade.** Sign-in is never step 1. Paid prompts only when `/api/sales-status` says `paused: false`.

## 3. IA and URLs

| URL | Purpose | Replaces |
|---|---|---|
| `/` | one scan input (repo or URL) + Connect row of six equal doors | hero CTAs, header "Scan free", dead `Hero.tsx` |
| `/scan` | the single scan page; `?repo=`, `?url=`, `?s=` share token | `/playground`, `/scan/preview`, `/web`, `/scan/url` (301) |
| `/connect` | door chooser, ordered by what we already know | `/github/setup`, top of `/quickstart` |
| `/connect/github/done`, `/connect/gluecron`, `/connect/cli` | per-door landing that reads the record | `/github/installed` |
| `/login?next=&s=` | one sign-in screen, four providers, honest states | dashboard's GitHub-only fallback |
| `/dashboard` | checklist, scans from every source, repos, baseline burn-down | Stripe-only list |
| `/admin/onboarding` | owner funnel over the same five facts | new |
| `/api/activation` | GET record; POST facts, idempotent on `source+result_id` | new |
| `/install.sh`, `/docs/baseline` | served from gatetest.io | the 404s |

Header: Sign in → `/login`, one Gluecron link, a signed-in state. No link to the private repo anywhere.

## 4. Screens and states

Three result states everywhere, by shape: **● checked, passed**, **■ failed**, **◌ not checked** (dashed ring, always with a reason). Severity by shape: ■ blocking, ▲ warning, ○ info. White and black share one DOM; only tokens change; black is `#000`, not a tinted near-black.

### 4.1 Landing (`/`)
- Input, placeholder "github.com/owner/repo or https://your-site", one button "Scan", "No account. Public repos and sites only."
- Connect row: GitHub App, Gluecron, CLI, Action, VS Code, MCP. Each card: measured time to first result, "cannot see" line, one action, `ready` or `unavailable`. Gluecron: "Better together: native merge check, one install", `unavailable` with "Notify me" until gluecron.com has an install URL.

### 4.2 First result (`/scan`)
- Progress is a **named module list** driven by stream events: ● done, ◌ queued, ■ failed. Locked modules are one collapsed row, "118 modules not in the free suite", never counted as progress. No percentage.
- Header: repo, sha, report id, server and browser time, "Share link keeps this result 48 h", an engine commit that resolves.
- **Coverage before grade.** "50 of 214 files checked. Grade B is for those 50." Partial coverage renders the ring dashed.
- Three columns: ■ Failed, ● Passed, ◌ Not checked, each ◌ with its reason (file cap, locked, language, runtime worker not enabled); a module with no check records is ◌, never ●, so `/web`'s 13 runtime modules move to ◌ and stop costing 37 s.
- Error state (today raw JSON): "We could not read this repository", a one-sentence reason, a next step with copy button ("Scan it locally: `npx …`" or "Private repo: connect the App"), an operator code (`git-host-401`) in small type. `role="alert"`.
- Next-step card is the checklist: "Save this scan → Connect → Baseline"; "Sign in to save" carries `next=/scan?s=…`.

### 4.3 Sign-in (`/login`)
- "Sign in saves what you already have. Nothing is created until you connect a repo." No "Create an account"; email is "Email instead".
- Provider states: `ready`, `unavailable` ("Gluecron sign-in is not switched on yet"), `error` (`role="alert"`). After OAuth the scan token is attached.

### 4.4 Connect (`/connect`) and done pages
- Permission sentence per door: "Reads code, PR diffs, checks. Writes one commit status, one PR comment. Never stores your source."
- `/connect/github/done` reads the record. States: `queued` (Listing repos ●, Picking 3 most recent ●, Queuing `api` ◌), `partial` ("2 of 3 queued; `empty-repo` skipped: no commits"), `failed` ("Install recorded; scans not queued: token. Retry"), `unbound` ("Not tied to an account. Sign in to claim it"). Never "live" without a result id.
- `/connect/cli` prints the npx line with a copy button, the `quick` module count, median engine time, and what `quick` defers.

### 4.5 Dashboard (`/dashboard`)
- Activation checklist on top: five rows with date, door and what it unlocked; done, pending or not applicable. Dismissible after 5/5.
- Scans from every source, a `not_checked` count per row, `aria-expanded` toggles that open real results.
- Empty state: one sentence plus the scan box inline, or "Your install queued 3 scans → view". Load failure is its own state: "Could not load scans (500). Retry".
- Repos from `installations`; baseline burn-down "9 parked, report-only until 2026-10-22, 2 cleared".

### 4.6 Baseline and first gate
One vocabulary: **baseline** → **report-only until <date>** → **strict**. The wizard prints the npx CI line, never `node bin/gatetest.js`. The first PR comment ends "Not checked on this PR: tlsSecurity (no deploy), 118 modules outside the quick suite." The CLI's "What now?" prints `baseline --init` and no upsell while sales are paused.

## 5. Copy rules
- Number, then scope: "4 blocking in 50 files", never "Grade B" alone.
- Every empty state: one sentence of what goes here, one action.
- Never "live", "battle-tested", a vendor or model name, or an emoji icon. Bring-your-own-key sits under Advanced as "model provider key".
- Gluecron: "better together", one install, native merge check. Never "needs".
- Counts come from `site-stats.json`.

## 6. What the owner admin sees (`/admin/onboarding`)
Same five facts, aggregated; same themes and DOM as the customer surface. Columns: door, started, first result, connected, baseline, gated, median TTFHR, share of results with non-empty `not_checked`. Row click opens that account's checklist as the customer sees it, read-only. Stuck accounts (connected, no result after 15 min) show the failing step by the name the customer saw (`token`, `enqueue`, `git-host-401`).

## 7. Metrics (instrument in PR 1)
- Landing → first result viewed: p50, p90 per door; target < 90 s anonymous.
- Install → first result < 3 min; install → baseline; install → first gated PR. Share of results with non-empty `not_checked`: 100 percent.
- CLI estimated vs measured engine time. Error states shown, by code. Checklist completion per door.
- Publish the TTFHR median on `/status` beside precision.

## 8. Ranked, shippable PRs

1. **Activation record; dashboard reads every source.** New `lib/activation.js`, `api/activation/route.ts`; `api/dashboard/route.ts` (select `results`, union `scans`, `scan_queue`, CLI reports); `dashboard/page.tsx` (checklist, error state, `aria-expanded`, drop `bg-*-50`); `lib/onboarding.js` writes `first_result_at` and skip reasons. Proof: one `/scan` result shows 1/5 on a new account; a forced 500 shows "Could not load"; idempotency tests.
2. **Honest progress and errors on both scanners.** `playground/page.tsx:662` stops counting locked modules; `url-scan-flow-sse.ts:17-25` separates parse errors from handler errors; `/web` marks modules with no check records ◌ and skips runtime-class modules while `runtime.status !== "available"`; `lib/engine-build.js` falls back to the platform-status commit. Proof: sampled progress never exceeds the final count; the private example chip shows the structured error; example.com finishes under 10 s saying "6 of 20 checked".
3. **Make the CI doors real.** Public `crclabs-hq/gatetest-action`; `install.sh` at `gatetest.io/install.sh`; fix `Runs.tsx:16`, `quickstart:52`, `developers:16,39`, `github/setup:169`, `lib/sample-report.ts:17`, `Footer.tsx:61-64`. Proof: curl and `uses:` succeed from an outside account; a link checker in CI.
4. **`/connect/github/done` reads the record; bind installs; auth the callback.** `api/github/callback/route.ts` (verify `installation_id` with the App JWT; redirect first, queue in `after()`), `lib/installation-store.js` (no cross-account COALESCE), new `connect/github/done/page.tsx`, delete `github/installed`. Proof: `GET …callback?installation_id=1` writes nothing; the done page names queued repos within 5 s; the stray row is deleted.
5. **One scan page.** `scan/page.tsx` absorbs the four scanners with 301s; coverage-before-grade; one severity per rule; `useSalesStatus` gates every paid prompt and "Sign in to fix"; `next` on save. Proof: same repo returns one module set and one severity; zero `bg-(red|amber|yellow|green)` in the file; Lighthouse a11y ≥ 95.
6. **Hero = scan box; Connect row; header.** `page.tsx`, `site-nav.ts` (Sign in → `/login`, one Gluecron link), `connect/page.tsx`, delete `Hero.tsx`, `HeroScanTabs.tsx`. Proof: 390 shows the input above the fold; every Connect target ≥ 24 px; Gluecron card `unavailable` until its install URL exists.
7. **Quickstart, CLI and wizard agree.** `quickstart/page.tsx` (npx first, connect, `baseline --init`, first PR; key under Advanced); `src/core/plain-summary.js:111` → `baseline --init`; `console-reporter.js:501-503` honours the pause, drops the vendor name; `bin/gatetest-baseline.js:64` prints the npx line. Proof: a test scans the demo diff and asserts `blocking ≥ 1`; CLI snapshot under `paused: true`.
8. **Design tokens and admin funnel.** Geist stack, `#000` theme, shape tokens, SVG glyphs for emoji; `admin/onboarding/page.tsx` on `/api/activation?aggregate=1`. Proof: colour-class grep in `tests/public-copy-vendor-neutral`; fixtures render seven door rows with identical DOM in both themes.

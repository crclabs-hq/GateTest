# Onboarding spec — Designer B (trust first)

Date 2026-10-07. Base: `origin/main` 10bdbc5f, audit `01-measure.md`. Uncommitted.

**Lens.** A developer trusts a gate once it has shown a measured number, said what it did not look at, and proven it will not block them on day one. So every screen carries the published precision figure, a "not checked" list, and the baseline state. Sentry's wizard closes the loop with a deliberate test event; SonarCloud gates new code only. GateTest does both and adds the blind-spot list nobody else shows.

**North star.** TTFHR, time to first *honest* result: a result about the visitor's own code that names what was not checked. Target: under 90 s anonymous, under 3 min after install.

---

## 1. Journey map per entry path

| Path | Today | Target first hour | Honest result at |
|---|---|---|---|
| **Hero scan box** (new, primary) | No hero input; `/playground` is header-only | Paste URL or repo → streamed result → "Save this scan" → sign-in with `next` carrying the signed `?s=` link | ~3 s (measured 3.1 s) |
| **GitHub App** | Static "GateTest is live." | GitHub consent → `/github/installed?installation_id=…` lists the 3 queued repos, the skipped ones with reasons, the baseline step | Queued at 0 s; first repo result ≤3 min; shown on the same page by polling `/api/installations/:id/first-scans` |
| **Install Gluecron** (header CTA) | Off-site dead end | `/connect/gluecron`: the native merge check, "better together", and the GitHub App as the standalone path until Gluecron OAuth is live | Page says "not yet available", never 503 |
| **CLI** `npx @gatetest/cli` | Unverified; help says 88 modules | `npx -y @gatetest/cli --suite quick` prints result, "not checked", and the `gatetest baseline --init` hint | ~60 s, no account |
| **GitHub Action** | Private repo, 404 | Blocked on making the Action repo public (Craig). Quickstart shows the CLI step until then | n/a |
| **VS Code / MCP** | Listings live | Linked from Connect with "sees your editor, not your PRs" | n/a |
| **Sign-in** | Before value | After value, triggered by Save / Connect / Gate. GitHub, Google, Gluecron ("not yet available" when `/api/auth/providers` says false), email | n/a |
| **Dashboard** | Empty for free users | Activation checklist + queued/first scans + saved anonymous scan | First visit never empty |
| **Baseline** | CLI only, three vocabularies | One vocabulary, "Baseline": shown on `/github/installed`, dashboard and the first PR comment. `report-only-until` is the default for 14 days | Day-one CI is green |
| **First PR gate** | Not shown anywhere | Dashboard "Prove the gate" card: open a demo PR with a known blocking finding; the status + comment ends with "Not checked on this PR" | On first PR |
| **Paid** | Paused on 2 of 8 surfaces | One `useSalesStatus` gate on every upsell; paused copy says what the free tier still gives | n/a |

## 2. IA and URLs

- `/` hero: scan box (repo or URL, auto-routed), precision line beneath it, then one row of equal-weight connect tiles: GitHub App · Gluecron · CLI · Action · VS Code / MCP.
- `/scan` becomes the single free scanner (playground engine). `/scan/preview`, `/scan/url`, `/web` redirect 308 with their query preserved. Website URLs use the same page with the web suite.
- `/connect` path chooser; `/connect/github`, `/connect/gluecron`, `/connect/cli`. `/github/setup` redirects to `/connect/github`.
- `/github/installed?installation_id=…` live status page (not static).
- `/login?next=…` single sign-in. Dashboard's embedded GitHub-only fallback is removed.
- `/dashboard` activation checklist + scans from **all** sources (`scans`, `scan_queue`, saved anonymous reports).
- `/docs/baseline` one page for the wizard and grace period; quickstart links to it.

## 3. Screens and states

Every surface renders exactly three states per module, repo or step: **checked**, **failed**, **not checked (reason)**. Never "unknown shown as green".

**Hero scan.** Input labelled "Repository or website URL". States: idle; invalid (inline, names the accepted hosts); streaming (named module steps, `role="progressbar"` with `aria-valuenow`, no timer ticks); result; error. Error copy never leaks operator diagnostics: "We could not read this repository. GateTest's own git-host access is degraded and the public archive fallback failed. Your code was not at fault." plus an incident id and "Try again".

**Result page** (`/scan?s=…`). Header: repo, commit, timestamp, report id, "scanned 50 of 214 files". Grade is shown **only** at 100% coverage; on partial coverage the headline is "Partial: 50 of 214 files" and the grade is a secondary line "B (85/100) on scanned files". Three columns: Failed (■ blocking, ▲ warning, ● info), Passed (count per module), Not checked (module, reason: file cap, locked in free tier, language not present, needs runtime, needs source). Precision line per finding class from `data/precision.json`. Locked modules collapse into one row whose count equals `suites.full − free` from `site-stats.json`, one source. Footer: "This report lives at this link for 48 h. Save it to an account to keep it."

**Sign-in.** Reached from an action. Copy at top: "Your scan is kept. Sign in to attach it." Providers from `/api/auth/providers`; a false provider shows as a disabled row "Gluecron sign-in: not yet available", never a 503 after a click. States: idle, provider error (`role="alert"`), email sent, email unavailable ("Mail is not configured on this deployment; use GitHub or Google").

**Install / connect.** Permission sentence (Socket pattern): "Reads: repository contents, pull requests, checks. Writes: commit statuses, one PR comment. Never stored: your source." Each tile shows honest TTFHR and what it cannot see.

**Installed.** Live: "Installation 8123 · 3 of 27 repositories queued · 24 on demand". Rows per repo: queued/running/result/not scanned (`empty-repo`, `head:`, `enqueue:`). Whole-install failure states: `token`, `list-repos`, `no-eligible-repos` render as "No scans were queued: <reason in plain words>" with a retry. Unauthenticated or unknown id renders "We cannot tell which installation this is" — never "live". Below: Baseline card, "Day-one CI is green: run `gatetest baseline --init` or let the App capture it from the first scan; report-only until 2026-10-21."

**Dashboard.** Activation checklist (section 5), scans from all sources, connected installations. Load failure is its own state: "Could not load your scans (HTTP 500). Retry." Empty: "Nothing scanned yet. Paste a repo:" with the scan box inline. Expanded rows get `aria-expanded`; the API selects `results`.

**Design law.** Tokens on `:root` with a `[data-theme]` swap, identical DOM in both themes. Ink, paper, four greys, one accent blue for links and focus. Severity by shape. Geist stack. No emoji. Tap targets ≥ 24 px, 44 px on mobile.

## 4. Copy

- Hero H1: "One CI gate. Fails on the diff, not the backlog." Sub: "Paste a repository or a URL. No account. You get the findings, the passes, and the list of what we did not check."
- Precision line: "Measured false-block rate: 0 on 5 pinned public repos (v1.62.0). Ceiling only ratchets down."
- Not checked header: "Not checked (and why)".
- Baseline: "Baseline captured: 71 findings parked. CI fails only on new findings. Report-only until 21 Oct."
- PR comment tail: "Not checked on this PR: runtime (no live worker), 2 locked modules."
- Sales pause: "Paid plans are not on sale yet. Free scans, the App and the CLI are complete on their own."
- Gluecron tile: "Better together: on Gluecron the gate is a native merge check. GateTest also runs on its own with GitHub."

## 5. Activation checklist

Stored per customer (`activation` table: `email, step, done_at, evidence`), dismissible, never blocking.

1. First honest result seen — evidence: report id.
2. Repository connected — installation id or CLI token.
3. Baseline captured — `.gatetest/baseline.json` seen by a scan, or App capture; shows parked count and grace end.
4. First PR gated — first commit status posted; links the PR; offers the demo PR if none.
5. Teammate invited — unlocks shared history.

Each row: done date, what it unlocked, the next action.

## 6. What the owner admin sees

New admin tab `Onboarding` (`website/app/admin/tabs/OnboardingTab.tsx`), white/black like the rest: a funnel of the five steps with counts and median time between steps; the last 50 installs with their `enqueueFirstScans` outcome (`queued`, `skipped` by reason, `ok=false` reason); git-host credential health (the audit's 401 would read "token rejected since <time>"); the sales-pause flag with the surfaces honouring it, from a test, not a claim.

## 7. Metrics

`/api/telemetry` events: `scan_started`, `scan_result{coverage, not_checked_count}`, `signin_after_result`, `install_callback{outcome}`, `first_scan_result{ms}`, `baseline_captured`, `first_gate{pr}`.

- Landing → first result (< 90 s); install → first result (< 3 min)
- Install → baseline; install → first gated PR
- Share of first results with a non-empty "not checked" list (100%)
- Day-one green rate; first-week return

## 8. Ranked shippable PRs

1. **Live `/github/installed` + account linking.** Read `installations` and `scan_queue` for the id; render queued/skipped/reasons; poll. Require a session or a signed state param before `storeInstallation` (closes the open write). Files: `website/app/github/installed/page.tsx`, `website/app/api/github/callback/route.ts`, `website/app/lib/installation-store.js`, new `website/app/api/installations/[id]/first-scans/route.ts`, `website/app/lib/onboarding.js`. Proof: `GET /api/github/callback?installation_id=1` without a session is 401 and writes nothing; snapshot per `reason`; an install on a scratch org shows 3 rows.
2. **Dashboard reads all sources, has an error state, selects `results`.** Files: `website/app/api/dashboard/route.ts`, `website/app/dashboard/page.tsx`, new `website/app/lib/activation.js`, migration in `website/app/api/db`. Proof: unit test for the union query; a 500 renders "Could not load"; expanded row shows modules.
3. **Hero scan box + single scanner.** Move the playground into `/scan`, add it to the hero, 308 the three others, carry `next` with the signed link into sign-in. Files: `website/app/page.tsx`, `website/app/scan/page.tsx` (from `playground/page.tsx`), `scan/preview`, `scan/url`, `web`, `components/site-nav.ts`, `api/auth/callback/route.ts`. Proof: curl shows 308s; `expressjs/express` scan under 5 s; the result link survives OAuth.
4. **Three-state result page.** Grade suppressed on partial coverage; "Not checked" column with reasons; locked count from one source; precision line from `data/precision.json`; operator diagnostics replaced by a visitor message with incident id. Files: `website/app/scan/page.tsx`, `website/app/api/playground/scan/stream/route.ts`, `website/app/data/site-stats.json`. Proof: `tests/public-copy-vendor-neutral.test.js` extended to fail on "Bad credentials"; snapshot of partial-coverage header.
5. **Sales pause everywhere.** One `useSalesStatus` hook in `pricing`, `url-scan-flow-cards`, `scan/preview` API `nextStep`, `github/installed`, `quickstart`, `dashboard`. Proof: a test that renders each surface with `paused:true` and asserts no "$" string.
6. **Baseline on every path.** Quickstart documents `gatetest baseline --init` and `reportOnlyUntil`; `/docs/baseline`; `scan-worker` posts the parked count in the first commit status; one vocabulary (drop `--baseline` from docs). Files: `website/app/quickstart/page.tsx`, `website/app/docs/baseline/page.tsx`, `website/app/lib/scan-worker.js`, `bin/gatetest.js` help (88→source of truth). Proof: CLI snapshot test; status text contains "parked".
7. **Connect page and honest Gluecron tile.** `/connect/*`, provider rows from `/api/auth/providers`, remove the dashboard sign-in fallback, fix "no separate sign-up" vs "Create an account". Files: `website/app/connect/**`, `website/app/login/page.tsx`, `website/app/login/password/register/page.tsx`, `website/app/dashboard/page.tsx`. Proof: Gluecron row renders disabled when the provider is false; no 503 reachable by click.
8. **Design law pass + admin Onboarding tab.** Geist stack in `globals.css`, severity shapes, remove `bg-*-50`/`bg-white`, emoji out, `OnboardingTab.tsx` reading the telemetry events. Proof: a grep test for forbidden colour utilities on onboarding files; admin tab screenshot in both themes.

Craig-only: make the Action repo public or mirror it; rotate the git-host token; rule on the `ANTHROPIC_API_KEY` wording; delete the stray `installation_id='1'` row.

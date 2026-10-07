# Onboarding spec, Designer C: many doors, one journey

Date 2026-10-07. Against `origin/main` `10bdbc5f` and 01-measure. Lens: every door (App, Gluecron, CLI, Action, VS Code, MCP, URL scan) lands on **one activation record** that the customer and the owner admin both read. Tone: Linear calm. Progress: PostHog-style checklist, never a fake bar. North star: time to first honest result (TTFHR), and every step says what was not checked.

## 1. The one idea

Today each door has its own ending: a static "GateTest is live." page, an empty dashboard, an off-site Gluecron page, a 404 curl. The fix is not seven better endings; it is one. Introduce an **activation record** per account (or per anonymous scan token until sign-in) with five dated facts:

| Fact | Set by | Unlocks |
|---|---|---|
| `first_result_at` | any scan: playground, `/web`, App first scan, CLI `gatetest --suite quick --report`, Action, MCP | share link, "save this scan" |
| `repo_connected_at` | App install bound to account, Gluecron install, Action first run, CLI with `GATETEST_TOKEN` | repo list on dashboard |
| `baseline_at` | `gatetest baseline --init` (CLI), or the web baseline step after an App/Gluecron install | report-only window, debt burn-down |
| `first_gate_at` | first commit status or merge check posted on a PR | strict-mode offer |
| `teammate_at` | invite accepted | nothing; social proof only |

Each fact carries `source` (which door) and a `not_checked[]` list copied from the result that set it. Door choice is a detail of `source`, never a different journey.

## 2. Journey map per door

Every row ends at the same two screens: **First result** (section 4.4) and **Dashboard with checklist** (4.5).

| Door | Start | Steps to first result | Honest TTFHR target | What this door cannot see (printed on its card) |
|---|---|---|---|---|
| URL or public repo scan | hero input on `/` | paste, Enter | < 10 s repo, < 60 s site | files past the cap, private code, PRs |
| GitHub App | `/connect` → github.com → `/api/github/callback` → `/connect/github/done` | 3 clicks on GitHub, then wait with named steps | < 3 min (first scan queued on install) | repos beyond the first 3 until requested |
| Gluecron | `/connect` → gluecron.com install → back to `/connect/gluecron/done` | 2 clicks | same as App; gate is native merge check | until Gluecron ships GateTest install: card shows **"not available yet"**, never a dead link |
| CLI | `npx -p @gatetest/cli gatetest --suite quick` | copy, run | < 60 s, no account | PRs, history, badge until `--report` |
| GitHub Action | `uses: crclabs-hq/gatetest-action@v1` (public action repo, PR 2) | copy, push | first CI run | nothing local; gates only once a PR runs |
| VS Code / MCP | Marketplace or `npx @gatetest/mcp-server` | install | first save / first tool call | repo-wide state; "editor-only, no gate" |
| Sign in first | `/login` | provider | n/a | sign-in creates nothing; it saves what you already have |

Order of operations is fixed: **result → save (sign in) → connect → baseline → gate → upgrade.** Sign-in is never step 1.

## 3. IA and URLs

| URL | Purpose | Replaces |
|---|---|---|
| `/` | hero = one scan input (repo or URL, auto-detected) + "Connect" row of equal-weight doors | hero CTAs; header "Scan free" |
| `/scan` | the single scan page; `?repo=`, `?url=`, `?s=` share token | `/playground`, `/scan/preview`, `/web`, `/scan/url` (301 all four) |
| `/connect` | door chooser, sorted by what we already know (OAuth provider, UA, referrer) | `/github/setup`, `/quickstart` top half |
| `/connect/github/done`, `/connect/gluecron/done`, `/connect/cli` | per-door landing that reads the activation record | `/github/installed` |
| `/login?next=` | one sign-in screen, four providers, honest states | dashboard's GitHub-only fallback |
| `/dashboard` | checklist + scans from every source + repos + not-checked | current Stripe-only list |
| `/admin/onboarding` | owner funnel, per-door, same five facts | new |
| `/api/activation` | GET record; POST facts (idempotent, keyed by source+id) | new |

## 4. Screens and states

Three result states everywhere, by shape: **● checked and passed**, **■ failed**, **◌ not checked** (dashed ring, always with a reason). Severity by shape, not colour: ■ blocking, ▲ warning, ○ info. Both themes share one structure; only tokens change.

### 4.1 Landing (`/`)
- Input, placeholder "github.com/owner/repo or https://your-site". One button "Scan". Precision line under it: "Published precision 94.1 percent on 2,140 labelled findings. See /precision".
- Connect row: GitHub App, Gluecron, CLI, Action, VS Code, MCP. Each card: time to first result, "cannot see" line, one action. Gluecron card reads "Better together: native merge check, one install" and, while gluecron.com has no install path, its action is "Notify me", state `unavailable`.
- Failed: input rejects nothing silently. Private repo → "We could not read this repository. Scan it locally: `npx …`" with copy button. Site unreachable → "Could not fetch (timeout 10 s). Not checked: everything." 

### 4.2 Sign-in (`/login`)
- Copy: "Sign in saves what you already have. Nothing is created until you connect a repo."
- Provider states: `ready`, `unavailable` ("Gluecron sign-in is not switched on yet"), `error` (role=alert). Email + password is one link, "Email instead", no "Create an account" wording.
- Carries `next` and the anonymous scan token; after OAuth the scan is attached to the account and `first_result_at` is kept.

### 4.3 Connect (`/connect`) and done pages
- Permission sentence per door (Socket pattern): "Reads: code, PR diffs, checks. Writes: one commit status, one PR comment. Never stored: your source."
- `/connect/github/done` reads the record. States: `queued` (named steps: "Listing repos ● / Picking 3 most recent ● / Queuing express ◌ waiting"), `partial` ("2 of 3 queued; `empty-repo` skipped"), `failed` ("Install recorded, scans not queued: token. Retry"), `unbound` ("This install is not tied to an account yet. Sign in to claim it"). Never "live" without a result id.

### 4.4 First result (`/scan`)
- Header: repo, sha, report id, "Scan took 0.8 s server, 1.1 s browser", "Share link keeps this result 48 h".
- Coverage before grade: "50 of 214 files checked. Grade B is for those 50." Grade ring carries the coverage fraction as an inner arc; partial coverage shows the ring dashed.
- Three columns: ■ Failed (n), ● Passed (n), ◌ Not checked (n, each with reason: file cap, locked, not for this language, runtime worker off). Locked modules are collapsed into one line with a count, not 118 chips.
- Next step is the checklist card: "Save this scan → Connect → Baseline". Paid prompts only when `useSalesStatus().paused === false`.

### 4.5 Dashboard (`/dashboard`)
- Activation checklist at top, five rows, each with date, source door, and what it unlocked. Dismissible after 5/5; never blocking.
- Scans table from every source. Empty state teaches: one sentence + scan box. Load failure is its own state: "Could not load scans (500). Retry" (never "No scans yet").
- Repos panel from `installations`; baseline panel: "N findings parked, report-only until 2026-10-21, 11 of 42 cleared" as a burn-down.

### 4.6 Baseline and first gate
- After any connect: "Day-one CI stays green. Run `gatetest baseline --init` or click Capture baseline (web)". One vocabulary: **baseline** + **report-only until <date>** + **strict**. `mode: advisory` and `--baseline` become aliases in docs, not headings.
- First gate PR comment ends with "Not checked on this PR: tlsSecurity (no deploy), 3 locked modules."

## 5. Copy rules
- Say the number, then the scope: "4 blocking in 50 files", never "Grade B".
- Every empty state: one sentence of what goes here, one action.
- Never "live", "battle-tested", or a vendor or model name. "Bring your own key" is optional and lives under Advanced.
- Gluecron: "better together", one install, native merge check. Never "needs".

## 6. What the owner admin sees (`/admin/onboarding`)
Same five facts, aggregated. White and black themes identical to the customer surface. Columns: door, started, first result, connected, baseline, gated, median TTFHR, share with non-empty not-checked. Row click shows that account's checklist exactly as the customer sees it, read-only. Stuck accounts (connected, no result after 15 min) are listed with the failing step name from the record, so support reads the same word the customer saw.

## 7. Metrics (instrument in PR 1)
- Landing → first result: target < 90 s anonymous; p50 and p90 per door.
- Install → first result: < 3 min. Install → baseline. Install → first gated PR.
- Share of first results with non-empty `not_checked`: target 100 percent (a result with nothing unchecked is suspicious).
- First-week return rate. Checklist completion per door.
- Error states shown, by name: `token`, `list-repos`, `empty-repo`, `enqueue`, `no-eligible-repos`, `git-host-401`.

## 8. Ranked, shippable PRs

1. **Activation record + dashboard reads every source.** Files: new `website/app/lib/activation.js`, `api/activation/route.ts`, `api/dashboard/route.ts` (add `results`, union scans from queue/App/CLI), `dashboard/page.tsx` (checklist, error state, `aria-expanded`), `lib/onboarding.js` (write `first_result_at`, surface skip reasons). Proof: new account with one playground scan sees 1/5 ticked; forced 500 shows "Could not load", not "No scans yet"; unit tests on record idempotency.
2. **Make the CI doors real.** Public `crclabs-hq/gatetest-action` repo mirroring the action; move `install.sh` to `gatetest.io/install.sh`; fix `Runs.tsx:16`, `quickstart:52`, `developers:16,39`, `github/setup:115`, `lib/sample-report:17`. Proof: curl and `uses:` succeed from an outside account; link checker in CI.
3. **`/connect/github/done` reads the record; bind installs to accounts; auth the callback.** `api/github/callback/route.ts` (verify `installation_id` via App JWT before upsert; redirect first, queue after via `after()`), `lib/installation-store.js` (no cross-account COALESCE), new `connect/github/done/page.tsx`. Proof: `GET /api/github/callback?installation_id=1` writes nothing; done page shows queued repo names within 5 s; the stray row `installation_id='1'` deleted.
4. **One scan page.** `scan/page.tsx` absorbs `/playground`, `/scan/preview`, `/web`, `/scan/url` with 301s; coverage-before-grade header; locked modules collapsed; `useSalesStatus` gates every paid prompt; `next` carried on "Sign in to save". Proof: same repo returns one module set; Lighthouse a11y ≥ 95; grep shows zero `bg-(red|amber|yellow|green)` in the file.
5. **Hero = scan box, Connect row.** `page.tsx`, `site-nav.ts` (Sign in → `/login`, drop duplicate Gluecron), `connect/page.tsx`, delete `Hero.tsx`/`HeroScanTabs.tsx`. Proof: 390 shows input above the fold; all Connect links ≥ 24 px; Gluecron card state `unavailable` until its install URL exists.
6. **Quickstart rewrite.** `quickstart/page.tsx`: step 1 npx (no key), step 2 connect, step 3 `gatetest baseline --init`, step 4 first PR with a finding that really blocks (`hardcoded secret`, verified against engine severity). Proof: a test that scans the demo diff and asserts `blocking ≥ 1`.
7. **Sales-pause everywhere + design tokens.** `useSalesStatus` into `url-scan-flow-cards.tsx`, `scan/preview`, `github/installed`, `quickstart`, `pricing`; add Geist stack and shape tokens in `globals.css`; replace emoji with SVG glyphs. Proof: `tests/public-copy-vendor-neutral` extended with a colour-class grep and a `paused` snapshot test.
8. **Admin funnel.** `admin/onboarding/page.tsx` reading `/api/activation?aggregate=1`. Proof: seeded fixtures render seven door rows in both themes with identical DOM.

Word count: about 1,770.

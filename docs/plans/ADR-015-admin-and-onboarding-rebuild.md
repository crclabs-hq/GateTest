# ADR-015: one admin, computed not listed, and onboarding end to end

**Status:** PROPOSED, 2026-11-10. Design only: this PR ships the ADR and its ledger items, no application code.
**Revision 2, 2026-11-10** (review of the first revision, head 671d894e). Nothing moved between packages. Changed: two citations (sections 1.1, 1.2); one step-up rule with every action ruled (6.1, 6.3, 6.4); token aliases so A01 breaks no reader (2.2); migration numbers and directories (section 10: A06 is 0034; O01, O04 and O03 are schema files 0002 to 0004); week buckets for the funnel (5.3, 7.7); the shared-tests rule and full dependency lists for wave 4 (section 10); the wording list (14.1). Added to file lists: A01 (the palette oracle and one count test), A07, A08 (`ConsoleOverviewPage.tsx`, one spec), A13 (four files that name the cron path), A19, A26, A27, A28.
**Revision 3, 2026-11-10** (the O05 builder's finding and the reviews of the first wave-1 PRs). Nothing moved between built packages (A01 to A05, O01 to O04). Changed: the O05 row, which named the wrong files (section 10, "O05 in detail"); O06 no longer deletes `components/v2/Hero.tsx`, which nine pages import; the "Wrong?" control already exists (`components/FindingWrong.tsx`), which the first revisions missed, so O09 switches it to the dispute route instead of adding a second control; three packages added: O13 (save a website result), O14 (readers of `scans`), A29 (rate limits); neutral labels for O05 (14.1); review rulings in 5.1, 5.3, 5.4, 6.1, 7.2, 7.4, 7.5 and section 14. Four corrections before review: the dispute acknowledgement and its word (7.4, O09, 14.1); `SESSION_SECRET` as a prerequisite with a doctor check (14.2, O09); `server.fix` and `server.heal` as two rows (6.4); `api/control/actions/[name]/route.ts` in A05's list.
**Revision 4, 2026-11-10** (review of 6d2bd9bb: one blocker, wording accuracy, six review findings). Nothing moved between built packages. Changed: where the false-positive escalation and its 7 day dedupe live after O09, with the files O09 needs (7.4, section 10); the O05 words as built, listed truthfully (7.4, section 10, 14.1); the mailer's stale and failed rows (7.5); a job-handler registry in A06; three packages added: O15 (installation lifecycle and first-scan outcome), O16 (claim an installation after sign-in), S01 (whole-hostname matching); one flake recorded (section 11).
**Revision 5, 2026-11-10** (review of 3513d718). Nothing moved between built packages. Changed: console migrations are applied at deploy and checked, never run, by a request (new section 8.4, new package A30); the dispute row and its job are one statement, and one issue per rule holds under concurrency (7.4, O09); A06's row states what it built and what it changes: the ticks check and never migrate, and a queue transition never references a console table (section 10); a correction to section 1.1: the five console stores have never been written in production; minor items (O10, 7.5, 14.1, O08).
**Revision 6, 2026-11-10** (review of f4a5bcbb: three text gaps and O09 details). Nothing moved between built packages. Changed: how the deploy script runs the console core, the count of console files, and A30 as a step that needs Craig's go (8.4, section 14); the worker beat is read only when the console ledger check is ok (5.1, A09); how job keys are chosen and the one allowed module-level cache (8.1); the dispute statement with distinct parameters, the console check before it, a late row attaching to a live claim, and the field that shows an unknown escalation (7.4, O09).
**Revision 7, 2026-11-10** (A08 as built, `origin/gt-f171-a08-one-shell` at `17347069`, PR 8467). Nothing moved between packages and no scope, order or decision changed; file paths only, so each unbuilt package names where its files live in the one shell. Changed: A08 keeps the root page at `admin/page.tsx` (beside the `(console)` group, not `admin/(console)/page.tsx`); A10 `pipeline-trace/` is `(console)/fleet/`; A13 `learning/` is `(console)/modules/`; A16 `feedback/` is `(console)/support/` (feedback is `support/feedback/`); A18 `hn-launch/` is `(console)/launch/`; A20 `integrations/` and `medic/` are `(console)/estate/` (`estate/tallrig/`, `estate/medic/`); A24 `devices/` and `compliance/` are `(console)/security/devices/` and `(console)/security/compliance/`; the token alias table (2.2) names the css and launch page at their `(console)` paths. Section 1.1 stays as measured on `origin/main` 37509146. The old URLs stay as redirect `route.ts` files under `(console)/`, which A27 and A28 already own.

**Revision 8, 2026-12-12** (A18 as built, GT-F.330). `/admin/launch` is served by `website/app/admin/launch/page.tsx` (outside `(console)` so it works in both `GATETEST_CONSOLE` switch states) rendering `admin/(console)/launch/` (`LaunchView.tsx`, `poll-loop.js`); the actions `launch.poll`, `launch.draft`, `launch.seo-submit` live in `lib/control/actions/launch.ts` and queue the job kinds `launch_poll`, `launch_draft`, `launch_seo_submit` (`lib/control/jobs/launch.ts`), so no outside call runs inside a request; `GET /api/control/launch` (`lib/control/read/launch.ts`) reads the stored results and the launch metrics and spends nothing. The old pages and the four api routes are deleted and `/admin/hn-launch` is a temporary redirect to `/admin/launch` in `website/next.config.ts`. One behaviour change: the 60-second auto-poll of HN is gone, because every poll spends the server key and so needs its own step-up (6.4); the page refreshes only while a launch job is in flight. KI 134 is closed (`tests/launch-console.test.js`).
**Revision 9, 2026-12-13** (ADR-038 Stage 5, GT-C.40). `/admin/launch` is folded into Community (`admin/(console)/community/CommunityView.tsx`) as a saved view pre-filtered to the watched launch thread (while `/admin/launch` and the `/admin/hn-launch` redirect keep serving cleanly). `launch.poll` (`launch_poll`) is retired now that ADR-038 `community_poll` thread-watch (`GT-C.37`) captures launch-thread replies including comments that never name GateTest; `launch.draft` (`launch_draft`) is renamed to `community.draft` (`community_draft`, `actions/community.ts` / `jobs/community-draft.ts`, `GT-C.39`); `launch.seo-submit` (`launch_seo_submit`) remains under Community unchanged.
**Ordered by:** Craig, 2026-11-10: "we need full admin dashboard end to end (smart) redesigned the most intelligent superior engineering possible and onboarding ... Do not ask for design preferences or present options; execute the optimal technical path."
**Builds on:** ADR-008 (Mission Control, ACCEPTED 2026-10-31; its control core is kept as built), ADR-007 (the vault), ADR-003 (migrations), `DESIGN.md` (2026-11-02), `docs/admin-audit/05-synthesis.md`, `docs/onboarding-audit/05-synthesis.md`.
**Amends ADR-008** in five places, each stated where it happens: the flag is retired at stage 1 instead of stage 4 (section 2.6); pillar names and routes (section 3); the token file (section 2.2); customer-email sign-in is kept but bound to a role (section 6.1); every job-like action runs through one job table (section 8.1).
**Naming:** the git host is Merjax (named Gluecron until 2026-11-10). Identifiers and paths that still carry the old name (`.gluecron/workflows/`, `gluecron-bridge.js`, the stored host value `gluecron`, `website/app/connect/gluecron/`) are cited as they are on disk; renaming them belongs to the rename items GT-F.204 to GT-F.206, not to this ADR.

## Decision

1. **One admin.** The shell is the console shell in `website/app/admin/(console)/`. The token file is `website/app/admin/tokens.css`, re-valued to `DESIGN.md`. The primitives live in `website/app/admin/_ui/`. The one admin check is `requireActor` (`website/app/lib/control/authz.ts`), the one write path is `POST /api/control/actions/<name>`, the one live channel is `GET /api/control/stream`. `AdminShell.tsx`, `AdminPanel.tsx`, `tabs/`, `legacy/`, the second token set and every `/api/admin/*` route except the Ops app's `/api/admin/app/*` are deleted, in the stages of section 9.
2. **The flag goes first, not last.** `GATETEST_CONSOLE` is deleted from code in the one-shell package (A08). Every existing page keeps its URL and its content inside the one shell on the day the flag goes, so nothing is dark and nothing is duplicated; pages are then rebuilt on the control plane one pillar at a time.
3. **Smart means computed.** `/admin` opens on one verdict sentence, a ranked list of next actions each carrying the read that produced it, and an anomaly and drift panel computed with deterministic statistics from tables the platform already writes. No AI call, no new service, no number without a successful read.
4. **Onboarding is one journey with five doors.** Result first, then save, connect, baseline, gate. One activation record derived on read, one first-run page (`/welcome`), one checklist, one funnel measured from `adoption_events` and the owner tables, one admin view (`/admin/onboarding`).

## 1. What is true today (measured 2026-11-10 on `origin/main` 37509146)

### 1.1 Admin

| Fact | Evidence |
|---|---|
| Two shells. The legacy sidebar has 12 links; the legacy panel has 10 URL-less tabs; the console shell is a third navigation behind a flag | `website/app/admin/AdminShell.tsx:17-30`, `website/app/admin/AdminPanel.tsx:26-37`, `website/app/admin/(console)/ConsoleNav.tsx:19-36` |
| The console shell is drawn fixed over the legacy layout instead of replacing it | `website/app/admin/(console)/ConsoleRoot.tsx:7-9` |
| The flag is read in four code places | `(console)/_ui/flag.ts:2-3`, `(console)/ConsoleRoot.tsx:25`, `admin/layout.tsx:75`, `admin/page.tsx:39` |
| The console has one built page. Its seven Overview tiles are all NOT CHECKED, and its status bar has four NOT CHECKED fields | `(console)/overview/OverviewView.tsx:10-30`, `(console)/_ui/StatusBar.tsx:27-30` |
| Fleet, Modules, Triad, Tenants and Security are disabled nav entries with no page | `(console)/_ui/lib/shortcuts.js:16-20` |
| No read model exists: `website/app/lib/control/read/` is absent, the console fetches only the stream, and the action registry holds one action (`session.revoke`) | `website/app/lib/control/actions.ts:80`, `(console)/_ui/useControlStream.tsx:55` |
| Two token sets, and neither holds the `DESIGN.md` values: the four elevation colours `#090A0F`, `#0E1016`, `#13161F`, `#191D28` appear in no stylesheet under `website/app` | `admin/tokens.css:25-41` (light first, `#ffffff` / `#000000`), `(console)/_ui/tokens.css:10-26` (`#0a0c10`), `DESIGN.md:9-14` |
| Both token sets break the radius rule (4 or 6 px): each defines an 8 px radius; the legacy set defines two drop shadows | `admin/tokens.css` `--gt-admin-radius-lg`, `--gt-admin-shadow`; `(console)/_ui/tokens.css` `--mc-r-2` |
| Two primitive sets: `admin/_ui/` (Panel, Mark, Stat, VerdictHeadline, NextActions, useAdminFetch) and `(console)/_ui/` (Tile, StatusDot, DataTable, CommandPalette, StepUpPrompt, useControlStream) | `admin/_ui/index.ts`, `(console)/_ui/index.ts` |
| Two session systems and two step-up mechanisms: the legacy admin session with a `gt_admin_fresh` cookie, and `gt_console` with single-use grants bound to (session, action, input hash) | `website/app/lib/admin-guard.ts:84-92`, `website/app/lib/control/session.ts:20`, `website/app/lib/control/stepup/http.ts:50-60` |
| A console login is refused when `CONTROL_AUDIT_KEY` is unset. Whether production has it set is NOT CHECKED from this checkout | `website/app/api/control/session/route.ts:51` |
| Pages reachable from no navigation: `/admin/medic`, `/admin/primitives`, `/admin/system`, `/admin/overview` | no `href` to them under `website/app`; `admin/(console)/_ui/lib/routes.js:13-18` |
| Four legacy surfaces read through the three-state hook (devices, the health deploy panel, primitives, overview); every other page and tab uses raw `fetch` | e.g. `admin/compliance/page.tsx:29`, `admin/feedback/page.tsx:79`, `admin/support/page.tsx:55` |
| The learning page drops two of its three reads on failure: the status and trend results have no else branch | `admin/learning/page.tsx:119-120` (the main read's failure is shown, `:116`) |
| Refresh is inconsistent: 60 s on Overview and the launch page, 30 s on LiveOps, the build bar and siblings, an SSE feed on pipeline trace, nothing elsewhere | `admin/OverviewDashboard.tsx:22`, `admin/useLiveRefresh.tsx:17`, `admin/tabs/PlatformSiblings.tsx:103`, `admin/pipeline-trace/LiveScanFeed.tsx:100` |
| Ten admin files exceed 300 lines; so do two admin routes and three admin libs | `admin/pipeline-trace/page.tsx` 573, `admin/admin.css` 507, `admin/triage/page.tsx` 464, `admin/learning/page.tsx` 448, `admin/tabs/WatchdogPanel.tsx` 425, `admin/secrets/logic.js` 419, `admin/hn-launch/page.tsx` 399, `admin/tabs/NuclearScanTab.tsx` 339, `admin/tabs/WatchdogTab.tsx` 338, `admin/secrets/SecretsPanel.tsx` 335; `api/admin/triage/pipeline/route.ts` 818, `api/admin/health/route.ts` 333; `lib/admin-overview-model.ts` 540, `lib/admin-ops.js` 365, `lib/admin-session.ts` 308 |
| In-memory state on admin paths: a 30 s module cache, and self-scan history that falls back to process memory | `api/admin/platform-siblings/route.ts:75`, `lib/self-scan-status.js:84-87` |
| The deploy-parity check asks GitHub, whose mirror has been frozen since 2026-10-12, whether production is on main | `lib/admin-build-status.ts:62-74` (`crclabs-hq/GateTest` through `api.github.com`) |
| A GET spends the server AI key | `api/admin/hn-launch/poll/route.ts:80-83` |
| A cron route authorises every caller outside production | `api/admin/learning/cron/route.ts:42` (`if (process.env.NODE_ENV !== "production") return true;`) |
| Fifteen mutating handlers behind the legacy guard run with a same-origin check and no step-up, and fourteen of those write no audit row; one GET spends money (section 6.3) | `lib/admin-guard.ts:86-87`; the handlers in section 6.3 |
| Of the tables an insight engine needs, these are written today: `usage_events`, `scan_queue`, `scan_slots`, `adoption_events`, `admin_auth_audit`, `api_calls`. These five have writers that **never run on main**: `control_heartbeats`, `module_stats`, `self_scan_runs`, `estate_scan_runs`, `estate_findings`. Every console store writes through `guarded()`, whose default migration check is a shim that always answers not_checked ("migration runner not wired"), and no caller on main passes a real one; the only caller of the console runner is the console sign-in. (Revisions 1 to 4 listed these five as written. That was wrong: the INSERT statements exist and are never reached.) A06 wires the two ticks; A30 fixes the default for every store (section 8.4) | `website/app/lib/control/stores/migrate-contract.ts:24-28`, `:46-47`; `website/app/api/scan/worker/tick/route.ts:227-236` (no deps passed); `website/app/api/control/session/route.ts:52`; `website/app/lib/usage-ledger.js:306`, `website/app/lib/adoption-events.js:147` |
| No heartbeat is written by the pull-deploy; its last run is a status file read by `/api/platform-status` | `website/app/api/platform-status/route.ts:55` |
| No admin search route exists; `scans` has no commit column (`scan_queue.sha` has) | `website/app/api/admin/` listing; `website/migrations/schema/0001_baseline.sql:15-34` |
| The existing verdict, panel and next-action model is sound and unit-tested, and reads through the legacy route | `lib/admin-verdict.ts`, `lib/admin-next-actions.ts`, `lib/admin-overview-model.ts`, `api/admin/overview/route.ts` |

Admin-audit status by file existence: PR 1 (tokens, Geist, hue ratchet), 2 (primitives), 3 (Overview, rule zero, next actions) and 6 (health and deploy truth) landed. PR 11 and 12 are partial. PR 4, 8, 9 and 10 are not done. PR 5 and 7 are unverified.

### 1.2 Onboarding

| Fact | Evidence |
|---|---|
| Onboarding-audit PRs landed: 1a, 1b, 1c, 9, 11, 13. Partial: 2, 3, 4a, 5, 6, 8a, 8b. Not landed: 4c, 7, 10, 14. Not checked: 4b, 12 | e.g. `website/app/lib/distribution.ts:51`, `website/app/lib/installation-claim.js:28-50`, `website/app/lib/engine-build.js:43` |
| There is no first-run page: no `page.tsx` under `website/app` matches welcome, first-run or getting-started | grep, 2026-11-10 |
| The install done page is static: it says "GateTest is live." with no result id, no state and a pricing link | `website/app/github/installed/page.tsx:20-27`, `:57-63` |
| First scans are queued from the unauthenticated redirect, not from a signed webhook; the webhook handles no `installation` event | `website/app/api/github/callback/route.ts:203`, `website/app/lib/github-events.js` |
| An installation is bound to an account through the user's own installation list (landed) | `website/app/lib/installation-claim.js:28-50`, `api/github/callback/route.ts:74` |
| `website/app/lib/activation.js` does not exist; the dashboard has no checklist and reads only `scans` and `customers` | `website/app/api/dashboard/route.ts:67-79` |
| `scans` has no `source` column; a claimed scan is told apart by a `claim_` session id | `website/migrations/schema/0001_baseline.sql:15-31`, `website/app/lib/scan-claim.js:116-118` |
| There is no `/connect` chooser page; `/github/setup` is the only connect page | `website/app/connect/` holds only `gluecron/` |
| The Merjax door is a notify-me form: no connect flow, and no write of an `installations` row with the Merjax host anywhere | `website/app/connect/gluecron/page.tsx:41-50` |
| Merjax sign-in exists in code and is offered as an unavailable row whose rendered text is "Gluecron sign-in is not switched on yet." (the old name; the rename sweep changes it) | `website/app/lib/sign-in-providers.js:47`, rendered by `website/app/login/page.tsx` |
| After checkout the key is e-mailed and the success page says so without showing whether it was sent; Continuous sends no e-mail at all | `website/app/checkout/success/page.tsx:85-86`, `website/app/api/stripe-webhook/route.ts:296-327` |
| No welcome or activation e-mail exists | mailers: `lib/digest-mailer.js`, `lib/no-slop-gate-mailer.js`, `lib/release-notifier.js`, `lib/password-auth-policy.js` |
| Seven funnel events exist and are written: install, first_scan, playground, claim, checkout, app_install, app_first_scan. The only reader is the public weekly count; no admin route reads them. `/web` and `/scan/url` record no event | `lib/adoption-events.js:63-65`, `:212`; `api/stats/public/route.ts:27` |
| `/web` and `/scan/url` results offer no way to save the result; `/playground` does | `website/app/playground/page.tsx:837` |
| A "Wrong?" control exists and records: `FindingWrong` posts a down rating with the rule id to `/api/feedback`, which writes `feedback_events` (surface `finding`) and opens or comments on a false-positive issue. It is mounted on the `/web` result, the playground findings panel and the preview. There is no `finding_disputes` table; `api/finding/` holds only `dismiss/`. (The first two revisions said nothing recorded a dispute. That was wrong.) | `website/app/components/FindingWrong.tsx:26-72`, `website/app/components/url-scan-flow-cards.tsx:212`, `website/app/components/FindingsPanel.tsx:403`, `website/app/api/feedback/route.ts:122-128`, `website/migrations/schema/0001_baseline.sql:256-270` |

## 2. One admin

### 2.1 The shell

The console shell survives: `ConsoleRoot`, `ConsoleNav`, `StatusBar`, `ShortcutLayer`, `CommandPalette`, `ControlStreamProvider`. `admin/layout.tsx` keeps only the fonts, the nonce theme script and the token import. Every signed-in page lives in the route group `admin/(console)/`, whose layout is the shell and the session check. The sign-in screen is its own route, `/admin/login`, outside the group. `/admin` signed out redirects to `/admin/login`.

Shell anatomy, bound by `DESIGN.md`:

- **Rail** (shell tier `#0E1016`, 208 px): the grouped navigation of section 3. Each entry shows a signal (worst mark plus count, or the read-failed bar) taken from the same payload as the Overview, so rail and page cannot disagree. At 900 px and below the rail is a drawer with a scrim and a focus trap.
- **Top bar:** search field that opens the palette, signed-in login and role, theme toggle, sign out.
- **Status bar** (fixed footer, 36 px): deployed commit against Merjax main, gate-path verdict, queue depth, last worker beat age, stream state. Each field is one of ok, problem or NOT CHECKED with its reason.
- **Main** (canvas `#090A0F`): tables at 36 px rows, Geist 13 px, Geist Mono tabular numerals on every number, slide-over drawers (hover tier `#191D28`) for a row's detail so a list is never left.

### 2.2 Tokens

One file: `website/app/admin/tokens.css`, the home `DESIGN.md` names. One namespace: `--gt-admin-*`. `(console)/_ui/tokens.css` is deleted and `(console)/_ui/ui.css` is rewritten onto the surviving names (A01). This amends ADR-008 section 2.2, which gave the console its own tokens.

| Token | Value | Source |
|---|---|---|
| `--gt-admin-canvas` | `#090A0F` | `DESIGN.md` tier 1 |
| `--gt-admin-shell` | `#0E1016` | tier 2 |
| `--gt-admin-surface` | `#13161F` | tier 3 |
| `--gt-admin-raised` | `#191D28` | tier 4 |
| `--gt-admin-hairline` | `1px solid rgba(255, 255, 255, 0.07)` | `DESIGN.md` section 1 |
| `--gt-admin-highlight` | `inset 0 1px 0 0 rgba(255, 255, 255, 0.05)` | `DESIGN.md` section 1 |
| `--gt-admin-radius-sm`, `--gt-admin-radius-md` | `4px`, `6px` | the 8 px radius and both drop shadows are deleted |
| ink and accent | the existing dark values, kept only where `tests/admin-input-contrast.test.js` and the contrast walk pass on the new tiers | measured by A01, not typed here |

**Aliases, so no consumer breaks in A01.** A01 changes values and adds the new names; it removes no name a file outside its own list still reads. Every removed or renamed token stays defined in the one token file as an alias until its last consumer is gone, and A28 deletes the alias block.

| Old name (still read today) | Kept by A01 as an alias of | Read by, and the package that migrates or deletes that reader |
|---|---|---|
| `--gt-admin-bg` | `--gt-admin-canvas` | `admin/(console)/secrets/secrets.css` (A26); `lib/admin-hue.js`, `tests/admin-hue-ratchet.test.js:181-210`, `website/e2e/admin-tokens.spec.ts:617-618` (A28) |
| `--gt-admin-surface-2`, `--gt-admin-bg-alt` | `--gt-admin-raised` | `admin/(console)/health/health.css` (A19); `admin/(console)/launch/page.tsx` (deleted by A18); `admin/tabs/PlatformSiblings.tsx` (deleted by A20); `admin/(console)/secrets/secrets.css` (A26); `lib/admin-hue.js` (A28) |
| `--gt-admin-line`, `--gt-admin-border` | the hairline colour, `rgba(255, 255, 255, 0.07)` | `admin/overview/overview.css` (deleted by A09); `admin/(console)/health/health.css` (A19); `admin/(console)/launch/page.tsx` (A18); `admin/tabs/PlatformSiblings.tsx` (A20); `admin/(console)/secrets/secrets.css` (A26); `lib/admin-hue.js` (A28) |
| `--gt-admin-radius-lg` | `--gt-admin-radius-md` (6 px) | `admin/overview/overview.css:15` (A09); `admin/(console)/secrets/secrets.css:25,105,150,160` (A26) |
| `--gt-admin-shadow`, `--gt-admin-shadow-sm`, `--gt-admin-shadow-md` | `none` | `admin/(console)/secrets/secrets.css:163` (A26) |

`--gt-admin-surface` keeps its name with the tier 3 value. `--gt-admin-line-strong` and `--gt-admin-border-strong` survive as they are: a form control's border needs 3:1 against its ground, which a 7% hairline cannot give. The `--mc-*` names need no alias: their only readers are the console stylesheet A01 rewrites and `tests/console-ui-tokens.test.js`, which A01 owns. `admin/admin.css` and `admin/_ui/primitives.css` are in A01's own list and move to the new names there.

The palette oracle `website/app/lib/admin-hue.js` (`ADMIN_THEME_TOKENS`) must equal the token file (`tests/admin-hue-ratchet.test.js`), so A01 updates its values and adds the new names in the same PR; its old keys stay exactly as long as their aliases do. If that changes how many colour literals the oracle holds, A01 corrects the exact count in `tests/no-hardcoded-color-literals.test.js:108` and drops that test's exclude line for the deleted console token file.

Rulings:

- **Dark is the theme.** The bare `:root` block is the dark theme. A light theme stays as a value-only block under `:root[data-theme="light"]`, chosen explicitly with the existing toggle; the `prefers-color-scheme` switch is removed, because `DESIGN.md` specifies one elevation system and the operator's choice must not depend on the OS.
- **The hue law stays** (no red, orange, amber or yellow; state is a mark plus a word): `tests/admin-hue-ratchet.test.js` and `website/app/lib/admin-hue.js` are kept and ratcheted to zero in A28.
- **Generated over typed.** A new test parses the tier table out of `DESIGN.md` and compares it with the token file, so the two cannot drift.
- **Relation to GT-F.135** (one token source for the whole site): this ADR removes the second admin set; GT-F.135 later merges the admin file with `website/app/globals.css`. Neither blocks the other.

### 2.3 Primitives

One directory, `website/app/admin/_ui/`. `(console)/_ui/` is moved into it (A07) and deleted.

| Survives | From | Replaces |
|---|---|---|
| `Panel`, `ReadStamp`, `FailedState`, `CannotTellState`, `VerifiedEmpty` | `admin/_ui/Panel.tsx` | `Tile`, `StatusDot`, `states.ts` (deleted: one three-state primitive) |
| `Mark`, `MarkSprite`, `StatusLabel`, `marks.ts` | `admin/_ui/` | every local status pill |
| `Stat`, `StatStrip`, `RelativeTime`, `CopyId`, `useNow` | `admin/_ui/` | local formatters |
| `VerdictHeadline`, `NextActions` | `admin/_ui/` | fed by the control read model instead of `/api/admin/overview` |
| `DataTable`, `Sparkline`, `Kbd`, `ModalDialog`, `ConfirmDialog` | `(console)/_ui/` | ad-hoc tables and `confirm()` |
| `ActionButton`, `StepUpPrompt`, `stepup-client.ts` | `(console)/_ui/` | `useAdminStepUp.tsx`, `step-up-fetch.js`, `secrets/useStepUp.ts` (deleted in A26 and A28) |
| `CommandPalette`, `ShortcutLayer`, `commands.ts`, `lib/shortcuts.js`, `lib/fuzzy.js` | `(console)/_ui/` | none |
| `StatusBar`, `useControlStream`, `lib/sse.js`, `lib/backoff.js` | `(console)/_ui/` | `useLiveRefresh.tsx`, `BuildStatusBar.tsx`, `LiveOps.tsx`, `LiveScanFeed.tsx` |
| `useControlRead` (new, A07) | new | `useAdminFetch.ts`: the same three-state classification, plus refetch on a matching stream event |
| `Drawer`, `Tabs`, `EntityHeader`, `MaskedValue`, `Snippet` (new, built by the first package that needs each: A11, A14) | new | admin-audit section 3 |

**The tile contract (Doctrine 1 and 6).** Every tile, rail signal, status-bar field and palette result group is exactly one of:

| State | Meaning | Render |
|---|---|---|
| `ok` | the read succeeded and the subject is fine | value, "Read 12 s ago", pass mark |
| `problem` | the read succeeded and the subject is not fine | value, the severity mark and word, the next action |
| `not_checked` | the read failed, timed out, was refused, or cannot decide | no value, dashed border, the reason, the one thing that decides it |

A read model returns `{state: 'ok' | 'empty' | 'not_checked', reason?, data?}` (ADR-008, kept); the tile's `problem` comes from the verdict function over an `ok` read. A zero is shown only after an `ok` read. An empty list reads "None. Verified: 0 rows" with the query name.

### 2.4 One check, one write path, one live channel

- **Reads:** `GET /api/control/<pillar>[/...]`, each calling `requireActor(req, {role: 'viewer', mutating: false})` and one typed read model in `website/app/lib/control/read/`. A GET never writes and never spends; a test asserts it.
- **Writes:** only `POST /api/control/actions/<name>` (`website/app/lib/control/actions.ts`, kept as built): authz, validate, step-up consume, load before, apply, audit row and outbox event in one transaction. In the route the actor check comes before the action lookup (A05), so an unknown action name and a known one are indistinguishable to a caller with no session. The registry is split into one file per pillar under `website/app/lib/control/actions/` so parallel packages never edit the same file (A05).
- **Effects and blast radius.** `ActionSpec` gains a required `effects` list (section 6.1), from which `stepUp` follows, and a required `blastRadius(input, before)` that returns what will change in words and numbers ("revokes 1 key used 412 times, last 3 min ago, by 1 customer"). `ActionButton` shows it, with the role and whether step-up is required, before the click is accepted. This is the `DESIGN.md` "explicit blast-radius controls" rule made a type error to omit.
- **Live:** `GET /api/control/stream` (kept: outbox cursor, 55 s bound, `Last-Event-ID`). Events are invalidations: `{kind, pillar}` and no tenant data. `useControlRead` refetches its read when a matching kind arrives. An action's event is written in the action's own transaction, with its audit row. A producer outside the console, the scan queue first, writes its event after its own change has committed, as one separate best-effort statement: the product's queue never references a console table (ruling from the A06 review, section 10), and a lost event costs a little staleness and nothing else, because an event carries no data. Events are a live feed with tolerated gaps; state is always read from `scan_queue`, never from an event. So every visible panel also revalidates at least every 60 s while the stream is open. The two cases differ on purpose: an admin action must not happen unaudited, so its audit row and event share its transaction and a failed audit write refuses the action; a customer's scan must not depend on a console table, so a failed event write is dropped and the scan goes on. When the stream is not open, the status bar says so and visible panels revalidate every 30 s; a hidden tab reads nothing.

### 2.5 What is deleted, and when

| Deleted | Stage | Package |
|---|---|---|
| `(console)/_ui/tokens.css`, the 8 px radius, the drop-shadow tokens | 0 | A01 |
| `(console)/_ui/` as a directory; `Tile`, `StatusDot`, `states.ts` | 1 | A07 |
| `AdminShell.tsx`, `AdminPanel.tsx`, `ui.tsx`, `legacy/page.tsx`, `(console)/_ui/flag.ts`, `(console)/_ui/lib/routes.js`, `(console)/ConsoleOverviewPage.tsx` (its only importer is `admin/page.tsx:40`, deleted in the same PR), `(console)/system/`, `admin/primitives/` (merged into `/admin/design-system`), `BuildStatusBar.tsx` | 1 | A08 |
| Each legacy tab, page body and `/api/admin/*` route, with the pillar that replaces it (section 4) | 2 | A09 to A26 |
| `api/db/init` (schema belongs to the migration runner, ADR-003) | 2 | A19 |
| `lib/admin-guard.ts`, `lib/admin-session.ts`, `lib/admin-session-store.ts`, the `X-Admin-Token` path in `lib/admin-auth.ts`, `lib/secrets/http.ts` `requireAdminAsync`, `api/admin/auth/*`, `api/admin/step-up` | 3 | A27 |
| `admin.css` remainder, `useLiveRefresh.tsx`, `useAdminStepUp.tsx`, `step-up-fetch.js`, `_ui/useAdminFetch.ts`, `lib/admin-fetch.ts`, `api/admin/stats`, the empty `tabs/` directory | 3 | A28 |

`/api/admin/app/*` (the Ops app's device-signed API, GT-F.6) is not part of the web console and is kept at its URLs, because a shipped phone app calls them.

### 2.6 How the flag is retired

A08 removes every read of `GATETEST_CONSOLE` (the four places in section 1.1), deletes `flag.ts` and `/admin/legacy`, and replaces `website/e2e/console-flag.spec.ts` with a test that fails if any file under `website/` reads the variable. From that merge there is one shell, whatever the box's environment says; the variable is inert and its `env-catalogue.js` entry is removed in the same PR. This amends ADR-008 section 3, which kept the flag until stage 4: two shells kept side by side for four stages is the drift this ADR exists to end, and A08 keeps every page working, so the flag protects nothing.

Why this is safe: A08 does not rebuild pages. It moves each existing page directory under `(console)/` at its existing URL, lifts the nine non-overview tabs into routes that render the existing tab components unchanged, and renders the existing honest Overview (`OverviewDashboard`) at `/admin`. Reads keep using the legacy routes and the legacy session until each pillar package replaces them. If `gt_console` cannot be minted (for example the audit key is unset), control-backed panels say NOT CHECKED with that reason and a link to the secret; legacy-backed pages are unaffected.

## 3. Information architecture

Fourteen entries in five groups. This replaces the 12 sidebar links, the 10 tabs and the 6 console pillars. Pillar names amend ADR-008: Triad becomes Estate (the word the tables, the module and ADR-004 use) and Tenants becomes Customers.

| Group | Entry (keys) | Route | Data source | Live update (stream kinds) |
|---|---|---|---|---|
| | Overview (`g o`) | `/admin` | `/api/control/overview` and `/api/control/insights`: `control_heartbeats`, `scan_queue`, `scan_slots`, `self_scan_runs`, `usage_events`, `module_stats`, `estate_findings`, the pull-deploy status file | every kind (invalidates the affected panel) |
| Gate | Fleet (`g f`) | `/admin/fleet` | `scan_queue`, `scan_slots`, `control_heartbeats`, `control_jobs` | `scan.*`, `job.*`, `beat.missed` |
| Gate | Scans (`g s`) | `/admin/scans`, `/admin/scans/[id]/[tab]` | `scans`, `scan_queue`, `scan_findings`, `scan_history`, `fixes_log` | `scan.finished`, `scan.failed` |
| Gate | Watches (`g w`) | `/admin/watches` | `watches`, `heal_history`, `control_heartbeats` (`watches_tick`) | `watch.*` |
| Gate | Modules (`g m`) | `/admin/modules`, `/admin/modules/[name]` | `src/core/registry.js`, `module_stats`, `module_confidence`, `dissent`, `finding_dismissals`, `rule_suppressions`, `finding_disputes`, `website/app/data/precision.json` | `scan.finished`, `action.modules.*` |
| Customers | Customers (`g c`) | `/admin/customers`, `/admin/customers/[id]/[tab]` | `customers`, `installations`, `continuous_subscriptions`, `mcp_subscriptions`, `no_slop_gate_subscriptions`, `marketplace_purchases`, `scans`, `usage_events`, `control_tenant_controls` | `customer.*`, `subscription.*`, `install.*` |
| Customers | Keys (`g k`) | `/admin/keys` | `api_keys`, `api_calls` | `action.key.*` |
| Customers | Support (`g u`) | `/admin/support`, `/admin/support/feedback` | `support_conversations`, `support_messages`, `support_controls`, `support_spend_day`, `feedback_events` | `support.*` |
| Growth | Onboarding (`g n`) | `/admin/onboarding` | `adoption_events`, `installations`, `scan_queue`, `scans`, `notify_signups`, `onboarding_emails`, `lib/activation.js` | `install.*`, `funnel.*` |
| Growth | Launch (`g l`) | `/admin/launch` | Launch saved view of Community (`community_mentions`, `community_queries`), `control_jobs` (`launch_seo_submit`), and launch metrics read by `api/admin/metrics/launch` | `job.launch.*`, `job.community.*` |
| Platform | Health (`g h`) | `/admin/health` | env catalogue, the migration ledger, `control_heartbeats`, the pull-deploy status file, the `/api/platform-status` `backups` block | `beat.*`, `deploy.*` |
| Platform | Estate (`g e`) | `/admin/estate/[tab]` | `estate_scan_runs`, `estate_findings`, `control_heartbeats` (`sibling:*`), `admin_platforms`, `medic_runs`, `medic_board`, estate keys in the vault | `estate.*`, `beat.*` |
| Platform | Secrets (`g x`) | `/admin/secrets`, `/admin/secrets/[id]` | `platform_secrets`, `platform_secret_history`, `platform_secret_audit` (ADR-007, unchanged store) | `action.secret.*` |
| Governance | Security (`g y`) | `/admin/security/[tab]`: sessions, roles, factors, audit, devices, accounts, compliance | `control_sessions`, `control_roles`, `control_passkeys`, `control_totp`, `control_audit`, `admin_auth_audit`, `audit_log`, `platform_secret_audit`, `ops_app_devices`, `ops_app_audit` | `action.session.*`, `auth.*` |

Not in the rail and reached from the palette and the help overlay: `/admin/design-system` (the specimens of `/admin/primitives` and `/admin/system`, signed-in only, acting on nothing).

URL rules (admin-audit section 1, kept): a list and its entity share a root; tabs are path segments; filters are query strings and survive reload; a repository URL carries its host (`/admin/customers/[id]/repos`, host in the row). Every old URL answers a permanent redirect to its new home for as long as the admin exists.

Routes the admin audit proposed and this ADR does not create, each with its ruling: `/admin/findings` (no per-finding lifecycle store exists; findings live on the scan page), `/admin/repos` (the Repos tab of a customer, and Watches), `/admin/revenue` (no payment-event store; the customer Billing tab says NOT CHECKED with "Open in payments"), `/admin/deploys` (Health), `/admin/rules` (Modules), `/admin/audit` and `/admin/compliance` (tabs of Security).

## 4. Where everything lands

Nothing is orphaned and nothing is dropped. "Lift" is A08 (same component, new route); "rebuild" is the pillar package.

### 4.1 Pages and tabs

| Today | New home | Lift | Rebuild |
|---|---|---|---|
| `/admin` (Overview tab, stats bar, `LiveOps`, `BuildStatusBar`) | `/admin`; build status moves to the status bar and Health | A08 | A09 |
| `/admin?tab=scan` Repo Scan, `?tab=server` Server Scan, `?tab=nuclear` Forensic Scan | `/admin/scans`, one "New scan" sheet with kind repo, server or forensic; every kind is enqueued, none runs in the request | A08 | A11 |
| `/admin?tab=scans` Recent Scans | `/admin/scans` (paged, filterable) and `/admin/scans/[id]/[tab]` | A08 | A11, A23 |
| `/admin?tab=watchdog` (`WatchdogTab`, `WatchdogPanel`, `WatchdogBriefing`) | `/admin/watches` | A08 | A12 |
| `/admin?tab=customers` | `/admin/customers`, `/admin/customers/[id]/[tab]` | A08 | A14 |
| `/admin?tab=keys` (`KeysTab`) | `/admin/keys`; `EstateKeysPanel` moves to `/admin/estate/keys` | A08 | A15, A20 |
| `/admin?tab=platforms` (`PlatformsTab`, `PlatformSiblings`) | `/admin/estate/platforms`, `/admin/estate/siblings` | A08 | A20 |
| `/admin?tab=accounts` (`AccountsTab`) | `/admin/security/accounts`; tokens move into the vault | A08 | A24 |
| `/admin/health` | `/admin/health` | A08 | A19 |
| `/admin/triage` | the triage action on `/admin/scans/[id]/findings`; `FleetIntelligencePanel` moves to `/admin/modules` | A08 | A23, A13 |
| `/admin/pipeline-trace` (run form and live feed) | `/admin/fleet` (trace is a job; the feed is the stream) | A08 | A10 |
| `/admin/learning` | `/admin/modules` | A08 | A13 |
| `/admin/compliance` | `/admin/security/compliance` | A08 | A24 |
| `/admin/feedback` | `/admin/support/feedback` | A08 | A16 |
| `/admin/support` | `/admin/support` | A08 | A16 |
| `/admin/integrations/tallrig` | `/admin/estate/tallrig` | A08 | A20 |
| `/admin/secrets`, `/admin/secrets/[id]` | same | A08 | A26 |
| `/admin/devices` | `/admin/security/devices` | A08 | A24 |
| `/admin/hn-launch` | `/admin/launch` | A08 | A18 |
| `/admin/medic` (in no nav) | `/admin/estate/medic` | A08 | A20 |
| `/admin/primitives`, `/admin/system` (in no nav) | `/admin/design-system` | A08 | A08 |
| `/admin/overview` | redirect to `/admin` | A08 | none |
| `/admin/legacy` | deleted; redirect to `/admin` | A08 | none |
| sign-in on `/admin` (`AdminLogin.tsx`) | `/admin/login` | A08 | A27 |
| not present | `/admin/fleet`, `/admin/modules`, `/admin/onboarding`, `/admin/security/{sessions,roles,factors,audit}` | none | A10, A13, A17, A21 |

### 4.2 API routes

| Today (`/api/admin/...` unless said) | Becomes | Package |
|---|---|---|
| `overview`, `ops`, `stats` (overview half) | `GET /api/control/overview`, `GET /api/control/insights` | A02, A03, A09 |
| `pipeline-trace/stream`, `triage/pipeline` | the stream; actions `fleet.retry`, `fleet.cancel`, `fleet.trace` (a job) | A10 |
| `stats` (scans half); the admin calls to `/api/scan/run`, `/api/scan/server`, `/api/scan/nuclear`, `/api/scan/server-fix`, `/api/scan/fix`, `/api/scan/guidance`, `/api/heal/ssh` | `GET /api/control/scans`; actions `scan.enqueue`, `scan.forensic`, `scan.fix`, `server.fix`, `server.heal`. The public scan routes stay for customers; the admin stops calling them | A11 |
| `triage` | `GET /api/control/scans/[id]`; action `scan.triage` (a job) | A23 |
| `repos`, `watchdog/briefing`, `/api/watches` (admin handlers) | `GET /api/control/watches`; actions `watch.create`, `watch.update`, `watch.autofix-on`, `watch.autofix-off`, `watch.remove`, `watch.run`, `watch.run-fix`. `/api/watches/tick` stays a cron endpoint | A12 |
| `learning`, `learning/trend`, `learning/refresh`, `metrics/fp-rate`, `fleet-intelligence`, `/api/dissent` | `GET /api/control/modules`; actions `modules.refresh-confidence`, `modules.dissent`, `modules.severity-override`. `learning/cron` moves to `/api/internal/learning/cron` and fails closed in every environment | A13 |
| `stats` (customers half) | `GET /api/control/customers`, `GET /api/control/customers/[id]`; actions `customer.quarantine` (on and off), `customer.quota`, `customer.reveal` | A14 |
| `keys` | `GET /api/control/keys`; actions `key.issue`, `key.revoke` | A15 |
| `support`, `feedback` | `GET /api/control/support`; actions `support.model-on`, `support.model-off` | A16 |
| `notify` (DELETE) | `GET /api/control/onboarding`; action `growth.notify-remove` | A17 |
| `hn-launch/poll`, `hn-launch/draft`, `seo/submit`, `metrics/launch` | `GET /api/control/launch` (reads stored SEO job results & metrics, spends nothing); Community saved view (`read/community.ts`); actions `community.draft` (renamed from `launch.draft`) and `launch.seo-submit` (`launch.poll` retired in favour of `community_poll` thread-watch, ADR-038 stage 5) | A18 / GT-C.40 |
| `health`, `build-status`, `/api/db/init` | `GET /api/control/health`; action `health.self-test` (a job). `db/init` is deleted | A19 |
| `platform-siblings`, `platforms`, `estate-keys`, `integrations/tallrig`, `/api/medic/status` (admin read) | `GET /api/control/estate`; actions `estate.sweep`, `platform.add`, `platform.remove`, `estate-key.issue`, `estate-key.revoke`. Sibling probes run in the watches tick and are stored as `sibling:<name>` heartbeats, so the module cache goes | A20 |
| `audit-log`, `auth/revoke-all` | `GET /api/control/security`, `GET /api/control/audit`; actions `session.revoke`, `session.revoke-all`, `role.grant`, `role.revoke` | A05, A21 |
| `ops-devices`, `ops-devices/pairing-code`, `github-profiles`, `compliance` | `GET /api/control/security/{devices,accounts,compliance}`; actions `device.pair-code`, `device.revoke`, `account.add`, `account.remove` | A24 |
| `secrets`, `secrets/[name]`, `secrets/[name]/{reveal,verify,history}`, `secrets/apply`, `secrets/audit`, `step-up` | `GET /api/control/secrets`; actions `secret.set`, `secret.delete`, `secret.reveal`, `secret.verify`, `secret.apply`, `secret.restore` | A26 |
| `auth` (POST, DELETE), `/api/github/admin-login`, `/api/github/admin-callback` | sign-in mints `gt_console` directly; `DELETE /api/control/session` signs out | A27 |
| `/api/scan/history`, `/api/dashboard/intelligence` (admin-guarded reads) | guarded by `requireActor` | A27 |
| `app/*` (Ops app) | unchanged | none |

## 5. Smart: what the dashboard computes

Rules for everything in this section: deterministic; computed in SQL and pure functions with unit tests; no AI call and no server-key spend; every figure carries the name of the read that produced it and its age; a source that cannot be read yields NOT CHECKED for that one item and never a zero.

### 5.1 The verdict headline

One sentence, the worst state of the gate path (admin-audit rule zero, kept and ported from `lib/admin-verdict.ts`):

| Order | Condition | Headline | Source |
|---|---|---|---|
| 1 | a gate-path read failed | "Cannot confirm the gate: {read} failed" | the read itself |
| 2 | a gate-path read cannot decide | "Cannot tell whether the gate is running: {reason}" | same |
| 3 | worker beat older than its interval times three (read only when the console ledger check is ok; see below), or queue held past the stall limit | "Gate is not running" | `control_heartbeats` (`worker_tick`), `scan_queue`, `scan_slots` |
| 4 | blocking findings open on the estate, failed scans in the last hour, or the engine's latest self-scan failed | "Gate running; {n} blocked"; when the engine's own scan is the cause, "Gate running; the engine fails its own scan ({n} blocking)" | `estate_findings`, `scan_queue`, `self_scan_runs` |
| 5 | all ok | "Gate held" | all of the above |

The gate path is: worker, queue, git-host deliveries (last `scan_queue` row per host), engine (`self_scan_runs` latest), deployed build (section 5.4 row 1). Any other panel that is not ok appends "Partial verdict: {n} panels are not ok".

**A stale beat is an outage only when beats can be written** (ruling from the review of revision 5). While the console ledger is behind, the ticks write no heartbeat (section 8.4), so a beat row that exists but is old would read "Gate is not running" while scans run normally. A02 as built answers "Cannot tell" only when no beat row ever existed (`lib/control/read/gate-path.ts`, `readWorker`). Ruling: the worker beat is read only when `consoleSchemaState` is ok. Otherwise the worker read is row 2, "Cannot tell whether the gate is running", with the check's own reason ("console migrations: N pending"), whatever the row says. A02 is built and unmerged and the check arrives with A06, so the edit belongs to the first package after both that already owns the file: **A09** (`lib/control/read/gate-path.ts` and `tests/control-read-overview.test.js`). Until A09 nothing renders A02's verdict, so no screen can show the false outage.

**"Gate held" and the pass mark go together or not at all** (ruling from the A02 review). A02's verdict today answers "Gate held" with the pass mark withheld when the engine's latest self-scan failed and the worker is fresh. That pairing is a contradiction on the screen: the words say pass and the mark says not. The headline does differ: a failed engine self-scan is row 4, a problem on the gate path with the gate still running. The rule is decided in one place, the verdict function (`lib/control/read/overview.ts` over `gate-path.ts`), and A09 corrects it there with a control pair: "Gate held" is returned only when every gate-path read is ok and every gate-path subject is fine, and never without the pass mark.

### 5.2 Ranked next actions, each with its evidence

Built on the server from the same reads the page renders (ported from `lib/admin-next-actions.ts`). Each action is `{rank, mark, title, evidence: {read, value, readAt, href}, do: {href} | {action, input}}`. `evidence` is the row that proves it; `do` is either the page that fixes it or a registered action the operator can run in place (with its blast radius and step-up). Order: gate path first, then by mark (blocker, read failed, high, medium, cannot tell, low), then by age. The same list feeds the rail signals and keys `1` to `8`.

### 5.3 Anomaly detection

Method (one definition, `website/app/lib/control/insight/baseline.js`): for a series bucketed by hour, the baseline is the median of the same hour of the week over the trailing 28 days, and the spread is the median absolute deviation. A bucket is an anomaly when it is more than 4 spreads from the baseline and the absolute change exceeds the signal's floor. Fewer than 14 baseline buckets reads NOT CHECKED: "not enough history ({n} of 14)". A series the table below gives per day or per week uses the same method at its own grain: the comparable earlier buckets are the same weekday over 8 weeks, or the 8 preceding weeks, and fewer than 4 of them reads NOT CHECKED. Thresholds live beside each signal and are changed only with a control pair. The signals over the five console tables of section 1.1 have no history at all until A06 is deployed, so they read NOT CHECKED ("not enough history") for their first weeks; that is the true answer, not a defect.

| Signal | Series | Table and columns |
|---|---|---|
| Queue wait | p95 of start minus create per hour | `scan_queue.created_at`, `started_at` |
| Scan failure rate | failed over finished per hour, by host | `scan_queue.status`, `host`, `completed_at` |
| Scan volume | jobs per hour, by host and trigger | `scan_queue.created_at`, `host`, `triggered_by` |
| Slot saturation | hours in which the jobs running at once reached the slot count | `scan_queue.started_at`, `completed_at`; the slot count is the row count of `scan_slots`, which holds only the current claim and so has no history of its own |
| Module latency | p99 duration per module per day | `module_stats.duration_ms`, `created_at` |
| Module fire rate | findings per scan per module per day (a jump is a rule regression, a drop to zero is a dead rule) | `module_stats.findings` |
| Module error rate | errors per scan per module | `module_stats.errors` |
| AI spend | estimated USD per day by surface and key owner, against the trailing median and against the ceiling | `usage_events.usd_estimated`, `surface`, `key_owner`; `support_spend_day`; `continuous_ai_ledger` |
| API calls | calls and 5xx rate per key per hour | `api_calls.status_code`, `created_at`, `api_key_id` |
| Sign-in pressure | failed admin sign-ins and step-up failures per hour | `admin_auth_audit.result`, `ts`; `admin_step_up_attempts`; `control_stepup_attempts` |
| Funnel | weekly conversion between adjacent steps, per door. Week buckets only: the table keeps the Monday that starts each week and nothing finer (`website/app/lib/adoption-events.js:9`) | `adoption_events.event`, `channel`, `occurred_at` |
| Rule noise | dismissals, suppressions and disputes per rule per week; a source table with no rule id or no timestamp reads NOT CHECKED for that source and names the missing column | `finding_dismissals`, `rule_suppressions`, `finding_disputes`, and for history `feedback_events` where surface is `finding` |
| Engine self-scan | blocking count on the engine's own scan against the previous run | `self_scan_runs.error_count`, `received_at` |
| Heartbeat gaps | a beat older than three times its declared interval, which the beat carries itself as `detail.intervalSeconds` (120 for `worker_tick`, 300 for `watches_tick`, as A06 writes them) | `control_heartbeats.beat_at`, `detail` |

### 5.4 Drift detection

Drift is declared truth against observed state. Each row is ok, problem or NOT CHECKED.

| # | Declared | Observed | Source |
|---|---|---|---|
| 1 | Merjax `main` head | the deployed commit | the pull-deploy status file (`website/app/lib/pull-deploy-status.js`: the commit the box last pulled to, and the commit it verified serving) against `engineBuild.buildStamp()`. The GitHub compare in `lib/admin-build-status.ts` is deleted (A19): it asks a frozen mirror |
| 2 | migration files in the build | the applied ledger | the migration runner's ledger (ADR-003) |
| 3 | the vault | the rendered unit env and the app env file | `lib/secrets/shadow.js`, `lib/secrets/running-states.js` (existing computations, called read-only) |
| 4 | required env names | present names | `lib/env-catalogue.js` |
| 5 | the engine's module count | the count on the site | the engine's own count (the number `gatetest --list` prints, read through the engine rather than by parsing `src/core/registry.js`; this is how A03 counts) against `website/app/data/site-stats.json` |
| 6 | timer intervals (tick 2 min, watches 5 min, nightly backup) | observed beats | `control_heartbeats`, the `backups` block |
| 7 | the precision ceilings | the last recorded corpus numbers | `website/app/data/precision.json` (build-time file); the nightly result is a CI artifact the runtime cannot read, so freshness beyond the file's own date is NOT CHECKED |
| 8 | sibling platform health | last stored probe | `control_heartbeats` (`sibling:*`) |
| 9 | the audit chain | verification | `control_audit` through `audit.ts` `verify()` |
| 10 | App permissions declared in `src/core/github-app-permissions.js` | the live App | NOT CHECKED: no stored source exists; the preflight script runs outside the app. The row links the checklist and never guesses |
| 11 | subscriptions in the store | the payment provider | NOT CHECKED: there is no payment-event store (admin-audit wave 2) |

**What A03 shipped and what is left** (ruling from the A03 review). A03 ships every anomaly signal except slot saturation and rule noise, and every drift row except 3, 10 and 11; those five read NOT CHECKED in A03, each with its reason.

| Item | Ruling |
|---|---|
| Slot saturation, rule noise, drift row 3 | implemented by **A09**, in A03's files (`lib/control/insight/signals.ts`, `drift.ts`). A09 is the only wave 4 package that edits the insight directory; A10 and A13 show these figures by reading `/api/control/insights`, never by adding a signal |
| Drift row 10 (App permissions against the live App) | **stays NOT CHECKED.** Nothing in the database or the build records what the live App grants; the preflight runs outside the app with a host CLI. It becomes checkable only if a later decision stores a preflight result, which this ADR does not make |
| Drift row 11 (subscriptions against the payment provider) | **stays NOT CHECKED.** There is no payment-event store (section 5.6); comparing against a live provider call from a GET is forbidden by section 2.4 |

### 5.5 Search and the command palette

`GET /api/control/search?q=` (A04), minimum 2 characters, 8 results per kind, each kind its own query under a 300 ms statement timeout, all in parallel. A kind that fails or times out is listed as NOT CHECKED in the palette; the other kinds and every command still work.

| Kind | Matches | Columns | Shown |
|---|---|---|---|
| scan | id, repository, 7 to 40 hex commit | `scans.id`, `scans.repo_url`, `scan_queue.sha`, `scan_queue.repository` | id, repository, status, age |
| customer | e-mail (exact or prefix), GitHub login | `customers.email`, `customers.github_login` | masked e-mail, login |
| repo | `owner/name` | `installations.account_login`, `watches`, `scan_queue.repository` | host and name |
| key | prefix only | `api_keys.key_prefix`, `api_keys.name` | prefix, owner masked, active or revoked; never the hash |
| secret | name only | `platform_secrets.name` | name and state; never a value |
| page | fuzzy | the nav registry | route |
| action | fuzzy | `GET /api/control/actions` (name, role, step-up, blast radius) | runs through `ActionButton` |

No extension, no index service: lookups are equality or prefix on existing indexed columns, plus one bounded substring match on repository. The palette is a combobox with `aria-activedescendant`; `?` lists every key.

### 5.6 What is not shown, because the platform does not hold it

Payment history, MRR and failed payments; per-finding lifecycle; margin (compute seconds are not recorded); per-day key usage and key IP; a per-stage waterfall trace. Each has a tab or tile that says NOT CHECKED and names the missing store. None is invented.

## 6. Security posture

### 6.1 Rules for every admin API

| Concern | Rule |
|---|---|
| Session | `gt_console`: `httpOnly; Secure; SameSite=Strict`, 12 h absolute, 30 min idle, bound to the user-agent hash and the client IP prefix, a random token whose sha256 is the row id (`lib/control/session.ts`, kept). Nothing in `localStorage` |
| Identity | GitHub OAuth, a provider-verified e-mail, or the break-glass password prove who is signing in. Authority comes only from a `control_roles` row (viewer, operator, owner). This amends ADR-008 section 2.4, which removed verified-e-mail sign-in: removing a sign-in method the owner may be using cannot be verified from the repository, and binding it to a role closes the actual defect (an allowlisted e-mail was a full admin with no role) |
| CSRF and Origin | every non-GET runs the same-origin check before anything else (`authz.ts` `sameOrigin`); a GET never mutates or spends |
| Step-up | passkey first, TOTP fallback, recovery code last; a grant is single use, expires in 5 minutes and is bound to (session, action, sha256 of the input). **One rule, with no judgement per action:** every action declares its effects from a closed list, and step-up is required exactly when that list is not empty. The effects are `destroys`, `spends` (any call on the server's AI key or any paid scan), `mints` (creates or stores a credential), `reveals-credential`, `changes-access` (who may sign in, or what a customer may do), `writes-repo` (a write to a customer's repository or server) and `changes-gate` (alters what customers' gates decide). The registry test fails an action whose `stepUp` disagrees with its effects. **A capped spend is not exempt:** the daily ceiling exists only when `GATETEST_DAILY_API_BUDGET_USD` is set (`website/app/lib/server-spend-guard.js`; decision D-C is open), so no cap can be assumed. **A kill switch declares no effect:** an action whose only result is to stop GateTest's own automated spending or automated repository writes (`support.model-off`, `watch.autofix-off`) needs no grant, so stopping is one click. **Step-up is never conditional on the input:** where the need would depend on it, the action is split in two (`watch.run` and `watch.run-fix`), so the button states the requirement before the click. Section 6.4 applies the rule to every action |
| Tenant scoping | list reads are operator views across tenants by design; every entity read takes one tenant key and binds it as a SQL parameter; e-mail and IP are masked by default and a reveal is an audited action. A heavy test loads two tenants and asserts no entity route returns the other's rows |
| Audit | the action's audit row is written in the same transaction as its effect: no audit, no effect (`actions.ts`, kept). Sign-in, sign-out, step-up failure and reveal are audited. The older audit stores stay readable in Security and are never rewritten |
| Rate limits | sign-in, step-up, search and actions are limited in Postgres and fail closed. Step-up is limited today (`lib/control/stepup/rate.ts`). Search and actions are not: A04 shipped the search route without a limiter (ruling from its review), so **GT-F.167 is not done on this clause** until A29 (GT-F.208) lands, and A22 does not wire the palette to search before A29. A29 uses the existing limiter, `dbLimiter` in `website/app/lib/db-rate-limit.js`, with `failMode: 'closed'` passed explicitly, because its default is open (`:76`) |
| Outbound calls | sibling probes, secret verification probes, the community poll and the SEO submit go through the SSRF guard: RFC 1918, loopback, link-local and `10.77.0.0/24` are refused |
| Host matching | a git-host URL is accepted by parsing it and comparing the whole hostname, never by a substring or an unanchored pattern (Doctrine 5): `includes("github.com")` also accepts `github.com.example.org` and `example.org/?x=github.com`. Measured on main: `website/app/api/checkout/route.ts:147`, `website/app/lib/stripe-checkout.js:49`, `website/app/no-slop/NoSlopCheckout.tsx:53`, `website/app/components/Pricing.tsx:223`, `website/app/api/slack/events/route.ts:127`, `website/app/admin/tabs/RepoScanTab.tsx:52`, and the unanchored pattern at `website/app/admin/tabs/WatchdogTab.tsx:180`. The review also names a constant `GIT_HOST_REPO_URL_RE`; it is not on main or on any package branch fetched for this revision, so where it lives is NOT CHECKED. Package S01 gives the check one home and extends the word list of `tests/test-path-canonical.test.js` so the shape cannot come back |
| Untrusted content | support messages, feedback text, finding snippets and launch comments render as text. No admin page sets inner HTML from stored content. No HTML sanitiser is added, because no HTML is rendered |
| Cron endpoints | `Authorization: Bearer $CRON_SECRET`, compared in constant time, refused in every environment when the secret is unset |
| Ops app | `/api/admin/app/*` keeps its device token, request signature and `ops_app_audit` |

### 6.2 Bootstrapping without a lockout

`gt_console` cannot be minted without `CONTROL_AUDIT_KEY`, and a step-up action cannot run without an enrolled factor. So: (1) until A27, sign-in works exactly as today and the shell mints `gt_console` beside it when it can; (2) Health shows a "Console sign-in ready" tile: audit key present, an owner role exists, the signed-in owner has a factor enrolled; (3) A27 (legacy session removal) may merge only when that tile has been read as ok in production, and it is blocked on decision D-AW. The first factor is enrolled without a grant (`enrollGate`, `stepup/http.ts:50-60`, kept); later ones need one.

### 6.3 Mutating handlers without step-up today, and the ruling for each

| Handler today | Step-up | Audit | Ruling |
|---|---|---|---|
| `POST /api/admin/github-profiles` (stores a git-host token) | no | no | action `account.add`, owner, **step-up**; the token goes into the vault |
| `POST /api/admin/platforms` (adds an org to the admin path) | no | no | action `platform.add`, owner, **step-up** |
| `POST /api/admin/hn-launch/draft` (AI draft) | no | no | action `community.draft` (renamed from `launch.draft`, GT-C.40), operator, **step-up** (it spends the server key); audited |
| `GET /api/admin/hn-launch/poll` (spends on a GET) | no | no | retired (`launch.poll` replaced by `community_poll` thread-watch job, GT-C.37 / GT-C.40); Community saved view reads stored mentions and spends nothing |
| `POST /api/admin/learning/refresh` | no | no | action `modules.refresh-confidence`, operator, no step-up; audited |
| `POST /api/admin/secrets/[name]/verify` | no | yes | action `secret.verify`, operator, no step-up (no value leaves the box); audited |
| `POST /api/admin/seo/submit` | no | no | action `launch.seo-submit`, operator, no step-up; audited; fixed destination hosts |
| `POST /api/admin/support` (model on or off) | no | no | `support.model-off` no step-up (the safe direction must be fast); `support.model-on` **step-up** |
| `POST /api/admin/triage`, `POST /api/admin/triage/pipeline` (AI fan-out, long work in the request) | no | no | actions `scan.triage` and `fleet.trace`, operator, **step-up**, enqueued as jobs under the spend guard |
| `POST`, `PATCH /api/watches` | no | no | `watch.create`, `watch.update`: no step-up, and neither can turn auto-fix on; `watch.autofix-on`: **step-up** (it lets GateTest write to a customer repository); `watch.autofix-off`: none (kill switch); all audited |
| `DELETE /api/watches` | no | no | `watch.remove`, operator, **step-up** |
| `POST /api/watches/tick` (manual) | no | no | `watch.run`: no step-up, and refused for a watch with auto-fix on; `watch.run-fix`: **step-up** (it spends and writes to a customer repository); the cron path is unchanged |
| `POST /api/heal/ssh` (runs commands on a server) | no | no | `server.heal`, owner, **step-up** (it spends and writes to a server, section 6.4); the target must be a stored server |
| `POST /api/db/init` (DDL on production) | no | no | **deleted**; the migration runner owns the schema |
| `POST /api/dissent` | no | no | `modules.dissent`, operator, no step-up; audited |
| admin calls to `/api/scan/nuclear`, `/api/scan/fix`, `/api/scan/server-fix` (spend, or a write to a repository) | no | partly (`audit_log` on run and fix) | `scan.forensic`, `scan.fix`: operator; `server.fix`: owner; all **step-up** |
| admin calls to `/api/scan/run`, `/api/scan/server`, `/api/scan/guidance` (deterministic) | no | partly | `scan.enqueue`: operator, no step-up; audited |

Handlers that already require step-up and gain only the audit row and the grant binding: `keys` (issue, revoke), `auth/revoke-all`, `platforms` DELETE, `github-profiles` DELETE, `notify` DELETE. Already step-up and audited, moved unchanged in behaviour: the secrets writes, estate keys, Ops devices.

### 6.4 The rule applied to every action

| Action | Package | Role | Effects | Step-up |
|---|---|---|---|---|
| `session.revoke` (exists) | A05 | operator | changes-access | yes |
| `session.revoke-all` | A21 | owner | changes-access | yes |
| `role.grant`, `role.revoke` | A21 | owner | changes-access | yes; the last owner cannot be revoked |
| `fleet.retry` | A10 | operator | none (re-queues the same job) | no |
| `fleet.cancel` | A10 | operator | destroys | yes |
| `fleet.trace` | A10 | operator | spends | yes |
| `scan.enqueue` | A11 | operator | none (deterministic suites only) | no |
| `scan.forensic` | A11 | operator | spends | yes |
| `scan.fix` | A11 | operator | spends, writes-repo | yes |
| `server.fix` | A11 | owner | spends, writes-repo | yes |
| `server.heal` | A11 | owner | spends, writes-repo | yes |
| `scan.triage` | A23 | operator | spends | yes |
| `watch.create`, `watch.update` | A12 | operator | none (neither can set auto-fix) | no |
| `watch.autofix-on` | A12 | operator | writes-repo | yes |
| `watch.autofix-off` | A12 | operator | none (kill switch) | no |
| `watch.run` | A12 | operator | none; refused for a watch with auto-fix on | no |
| `watch.run-fix` | A12 | operator | spends, writes-repo | yes |
| `watch.remove` | A12 | operator | destroys | yes |
| `modules.refresh-confidence`, `modules.dissent` | A13 | operator | none | no |
| `modules.severity-override` | A13 | owner | changes-gate | yes |
| `modules.sandbox-run` | A25 | operator | none (stores one job; the rule is data, matched in a worker thread, never loaded) | no |
| `modules.promote-rule` | A25 | owner | writes-repo | yes; opens one draft pull request and refuses without both halves of the control pair |
| `customer.quarantine` (on and off) | A14 | operator | changes-access | yes |
| `customer.quota` | A14 | operator | changes-access | yes |
| `customer.reveal` (unmask an e-mail or IP) | A14 | operator | none: personal data, not a credential | no; a typed reason is required and stored in the audit row, and reveals are limited to 30 an hour per session, failing closed |
| `key.issue` | A15 | operator | mints | yes |
| `key.revoke` | A15 | operator | destroys | yes |
| `support.model-on` | A16 | operator | spends | yes |
| `support.model-off` | A16 | operator | none (kill switch) | no |
| `growth.notify-remove` | A17 | operator | destroys | yes |
| `community.draft` (renamed from `launch.draft`; `launch.poll` retired for `community_poll` thread-watch) | A18 / ADR-038 | operator | spends | yes |
| `launch.seo-submit` | A18 | operator | none (fixed hosts, no credential, no spend) | no |
| `health.self-test` | A19 | operator | none; it makes no paid call, and a control asserts that | no |
| `estate.sweep` | A20 | operator | none (deterministic suite through the normal queue) | no |
| `platform.add`, `platform.remove` | A20 | owner | changes-access | yes |
| `estate-key.issue` | A20 | owner | mints | yes |
| `estate-key.revoke` | A20 | owner | destroys | yes |
| `device.pair-code`, `account.add` | A24 | owner | mints | yes |
| `device.revoke`, `account.remove` | A24 | owner | destroys | yes |
| `secret.set`, `secret.apply`, `secret.restore` | A26 | owner | mints | yes |
| `secret.delete` | A26 | owner | destroys | yes |
| `secret.reveal` | A26 | owner | reveals-credential | yes |
| `secret.verify` | A26 | operator | none (the value goes only to the provider it belongs to) | no |

An action added later takes its row from the rule, not from this table; the registry test is the judge.


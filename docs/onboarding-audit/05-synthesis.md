# Onboarding audit 05: synthesis (re-run)

Date 2026-10-08. Code: `origin/main` `14d6696c`, which is what is live. It is a docs-only merge on top of `3d6650a8`, so no onboarding file differs. Inputs: `01-measure.md`, `02-benchmark.md`, designers A, B and C, and `04-judges.md`. Mock: `mock-final.html` (sample data).

**Correction to 01.** The `/web` provenance SHA `14d6696c` does resolve: it is today's `origin/main`. The measuring clone had not been fetched. That fix is dropped.

**Base: Designer A.** The judges split 1-1-1, with summed means of 22.5, 22.3 and 22.3. A is the only design that withholds the grade at partial coverage and accounts for every module that did not run, and all three judges grafted from it most.
- **From C:** one activation record, read by both the customer and the owner, and **derived on read** (no client writes).
- **From B:** the sales-pause gate, the `actionPublic` flag, the error-code map, the precision line, the demo PR and "Strict mode on".

**North star.** Time to first honest result (TTFHR).

## 1. Final journey per entry path

Every path follows the same order: **result, then save, connect, baseline, gate, upgrade.** Sign-in is never the first step. A closed door shows **unavailable** with a reason. It never looks like a working link.

| Door | Steps | First honest result | Card says it cannot see | Today |
|---|---|---|---|---|
| **Hero scan box** | paste, Enter | streamed result (`/playground` for repos, `/web` for sites) | private code, files past cap, PRs, your ESLint config | no hero box |
| **Install the GitHub App** (hero, second button) | consent, then `/github/installed` | done page: queued repos, results, skip reasons | repos beyond the first 3 | static "GateTest is live." |
| **Install Gluecron** (header) | on-site `/connect/gluecron` | none yet. The page says so; Notify me | everything until it opens | off-site dead end |
| **CLI** | `npx -p @gatetest/cli gatetest --suite quick` | report ending in Not checked | PRs, history; results stay local | works, next steps stale |
| **GitHub Action** | hidden while `actionPublic=false` | one line on `/connect`: "not yet public, use the App or CLI" | n/a | 404 |
| **VS Code / MCP** | listing, or `npx @gatetest/mcp-server` | inline findings | repo-wide state, no gate | not walked |
| **Sign in** | "Save this scan" on a result | dashboard holding that scan | n/a | empty dashboard |
| **Baseline** | card, or `gatetest baseline --init` | parked count, report-only date | n/a | wizard prints `node bin/gatetest.js` |
| **First gate** | "Open a demo PR" (one known blocking finding) or a real PR | status plus comment ending "Not checked on this PR" | n/a | not shown |
| **Paid** | only when `/api/sales-status` says `paused:false` | checkout | n/a | pause ignored on 6 surfaces |

Door cards show the admin-measured p50, or "not measured". Each card is tagged **No account** or **Account after result**.

## 2. IA and URLs

```
/                    hero: scan box + "Install the GitHub App" + npx copy; Connect row
/playground, /web    engines kept; hero routes repo → /playground, URL → /web
/scan/preview, /scan/url → 308 /playground; their APIs stop selling
/connect             chooser, permission sentence, advisory-mode line, precision table
/connect/gluecron    better together; unavailable + Notify me
/github/setup        308 → /connect ("private beta" goes: the App is public)
/github/installed    done page reading this installation's queue
/login?next=&s=      the only sign-in screen
/dashboard           checklist, scans, installations, baseline
/docs/baseline       baseline → report-only until <date> → strict
/admin → Onboarding  admin/tabs/OnboardingTab.tsx
```

**Header:** Scan free (primary), Connect, Docs, **Install Gluecron** (now on-site), and Sign in (`/login`, or the avatar from `/api/auth/me`). Pricing shows only when sales are open. No link anywhere points to the private repo.

## 3. Screens and states

**Legend.** Shapes differ in outline, not only fill, and each has a word beside it:
- ✓ passed
- ■ blocking
- ▲ warning
- ◇ info
- dashed ring: not checked, with a reason
- ⊠ failed to run
- dash: queued

"Failed" means a module that did not run, so a result with only warnings is never headed Failed. Progress uses `role="progressbar"` with the count of finished modules: no timer and no percentage. Spinners stop under reduced motion.

**Landing.**
- One input, "Repository or website URL", and one Scan button.
- Example chips are public repos and start the scan.
- When running, the box becomes the named module list.
- The H1 and lede wait on Craig (Boss Rule #8).

**Result.**
- **Header:** repo, commit, engine, report id, server and browser time.
- **Headline:** coverage, then counts, e.g. "0 blocking, 71 warnings in 50 of 214 files". There is **no grade at partial coverage**. A grade appears only at full coverage with 0 blocking.
- **Three columns:**
  - Checked.
  - Found, by shape. Each finding has a "wrong?" link with its `.gatetestignore` line.
  - Not checked: the 118 modules not run, **summing exactly**, grouped by reason (free suite, needs git history, CI runner only, optional key, wrong stack, runtime worker off), plus the files past the cap and the local `npx` line.
- **Below:** one precision line from `precision.json`, linking to `/precision`.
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
- Gluecron shows disabled: "Gluecron sign-in is not switched on yet."
- GitLab is hidden.

**Connect.**
- Permissions: "Reads code, PR diffs, checks. Writes one commit status and one PR comment per push, and a branch only when you ask for a demo or fix PR. Never stores your source."
- Then: "Starts in advisory mode. Nothing blocks until you set `mode: strict`."

**Installed.** The page reads `scan_queue` rows with `event_id` `install-<id>-*` (`lib/onboarding.js:69`). Access needs a signed, short-lived token from the callback redirect, or an owning session. No upsell. The next card is Baseline. It is never "live" without a result id.

| State | What it says |
|---|---|
| queued | |
| partial | "2 of 3 queued; `empty-repo` skipped" |
| done | "N modules ran, k not checked" |
| failed | "scans not queued: token. Retry" |
| unbound | "Sign in to claim it" |
| no id | |

**Dashboard.** Order: checklist, then scans from every account source (each row shows its not-checked count, with `aria-expanded` toggles over real `results`), then installations, then baseline.
- Empty: the scan box inline, or "Your install queued 3 scans → view".
- Failure: "Could not load your scans (HTTP 500). Retry". It is never "No scans yet".

**Baseline and gate.**
- One vocabulary.
- Burn-down: "9 parked, 7 remaining, report-only until 2026-10-22", plus a "Switch to strict now" button.
- The wizard prints the npx line.
- The PR comment ends "Would have blocked X · baselined Y · not checked Z".

**Paid.** Every upsell reads `useSalesStatus`. While sales are paused the copy is "Paid scans are paused. The free scan, App and CLI keep working.", with no `$`, no "Sign in to fix" and no "See pricing".

## 4. Activation record, checklist, owner view

`lib/activation.js` computes the record on read. Producers write only their own tables. No browser writes a fact.

| Fact | Derived from | Unknown state |
|---|---|---|
| `first_result_at` | claimed scans in `scans`; queue results for owned installations | n/a |
| `repo_connected_at` | `installations` with this `customer_email` | unbound: "sign in to claim" |
| `baseline_at` | push webhook sees `.gatetest/baseline.json` on the default branch | "cannot tell: no push yet" |
| `first_gate_at` | first queue row with `pull_request_number` | n/a |
| `strict_at` | `mode: strict` in config on a default-branch push | "cannot tell" |

Each fact carries `source` (the door), `result_id` and `not_checked[]`. There is no teammate fact and no CLI-upload fact, because neither has a backend.

**Checklist.** Five rows. Each is done, pending, not applicable or cannot tell, with a date and one action:
1. First result seen.
2. Repo connected.
3. Baseline captured.
4. First PR gated. Action: "Open a demo PR with one known blocking finding".
5. Strict mode on.

While sales are paused, a sixth line reads "Paid plans: not on sale yet". The checklist collapses once all five are done.

**Owner: Admin → Onboarding.** Same two themes, same DOM. It shows:
- A 7- and 30-day funnel per door: landing, result, sign-in, connected, baseline, gate, strict. Each step shows count, conversion, p50 and p90.
- A row click that opens the customer's checklist read-only.
- A stuck list (connected, no result after 15 minutes), named by the word the customer saw: `token`, `enqueue`, `empty-repo`, `git-host-401`.
- An hourly dead-end prober that reports each 404 with its owning file.
- Git-host credential health. Today's 401 shows here, not to visitors.
- The Gluecron Notify-me count, as demand evidence.
- Sales-pause compliance.

Any table it cannot reach shows "cannot tell".

## 5. Copy rules

1. Number, then scope. No grade at partial coverage.
2. Every result says what was not checked. A module with no check records is **not checked**.
3. Durations come from the admin p50 or read "not measured". Counts come from `site-stats.json`, precision from `precision.json`.
4. Banned: "live", "battle-tested", "private beta", emoji icons, vendor or model names. The key is called "model provider key" and is optional.
5. Gluecron is "better together", never "needs". New Gluecron copy needs Gluecron's agreement and Craig's approval. No Tallrig on onboarding pages.
6. One rule has one severity everywhere, and "quick" means one thing.
7. Every empty state has one sentence and one action, and never pricing.
8. No red, orange, amber, yellow or green. Meaning comes from shape plus word.

## 6. Metrics

| Metric | Target | Today |
|---|---|---|
| TTFHR anonymous, p50/p90 per door | repo < 10 s, site < 60 s | 1.1 s playground, 41.5 s web, none from hero |
| Install to first result viewed | < 3 min | never |
| Results with a complete Not checked block | 100% | web counts 13 no-op modules as checked |
| Dead-end CTAs | 0 | 9, plus 4 footer links |
| Raw-JSON errors | 0 | every SSE error |
| Paid copy while paused | 0 surfaces | 6, plus late `/checkout` |
| Checklist completion per door at 1 h, 24 h, 7 d | tracked | n/a |

The TTFHR median is published on `/status` beside precision.

## 7. Ranked PRs

Every proof is a Playwright spec in `website/e2e/` that loops over **white and black × 1440x900 and 390x844**. Each also asserts:
- no horizontal scroll;
- targets of at least 24 px;
- no computed warm or green colour;
- a word beside every glyph.

PRs that touch the same file merge serially, never through "Update branch".

1. **landing-scan-box.**
   - Change: scan box, App button and npx Copy in the hero. Public chips start a scan. Sign in goes to `/login`. `actionPublic` hides the Action, curl and footer repo links. Delete `Hero.tsx`. Add `StateGlyph`.
   - Proof: at 390 the input is above the fold, with one primary button. A fixture scan reaches the result. Every `/` href returns 200.
2. **install-callback-and-done-page** (needs 1).
   - Change: verify `installation_id` with the App JWT. Redirect first; queue in `after()`. Persist the outcome. Never overwrite a non-null email. Six-state done page behind a signed token.
   - Proof: `callback?installation_id=1` returns 403 with no row written. Fixtures cover all six states. A foreign token gets 403.
3. **scanner-progress-and-errors** (needs 1).
   - Change: progress counts only `module:end`. The handler moves outside the parse try. Errors map to sentences. "Sign in to fix" is pause-gated.
   - Proof: `aria-valuenow` never exceeds finished modules and never decreases. An error fixture shows no `{`.
4. **not-checked-accounting** (needs 3).
   - Change: `/web` marks no-record modules as not checked and skips runtime modules while the worker is off. The 118 are grouped by reason. No partial grade. "wrong?" links and the precision line.
   - Proof: example.com shows "6 of 20 checked". The groups sum to `122 − ran`. The partial fixture shows no "of 100".
5. **sales-pause-single-gate.**
   - Change: `useSalesStatus` on all six surfaces and `/checkout`. The CLI upsell is gated. The retired APIs stop selling.
   - Proof: with `paused:true`, no `$`, "Unlock", "See pricing" or "Sign in to fix" appears on 7 pages. With `paused:false`, the prices return.
6. **signin-saves-the-scan.**
   - Change: the callback honours `next` and claims `?s=` into `scans`. One sign-in sentence. Gluecron listed with its reason. Header avatar.
   - Proof: mocked OAuth from a result returns to that result, and the dashboard lists it.
7. **dashboard-activation-checklist** (needs 2 and 6).
   - Change: `lib/activation.js`. The dashboard route selects `results`, unions scans and queue rows, and returns installations. Checklist, error state, `aria-expanded`.
   - Proof: fixtures for 0/5, 401, 500 ("Could not load"), 2/5 with an unbound install, and 5/5 collapsed.
8. **one-baseline-vocabulary.**
   - Change: quickstart order is npx, connect, `baseline --init`, PR. The key moves to an optional step. Dead curl and "private beta" are removed. CLI "What now?" and the wizard print the npx line. Add `/docs/baseline`.
   - Proof: `/docs/baseline` returns 200. No `--baseline `, `bin/gatetest.js` or 404 href. A snapshot of the wizard output.
9. **gluecron-door** (needs 1).
   - Change: `/connect/gluecron` with `NotifySignup`; topic `gluecron` added to `VALID_TOPICS`. Copy approved.
   - Proof: the header link stays on-site. The page shows unavailable with Notify me and no install button. A stubbed submit confirms.
10. **onboarding-admin-tab** (needs 7).
    - Change: `OnboardingTab.tsx` and `lib/admin-onboarding.ts`.
    - Proof: identical DOM in both admin themes. A row click opens the read-only checklist. The prober lists the Marketplace 404 with its file. An unreachable table shows "cannot tell".

## 8. Craig-only

- **Make the Action public.** This flips `actionPublic`.
- **Fix the production git-host credential.** It returns 401.
- **Turn on the App setting "Request user authorization during installation".** Without it, an install binds to an account only through "Sign in to claim".
- **Delete the 10-07 audit row:** `DELETE FROM installations WHERE host='github' AND installation_id='1' AND customer_email IS NULL;`
- **Approve copy:** the H1, lede and precision line; the Gluecron page (Gluecron agrees first); the key wording.
- **Decide on site-wide Geist and a `#000` black theme.** The public restyle is parked. These PRs remove banned hues and add shapes only.

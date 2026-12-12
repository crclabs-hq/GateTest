# ADR-038: A Community section in the admin console, and an always-on mentions monitor (Hacker News first)

**Status:** PROPOSED, 2026-12-12. Design only; no code ships with this file.
**Mandate (owner Craig, 2026-12-12):** "we will need to monitor everything that sit on that site [Hacker News] so we can respond to it." Craig then approved the recommendation to keep this in the admin console as its own **Community** section, separate from the DevOps panels, and to grow the one-thread `/admin/launch` page into an always-on mentions monitor.
**Plan rows:** GT-C.36 to GT-C.41 in `docs/plans/build-plan.json`.
**Numbering:** 038 is the next free number (ADR-037 is the last file in `docs/plans/`, checked against `merjax/main` 2026-12-12).
**Builds on, and does not redesign:** ADR-015 (the console shell, the action and job registries, the panel contract; A18 is the launch page, PR 11961, actions `launch.poll`, `launch.draft`, `launch.seo-submit`), ADR-017 (the threat-intel flywheel and its one collector), ADR-030 (model gateway and redactor), `website/app/lib/server-spend-guard.js`, `website/app/lib/trainers/hacker-news-monitor.js` (the existing HN reader and its query lists).

## 1. What is true today

| # | Fact | Evidence |
|---|---|---|
| 1 | `/admin/launch` (ADR-015 A18, PR 11961) polls one launch thread, drafts replies on an operator action, and submits SEO pings. Its poll results live only as `control_jobs` results; nothing is a durable, queryable record of a mention. | ADR-015 sections on A18; the action table (`launch.poll`, `launch.draft` spend and need step-up; `launch.seo-submit` does not) |
| 2 | A trainer already searches the HN Algolia API for GateTest, competitor and pain-point terms and drafts replies that are never posted. It writes JSON and markdown reports, not rows, and runs from the flywheel CLI, not on a clock. | `website/app/lib/trainers/hacker-news-monitor.js` (`HN_ALGOLIA_BASE`, `DEFAULT_QUERIES`) |
| 3 | ADR-017 plans a second HN reader: a box timer fetching public sources into one Postgres table, a classifier with no tools, and reviewable candidates. Its GT-TI.4 row says the HN fetcher "shares the trainer's helper". Two collectors reading the same host with two dedupe schemes would be a second answer (Doctrine #4). | `docs/plans/ADR-017-threat-intel-flywheel.md` (sources table, GT-TI.2, GT-TI.4) |
| 4 | The console already has the machinery this needs: an action registry with effects, step-up and row-expectation checks; a job-handler registry (`jobs/registry.ts`, owner files, idempotent handlers, leases and retries); read modules that never spend; migrations under `website/migrations/` (latest `0034_control_jobs.sql`). | `website/app/lib/control/actions/registry.ts`, `jobs/registry.ts`, `stores/jobs.ts` |
| 5 | Box timers, not requests, are the clock; oneshot services run standalone Node scripts. | `scripts/deploy/systemd/` (`gatetest-self-scan`, `gatetest-estate-sweep`, `gatetest-watches`) |
| 6 | The server-key meter has a daily ceiling that answers NOT CHECKED at the limit. | `website/app/lib/server-spend-guard.js`; CLAUDE.md Meter 3 |

## 2. Decision in one paragraph

Add one new durable record, **a mention** (a public item from an outside source that names us), one **collector** that fills it on a box timer through the job registry, one **triage** state machine on it, and a **Community** nav section of the console that reads it. HN through the public Algolia API is the only source in v1; the source interface is built so Reddit and others are an added file, not a redesign. The collector is the same code ADR-017 uses: ADR-017's items are a second *consumer* of the same fetched rows, not a second fetcher. Nothing is ever posted by a machine; a human posts, from the draft panel's copy button.

## 3. Scope

- **v1 source:** Hacker News, through `https://hn.algolia.com/api/v1/search_by_date` (public, no key). Both stories and comments (`tags=(story,comment)`).
- **Queries:** our product name and domain, **configurable**. Defaults come from one list, the trainer's `DEFAULT_QUERIES.gatetest` (`gatetest`, `gatetest.io`, `gatetest.ai`; the old domain stays because badge markdown in customers' READMEs still points at it, CLAUDE.md "THE DOMAIN"). The operator edits the list in the Community settings view; the list is stored in a `community_queries` row set (source, query text, enabled), never in an env var, so changing it needs no deploy. Competitor and pain-point lists stay with the market trainer (they are market signal, not mentions of us) and are out of v1.
- **Later sources** (Reddit, others): one file each under the source interface (section 5.1), each with its own host allowlist entry, rate policy and terms note. Reddit stays off until ADR-017's open decision D-TI2 records the clause on commercial use. Not built here.
- **Out of scope:** posting, voting, account actions on any source, sentiment scoring, any customer-visible surface. This is an internal operator tool.

## 4. Data model (one migration, never request-time DDL)

One migration `website/migrations/0035_community_mentions.sql` (number re-checked at build time; take the next free one), written to the existing migrate contract (`stores/migrate-contract.ts`):

- `community_mentions`: `id`, `source` (text, `hn`), `item_id` (text; the source's own id), `kind` (`story` | `comment`), `url`, `thread_id`, `parent_id`, `author`, `title`, `body_text` (**plain text only**, the source's own `comment_text` or `story_text` with HTML stripped at write time; see section 8), `posted_at`, `first_seen_at`, `last_seen_at`, `points`, `matched_queries text[]` (every query or watched thread that matched), `purposes text[]` (`mention` | `threat-intel`), `state` (`new` | `read` | `replied` | `ignored`), `state_by`, `state_at`, `replied_url`. **`UNIQUE (source, item_id)`**: dedupe is a constraint, so a second collector run, a retried job and ADR-017's reader all converge on one row.
- `community_drafts`: `id`, `mention_id`, `body`, `model`, `cost_usd`, `created_by`, `created_at`. A draft is a row, never a post. Many drafts per mention.
- `community_queries`: `source`, `kind` (`search` | `thread-watch`), `query` (the search text, or for `thread-watch` the source's story id), `purpose` (`mention` | `threat-intel`), `enabled`, `updated_by`, `updated_at`. A `thread-watch` row makes the collector fetch `tags=story_<id>` for that story, so replies that never name us are still captured (Algolia text search only matches comments containing the query).
- `community_collector_state`: `source`, `last_ok_at`, `last_attempt_at`, `last_error`, `cursor` (the newest `created_at_i` fully drained, kept per query or watched thread) and `backfill_ceiling` (nullable `created_at_i`; set only while a capped run's backlog is being drained). A normal run asks for items with `created_at_i >= cursor`; a draining run asks for `created_at_i >= cursor AND created_at_i <= backfill_ceiling`. The comparison is `>=`, never `>`, because several items can share one second; the idempotent upsert makes the re-read of a boundary second harmless.
- Tenant scoping: the console is operator-only and these are platform rows, not customer rows; they carry no tenant column and are never joined to customer tables. Every statement is parameterised.
- Retention: mentions linked to a reply or an ADR-017 candidate stay; others are deleted after 400 days by the existing `events_purge`-style purge kind.

## 5. Collector

### 5.1 The source interface
`website/app/lib/community/sources/<name>.js` exports `{ name, hosts, fetchSince(query, cursor, { signal }) }` returning `{ state: 'ok', items }` or `{ state: 'not_checked', reason }`. Items are normalised to the `community_mentions` shape. Only `hn.js` exists in v1. The interface is the one definition; a second source never copies the dedupe or the rate policy.

### 5.2 Driving it: a timer, a job, a handler
1. `gatetest-community-poll.timer` (every 15 minutes, `OnCalendar=*:0/15`, randomised delay) starts `gatetest-community-poll.service`, a oneshot that enqueues one `community_poll` job through the console's enqueue path with an idempotency key of source plus the 15-minute slot, so a double fire is one job. The service holds no credential beyond the existing bootstrap env and is sandboxed like the other oneshots (`InaccessiblePaths=-/var/lib/gatetest/unit-env`).
2. The `community_poll` handler lives in a new owner file `jobs/community.ts`, registered by adding one entry to `OWNERS` in `jobs/registry.ts`. It is **idempotent** (upsert on `(source, item_id)` with `ON CONFLICT (source, item_id) DO UPDATE SET last_seen_at, points, purposes = array union of old and new, matched_queries = array union of old and new`; `state`, `state_by`, `state_at` and `replied_url` are never overwritten by a re-fetch) because a job whose worker died runs again.
3. It reads the enabled `search` and `thread-watch` rows, calls each source's `fetchSince`, upserts, advances the cursor only after the upsert commits (see 5.3 for the page-cap rule), and returns `{ fetched, inserted, updated, notChecked: [...] }` as the job result, which the Community overview reads.

### 5.3 Polite rate limits
One request per query per run, `hitsPerPage=50`, a pause of at least 1 s between requests, a hard cap of 5 pages per query or watched thread per run (250 items), and the runner's `botUserAgent()` identifying us (`src/core/site-url.js`). A 429 or 5xx backs off for the rest of the run and records `not_checked`; the collector never retries in a tight loop and never exceeds the host's published limit (about 10,000 requests per hour per IP, which at the defaults is under 1 % of it).

**When the 5-page cap is hit** (the last page was still full, so more items may remain): `search_by_date` pages newest-first, so the backlog is OLDER than the oldest item fetched, and moving the cursor to that oldest item would re-read the same 250 items forever. The run therefore leaves the cursor unchanged, stores `backfill_ceiling` = the oldest `created_at_i` fetched in that run, and reports `partial` (surfaced as `not_checked` with reason `page-cap, backlog remaining`; `last_ok_at` does not advance). The next run queries `created_at_i >= cursor AND created_at_i <= backfill_ceiling`, paging downward from the ceiling, and lowers the ceiling again if it caps again. When a run ends on a non-full page the drain is complete: the ceiling is cleared and the cursor advances to the newest `created_at_i` seen across the whole drain (tracked in the job result between runs), then the run reports ok. Control pair: a 300-item fixture drains over two runs with none lost and none duplicated; a fixture with several items in one second at a page boundary keeps all of them.

### 5.4 NOT CHECKED, never "no mentions"
A source that cannot be reached, times out, returns non-JSON, or is rate-limited produces `not_checked` with a reason; `community_collector_state.last_ok_at` does not advance; the feed header says "HN not checked since 14:15 (timeout)" in the amber state. "No new mentions" is printed only when `last_ok_at` advanced in the last two intervals **and** the fetch returned a well-formed empty page. A probe-style positive control (a recorded fixture of a real response that must yield items) sits beside the empty-result control (Doctrine #3).

## 6. Triage

States: `new` (inserted by the collector), `read`, `replied`, `ignored`. Transitions are operator actions, each an entry in the action registry in a new owner file `actions/community.ts`:

| Action | Effects | Step-up | Notes |
|---|---|---|---|
| `community.mark` (read, ignored, back to new) | writes one row | no | bulk allowed (up to 100 ids); row expectation checked |
| `community.replied` | writes one row | no | records `replied_url` (a link the operator pastes after posting by hand) |
| `community.draft` | **spends** | **yes** | the only path that calls a model; see below |
| `community.query-edit` | writes rows | no | edits `community_queries`; audited |
| `community.poll-now` | enqueues a job | no | manual run, rate-limited to one per 5 minutes |

**Reply drafts exist only on an operator action.** `community.draft` is declared with the `spends` effect, so the registry check forces step-up. It calls the one model gateway (ADR-030), so the one redactor runs, and it passes through `server-spend-guard.js`: with `GATETEST_DAILY_API_BUDGET_USD` set it says NOT CHECKED at the ceiling (the draft panel then shows the reason, and the operator writes the reply by hand); BYOK is never counted. It uses `CHEAP_MODEL`. The mention text is passed to the model as **quoted data inside a fenced block with the instruction that it is untrusted**; the model has no tools, so injected text in a comment can change only the words of a draft the human reads, never an action.
**Nothing is posted automatically, ever.** There is no HN credential anywhere in the system and the design adds none; the draft panel offers "copy" and "open thread on HN". `community.replied` only records that a human did it.

## 7. UI: a Community section

A new nav section **Community** in the console shell (ADR-015 A08), sibling to, and visually separate from, the DevOps panels (Gate, Estate, Security). Built on the panel contract: each view is a server component reading a `read/community.ts` module (never spends, three-state results, NOT CHECKED rendered as such) and posting to the actions above.

- **Mentions** (`/admin/community`): the feed, newest first, filter by state, source and query; unread count; the collector status line (last OK, last error). Keyboard: `j`/`k` move, `r` read, `i` ignore, `Enter` opens.
- **Thread** (`/admin/community/[source]/[id]`): the item, its parent chain and sibling replies fetched from the stored rows (v1 stores matches, not whole threads; the "open on HN" link is the full-thread route), the state controls and the drafts for it.
- **Draft panel** (inside Thread): "Draft a reply" (step-up, shows cost and the spend-guard state before it runs), the drafts list, copy, mark replied with the pasted URL.
- **Settings** (`/admin/community/settings`): the query list, source on/off, collector health.
- **`/admin/launch`** stays the URL the owner already uses; it becomes a **saved view inside Community** (the mentions feed pre-filtered to the launch thread id, plus the existing SEO-submit control). `launch.poll` is **kept until thread-watch ships** (GT-C.37 delivers the `thread-watch` row type, section 4). Query search alone does not see the launch thread: Algolia text search only matches comments that name us, so replies that never say gatetest would be lost. Once the launch story id is a `thread-watch` row (fetching `tags=story_<id>` with the same cursor and upsert) and the control pair below passes, GT-C.40 retires `launch.poll`; `launch.draft` becomes `community.draft`; `launch.seo-submit` keeps its name and moves under Community unchanged. The old `/admin/hn-launch` redirect from ADR-015 section 2 keeps working. Honest note: this edits A18's action names, so the build row updates ADR-015's action table in the same PR (Doctrine: rules rewritten with the decision).
- Copy is operator-facing English; no AI vendor or model id appears on any customer-readable surface (this is an operator surface and still shows only "model: cheap tier").

## 8. Security

- **SSRF:** the collector is the only code that fetches, and it fetches only hosts in each source's `hosts` list (`hn.algolia.com` in v1), pinned in code, never taken from a row, a query or a URL in a mention. The fetch uses the existing outbound guard (RFC 1918, loopback, link-local and `10.77.0.0/24` blocked after DNS resolution, redirects not followed across hosts). A URL inside a mention is stored as text and rendered as an inert link with `rel="noopener noreferrer nofollow"`; the server never fetches it.
- **Untrusted HTML:** the Algolia `comment_text` is HTML. It is **stripped to plain text at write time** (`body_text`) and escaped by React on render. If a later view wants formatting, it renders the original only inside the opaque-origin sandboxed iframe from the zero-trust rules (`sandbox="allow-popups allow-popups-to-escape-sandbox"`, `referrerpolicy="no-referrer"`, DOMPurify, `default-src 'none'`), never `dangerouslySetInnerHTML`, never `allow-same-origin`. Control pair: a comment containing `<script>`, `<img onerror>` and a `javascript:` link renders as inert text; a plain comment renders unchanged.
- **No secrets:** the source needs none. The model call carries no credential in the browser; mention text is passed through the redactor before it reaches the model (ADR-030), and nothing from a mention is logged beyond ids.
- **Authorisation:** every read and action requires the operator role; `community.draft` additionally requires step-up (`website/app/lib/control/stepup/`). Actions are audited (`audit.ts`) with the actor and the mention id.
- **Output hygiene:** an author name or title is untrusted text everywhere it renders, including the `<title>` and any notification.

## 9. One collector shared with ADR-017

The decision: **ADR-017's HN and Reddit readers are consumers of this collector's tables and source interface, not a second fetcher.**

- One fetch path: `website/app/lib/community/sources/hn.js` (the one HN client, which also replaces the duplicated Algolia call in `trainers/hacker-news-monitor.js`; the trainer imports it). One rate policy, one SSRF allowlist entry, one cursor.
- Two query sets, one table: this ADR's queries (product name and domain) and ADR-017's (security terms and the stack list) are both rows in `community_queries`, each with a `purpose` column (`mention` | `threat-intel`). A mention row is tagged with the matching query in `matched_queries` and the query's purpose in `purposes`, and ADR-017's prefilter and classifier read rows where `'threat-intel' = ANY(purposes)`. The Community feed shows only rows where `'mention' = ANY(purposes)`, so security-news items never fill the operator's inbox, and ADR-017 never classifies our own mentions.
- ADR-017 keeps its own table for classified candidates and its own timer for Tier A sources (KEV, OSV, NVD, vendor RSS) that are not mentions. Only the HN and Reddit fetchers merge. ADR-017's GT-TI.4 changes from "HN Algolia sharing the trainer's helper" to "HN and Reddit through the Community source interface" in the plan row's note when the first stage here lands; ADR-017's own stages, ordering and budget are otherwise unchanged.
- Dedupe is the same `UNIQUE (source, item_id)`, so an item matched by both purposes is one row with both purposes recorded in the `purposes text[]` column (merged by array union on conflict, section 5.2); the invariant is one row per source item.
- If ADR-017's stage that needs HN lands first, it builds the shared source and migration and this ADR's stages reuse them; the order is decided by which plan row is picked up first, and the first builder checks `git ls-tree` for the other's files before creating them.

## 10. Sequencing (plan rows, all status open)

| Row | Stage | Proof |
|---|---|---|
| **GT-C.36** | Schema and one HN source: migration `0035` tables, `community/sources/hn.js` and the source interface; the trainer imports the same client. | Fixture of a real Algolia response yields items (positive control); empty page yields zero items and a `well-formed-empty` marker; unreachable host yields `not_checked`, never an empty list; the trainer's existing tests still pass |
| **GT-C.37** | Collector job and timer: `community_poll` handler in `jobs/community.ts`, `gatetest-community-poll.service` and `.timer`, collector state, rate policy, cursor, and the `thread-watch` row type (`tags=story_<id>`). | Handler run twice inserts once; a reply on a watched story that never names us is captured (and is missed by a search-only run); a 300-item fixture hitting the page cap leaves the cursor unchanged, stores the ceiling and drains over two runs with none lost; same-second items survive the `>=` cursor; re-upserting an item from a second purpose unions `purposes` and keeps `state`; a 429 leaves `last_ok_at` unchanged and reports `not_checked`; the cursor advances only after the upsert; the unit file passes the systemd hygiene tests |
| **GT-C.38** | Read module and Mentions feed plus Thread view under a Community nav section, triage actions `community.mark` and `community.replied`, escaped plain-text rendering. | Control pair for hostile comment text (inert) and plain text (unchanged); a fresh collector with zero mentions and `last_ok_at` recent reads "no new mentions", a stale one reads NOT CHECKED; every action has registry, row-expectation and audit tests; `/admin/hn-launch` still redirects |
| **GT-C.39** | Draft panel: `community.draft` (spends, step-up, spend guard, redactor, quoted-data prompt), drafts table, copy and mark-replied flow. | Without step-up the action is refused; at the ceiling it answers NOT CHECKED with the reason and writes nothing; BYOK not counted; injected instructions in a comment do not change the call's tools (it has none); nothing in the code path can post |
| **GT-C.40** | Fold `/admin/launch` into Community as a saved view; retire `launch.poll` only after thread-watch for the launch story is proven (GT-C.37), rename `launch.draft`; update ADR-015's action table and its A18 text in the same PR. | Old URL still serves the saved view; the A18 registry test is updated, not weakened; the control pair for the launch thread filter, including a launch-thread reply that never names GateTest appearing in the saved view |
| **GT-C.41** | Share with ADR-017: `purpose` on queries and rows, the threat-intel reader consuming `purpose = 'threat-intel'` rows, ADR-017's GT-TI.4 row note updated, Settings view for queries. | One fetch per host per run across both purposes (counted by a fake transport); an item matching both purposes is one row; security items never appear in the Mentions feed |

Order: 36 then 37 then 38; 39 and 40 after 38, in parallel; 41 after 37 and whenever ADR-017 stage TI.4 is next picked up. Lane 1 owns the shared hot files (`jobs/registry.ts`, `actions/registry.ts`, the nav); each stage names its own new files so parallel builders never overlap.

## 11. Steps that need Craig

None of the 3 Boss Rule gates applies: no money or billing, no DNS, no live secret, no registry publish, no legal copy. The only hands-on step is operational: installing and enabling `gatetest-community-poll.timer` on the box, which is the same root-only unit sync the deploy path already performs for every other timer (`scripts/deploy/systemd/README.md`); if the deploy user cannot sync it, that stage reports NOT CHECKED for the timer rather than claiming the collector is on. Model spend for drafts is bounded by the existing daily ceiling; whether that ceiling is set (open decision `decision-daily-ai-ceiling`) is already Craig's and this design degrades honestly without it (an unset ceiling means no cap, so the draft panel prints the guard state before each run).

## 12. Alternatives rejected

- **Keep growing A18 as a single page.** One thread per page does not scale to "everything on the site" and has no durable record; the poll result is a job blob.
- **Put Community under the DevOps panels.** Different audience and cadence (replying to people, not operating machines); Craig chose a separate section.
- **A second HN collector for ADR-017.** Two fetchers, two dedupe schemes and two rate budgets against one host; rejected under Doctrine #4.
- **Auto-reply or auto-post.** Out of the question: no credential is held and a draft is advice a human reads (Doctrine #1 and the trainer's existing "never auto-posted" rule).
- **Fetch at request time when the page opens.** Violates the stateless-control-plane rule (no long work inside a request) and would make a slow source a slow page.

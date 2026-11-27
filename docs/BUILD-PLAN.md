# The GateTest build plan: the reasons

The plan itself is `docs/plans/build-plan.json`. That file is the live state of
the work: every open item, phase and decision, checked by
`tests/build-plan.test.js` through `src/core/build-plan.js`. This page is the
reasoning behind it. **When this page and the ledger disagree on status, the
ledger wins** (the same rule as Gluecron's CI-AT-SCALE section 7). Nothing on
this page carries a count, a date of completion or a status that the ledger
also carries; run the summary to get those:

```
node -e "console.log(JSON.stringify(require('./src/core/build-plan').summarisePlan(require('./docs/plans/build-plan.json')), null, 1))"
```

It prints the counts by phase and status, the next open items per phase and the
decisions waiting on Craig with the items each one holds up.

## Why it exists

Craig, 2026-10-26: one live build plan, completed end to end; every doctrine and
`.md` checked after every coding session, because old rules are superseded fast;
a lead architect who owns cost and profit; growth that is reversible and pays for
what customers use; security and CI with no bottleneck. And, in the words he
used for Gluecron's identical ask, the plan must be "updated and the end of
every coding session or a out of usage handoff to the next user name ... we need
exceptional hygiene zero code rot" (decision D-7).

Chat history, pins and scheduled reminders belong to one account and die with it.
Only the repository survives a switch (decision D-5). So the state of the work
lives in one file, and the pin and the handoff ledger point at it instead of
carrying a second copy. The handoff ledger (`docs/handoff/LEDGER.json`) keeps
in-flight PR state; the plan keeps the work.

## How to use it

1. Pick the next item from the summary. Items marked `blocked` or carrying a
   `needs` entry wait on a decision or on another plan; do not start them.
2. The PR that does the work carries the id in its title, `[GT-0.1] ...`
   (`planItemIdsInTitle` in `src/core/build-plan.js` is the one definition of
   that tag), and flips the item's status in the same change.
3. `done` means a merged commit and a dated measurement taken after deploy:
   `evidence: { commit, measured }`. No evidence, no `done`.
4. `in_progress` carries `since` and, once it is older than 14 days, a `note`
   that says what is happening, or it goes back to `open`.
5. A path cited in backticks in an item must exist. A file the item will create
   is named in plain words and is backticked the day it lands.
6. Anything only Craig can do is a decision (`D-...`) with a recommendation, and
   the items it holds up name it in `needs`. External dependencies are named
   `gluecron:CAP-1.1`, `gluecron:#15645` or `tallrig:#16349`.
7. At the end of a session, or before an out-of-usage handoff, update the plan,
   the handoff ledger and the pin. GT-P.2 makes that a hook rather than a habit.

## Why the phases are ordered as they are

**P, make the plan survive account switches.** First, because every later item
lives in it and because the failure that earned the mechanism (work recorded
against one account's session and lost on the switch) is the one most likely to
repeat while a plan this size is being executed. P.2 and P.3 make doc hygiene a
gate (a doc-impact test at merge, doc-truth tests that fail on a contradiction
with code, a session-end hook) because remembering the rule did not work: on
2026-10-26 the Stop hook was red because `docs/ops/blocking-on-craig.json` was
dated three days earlier, and it checked two date fields out of the whole doc
set. Craig's 2026-10-25 ruling that old Bible and doctrine rules may be
overwritten (D-1) is what allows P.4 to rewrite CLAUDE.md as a short rulebook of
current truth.

**0, make CI safe and measure it.** No spend, and it comes before any
optimisation because a change that cannot be measured cannot be called a win.
GT-0.2 generates the CI numbers (gate minutes, runs a day, MB downloaded, queue
wait) and feeds Gluecron's CAP-0.4 dashboard. GT-0.1, GT-0.6 and GT-0.3 are the
biggest daily win and cost nothing: about 350 scheduled runs a day share the lane, one
workflow (cron-ticks) is red on every run by design, and every merge runs the
gate twice on the same sha. GT-0.3 is interim until Gluecron's CAP-1.1 reuses a
green result for an equal tree (rule R3); GT-0.4 is interim until CAP-0.2 records
why a merge group did not merge. GT-0.5 is branch protection, the only thing
that makes the merge contract (rule R12) enforced instead of observed.

**1, remove the waste in our own gate.** Measured on main 1a221124 on
2026-10-26: one 18-step serial job of about 12 minutes; the whole test suite run twice
(plain, then under the Actions environment) with the pool capped at 4; no
install cache, installs in 8 directories, and 641 MB of Chromium downloaded every
run; two overlapping self-scans. The problem is waste, not capacity, so the
answer is not a bigger machine. 1.1 to 1.5 remove that waste; 1.6 dogfoods our
own affected-test selection (`src/core/test-impact.js`; the unit-tests and
integration-tests modules already use it, the repo's own runner does not),
unless Gluecron's CAP-1.4 covers per-file reuse first, in which case ours ships
only as the product feature; 1.7 gives the 32 heavy tests that run nowhere a
workflow. The target is a median PR verdict of 3 minutes or less and a full gate
of 6 minutes or less.

**2, capacity is inherited, not bought.** This reverses an earlier
recommendation of a GateTest-only CI box. Tallrig's approved compute tier
(`ESTATE_PLAN.md` sections 3a and 3b, `COMPUTE_TIER_2026-10-23.md` section 2, the
box rule) makes our own CI, Tallrig's and Gluecron's ordinary tenants of one
shared, stateless fleet with no special lane, bought only on measured waits;
Gluecron opens its capacity phase only when paid jobs wait over 30 seconds at
p95. GateTest therefore reports its load (GT-0.2) and buys nothing; if our p95
passes 30 seconds the estate adds compute. This is rule R13, decision D-A, and it
is reversible both ways: a GateTest-labelled runner on an estate box is a label
change. The phase opens only on dated gate evidence, like Gluecron's Phase 2.

**3, security before strangers.** Before customer code runs anywhere but a
sandboxed job, and before another server-key call path exists. The measured
facts: `gatetest-web` runs as root with no sandbox, no concurrency cap and no
drain on deploy; the 5-minute stuck threshold is shorter than a scan can take,
so a scan can run twice; the daily AI ceiling is unset, which means unlimited,
and watch auto-fix and ci-fix spend the server key outside the guard; the
privacy page says scans do not execute customer code, which `docs/plans/ADR-001-production-architecture.md`
contradicts. 3.1 hardens the unit that exists; 3.2 moves hosted scans onto the
compute tier (Gluecron CAP-3.1, Tallrig compute stage 1), which is also how
scan compute becomes pay-for-what-customers-use; 3.3 puts every server-key call
under one ceiling and one ledger (rule R9: an unset ceiling reads as NOT
CHECKED, not as unlimited, because there is no API credit during build-out,
D-3); 3.6 corrects the privacy sentence now.

**4, storage that grows only with use.** About 20 of the 55 tables grow without
bound with no purge. Each step waits for its own measured numbers (row counts,
database size per 1,000 scans), so nothing is migrated ahead of need. 4.1 is the
retention policy as one definition with a scheduled purge (D-E); 4.2 slims the
hot rows; 4.3 adds a migration runner so a fresh database equals production's;
4.4 swaps the driver behind `website/app/lib/db.ts` so leaving Neon is a URL flip
that flips back (D-G); 4.5 moves report bytes to object storage (Gluecron
CAP-4.3 if offered) and signatures to ed25519; 4.6 meters compute per scan on
Gluecron's CAP-0.3 semantics (rule R4), which turns "near-zero marginal cost"
from a claim into a measurement.

**F, finish the unfinished.** Everything else that was open: THE-FIFTY's open
moves, the open Known Issues, the open entries of the handoff ledger, and the
pin's backlog, one item per real piece of work. It runs alongside the numbered
phases as its own agent (the usage doctrine has no agent cap: Craig 2026-10-27),
because none of it competes with CI work for files. Merged work that the old
queues still showed as open (Gluecron PRs 7022, 7021, 7020, 6903, the medic
rungs and the precision ratchet) is recorded `done` with its commit and what was
measured. Whatever is Craig's to decide is a decision, and its items are
`blocked` on it.

**Launch precision (F, GT-F.315 to GT-F.329, ADR-034).** Craig, 2026-11-25: a very high benchmark, because an unreliable product that pumps out false results puts people at risk. Measured the same day: 1.2% of 260 judged blocking findings on 19 unseen repos deserved to block, and recall is 0 of 1415 on the OWASP Benchmark. The programme is labelled answer keys by tier, a weekly unseen holdout, two judges per sample and a lower-bound bar to block. Third-party scanners are lab yardsticks only ("we were testing against them that's all"; "none of our products are open source"): never bundled, installed or run in the product, and every miss they show becomes a rule of our own with a control pair. Counsel review, any paid data licence and the packaging bundler are decisions D-BM1 to D-BM3.

## The estate and Gluecron alignment

GateTest's phases follow Gluecron's order and cite its ids rather than rebuild
them.

| GateTest item | Platform id it follows or waits on |
|---|---|
| GT-0.2 CI numbers | gluecron:CAP-0.4 dashboard |
| GT-0.3 skip proven shas | interim for gluecron:CAP-1.1 (equal-tree reuse, rule R3) |
| GT-0.4 merge-train stall procedure | interim for gluecron:CAP-0.2 (why a merge group did not merge) |
| GT-1.6 affected tests | gluecron:CAP-1.4 (per-file reuse) decides whether ours is a product feature only |
| GT-2.1 tenant of the compute tier | tallrig ESTATE_PLAN 3b, COMPUTE_TIER stage 1; Gluecron Phase 2 gate |
| GT-3.2 hosted scans as compute jobs | gluecron:CAP-3.1 (a fresh VM per job), tallrig compute stage 1 |
| GT-4.5 object storage | gluecron:CAP-4.3 |
| GT-4.6 compute metering | gluecron:CAP-0.3 (tenant, tree, assigned size, wall clock) |
| Download proxy and package cache | gluecron:CAP-3.2 and CAP-3.5 (cited, not rebuilt) |

Rules R1, R3, R4 and R7 are Gluecron's, kept under their numbers so cross
references hold; R2, R5, R6 and R8 (lease fencing, job isolation, the shared
cache, box roles) are platform internals that a tenant inherits. R9 to R14 are
GateTest's own: three-state verdicts, docs never contradict code, one definition
imported, every merge is an independent review plus a green gate on the exact
head, CI compute is an estate tenant, and the ledger is the plan. Tallrig keeps
its estate plan in its own repo (Gluecron D6; issue #16349); this repo never
copies it, in line with each platform keeping its own repository and scanner
(D-5).

## Where the plan disagrees with what it was written from

The plan was written from a read of the repository, and the code is the judge.
Where the code differs from the plan's wording, the ledger carries the code's
version. Two such differences were found building it: `selectImpactedTests`
exists and is used by two modules, and is unused only by the repo's own test
runner (GT-1.6 says so); and ROADMAP still lists Known Issue 39 as awaiting
Craig, while `GATED_TOOLS` in `bin/gatetest-mcp.mjs` is empty and CLAUDE.md
records it closed on 2026-07-23 (GT-P.3 retires the row).

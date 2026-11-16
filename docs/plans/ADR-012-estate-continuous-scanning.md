# ADR-012: Continuous estate scanning and the first-party flywheel feed

**Status:** ACCEPTED for stage A (built in the PR that adds this file); stages B and C proposed.
**Amends:** ADR-004 (estate mutual scanning). ADR-004 decides routing, identity and the release gate; this ADR decides the schedule, the registry and the learning loop, and does not repeat ADR-004.
**Owner's directive (Craig, 2026-11-04, verbatim):** "tallrig, merjax, sazvy, davenroe, verom, voxlen, zoobicon, marco and all our servers should be testing continuously with gatetest and gatetest should be reporting to flywheel for learning smarter engineering". Merjax is the new name for Gluecron and Sazvy the new name for AlecRae; the repo renames are Craig's to do.

## 1. Measured facts (origin/main 443c21a2, 2026-11-04)

- Push path: Gluecron's post-receive calls `notifyGateTestOfPush` (Gluecron.com `src/lib/gate.ts:318`) only when `repo_settings.gate_test_enabled` is true; default false, set from a UI toggle. NOT CHECKED here (that repo was not read by this change; relayed by a read-only scout).
- GateTest side: `website/app/api/events/push/route.ts` into `website/app/lib/events-push.js:276-283`, `enqueueScan(host='gluecron')`; one `scan_queue` for every host.
- The queue's idempotency is `ON CONFLICT (event_id) DO NOTHING` (`website/app/lib/scan-queue-store.js:359`). `sha` is required (`:325`).
- The hosted worker runs tier `deterministic` by default (`website/app/lib/scan-worker.js`, `runWorkerTick`): the full engine with the Anthropic-calling modules skipped. Tier `full` in the worker means AI-inclusive on our key.
- The worker child sets `GATETEST_NO_TELEMETRY=1` (`website/app/lib/scan-worker-process.js:115`), so **no hosted scan has ever fed the flywheel's per-rule fired/silenced counts**; only CLI/MCP uploads to `POST /api/telemetry/scan` do (`website/app/lib/scan-telemetry-store.ts`, `recordScanBatch`, sanitizer `scan-telemetry-sanitize.js`).
- There was no registry of estate repos; `scripts/ops/fleet-targets.json` lists three sites only. `GLUECRON_API_TOKEN` is an owner PAT with repo scope (`website/app/lib/gluecron-client.ts`).
- The hosted result carries ranked `findings` (rule key, module, file) with suppressed ones excluded (`src/core/finding-registry.js:113`), so a hosted scan can report fired counts but not silenced counts.

## 2. Target state

Every estate repo is scanned on every push and every night; every such scan feeds the flywheel; every finding reaches the owner through ADR-004's routing.

## 3. Staged execution

**Stage A (built, this PR).**
1. **One registry**: `website/app/data/estate-repos.json`, read only through `website/app/lib/estate-repos.js` (host, repo, brand, optional site; no box addresses; a test rejects duplicates and IPs). Twelve repos, including GateTest itself.
2. **Nightly sweep**: `POST /api/estate/sweep` (CRON_SECRET only; an admin session is not accepted) resolves each repo's default-branch head and calls `enqueueScan` with `eventId = estate-sweep:<host>:<repo>:<UTC day>`. The unique `event_id` makes it idempotent per repo per day in Postgres, with no in-memory state. Per repo the answer is `enqueued`, `duplicate` or `not_checked` plus the reason; the tick is `ok:false` only when nothing at all could be checked. Driven by `gatetest-estate-sweep.timer` (03:30 UTC, `Persistent=true`) next to the watches timer, in both unit patterns (`scripts/deploy/systemd/`, `infra/systemd/` drop-ins), installed by `scripts/new-box/bootstrap.sh`.
3. **First-party feed**: `runWorkerTick` takes an optional `recordEstateTelemetry`; `website/app/lib/estate-flywheel.js` records per-rule fired counts (rule ids from `src/core/rule-identity.js`, integers only) through `recordScanBatch`, the same writer and sanitizer as the telemetry route, with `source = 'estate'`. That source is outside `PUBLIC_FIGURE_SOURCES`, so estate rows teach the flywheel but never move the published `/noise` figures. A repo not in the registry records nothing (`not_estate`); a refused write is `not_checked`, never a recorded.
4. **noSlop hook point**: `noSlopEntitlementFor` in `estate-sweep.js` returns `{state:'not_wired'}` and rides on the queue row's metadata. It is replaced by `licensedModulesForRun` when ADR-011's key gating lands; nothing grants or withholds a module until then.

**Tier, a deliberate deviation.** The brief asked for tier `full`. The sweep runs the worker's `deterministic` tier (the whole engine, AI modules skipped). The worker's `full` is AI-inclusive on our Anthropic key; an automatic nightly caller spending it would sit outside Usage Doctrine Meter 3 until `GATETEST_DAILY_API_BUDGET_USD` is set. If Craig wants AI in the nightly, the sweep passes the tier in row metadata and the worker routes it through `server-spend-guard.js` first.

**Stage B (proposed).** Per-repo findings reach the owner as ADR-004 section 3 describes (one issue per finding identity, updated in place), driven from sweep results; the sweep's `not_checked` rows feed the estate probe so a repo that cannot be scanned is loud, not quiet. Servers: an outside-in probe per `site` in the registry using the existing estate module.

**Stage C (proposed).** Replace the owner PAT for head lookups and clones with a least-privilege read-only bot credential held in GateTest's own vault (ADR-004 decision 1, ADR-007). Retires the PAT from the sweep.

## 4. What each stage retires

A: the claim "continuous" resting on one UI toggle per repo; the blind spot that no hosted scan reached the flywheel. B: manual relaying of findings between sessions. C: the owner token in the sweep.

## 5. Alternatives rejected

- **Rely on `gate_test_enabled` pushes alone**: default false and per-repo by hand; a repo nobody pushes to is never checked. Kept as the real-time path, not the only one.
- **Cron on the Gluecron side**: GateTest would not own the schedule, and the registry would live in another platform (platform separation, ADR-007).
- **An in-process scheduler or a new queue**: forbidden by the stateless control plane; the existing Postgres queue and systemd timer already do this.
- **Reusing the telemetry route over HTTP from the worker**: the route is anonymous and rate limited for external machines; the in-process writer is the same code without the hop.
- **Turning telemetry on in the worker child for everyone**: see the open decision.

## 6. Open decision (Craig, Boss Rule 9)

**Do hosted customer scans feed the flywheel?** Today they do not and this PR keeps it so. Extending it records rule ids and counts from customers' code scans, which touches customer data and the privacy and terms copy (`website/app/legal/`). Needs an explicit yes, an opt-out switch, and a Sync Rule pass over the legal pages. Tracked as Known Issue 123.

## 7. Steps that need Craig

1. Flip `gate_test_enabled` per estate repo on Gluecron, or have the Gluecron session ship a bulk/API switch.
2. Confirm `GATETEST_URL` on Gluecron production points at GateTest.
3. Enable the new timer on the running box (new boxes get it from bootstrap).
4. Later: a least-privilege read-only bot credential instead of the owner PAT (stage C).
5. The repo renames (Gluecron to Merjax, AlecRae to Sazvy); the registry entry's `repo` changes in the same commit.

Each is an item in `docs/ops/blocking-on-craig.json` (ids `estate-*`).

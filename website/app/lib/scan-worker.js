/**
 * Pure helpers for the Signal Bus E1 worker tick at
 * `website/app/api/scan/worker/tick/route.ts`.
 *
 * The tick's authorisation check, reclaim-stuck call, claim-next loop,
 * scan execution, and callback fire live here so they can be unit-
 * tested from `tests/scan-worker-tick.test.js` with `node --test`.
 * Nothing in here performs I/O directly — every boundary (sql,
 * scan executor, gluecron callback) is injected.
 *
 * v1 design (per E1):
 *   - Tick runs ONE job per invocation. The 2-minute cron drains the queue;
 *     inline kicks absorb bursts. A scan may legitimately outlast a tick
 *     (scan-queue-store.js HOSTED_SCAN_BUDGET_MS), which is why the stuck
 *     threshold is derived from that budget and not from the tick interval.
 *   - Every call reclaims stuck rows first, so a previous tick that
 *     was killed mid-scan (Vercel cold-stop) can't permanently orphan
 *     a job. A row whose worker has been lost MAX_ATTEMPTS times is
 *     dead-lettered instead of requeued, and its host gets the error
 *     callback from this same tick (notifyReclaimDeadLetters).
 *   - On success: markDone + callback to Gluecron.
 *   - On failure: markFailed(willRetry = attempts < MAX_ATTEMPTS). If
 *     dead, send an error callback so Gluecron doesn't wait forever.
 *   - At most GATETEST_SCAN_CONCURRENCY scans run at once across every tick
 *     (scan-queue-store.js slots, claimed atomically with the job). A tick
 *     that finds work due but no free slot returns
 *     { ok: true, deferred: 'concurrency-cap', concurrency } — never "idle".
 *   - Never throws to the caller — callers get { ok, ran?, idle?, deferred?, error? }.
 */

// eslint-disable-next-line @typescript-eslint/no-require-imports
const shutdown = require('./scan-shutdown');
const drain = require('./scan-drain'); const { withStopDetail } = require('./scan-stop-detail');
const { handleMemoryDeferral } = require('./scan-memory-deferral');
const { recordJobOutcome } = require('./dead-repo-guard');
const { MAX_ATTEMPTS, MERGE_GATE_REASON, isTerminalScanResult, finalAttemptText, REPO_HOSTS, DEFAULT_HOST, claimOf, SLOT_HEARTBEAT_SECONDS } = require('./scan-queue-store');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { missingRuntimePrerequisites } = require('./web-runtime-gate');
const { timingSafeEqual } = require('crypto');
const { recordCompletedScan, hostDomainOf, repoUrlFor } = require('./scan-history-store');
const { isDeadlineReadPartial } = require('./gate-verdict');
const { eventIdArgOf } = require('./gluecron-callback'); // retired-ok: existing module filename
const { deliverDeadLetterCallback, sanitizeCallbackChannels } = require('./callback-resend');
const { withPaidRun } = require('./server-spend-guard');
const { diffScopeRowDecision, baseSourceName, defaultBranchName, BASE_SOURCES } = require('./diff-scope');
// The ONE visibility vocabulary (GT-D.7): public / private / not checked.
const { VISIBILITY } = require('../../../lib/public-pr-comment');
const { licensedModulesForRun } = require('./licensed-entitlement');
const { isValidRef } = require('./forensic-scan');
const { isDataError } = require('../../../src/core/finding-text');
const { runWithSuppressedCarried, runWithTrust, splitCarried, stripSuppressed, withUnsoftenedConfigView } = require('../../../src/core/trust-context');
const { DEFAULT_MAX_DIFF_FILES, applyDiffSizeBreaker } = require('../../../src/core/diff-size-breaker');
const { loggedFailure } = require('./api-error');

/**
 * Bounded retry for the result callback (advancement #11: "callback
 * retry"). The callback is the customer-visible half of the pipeline —
 * a commit status or Gluecron notification lost to one network blip
 * means a scan that ran perfectly looks like it never happened. Three
 * tries, linear backoff, then the caller's catch logs and moves on.
 */
async function callWithRetry(fn, { attempts = 3, delayMs = 400 } = {}) {
  let lastErr;
  for (let i = 0; i < attempts; i += 1) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (i < attempts - 1) {
        await new Promise((resolve) => setTimeout(resolve, delayMs * (i + 1)));
      }
    }
  }
  throw lastErr;
}

/**
 * Record the outcome of every callback attempt on the scan row (KI 196: a
 * delivered verdict used to leave no trace, so the journal was the only
 * evidence). Returns the tick's three-state delivery ('delivered',
 * 'undelivered', 'not_configured'), undefined when the sender reported
 * nothing (GitHub hosts, test doubles). Recording failure is logged and never
 * fails the scan.
 */
async function recordDelivery({ queueStore, sql, job, callback, ms, hasSender = true, errorResult }) {
  const d = callback && typeof callback === 'object' ? callback.delivery : undefined;
  const known = d === 'delivered' || d === 'undelivered' || d === 'not_configured';
  const status = Number(callback && callback.status) || 0;
  let outcome;
  if (!hasSender) outcome = { outcome: 'not_sent', reason: 'no_sender' };
  else if (d === 'delivered') outcome = { outcome: 'delivered' };
  else if (d === 'undelivered') outcome = { outcome: 'failed', reason: status ? 'host_refused' : 'unreachable' };
  else if (d === 'not_configured') outcome = { outcome: 'not_sent', reason: 'not_configured' };
  else outcome = { outcome: 'not_checked', reason: 'sender_reported_nothing' };
  const channels = sanitizeCallbackChannels(callback && callback.channels);
  if (queueStore && typeof queueStore.recordCallbackDelivery === 'function') {
    try {
      await queueStore.recordCallbackDelivery(job.id, { ...outcome, status, ms, ...(channels ? { channels } : {}), ...(errorResult ? { errorResult } : {}) }, sql);
    } catch (err) { // error-ok: the tick still reports the delivery; the row just lacks the record
      console.error('[scan-worker] could not record callback outcome:', err && err.message ? err.message : err);
    }
  }
  return known ? d : undefined;
}

function safeEqual(a, b) {
  if (!a || !b) return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

// Continuous-tier diff-size circuit breaker (GT-F.65 / KI #34); enforced in claimAndRunNextJob.
const MAX_DIFF_FILES = DEFAULT_MAX_DIFF_FILES;

/**
 * Git-hosting domains the worker treats as "fetchable via runScan" when they
 * appear in an `api`-host row's metadata.url (KI #113 Phase 2). Recognising
 * the URL is the worker's whole job here; whether scan-executor's runScan
 * actually knows how to fetch that particular host is its own concern — a
 * host it can't fetch fails and retries/dead-letters exactly like a bad
 * repo URL submitted through any other host.
 */
const { isGitRepoUrl, isMerjaxRepoUrl } = require('./git-repo-url');
const { requestTierOf, REQUEST_SCAN_KINDS, FREE_SUITE_KINDS } = require('./scan-enqueue-poll');

/** scan_queue.metadata comes back parsed (JSONB) from a real driver, but a
 *  test double or an older row may hand back a JSON string — accept both. */
function parseJobMetadata(job) {
  const raw = job && job.metadata;
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }
  return null;
}

/**
 * The App installation the webhook stated for this job, as a callback argument ({} when it stated none),
 * so the commit status and PR comment are written with that installation's token (never the box PAT).
 */
function installationIdArgOf(row) {
  const meta = parseJobMetadata(row);
  const id = meta && meta.installationId ? Number(meta.installationId) : 0;
  return Number.isInteger(id) && id > 0 ? { installationId: id } : {};
}

/**
 * The read credential for a GitHub-hosted job: the App installation that covers the repository, so a
 * private repo the customer granted is readable. { credential } on success; { note } when no installation
 * could be used (the server PAT / anonymous read then remains the fallback, and a failed read says why).
 * A non-GitHub job never reaches the App.
 */
async function resolveJobCredential({ job, repository, githubApp }) {
  if ((job.host || DEFAULT_HOST) !== 'github' || typeof repository !== 'string' || !repository.includes('/')) return {};
  const meta = parseJobMetadata(job);
  const [owner, repo] = repository.split('/');
  try {
    const app = githubApp || require('./github-app'); // eslint-disable-line @typescript-eslint/no-require-imports
    const r = await app.installationTokenForRepo(owner, repo, meta && meta.installationId ? Number(meta.installationId) : null);
    if (r && r.token) return { credential: { token: r.token, source: 'github-app' } };
    return { note: (r && r.error) || 'no GitHub App installation covers this repository' };
  } catch (err) {
    return { note: `GitHub App token resolution failed: ${err && err.message ? err.message : err}` };
  }
}

/**
 * The visibility the webhook recorded for this job's repository (GT-D.7):
 * 'public' or 'private' only when the signed payload stated it, else
 * 'not checked'. A row from before the field existed, or from a producer that
 * never states it, is therefore NOT public.
 */
function jobRepoVisibility(job) {
  const meta = parseJobMetadata(job);
  const v = meta && typeof meta === 'object' ? meta.repoVisibility : null;
  return v === VISIBILITY.PUBLIC || v === VISIBILITY.PRIVATE ? v : VISIBILITY.NOT_CHECKED;
}

/**
 * When the host stated that visibility: the queue row's enqueue time (created_at), or the signed payload's own
 * observation time when that is EARLIER (delivery latency). The public read compares visibility marks to it.
 * null when neither is usable, and a public row without one is stored private.
 */
function jobVisibilityObservedAt(job) {
  const meta = parseJobMetadata(job);
  const times = [job && job.created_at, meta && typeof meta === 'object' ? meta.repoVisibilityObservedAt : null]
    .map((t) => (t === undefined || t === null ? NaN : new Date(t).getTime()))
    .filter((t) => Number.isFinite(t));
  return times.length > 0 ? new Date(Math.min(...times)).toISOString() : null;
}

/**
 * Run a job's scan, and for a public repository also keep what the repository's
 * committed softening hid (GT-F.93). The scan itself is the owner's: trusted,
 * so the commit status and verdict are exactly what the repository's own
 * `.gatetestignore`, baseline and noise memory make them (an open-source
 * owner's gate must not move). The free public PR comment is read by people who
 * did not write that softening, so the same run's hidden findings travel with
 * the result, attributed to the change by the executor, in
 * `engineMeta.trust.suppressed` for the comment to list. One scan, no second run.
 * `splitCarried` takes them back out of `findings` before anything else reads it.
 * A private or unchecked repository's result goes to the payer only: no carriage,
 * and the records are dropped from the stored result (the counts stay).
 * @param {object} job
 * @param {() => Promise<object>} run
 * @returns {Promise<object>}
 */
async function scanForAudience(job, run, runUnsoftened) {
  if (jobRepoVisibility(job) !== VISIBILITY.PUBLIC) return stripSuppressed(await run());
  const owners = splitCarried(await runWithSuppressedCarried(run));
  // The repository's committed CONFIG (severity, report-only window, enabled:false, ...) softens that run too, and
  // the carriage above only re-adds what the ignore file, baseline and noise hid. When config softened it, the
  // same scan runs once more untrusted for the public view (a clean config costs nothing extra).
  // The public view needs findings, not model reviews: the second run is the deterministic tier (no AI call, no spend).
  return withUnsoftenedConfigView(owners, () => runWithTrust('untrusted', runUnsoftened || run));
}

/**
 * A queue write that carried this job's claim and matched no row means the
 * row was reclaimed and re-claimed (or finished) by a NEWER run. This run is
 * stale: its result must not be recorded, and nothing may be posted to the
 * host on its behalf — the newer run owns the commit status / PR comment.
 * A store double that returns nothing is not stale.
 */
function isStale(outcome) {
  return Boolean(outcome && outcome.stale === true);
}

/** The tick's report for a stale run: handled, nothing recorded or posted. */
function staleTickResult(job, reclaimed) {
  return { ok: true, stale: true, jobId: job.id, attempts: job.attempts, reclaimed };
}

/**
 * Record a completed `api`-host scan on the API caller's usage ledger.
 * Identity: the API key id parsed out of `triggered_by` ("api_key:<id>",
 * written by POST /api/v1/scans) — the SAME account-key scheme every other
 * surface uses (usage-ledger.js `resolveAccountKey`), never a new one.
 * Best-effort, like the repo-host ledger write above: a lost usage row must
 * never fail a tick whose scan already ran.
 */
async function recordApiUsage({ sql, usageStore, job, scanResult, repo }) {
  if (!usageStore || typeof usageStore.recordUsage !== 'function') return;
  const match = /^api_key:(.+)$/.exec(String(job.triggered_by || ''));
  const apiKeyId = match ? match[1] : null;
  try {
    const ai = usageStore.aiTotalsFromModules(scanResult.modules);
    await usageStore.recordUsage(sql, {
      accountKey: usageStore.resolveAccountKey({
        apiKeyId,
        fallback: job.triggered_by || undefined,
      }),
      surface: 'api',
      repo,
      suite: null,
      scanId: job.event_id || null,
      modulesRun: Array.isArray(scanResult.modules) ? scanResult.modules.length : 0,
      findingsTotal: scanResult.totalIssues,
      findingsBlocking: usageStore.countBlockingFindings(scanResult),
      aiCalls: ai.aiCalls,
      tokensIn: ai.tokensIn,
      tokensOut: ai.tokensOut,
      usdEstimated: ai.usd,
      keyOwner: 'gatetest',
    });
  } catch (err) { // error-ok — the ledger must never fail the tick; one warning, scan already done
    console.warn(
      '[scan-worker] usage ledger write failed for api-host job (continuing):',
      err && err.message ? err.message : err
    );
  }
}

/**
 * Reads metadata.modules / metadata.ref into `out` ({modules?, ref?}).
 * Returns an error string, or null. Module names are checked against the
 * engine registry (cli-engine-runner.js `validateModuleList`, the one list).
 */
function scopedScanOptions(metadata, out) {
  if (!metadata) return null;
  if (metadata.modules !== undefined && metadata.modules !== null) {
    // eslint-disable-next-line global-require
    const checked = require('./cli-engine-runner').validateModuleList(metadata.modules);
    if (!checked.ok) return checked.error;
    out.modules = checked.modules;
  }
  if (metadata.ref !== undefined && metadata.ref !== null) {
    if (!isValidRef(metadata.ref)) return 'metadata.ref is not a valid branch, tag or commit name';
    out.ref = metadata.ref;
  }
  return null;
}

/**
 * Execute an `api`-host row (KI #113 Phase 2). Before this, EVERY `api` row
 * was marked terminal without running — a customer who submitted a scan
 * through the public API got "queued" then a silent, empty terminal state;
 * Doctrine #1's worst form, because /api/v1/scans/:id could not even say
 * WHY nothing happened.
 *
 * Two shapes, told apart by metadata.url:
 *
 *   - a git URL (github.com / gitlab.com)  → the SAME execution path as a
 *     repo-host job: runScan(url, tier, …), under the same budget/time
 *     guards, markDone, usage recorded. gitlab.com is public-repos-only
 *     (no credential); when runScan reports notChecked (private/missing/
 *     inaccessible project) the row is marked not_checked with the reason
 *     rather than retried — see the notChecked branch below.
 *   - a bare website URL                   → the headless-browser runtime
 *     pass is the advertised capability (web-runtime-gate.js, KI #111), and
 *     that gate is also the honest answer here: when it isn't configured
 *     the row is marked not-checked with the reason, NEVER 'done' with zero
 *     findings (which would read to the customer as "scanned clean"). Even
 *     when the platform prerequisites ARE present, this synchronous,
 *     one-job-per-tick worker has no way to drive that gate's own
 *     queued+polled dispatch (jobId/pollUrl, KI #111) to completion inside
 *     one tick — so it stays honestly not-checked rather than fabricating a
 *     result. TODO(host-parity/KI #111): a dedicated async lane for hosted
 *     browser scans of bare-URL API submissions.
 *
 * No callback is ever sent for `api` rows — there is no Gluecron/GitHub
 * consumer waiting on one; the caller polls GET /api/v1/scans/:id instead.
 */
async function runApiHostJob({ job, sql, queueStore, runScan, usageStore, tier, reclaimed, env = process.env, timers }) {
  const metadata = parseJobMetadata(job);
  const targetUrl = metadata && typeof metadata.url === 'string' ? metadata.url : null;

  if (!targetUrl) {
    const errMsg = '[terminal] api row has no metadata.url to scan';
    try {
      if (isStale(await queueStore.markFailed(job.id, errMsg, false, sql, { claim: claimOf(job) }))) {
        return staleTickResult(job, reclaimed);
      }
    } catch (err) { // error-ok — the terminal result below is returned to the caller regardless; a lost write is logged, not fatal to the tick
      console.error('[scan-worker] markFailed (api, no url) failed:', err && err.message ? err.message : err);
    }
    return { ok: false, jobId: job.id, attempts: job.attempts, willRetry: false, terminal: true, reclaimed, host: 'api', error: errMsg };
  }

  // Module-scoped scan (the forensic API): metadata.modules / metadata.ref.
  // Both are validated BEFORE any work, and a bad value fails the job loudly
  // and for good: an unknown module name is never dropped (that would run a
  // different, wider scan under the same label) and a bad ref never falls
  // back to HEAD. Absent = the plain scan, unchanged.
  const scopedOpts = {};
  const scopeError = scopedScanOptions(metadata, scopedOpts);
  if (scopeError) {
    const errMsg = `[terminal] ${scopeError}`;
    try {
      if (isStale(await queueStore.markFailed(job.id, errMsg, false, sql, { claim: claimOf(job) }))) {
        return staleTickResult(job, reclaimed);
      }
    } catch (err) { // error-ok — the terminal result below is returned to the caller regardless; a lost write is logged, not fatal to the tick
      console.error('[scan-worker] markFailed (api, bad scope) failed:', err && err.message ? err.message : err);
    }
    return { ok: false, jobId: job.id, attempts: job.attempts, willRetry: false, terminal: true, reclaimed, host: 'api', error: errMsg };
  }

  // A request-door row may name a public Merjax repo: read anonymously behind the public gate (scan-executor gatePublicMerjax).
  const freeOpts = FREE_SUITE_KINDS.includes(metadata.requestKind) ? { freeSuite: true } : {};
  const doorMerjax = REQUEST_SCAN_KINDS.includes(metadata.requestKind) && isMerjaxRepoUrl(targetUrl);
  if (!isGitRepoUrl(targetUrl) && !doorMerjax) {
    // Bare website URL — no repository to clone. Ask the SAME gate
    // /api/web/scan uses rather than duplicating its prerequisite list here.
    let missing;
    try {
      missing = missingRuntimePrerequisites(env);
    } catch { // error-ok — a throwing prerequisite check is itself "not configured"
      missing = ['web-runtime-gate:threw'];
    }
    const reason = missing.length > 0 ? 'web-runtime:not-configured' : 'web-runtime:not-wired';
    try {
      if (isStale(await queueStore.markNotChecked(job.id, reason, sql, { claim: claimOf(job) }))) {
        return staleTickResult(job, reclaimed);
      }
    } catch (err) { // error-ok — the not-checked outcome below is returned to the caller regardless; a lost write is logged, not fatal to the tick
      console.error('[scan-worker] markNotChecked failed:', err && err.message ? err.message : err);
    }
    return { ok: true, jobId: job.id, notChecked: true, reason, reclaimed };
  }

  // Git URL — same execution path as a repo-host job, same budget/time
  // guards (runScan owns ENGINE_MAX_FILES / ENGINE_TIME_BUDGET_MS). A ref
  // is pinned only when the request named one (metadata.ref, validated
  // above): an API-submitted scan has no push event behind it, and
  // job.sha is a digest of the URL (enqueueScan's placeholder for a
  // repository-shaped row), not a real commit — passing it as `ref` would
  // ask runScan to check out a ref that does not exist. Default to HEAD.
  // A request-door row (GT-F.116) may ask for the free `quick` suite: honoured only as a downgrade.
  // Any other tier request is ignored, so a caller can never widen a run beyond the tick's tier.
  const runTier = requestTierOf(metadata, tier);
  let scanResult;
  try {
    // The engine stops at the hosted budget (always, GT-3.12): GET
    // /api/v1/scans/:id returns the verdict as `partial` / `checked`, so a
    // budget-cut run reads "partial" or "not_checked" there, never a clean
    // "completed" (review of PR 7173).
    const { withoutServerCredential } = require('./host-credential');
    scanResult = await withSlotHeartbeat({ job, sql, queueStore, timers, run: () => (doorMerjax ? runScan(targetUrl, runTier, { ...freeOpts, credential: { token: '', source: 'anonymous' }, gatePublicMerjax: true }) : withoutServerCredential('github', '', () => (Object.keys(scopedOpts).length + Object.keys(freeOpts).length > 0 ? runScan(targetUrl, runTier, { ...scopedOpts, ...freeOpts }) : runScan(targetUrl, runTier)))) });
  } catch (err) {
    scanResult = {
      status: 'failed',
      modules: [],
      totalModules: 0,
      completedModules: 0,
      totalIssues: 0,
      totalFixed: 0,
      duration: 0,
      error: `scan crashed: ${err && err.message ? err.message : err}`,
    };
  }

  // A git-host scan can come back honestly unable-to-check rather than
  // failed — e.g. a gitlab.com project that is private/missing/otherwise
  // inaccessible without a credential we don't hold (scan-executor.ts's
  // runGitlabScan). That is Doctrine #1's third state, not a retryable
  // failure: the target will answer 401/403/404 identically forever, so
  // markNotChecked here (not markFailed) — never a retry storm.
  if (scanResult && scanResult.notChecked) {
    const reason = String(scanResult.notCheckedReason || 'not-accessible').slice(0, 200);
    try {
      if (isStale(await queueStore.markNotChecked(job.id, reason, sql, { claim: claimOf(job) }))) {
        return staleTickResult(job, reclaimed);
      }
    } catch (err) { // error-ok — the not-checked outcome below is returned to the caller regardless; a lost write is logged, not fatal to the tick
      console.error('[scan-worker] markNotChecked (api-git) failed:', err && err.message ? err.message : err);
    }
    return { ok: true, jobId: job.id, notChecked: true, reason, reclaimed };
  }

  const scanFailed = !scanResult || scanResult.status !== 'complete' || Boolean(scanResult.error);

  if (!scanFailed) {
    try {
      if (isStale(await queueStore.markDone(job.id, scanResult, sql, { claim: claimOf(job) }))) {
        return staleTickResult(job, reclaimed);
      }
      // An API-submitted scan has no signed host payload behind it (the URL and metadata are the caller's), so
      // it is never public: its visibility is not checked, and a public read never serves it.
      await recordCompletedScan({ sql, repoUrl: targetUrl, tier: runTier, scanResult, visibility: VISIBILITY.NOT_CHECKED, log: console });
    } catch (err) { // error-ok — the scan already ran and its outcome is returned to the caller regardless; a lost write is logged, not fatal to the tick
      console.error('[scan-worker] markDone (api-git) failed:', err && err.message ? err.message : err);
    }
    await recordApiUsage({ sql, usageStore, job, scanResult, repo: targetUrl });
    // No callback — there is no Gluecron/GitHub consumer for an api row.
    return { ok: true, ran: job.id, reclaimed };
  }

  const memDeferred = await handleMemoryDeferral({ job, scanResult, sql, queueStore, reclaimed, withStopDetail, claimOf, isStale, staleTickResult, logTag: 'api-git' });
  if (memDeferred) return memDeferred;
  const rawErrMsg = (scanResult && scanResult.error) || `scan returned status=${scanResult && scanResult.status}`;
  const terminal = isTerminalScanResult(scanResult, rawErrMsg);
  const willRetry = !terminal && job.attempts < MAX_ATTEMPTS;
  // The last attempt must not promise a retry (the customer's callback carries scanResult.error too).
  if (!willRetry && scanResult && scanResult.error) scanResult = { ...scanResult, error: finalAttemptText(scanResult.error) };
  const errMsg = withStopDetail(terminal ? `[terminal] ${rawErrMsg}` : finalAttemptText(rawErrMsg, willRetry), scanResult);
  try {
    if (isStale(await queueStore.markFailed(job.id, errMsg, willRetry, sql, { claim: claimOf(job) }))) {
      return staleTickResult(job, reclaimed);
    }
  } catch (err) { // error-ok — the failure outcome below is returned to the caller regardless; a lost write is logged, not fatal to the tick
    console.error('[scan-worker] markFailed (api-git) failed:', err && err.message ? err.message : err);
  }
  return { ok: false, jobId: job.id, attempts: job.attempts, willRetry, terminal, reclaimed, error: String(errMsg).slice(0, 500) };
}

/**
 * The single read-retry (see the call site). Returns the tick result when the
 * job was re-queued (the interim `pending` callback is sent), or null to carry
 * on down the normal path: not a deadline-only partial, already retried, no
 * attempts left, a store without the call, or the re-queue write refused/threw.
 * Never throws.
 */
async function tryReadRetry({ job, scanResult, sql, queueStore, sendCallback, repository, reclaimed }) {
  if (!isDeadlineReadPartial(scanResult)) return null;
  if ((parseJobMetadata(job) || {}).readRetry) return null;
  if (job.attempts >= MAX_ATTEMPTS) return null;
  if (!queueStore || typeof queueStore.requeueForReadRetry !== 'function') return null;
  let outcome;
  try {
    outcome = await queueStore.requeueForReadRetry(job.id, 'deadline', sql, { claim: claimOf(job) });
  } catch (err) { // error-ok — fall back to the terminal verdict below: a lost re-queue must never hide the result
    console.error('[scan-worker] requeueForReadRetry failed:', err && err.message ? err.message : err);
    return null;
  }
  if (!outcome || outcome.retried !== true) return null;
  try {
    if (sendCallback) {
      await callWithRetry(() => sendCallback({
        repository,
        sha: job.sha,
        ref: job.ref,
        pullRequestNumber: job.pull_request_number,
        host: job.host || 'gluecron',
        repoVisibility: jobRepoVisibility(job),
        ...eventIdArgOf(job),
        ...installationIdArgOf(job),
        scanResult,
        readRetrying: true,
      }));
    }
  } catch (err) { // error-ok — the retry run posts the verdict; a lost interim status is logged
    console.error('[scan-worker] read-retry pending callback failed after retries:', err && err.message ? err.message : err);
  }
  return { ok: true, jobId: job.id, readRetry: true, requeued: true, reclaimed };
}

/**
 * Run a claimed job's scan while keeping its capacity slot alive (GT-3.13).
 *
 * Every SLOT_HEARTBEAT_SECONDS the slot is refreshed (queueStore.heartbeatSlot,
 * keyed on the claim token), so a worker that dies — a deploy restarting the
 * service mid-scan — frees its slot ~SLOT_STALE_SECONDS later instead of
 * holding it for the 10-minute reclaim threshold. The scan runs in this very
 * process (the box's long-lived `next start`; both the repo-host and the
 * api-host path call it here), so the timer fires on the same event loop the
 * scan yields to. The interval is unref'd (it never keeps the process alive)
 * and ALWAYS cleared in `finally` — success, throw, or stale. A beat that
 * fails or finds the slot already taken is logged and never reaches the scan;
 * a store without heartbeatSlot (test doubles) simply runs the scan.
 *
 * @param {object} args
 * @param {object} args.job          the claimed row
 * @param {Function} args.sql
 * @param {object} args.queueStore
 * @param {() => Promise<any>} args.run  the scan
 * @param {{setInterval:Function, clearInterval:Function}} [args.timers]  injected for tests
 */
async function withSlotHeartbeat({ job, sql, queueStore, run, timers }) {
  if (!queueStore || typeof queueStore.heartbeatSlot !== 'function') return run();
  const t = timers || { setInterval, clearInterval };
  let inFlight = false;
  let lostLogged = false;
  const beat = () => {
    if (inFlight) return; // the previous beat is still on the wire
    inFlight = true;
    Promise.resolve()
      .then(() => queueStore.heartbeatSlot(sql, claimOf(job), job.id))
      .then((touched) => {
        if (touched === false && !lostLogged) {
          lostLogged = true;
          console.warn(`[scan-worker] job ${job.id} no longer holds its capacity slot (missed heartbeats or slot reclaimed) — the cap may be exceeded by one until it finishes`);
        }
      })
      .catch((err) => { // error-ok — a heartbeat must never fail the scan
        console.warn('[scan-worker] slot heartbeat failed (scan continues):', err && err.message ? err.message : err);
      })
      .finally(() => { inFlight = false; });
  };
  const timer = t.setInterval(beat, SLOT_HEARTBEAT_SECONDS * 1000);
  if (timer && typeof timer.unref === 'function') timer.unref();
  const forget = shutdown.track(job.id, claimOf(job)); // a SIGTERM hands this job back (scan-shutdown.js)
  try {
    return await run();
  } finally {
    forget();
    t.clearInterval(timer);
  }
}

/**
 * Validate that the request came from the Vercel cron OR from an admin.
 * Returns true if either is satisfied. `CRON_SECRET` is set in Vercel
 * dashboard; the inline kick in /api/events/push forwards the same
 * header value so kicks pass this check too.
 *
 * Fails closed when CRON_SECRET is unset — matches every other secret
 * check in this codebase (admin-auth.ts, github-events.js, stripe-webhook,
 * events-push.js, self-scan-status.js all fail closed on a missing
 * secret). Previously failed OPEN in that case ("local dev, first
 * deploy" grace period) — found during a security audit to have been
 * left on indefinitely in production, meaning this endpoint currently
 * accepts unauthenticated ticks. Deploying this fix REQUIRES CRON_SECRET
 * to already be set in the production environment, or the cron/kick path
 * stops firing entirely — see docs/ROADMAP.md.
 *
 * @param {{ cronHeader: string|null, isAdmin: boolean, env: Record<string, string|undefined> }} args
 */
function isAuthorisedTick({ cronHeader, isAdmin, env }) {
  if (isAdmin) return true;
  const expected = env.CRON_SECRET || '';
  if (!expected) return false;
  if (!cronHeader || typeof cronHeader !== 'string') return false;
  return safeEqual(cronHeader, expected);
}

/**
 * The scan result a customer's host is told when a row was dead-lettered
 * without a scan result of its own — the worker running it was lost. Same
 * shape as the crashed-scan result above (status 'failed', `error` set), so
 * both callbacks render it as an error verdict, never as findings and never
 * as a clean pass.
 */
function workerLostScanResult(error) {
  return {
    status: 'failed',
    modules: [],
    totalModules: 0,
    completedModules: 0,
    totalIssues: 0,
    totalFixed: 0,
    duration: 0,
    error: String(error || 'scan abandoned: the worker running it was lost').slice(0, 1000),
  };
}

/**
 * Which row of a coalesced group the host hears from. Merjax writes a gate run, a merge signal
 * and an audit row per callback, notifies the owner on every failed one, rate-limits per repo and
 * reads the NEWEST row for a head, so a burst of twins would be throttled and could drop the real
 * verdict: ONE callback per group, with the NEWEST row's own eventId (Merjax looks its request
 * base up by that id). Rows carrying a base (base_sha) are preferred, so a pass is never read as
 * whole-repository; only rows with a valid eventId qualify. GitHub: the commit status is per sha
 * and the sticky comment per PR, already posted by the scan itself, so no row is chosen.
 *
 * @returns {object|null} the chosen row (job or twin), or null when no callback is owed beyond the default
 */
function chooseCallbackRow(job, twins) {
  if ((job.host || 'gluecron') === 'github') return null;
  const group = [job, ...twins].filter((r) => eventIdArgOf(r).eventId);
  const withBase = group.filter((r) => r.base_sha);
  const pool = withBase.length > 0 ? withBase : group;
  if (pool.length === 0) return null;
  return pool.reduce((a, b) => (Number(b.id) > Number(a.id) ? b : a));
}

/**
 * Record the rows that were answered on our side and got NO callback of their own. Each points at
 * the row whose callback answered the group (`via`), including the scanned row when a twin was
 * chosen. Delivery state and the resend counter stay on the chosen row only, so a redelivery of
 * any member re-sends the chosen row's verdict under the chosen row's eventId, once per group
 * (KI 163). A store without recordCallbackVia records nothing: such a row cannot be re-sent.
 */
async function recordSilentRows({ rows, target, queueStore, sql }) {
  if (!queueStore || typeof queueStore.recordCallbackVia !== 'function') return;
  for (const r of rows) {
    try {
      await queueStore.recordCallbackVia(r.id, target.id, sql);
    } catch (err) {
      console.error('[scan-worker] could not record coalesced twin delivery:', err && err.message ? err.message : err);
    }
  }
}

/**
 * Send the terminal callback for every row reclaimStuck just dead-lettered.
 *
 * Exactly once: `rows` is the RETURNING set of the single UPDATE that moved
 * them running -> dead (scan-queue-store.js reclaimStuck). A row is in that
 * set for exactly one call; the next tick's statement finds it already
 * 'dead' and returns nothing for it. This is the same contract the in-run
 * dead-letter relies on (markFailed's claim guard decides which run owns the
 * transition), applied to the transition reclaim makes.
 *
 * Only repository-host rows have a consumer waiting: `api` rows are polled
 * (GET /api/v1/scans/:id reads the 'dead' row as 'failed'), and other hosts
 * have nothing to call. Best-effort like every callback here: a failure after
 * retries is logged and the tick goes on — it is lost, never duplicated.
 *
 * @returns {Promise<{sent:number, failed:number, skipped:number}>}
 */
async function notifyReclaimDeadLetters({ rows, sendCallback, queueStore, sql }) {
  const out = { sent: 0, failed: 0, skipped: 0 };
  for (const row of Array.isArray(rows) ? rows : []) {
    const host = row.host || DEFAULT_HOST;
    if (!sendCallback || !REPO_HOSTS.includes(host)) { out.skipped += 1; continue; }
    const scanResult = workerLostScanResult(row.last_error);
    const res = await deliverDeadLetterCallback({
      job: row, scanResult, fallbackError: row.last_error, sendCallback, callWithRetry, recordDelivery, queueStore, sql,
      logLabel: 'reclaim dead-letter callback',
      callbackArgs: {
        repository: row.repository, sha: row.sha, ref: row.ref, pullRequestNumber: row.pull_request_number,
        host, ...eventIdArgOf(row), ...installationIdArgOf(row), scanResult,
      },
    });
    if (res.failed) out.failed += 1;
    else if (res.skipped) out.skipped += 1;
    else out.sent += 1;
  }
  return out;
}

/**
 * Orchestrate one worker tick. Reclaims stuck rows, claims one job,
 * runs the scan, writes result + callback.
 *
 * @param {object} args
 * @param {Function} args.sql                             Neon tagged template
 * @param {Object}   args.queueStore                      scan-queue-store module (or test double)
 * @param {Function} args.runScan                         (repoUrl, tier, { ref }) → Promise<ScanResult>
 * @param {Function} args.sendCallback                    ({ repository, sha, ref, scanResult }) → Promise<any>
 * @param {Object}   [args.continuousStore]                continuous-subscription-store module (or test double).
 *                                                          When provided, a job whose repo has an active Continuous
 *                                                          ($49/mo) subscription with AI budget remaining runs the
 *                                                          'full' (AI-inclusive) tier instead of 'deterministic', and any
 *                                                          AI spend incurred is recorded against that month's ledger.
 *                                                          Omitted entirely → identical to pre-KI-34 behaviour.
 * @param {Object}   [args.usageStore]                     usage-ledger module (or test double). When provided, every
 *                                                          completed scan is appended to the customer's usage ledger
 *                                                          (surface 'push'; ai_calls 0 for deterministic scans).
 *                                                          Best-effort — a ledger failure is one warning, never a
 *                                                          failed tick. Omitted → no ledger write.
 * @param {{setInterval:Function, clearInterval:Function}} [args.timers]  injected for tests (the slot heartbeat's interval)
 * @param {Function} [args.recordEstateTelemetry]            async ({repository, host, scanResult, suite}) => {state}; estate-flywheel.js makeEstateFeed.
 *                                                          Omitted → no first-party feed (customer scans are never fed).
 * @param {string}   [args.tier]                          defaults to 'deterministic' — the FULL engine with the
 *                                                          Anthropic-calling modules skipped. Until 2026-08-18 this
 *                                                          defaulted to 'quick' (4 in-memory modules on ≤50 files),
 *                                                          which made "N modules on every push" false in production.
 * @param {Record<string,string|undefined>} [args.env]     injected for tests (default process.env) — read only to
 *                                                          decide whether an `api`-host bare-URL row's browser-runtime
 *                                                          pass is configured (KI #111/#113 Phase 2).
 */
async function runWorkerTick({
  sql,
  queueStore,
  runScan,
  sendCallback,
  continuousStore,
  usageStore,
  recordModuleStats,
  recordEstateTelemetry,
  tier = 'deterministic', maxDiffFiles = MAX_DIFF_FILES,
  env = process.env,
  timers,
  githubApp,
}) {
  if (!sql || typeof sql !== 'function') {
    return { ok: false, error: 'sql tagged-template is required' };
  }
  if (!queueStore || !runScan) {
    return { ok: false, error: 'queueStore and runScan are required' };
  }

  // Shutting down (SIGTERM): claim nothing new; running scans are handed back.
  if (shutdown.isStopping()) return { ok: true, idle: true, stopping: true, claimed: false };

  // A deploy is waiting for the running scans to finish (scan-drain.js): claim nothing new.
  // Fail-open - a missing, garbled or stale flag is not draining.
  if (drain.isDraining({ env })) return { ok: true, idle: true, draining: true, claimed: false };

  // Reclaim first so an orphaned row can be re-picked immediately. Rows whose
  // worker was lost MAX_ATTEMPTS times come back dead-lettered instead of
  // requeued; each of them gets its terminal callback here, once (below).
  let reclaimed = 0;
  let deadLettered = [];
  try {
    const outcome = await queueStore.reclaimStuck(sql);
    reclaimed = Number(outcome && outcome.requeued) || 0;
    deadLettered = outcome && Array.isArray(outcome.deadLettered) ? outcome.deadLettered : [];
  } catch (err) {
    console.error(
      '[scan-worker] reclaimStuck failed:',
      err && err.message ? err.message : err
    );
  }
  const notified = await notifyReclaimDeadLetters({ rows: deadLettered, sendCallback, queueStore, sql });

  const result = await claimAndRunNextJob({
    sql, queueStore, runScan, sendCallback, continuousStore, usageStore, recordModuleStats, recordEstateTelemetry, tier, maxDiffFiles, env, reclaimed, timers, githubApp,
  });
  // Reported only when something was dead-lettered, so an ordinary tick's
  // payload is unchanged.
  // `claimed` is the drain loop's signal (scripts/deploy/queue-drain.js): true
  // only when a job was taken and handled this tick, so the driver asks again
  // at once; idle, deferred and failed ticks all say false and it backs off.
  const claimed = result.ok !== false && !result.idle && !result.deferred;
  return deadLettered.length > 0
    ? { ...result, claimed, deadLettered: deadLettered.length, deadLetterCallbacks: notified }
    : { ...result, claimed };
}

/** Everything after the reclaim: claim one job, run it, record and report it. */
async function claimAndRunNextJob({
  sql, queueStore, runScan, sendCallback, continuousStore, usageStore, recordModuleStats, recordEstateTelemetry, tier, maxDiffFiles = MAX_DIFF_FILES, env, reclaimed, timers, githubApp,
}) {

  // The outcome form says WHY nothing was claimed: idle (nothing due) and
  // deferred (work is due but every capacity slot is taken, GT-3.13) are
  // different answers and must not both read "idle". A queue-store double
  // without it falls back to the legacy job-or-null claim.
  let job, deferred = null, concurrency, claimOutcome = null;
  try {
    if (typeof queueStore.claimNextJobOutcome === 'function') {
      claimOutcome = await queueStore.claimNextJobOutcome(sql, { env });
      ({ job, deferred, concurrency } = claimOutcome);
    } else {
      job = await queueStore.claimNextJob(sql, { env });
    }
  } catch (err) {
    return { ok: false, reclaimed, error: loggedFailure('scan-worker', err, 'claimNextJob failed') };
  }
  if (!job) {
    if (deferred) {
      return claimOutcome && claimOutcome.notChecked
        ? { ok: true, deferred, notChecked: true, pauseReason: claimOutcome.reason || 'not checked: paused', concurrency, reclaimed }
        : { ok: true, deferred, concurrency, reclaimed };
    }
    return { ok: true, idle: true, reclaimed };
  }

  const repository = job.repository;

  // `api`-host rows (KI #113 Phase 2) have their OWN execution path — a git
  // URL runs through the same runScan() a repo-host job uses, a bare
  // website URL is checked against the browser-runtime gate — never a
  // repository fetch/callback, so they are handled before the REPO_HOSTS
  // branch below rather than falling into it.
  const jobHost = job.host || DEFAULT_HOST;
  if (jobHost === 'api') {
    return runApiHostJob({ job, sql, queueStore, runScan, usageStore, tier, reclaimed, env, timers });
  }

  // Only rows from a REPOSITORY host can be fetched and called back. A row
  // from any other, non-repository, non-`api` producer has no repo to clone
  // and no host to post a verdict to; the pre-fix path would have built
  // https://gluecron.com/<hostname>/<path>, burned five ticks failing to
  // fetch it, then posted a dead-letter to Gluecron for a repository that
  // never existed there. Record the honest terminal state instead and let
  // /api/v1/scans/:id report it (Doctrine #1).
  if (!REPO_HOSTS.includes(jobHost)) {
    const errMsg = `[terminal] host '${jobHost}' rows are not executed by the queue worker: no repository source to fetch and no host callback to post to`;
    try {
      if (isStale(await queueStore.markFailed(job.id, errMsg, false, sql, { claim: claimOf(job) }))) {
        return staleTickResult(job, reclaimed);
      }
    } catch (err) {
      console.error(
        '[scan-worker] markFailed (non-repo host) failed:',
        err && err.message ? err.message : err
      );
    }
    return {
      ok: false,
      jobId: job.id,
      attempts: job.attempts,
      willRetry: false,
      terminal: true,
      reclaimed,
      host: jobHost,
      error: errMsg,
    };
  }

  // The URL carries the HOST. scan-executor only needs owner/repo from it,
  // but findActiveByRepo keys Continuous subscriptions on host/owner — so a
  // Gluecron job labelled github.com looked up the wrong host's subscription
  // and ran a paying org's pushes at the deterministic tier with their AI
  // allowance untouched. Until 2026-09-02 every job was labelled github.com.
  const hostDomain = hostDomainOf(job.host);
  const repoUrl = repository && repository.includes('/')
    ? repoUrlFor(hostDomain, repository)
    : repository;

  // Continuous ($49/mo) budget gate (Known Issue #34). Deterministic scans
  // are always unlimited — only the AI-inclusive 'full' tier is gated, and
  // only for repos with an active subscription and remaining budget. Any
  // lookup/check failure fails CLOSED to the deterministic tier — an error
  // here must never grant unmetered AI spend.
  let scanTier = tier;
  let continuousSubscription = null;
  let paidRun = false;
  // A failed subscription lookup leaves the row on the free tier, but the tier is UNKNOWN: such a row is
  // never diff-scoped (a paying org's scan must not be narrowed by an outage).
  let subscriptionUnknown = false;
  if (continuousStore) {
    try {
      continuousSubscription = await continuousStore.findActiveByRepo(sql, repoUrl);
    } catch (err) {
      subscriptionUnknown = true;
      console.error(
        '[scan-worker] continuous subscription lookup failed:',
        err && err.message ? err.message : err
      );
    }
    if (continuousSubscription) {
      try {
        const allowance = await continuousStore.checkAiAllowance(
          sql,
          continuousSubscription.stripe_subscription_id
        );
        scanTier = allowance.allowed ? 'full' : tier;
        paidRun = Boolean(allowance.allowed);
      } catch (err) {
        console.error(
          '[scan-worker] checkAiAllowance failed:',
          err && err.message ? err.message : err
        );
        scanTier = tier;
      }
    }
  }
  const rowMeta = parseJobMetadata(job) || {}; let diffBreakerNote = null;
  if (continuousSubscription && scanTier === 'full' && paidRun) {
    const diffOut = await applyDiffSizeBreaker({ job, rowMeta, maxDiffFiles, mergeGateReason: MERGE_GATE_REASON, queueStore, sql, claimOf, isStale, staleTickResult, reclaimed, deliverCallback: (scanResult) => deliverDeadLetterCallback({ job, scanResult, fallbackError: scanResult.detail, sendCallback, callWithRetry, recordDelivery, queueStore, sql, logLabel: 'diff-size hold callback', callbackArgs: { repository, sha: job.sha, ref: job.ref, pullRequestNumber: job.pull_request_number, host: job.host || DEFAULT_HOST, repoVisibility: jobRepoVisibility(job), ...eventIdArgOf(job), ...installationIdArgOf(job), scanResult } }) });
    if (diffOut && diffOut.downgradeToDeterministic) { scanTier = tier; paidRun = false; } else if (diffOut && diffOut.notCheckedNote) diffBreakerNote = diffOut.notCheckedNote; else if (diffOut) return diffOut;
  }

  // ADR-011: the No-Slop Gate entitlement comes from what this run is: a
  // Continuous subscriber's push is entitled (even when its AI allowance is
  // spent and the scan falls back to the deterministic tier); visibility never
  // revokes it (only the free public COMMENT hides findings); the tier decides.
  const licensedModules = licensedModulesForRun({ tier: scanTier, continuous: Boolean(continuousSubscription) });

  // Run the scan. runScan() is expected NEVER to throw; if it does we
  // treat it as a failed attempt.
  let scanResult;
  let jobCredentialNote = null;
  try {
    // Pass the pushed SHA so the scan describes the commit the status is
    // posted on, not whatever HEAD has moved to since the push.
    // The engine stops at the hosted budget (always, GT-3.12): this path's
    // surfaces (gate-verdict.js) say "partial, not a pass", as does every
    // other caller of the engine.
    // One read-options object for both runs of this job (the audience re-run
    // must read the repository exactly as the first run did).
    // ADR-020: only a free row for a pull request or a non-default branch head is diff-scoped (the
    // merge gate's body has no PR number: isDiffScopeRow). A Continuous subscriber's run (a paid tier:
    // what it delivers is Craig's decision), a push to a default-looking branch, a tag and an api or
    // checkout row never are.
    const decision = diffScopeRowDecision({ pullRequestNumber: job.pull_request_number, ref: job.ref, defaultBranch: rowMeta.defaultBranch });
    const diffScope = { eligible: decision.eligible && !subscriptionUnknown && !continuousSubscription && !paidRun && scanTier === 'deterministic', decidedBy: decision.decidedBy };
    // What lets the executor prove a merge-of-the-target head may be narrowed (diff-scope.js
    // baseForMergeHead): the base is the push's previous tip, and the default branch to prove the merged-in
    // parent against. Passed only when both are known; a row without them (older rows, PR bases,
    // merge-bases) is never narrowed.
    const baseSource = baseSourceName(rowMeta.baseSource);
    const targetBranch = defaultBranchName(rowMeta.defaultBranch);
    const rebase = baseSource === BASE_SOURCES.PUSH_BEFORE && targetBranch ? { baseSource, defaultBranch: targetBranch } : null;
    const { credential, note: credentialNote } = await resolveJobCredential({ job, repository, githubApp });
    jobCredentialNote = credentialNote || null;
    const readOptions = { ref: job.sha || undefined, branchRef: job.ref || undefined, baseRef: job.base_sha || undefined, licensedModules, diffScope, ...(rebase ? { rebase } : {}) };
    if (credential) readOptions.credential = credential; // both runs read through the installation
    scanResult = await withSlotHeartbeat({
      job, sql, queueStore, timers,
      run: () => withPaidRun(paidRun, () => scanForAudience(
        job,
        () => runScan(repoUrl, scanTier, readOptions),
        () => runScan(repoUrl, 'deterministic', readOptions),
      )),
    });
  } catch (err) {
    scanResult = {
      status: 'failed',
      modules: [],
      totalModules: 0,
      completedModules: 0,
      totalIssues: 0,
      totalFixed: 0,
      duration: 0,
      error: `scan crashed: ${err && err.message ? err.message : err}`,
    };
  }

  // Not checked, with the reason: a read that failed after no installation could be used names why.
  if (scanResult && scanResult.error && jobCredentialNote) scanResult.error = `${scanResult.error} (GitHub App: ${jobCredentialNote})`; if (scanResult && diffBreakerNote) scanResult.diffSizeBreaker = diffBreakerNote;

  const scanFailed =
    !scanResult || scanResult.status !== 'complete' || Boolean(scanResult.error);

  // Record any AI spend regardless of overall scan outcome — if the aiReview
  // module ran and cost money, that spend already happened at Anthropic and
  // must be metered even if some other module in the same run failed.
  if (continuousSubscription && continuousStore && scanResult && Array.isArray(scanResult.modules)) {
    const aiCostUsd = scanResult.modules.reduce((sum, m) => sum + (Number(m.costUsd) || 0), 0);
    if (aiCostUsd > 0) {
      try {
        await continuousStore.recordAiSpend(
          sql,
          continuousSubscription.stripe_subscription_id,
          aiCostUsd
        );
      } catch (err) {
        console.error(
          '[scan-worker] recordAiSpend failed:',
          err && err.message ? err.message : err
        );
      }
    }
  }

  // A deadline-partial read (transient: the git host timed out) is re-queued
  // ONCE, the host sees `pending` meanwhile, and the retry's own run posts the
  // real verdict. The bound is durable in the row's metadata (`readRetry`); a
  // second partial, or any non-deadline unreadable status, completes as before.
  if (!scanFailed) {
    const retry = await tryReadRetry({ job, scanResult, sql, queueStore, sendCallback, repository, reclaimed });
    if (retry) return retry;
  }

  let twins = [];
  if (!scanFailed) {
    try {
      // A stale run (row reclaimed and re-claimed while this scan ran) records
      // nothing and posts nothing: no usage row (the newer run's is the one
      // that counts) and no commit status / PR comment over the newer run's.
      // `coalesce`: still-queued twins (same host, repo, sha, ref, base, metadata) are finished in
      // this same statement with this exact result; each is answered below, never scanned.
      const marked = await queueStore.markDone(job.id, scanResult, sql, { claim: claimOf(job), coalesce: true, host: job.host || 'gluecron' });
      if (isStale(marked)) {
        return staleTickResult(job, reclaimed);
      }
      twins = marked && Array.isArray(marked.twins) ? marked.twins : [];
      // One history row per finished scan (GT-F.107), only once this claim's
      // markDone landed: a throw above leaves the row to be reclaimed and
      // re-run, which must not leave two rows. Never throws.
      // Visibility is what the signed webhook stated, off the queue row (jobRepoVisibility); a row without it is private.
      await recordCompletedScan({ sql, repoUrl, tier: scanTier, scanResult, visibility: jobRepoVisibility(job), visibilityObservedAt: jobVisibilityObservedAt(job), log: console });
    } catch (err) {
      console.error(
        '[scan-worker] markDone failed:',
        err && err.message ? err.message : err
      );
      // A DATA error (SQLSTATE class 22) fails the same way on every attempt: end the row now,
      // not-checked with an authored reason, instead of re-running it MAX_ATTEMPTS times.
      // A connection error is not one: the row stays running and is reclaimed, as before.
      if (isDataError(err)) {
        try {
          if (isStale(await queueStore.markNotChecked(job.id, 'result-not-storable: the scan finished but its result could not be stored', sql, { claim: claimOf(job) }))) {
            return staleTickResult(job, reclaimed);
          }
        } catch (err2) { // error-ok — the row is reclaimed if even this write fails; logged, never silent
          console.error('[scan-worker] markNotChecked (unstorable result) failed:', err2 && err2.message ? err2.message : err2);
        }
      }
    }

    await recordJobOutcome({ sql, job, ok: true }); // a working repository clears any dead-repo suppression
    // Usage ledger (the customer's own meter): key = Continuous e-mail, else Stripe customer, else repo org. Best-effort.
    if (usageStore && typeof usageStore.recordUsage === 'function') {
      try {
        const ai = usageStore.aiTotalsFromModules(scanResult.modules);
        const org = repository && repository.includes('/')
          ? `${hostDomain}/${repository.split('/')[0]}`
          : null;
        await usageStore.recordUsage(sql, {
          accountKey: usageStore.resolveAccountKey({
            email: continuousSubscription && continuousSubscription.customer_email,
            stripeCustomerId: continuousSubscription && continuousSubscription.stripe_customer_id,
            org,
          }),
          surface: 'push',
          repo: repository,
          suite: scanTier,
          tier: continuousSubscription ? 'continuous' : null,
          scanId: job.event_id || null,
          modulesRun: Array.isArray(scanResult.modules) ? scanResult.modules.length : 0,
          findingsTotal: scanResult.totalIssues,
          findingsBlocking: usageStore.countBlockingFindings(scanResult),
          aiCalls: ai.aiCalls,
          tokensIn: ai.tokensIn,
          tokensOut: ai.tokensOut,
          usdEstimated: ai.usd,
          keyOwner: 'gatetest',
        });
      } catch (err) { // error-ok — the ledger must never fail the tick; one warning, scan already done
        console.warn(
          '[scan-worker] usage ledger write failed (continuing):',
          err && err.message ? err.message : err
        );
      }
    }

    // First-party flywheel feed (ADR-012): a scan of an estate-registry repo
    // records its per-rule counts; the injected feed returns `not_estate` for
    // every other repository and writes nothing. Never fails the tick.
    if (typeof recordEstateTelemetry === 'function') {
      try {
        const fed = await recordEstateTelemetry({ repository, host: job.host || 'gluecron', scanResult, suite: scanTier });
        if (fed && fed.state === 'not_checked') console.warn('[scan-worker] estate flywheel feed not checked:', fed.reason);
      } catch (err) { // error-ok — observability only; the scan is already stored
        console.warn('[scan-worker] estate flywheel feed threw (continuing):', err && err.message ? err.message : err);
      }
    }

    // Per-module latency and finding counts (Mission Control S0). Never fails
    // the tick: a lost write is reported as persistence: not_checked.
    let persistence;
    if (typeof recordModuleStats === 'function') {
      try {
        persistence = await recordModuleStats(job.event_id || String(job.id), scanResult.modules);
      } catch (err) { // error-ok — reported in the tick response below
        console.warn('[scan-worker] module stats write failed (continuing):', err && err.message ? err.message : err);
        persistence = { state: 'not_checked', reason: 'module stats write threw' };
      }
    }

    // Fire callback with the real result, retried through transient
    // failures — a lost callback makes a perfect scan look like it never
    // ran. Still never throws to the tick.
    let callback;
    const callbackStart = Date.now();
    const target = chooseCallbackRow(job, twins) || job;
    try {
      if (sendCallback) {
        callback = await callWithRetry(() => sendCallback({
          repository: target.repository || repository,
          sha: target.sha || job.sha,
          ref: target.ref,
          pullRequestNumber: target.pull_request_number,
          host: job.host || 'gluecron',
          repoVisibility: jobRepoVisibility(target),
          ...eventIdArgOf(target),
          ...installationIdArgOf(target),
          scanResult,
        }));
      }
    } catch (err) {
      console.error(
        '[scan-worker] sendCallback failed after retries:',
        err && err.message ? err.message : err
      );
      callback = { delivery: 'undelivered', status: 0 };
    }
    const delivery = await recordDelivery({ queueStore, sql, job: target, callback, ms: Date.now() - callbackStart, hasSender: Boolean(sendCallback) });

    const done = { ok: true, ran: job.id, reclaimed };
    if (twins.length > 0) {
      const silent = [job, ...twins].filter((r) => r !== target);
      await recordSilentRows({ rows: silent, target, queueStore, sql });
      done.coalesced = { rows: twins.length, callbackFor: target === job ? 'scanned' : 'twin', silent: silent.length };
    }
    if (persistence) done.persistence = persistence;
    if (delivery) done.callback = delivery;
    return done;
  }

  // Memory-budget deferral (KI 245): the engine could not start for lack of free memory.
  // Hand the row back without spending an attempt so a loaded box never exhausts MAX_ATTEMPTS.
  const memDeferred = await handleMemoryDeferral({ job, scanResult, sql, queueStore, reclaimed, withStopDetail, claimOf, isStale, staleTickResult, logTag: 'repo' });
  if (memDeferred) return memDeferred;
  // Scan failed. Decide whether to retry or dead-letter.
  // job.attempts already reflects THIS attempt (claimNextJob incremented it).
  // Terminal errors (404 repo, dead credentials, empty repository) fail
  // identically on every attempt — dead-letter immediately instead of
  // burning MAX_ATTEMPTS ticks (advancement #11: terminal classification).
  const rawErrMsg =
    (scanResult && scanResult.error) ||
    `scan returned status=${scanResult && scanResult.status}`;
  const terminal = isTerminalScanResult(scanResult, rawErrMsg);
  const willRetry = !terminal && job.attempts < MAX_ATTEMPTS;
  // The last attempt must not promise a retry (the customer's callback carries scanResult.error too).
  if (!willRetry && scanResult && scanResult.error) scanResult = { ...scanResult, error: finalAttemptText(scanResult.error) };
  const errMsg = withStopDetail(terminal ? `[terminal] ${rawErrMsg}` : finalAttemptText(rawErrMsg, willRetry), scanResult);
  try {
    // Stale: the newer run owns this row. Do not requeue it, and do not send the dead-letter notice for a run that is not current.
    if (isStale(await queueStore.markFailed(job.id, errMsg, willRetry, sql, { claim: claimOf(job) }))) {
      return staleTickResult(job, reclaimed);
    }
    await recordJobOutcome({ sql, job, ok: false, scanResult, message: rawErrMsg, final: !willRetry }); // only a claim that still owns the row counts; final not-found / no-access failure
  } catch (err) {
    console.error(
      '[scan-worker] markFailed failed:',
      err && err.message ? err.message : err
    );
  }

  // Final attempt: notify host with error verdict and persist delivery state + sanitized error result if undelivered (KI 126c).
  if (!willRetry) {
    await deliverDeadLetterCallback({
      job, scanResult, fallbackError: errMsg, sendCallback, callWithRetry, recordDelivery, queueStore, sql,
      logLabel: 'dead-letter callback',
      callbackArgs: {
        repository, sha: job.sha, ref: job.ref, pullRequestNumber: job.pull_request_number,
        host: job.host || DEFAULT_HOST, repoVisibility: jobRepoVisibility(job),
        ...eventIdArgOf(job), ...installationIdArgOf(job), scanResult,
      },
    });
  }

  return { ok: false, jobId: job.id, attempts: job.attempts, willRetry, terminal, reclaimed, error: String(errMsg).slice(0, 500) };
}

module.exports = {
  isAuthorisedTick,
  runWorkerTick,
  callWithRetry,
  MAX_DIFF_FILES,
  isGitRepoUrl,
  jobRepoVisibility,
  jobVisibilityObservedAt,
  resolveJobCredential,
};

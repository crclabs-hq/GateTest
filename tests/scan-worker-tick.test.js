// ============================================================================
// SCAN-WORKER-TICK TEST — Coverage for website/app/lib/scan-worker.js
// ============================================================================
// Verifies the pure helpers behind /api/scan/worker/tick. The route is a thin
// wrapper that injects real getDb() + runScan() + sendGluecronCallback() into
// runWorkerTick; this test exercises the orchestration with doubles.
//
// Covered paths:
//   - isAuthorisedTick: admin short-circuit, cron-secret match, mismatch,
//     missing-secret-lenient mode
//   - runWorkerTick: idle case (no job), success + callback, scan failure
//     + retry, dead-letter + error callback, reclaimStuck fires first
// ============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert');
const path = require('path');

const {
  isAuthorisedTick,
  runWorkerTick,
  MAX_DIFF_FILES,
} = require(path.resolve(
  __dirname,
  '..',
  'website',
  'app',
  'lib',
  'scan-worker.js'
));

const { MAX_ATTEMPTS } = require(path.resolve(
  __dirname,
  '..',
  'website',
  'app',
  'lib',
  'scan-queue-store.js'
));

// ---------------------------------------------------------------------------
// Doubles
// ---------------------------------------------------------------------------

function makeQueueStore({
  reclaimCount = 0,
  reclaimDead = [],
  reclaimThrows = null,
  nextJob = null,
  claimThrows = null,
  staleDone = false,
  staleFailed = false,
  staleNotChecked = false,
} = {}) {
  const calls = {
    reclaimStuck: 0,
    claimNextJob: 0,
    markDone: [],
    markFailed: [],
    markNotChecked: [],
  };
  return {
    calls,
    reclaimStuck: async () => {
      calls.reclaimStuck++;
      if (reclaimThrows) throw reclaimThrows;
      return { requeued: reclaimCount, deadLettered: reclaimDead };
    },
    claimNextJob: async () => {
      calls.claimNextJob++;
      if (claimThrows) throw claimThrows;
      return nextJob;
    },
    markDone: async (id, result, _sql, opts) => {
      calls.markDone.push({ id, result, claim: opts && opts.claim });
      return staleDone ? { updated: false, stale: true } : { updated: true, stale: false };
    },
    markFailed: async (id, err, willRetry, _sql, opts) => {
      calls.markFailed.push({ id, err: String(err), willRetry, claim: opts && opts.claim });
      return staleFailed ? { updated: false, stale: true } : { updated: true, stale: false };
    },
    markNotChecked: async (id, reason, _sql, opts) => {
      calls.markNotChecked.push({ id, reason, claim: opts && opts.claim });
      return staleNotChecked ? { updated: false, stale: true } : { updated: true, stale: false };
    },
  };
}

/**
 * Double for usage-ledger.js — just enough of the real module's surface
 * (recordUsage, resolveAccountKey, aiTotalsFromModules, countBlockingFindings)
 * for runApiHostJob's ledger write to run against.
 */
function makeUsageStore({ recordThrows = null } = {}) {
  const calls = { recordUsage: [] };
  return {
    calls,
    resolveAccountKey: (ids = {}) => `apikey:${ids.apiKeyId || ids.fallback || 'unknown'}`,
    aiTotalsFromModules: (modules) => {
      let usd = 0;
      for (const m of Array.isArray(modules) ? modules : []) usd += Number(m && m.costUsd) || 0;
      return { aiCalls: 0, tokensIn: 0, tokensOut: 0, usd };
    },
    countBlockingFindings: () => 0,
    recordUsage: async (_sql, event) => {
      calls.recordUsage.push(event);
      if (recordThrows) throw recordThrows;
      return { id: 1 };
    },
  };
}

function makeScanResult(overrides = {}) {
  return {
    status: 'complete',
    modules: [{ name: 'lint', status: 'passed', checks: 10, issues: 0, duration: 100 }],
    totalModules: 1,
    completedModules: 1,
    totalIssues: 0,
    totalFixed: 0,
    duration: 1234,
    ...overrides,
  };
}

function makeJob(overrides = {}) {
  return {
    id: 42,
    event_id: 'evt-1',
    repository: 'alice/webapp',
    sha: 'a'.repeat(40),
    ref: 'refs/heads/main',
    pull_request_number: null,
    attempts: 1,
    ...overrides,
  };
}

const SQL = () => []; // never actually invoked — queueStore is doubled

function makeContinuousStore({
  subscription = null,
  findThrows = null,
  allowance = { allowed: true },
  allowanceThrows = null,
} = {}) {
  const calls = { findActiveByRepo: [], checkAiAllowance: [], recordAiSpend: [] };
  return {
    calls,
    findActiveByRepo: async (_sql, repoUrl) => {
      calls.findActiveByRepo.push(repoUrl);
      if (findThrows) throw findThrows;
      return subscription;
    },
    checkAiAllowance: async (_sql, subscriptionId) => {
      calls.checkAiAllowance.push(subscriptionId);
      if (allowanceThrows) throw allowanceThrows;
      return allowance;
    },
    recordAiSpend: async (_sql, subscriptionId, usd) => {
      calls.recordAiSpend.push({ subscriptionId, usd });
    },
  };
}

// ---------------------------------------------------------------------------
// isAuthorisedTick
// ---------------------------------------------------------------------------

describe('isAuthorisedTick', () => {
  it('returns true when isAdmin is true', () => {
    assert.strictEqual(
      isAuthorisedTick({ cronHeader: null, isAdmin: true, env: { CRON_SECRET: 'x' } }),
      true
    );
  });

  it('returns true when cron header matches CRON_SECRET', () => {
    assert.strictEqual(
      isAuthorisedTick({
        cronHeader: 'my-cron-secret',
        isAdmin: false,
        env: { CRON_SECRET: 'my-cron-secret' },
      }),
      true
    );
  });

  it('returns false when cron header does not match', () => {
    assert.strictEqual(
      isAuthorisedTick({
        cronHeader: 'wrong',
        isAdmin: false,
        env: { CRON_SECRET: 'right' },
      }),
      false
    );
  });

  it('returns false when CRON_SECRET is unset — fails closed like every other secret check (was fail-open, a real production gap)', () => {
    assert.strictEqual(
      isAuthorisedTick({ cronHeader: null, isAdmin: false, env: {} }),
      false
    );
  });

  it('returns false when CRON_SECRET is unset even with a cron header present', () => {
    assert.strictEqual(
      isAuthorisedTick({ cronHeader: 'anything', isAdmin: false, env: {} }),
      false
    );
  });
});

// ---------------------------------------------------------------------------
// runWorkerTick
// ---------------------------------------------------------------------------

describe('runWorkerTick — idle', () => {
  it('returns { ok: true, idle: true } when claimNextJob returns null', async () => {
    const qs = makeQueueStore({ nextJob: null });
    const runScan = async () => {
      throw new Error('runScan must not be called when idle');
    };
    const sendCallback = async () => {
      throw new Error('callback must not be called when idle');
    };

    const result = await runWorkerTick({
      sql: SQL,
      queueStore: qs,
      runScan,
      sendCallback,
    });
    assert.deepStrictEqual(result, { ok: true, idle: true, reclaimed: 0, claimed: false });
    assert.strictEqual(qs.calls.reclaimStuck, 1, 'always reclaims first');
    assert.strictEqual(qs.calls.claimNextJob, 1);
  });

  it('still returns when reclaimStuck throws (fail-open)', async () => {
    const qs = makeQueueStore({
      nextJob: null,
      reclaimThrows: new Error('boom'),
    });
    const result = await runWorkerTick({
      sql: SQL,
      queueStore: qs,
      runScan: async () => ({}),
      sendCallback: async () => ({}),
    });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.idle, true);
  });
});

describe('runWorkerTick — the claimed flag (queue drain, GT-F.120)', () => {
  it('a tick that ran a job says claimed: true so the drain loop asks again at once', async () => {
    const qs = makeQueueStore({ nextJob: makeJob({ host: 'github', triggered_by: 'webhook:c1' }) });
    const result = await runWorkerTick({
      sql: SQL, queueStore: qs, runScan: async () => makeScanResult(), sendCallback: async () => {},
    });
    assert.strictEqual(result.ran, 42);
    assert.strictEqual(result.claimed, true);
  });

  it('control: an idle tick says claimed: false (the drain loop sleeps)', async () => {
    const qs = makeQueueStore({ nextJob: null });
    const result = await runWorkerTick({
      sql: SQL, queueStore: qs, runScan: async () => ({}), sendCallback: async () => {},
    });
    assert.strictEqual(result.claimed, false);
  });

  it('control: a deferred tick (every slot taken) says claimed: false', async () => {
    const qs = makeQueueStore({ nextJob: null });
    qs.claimNextJobOutcome = async () => ({ job: null, deferred: 'slots_full', concurrency: { cap: 1 } });
    const result = await runWorkerTick({
      sql: SQL, queueStore: qs, runScan: async () => ({}), sendCallback: async () => {},
    });
    assert.strictEqual(result.deferred, 'slots_full');
    assert.strictEqual(result.claimed, false);
  });
});

// ── KI #113 Phase 2: `api`-host rows are now EXECUTED, not just recorded ────
// Phase 1 (2026-09-16) marked every host='api' row terminal without running
// it — a customer who submitted a scan through the public API got "queued"
// then a silent, empty terminal state. Phase 2 tells the two shapes apart by
// metadata.url: a git URL (github.com/gitlab.com) runs the SAME execution
// path as a repo-host job; a bare website URL is checked against the
// browser-runtime gate (web-runtime-gate.js, KI #111) and, when that isn't
// configured, marked not-checked — never 'done' with zero findings. Neither
// shape ever sends a callback (there is no Gluecron/GitHub consumer for an
// api row); repo-host rows are unchanged (the 'github' control below).

describe('runWorkerTick — api-host rows with a git URL (KI #113 Phase 2)', () => {
  it('a github.com URL is scanned via runScan, marked done, and usage is recorded once', async () => {
    const qs = makeQueueStore({
      nextJob: makeJob({
        host: 'api',
        triggered_by: 'api_key:k1',
        metadata: { url: 'https://github.com/alice/webapp' },
      }),
    });
    const us = makeUsageStore();
    let scanArgs = null;
    let callbackCalls = 0;
    const result = await runWorkerTick({
      sql: SQL,
      queueStore: qs,
      runScan: async (repoUrl, tier, opts) => { scanArgs = { repoUrl, tier, opts }; return makeScanResult({ totalIssues: 3 }); },
      sendCallback: async () => { callbackCalls++; },
      usageStore: us,
    });

    assert.strictEqual(scanArgs.repoUrl, 'https://github.com/alice/webapp', 'the same URL the caller submitted, not a reconstructed one');
    // The budget is not a flag any more (GT-3.12): the engine always stops at the hosted budget, and GET /api/v1/scans/:id returns the cut as partial / checked.
    assert.strictEqual(Boolean(scanArgs.opts && 'enforceBudget' in scanArgs.opts), false, 'no per-caller budget flag to forget');
    assert.strictEqual(callbackCalls, 0, 'api rows have no callback consumer');
    assert.strictEqual(qs.calls.markDone.length, 1);
    assert.strictEqual(qs.calls.markDone[0].id, 42);
    assert.strictEqual(qs.calls.markFailed.length, 0);
    assert.strictEqual(qs.calls.markNotChecked.length, 0);
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.ran, 42);

    assert.strictEqual(us.calls.recordUsage.length, 1, 'usage recorded exactly once');
    const event = us.calls.recordUsage[0];
    assert.strictEqual(event.surface, 'api');
    assert.strictEqual(event.accountKey, 'apikey:k1', 'identity comes from the api_key: prefix on triggered_by');
    assert.strictEqual(event.findingsTotal, 3);
  });

  it('a gitlab.com URL is also recognised as a git URL and scanned', async () => {
    const qs = makeQueueStore({
      nextJob: makeJob({
        host: 'api',
        triggered_by: 'api_key:k2',
        metadata: { url: 'https://gitlab.com/bob/service' },
      }),
    });
    let scanCalls = 0;
    const result = await runWorkerTick({
      sql: SQL,
      queueStore: qs,
      runScan: async () => { scanCalls++; return makeScanResult(); },
      sendCallback: async () => {},
    });
    assert.strictEqual(scanCalls, 1);
    assert.strictEqual(result.ok, true);
    assert.strictEqual(qs.calls.markDone.length, 1);
  });

  // Board item ("GitLab URLs are recognised but not fetched", left open by
  // PR #599): a gitlab.com project scan-executor.ts's runGitlabScan could
  // not honestly check (private / missing / self-hosted-that-slipped-
  // through) comes back with `notChecked` set rather than a plain failure.
  // This must land as `not_checked` — never retried/dead-lettered, since a
  // 401/403/404 from gitlab.com will answer identically on every attempt.
  it('a gitlab.com URL that comes back notChecked is marked not_checked, never retried', async () => {
    const qs = makeQueueStore({
      nextJob: makeJob({
        id: 77,
        host: 'api',
        triggered_by: 'api_key:k4',
        metadata: { url: 'https://gitlab.com/group/subgroup/project' },
      }),
    });
    let callbackCalls = 0;
    const result = await runWorkerTick({
      sql: SQL,
      queueStore: qs,
      runScan: async () => makeScanResult({
        status: 'failed',
        modules: [],
        totalModules: 0,
        completedModules: 0,
        notChecked: true,
        notCheckedReason: 'gitlab:not-accessible',
        error: 'Cannot access gitlab.com/group/subgroup/project (public archive not found (404))',
      }),
      sendCallback: async () => { callbackCalls++; },
    });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.notChecked, true);
    assert.strictEqual(result.reason, 'gitlab:not-accessible');
    assert.strictEqual(qs.calls.markNotChecked.length, 1);
    assert.strictEqual(qs.calls.markNotChecked[0].id, 77);
    assert.strictEqual(qs.calls.markNotChecked[0].reason, 'gitlab:not-accessible');
    assert.strictEqual(qs.calls.markFailed.length, 0, 'never retried/dead-lettered — this is the honest not_checked state');
    assert.strictEqual(qs.calls.markDone.length, 0, 'never done with zero findings either');
    assert.strictEqual(callbackCalls, 0, 'api rows have no callback consumer');
  });

  it('a failed scan retries/dead-letters exactly like a repo-host job, still with no callback', async () => {
    const qs = makeQueueStore({
      nextJob: makeJob({
        id: 55,
        attempts: 1,
        host: 'api',
        triggered_by: 'api_key:k3',
        metadata: { url: 'https://github.com/alice/private-repo' },
      }),
    });
    let callbackCalls = 0;
    const result = await runWorkerTick({
      sql: SQL,
      queueStore: qs,
      runScan: async () => makeScanResult({ status: 'failed', error: 'GitHub API 404: Not Found' }),
      sendCallback: async () => { callbackCalls++; },
    });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.terminal, true);
    assert.strictEqual(qs.calls.markFailed.length, 1);
    assert.strictEqual(qs.calls.markFailed[0].willRetry, false);
    assert.strictEqual(callbackCalls, 0, 'api rows never get a dead-letter callback either');
  });

  it('does not crash the tick when the usage ledger write throws', async () => {
    const qs = makeQueueStore({
      nextJob: makeJob({ host: 'api', triggered_by: 'api_key:k4', metadata: { url: 'https://github.com/alice/webapp' } }),
    });
    const us = makeUsageStore({ recordThrows: new Error('ledger down') });
    const result = await runWorkerTick({
      sql: SQL,
      queueStore: qs,
      runScan: async () => makeScanResult(),
      sendCallback: async () => {},
      usageStore: us,
    });
    assert.strictEqual(result.ok, true, 'a ledger failure must not fail a tick whose scan already ran');
    assert.strictEqual(qs.calls.markDone.length, 1);
  });
});

describe('runWorkerTick — api-host rows with a bare website URL (KI #113 Phase 2)', () => {
  it("without the browser runtime configured: not-checked, no scan, no callback, no usage", async () => {
    const qs = makeQueueStore({ nextJob: makeJob({ host: 'api', triggered_by: 'api_key:k5', metadata: { url: 'https://example.com' } }) });
    const us = makeUsageStore();
    let scanCalls = 0;
    let callbackCalls = 0;
    const result = await runWorkerTick({
      sql: SQL,
      queueStore: qs,
      runScan: async () => { scanCalls++; return makeScanResult(); },
      sendCallback: async () => { callbackCalls++; },
      usageStore: us,
      env: {}, // no TALLRIG_*/VAPRON_*/GATETEST_PUBLIC_BASE_URL — every prerequisite missing
    });

    assert.strictEqual(scanCalls, 0, 'no repo, no browser runtime — nothing to run');
    assert.strictEqual(callbackCalls, 0);
    assert.strictEqual(us.calls.recordUsage.length, 0, 'never meter a scan that did not run');
    assert.strictEqual(qs.calls.markDone.length, 0, 'never "done" with zero findings');
    assert.strictEqual(qs.calls.markFailed.length, 0);
    assert.strictEqual(qs.calls.markNotChecked.length, 1);
    assert.strictEqual(qs.calls.markNotChecked[0].id, 42);
    assert.strictEqual(qs.calls.markNotChecked[0].reason, 'web-runtime:not-configured');
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.notChecked, true);
    assert.strictEqual(result.reason, 'web-runtime:not-configured');
  });

  it('a row with no metadata.url at all is terminal, not not-checked (nothing to poll for)', async () => {
    const qs = makeQueueStore({ nextJob: makeJob({ host: 'api', triggered_by: 'api_key:k6', metadata: {} }) });
    const result = await runWorkerTick({
      sql: SQL,
      queueStore: qs,
      runScan: async () => makeScanResult(),
      sendCallback: async () => {},
    });
    assert.strictEqual(qs.calls.markFailed.length, 1);
    assert.strictEqual(qs.calls.markNotChecked.length, 0);
    assert.strictEqual(result.terminal, true);
  });
});

describe('runWorkerTick — repo-host rows are unchanged by KI #113 Phase 2 (the control)', () => {
  it("host='github' with the identical shape IS scanned exactly as before", async () => {
    const qs = makeQueueStore({ nextJob: makeJob({ host: 'github', triggered_by: 'webhook:d1' }) });
    let scanCalls = 0;
    const result = await runWorkerTick({
      sql: SQL,
      queueStore: qs,
      runScan: async () => { scanCalls++; return makeScanResult(); },
      sendCallback: async () => ({ sent: true }),
    });
    assert.strictEqual(scanCalls, 1);
    assert.strictEqual(result.ok, true);
    assert.strictEqual(qs.calls.markFailed.length, 0);
    assert.strictEqual(qs.calls.markDone.length, 1);
  });
});

describe('runWorkerTick — job success', () => {
  it('calls markDone and fires the callback on successful scan', async () => {
    const qs = makeQueueStore({ nextJob: makeJob() });
    let scanArgs = null;
    const runScan = async (repoUrl, tier) => {
      scanArgs = { repoUrl, tier };
      return makeScanResult({ totalIssues: 0 });
    };
    const callbackCalls = [];
    const sendCallback = async (args) => {
      callbackCalls.push(args);
      return { sent: true };
    };

    const result = await runWorkerTick({
      sql: SQL,
      queueStore: qs,
      runScan,
      sendCallback,
    });

    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.ran, 42);
    assert.strictEqual(qs.calls.markDone.length, 1);
    assert.strictEqual(qs.calls.markDone[0].id, 42);
    assert.strictEqual(qs.calls.markFailed.length, 0);

    // Callback plumbing
    assert.strictEqual(callbackCalls.length, 1);
    assert.strictEqual(callbackCalls[0].repository, 'alice/webapp');
    assert.strictEqual(callbackCalls[0].sha, 'a'.repeat(40));
    assert.strictEqual(callbackCalls[0].ref, 'refs/heads/main');
    assert.ok(callbackCalls[0].scanResult);

    // Repo URL reconstruction carries the HOST. A job without a host column
    // is a Gluecron job (the queue's default) — until 2026-09-02 it was
    // labelled github.com, which is where findActiveByRepo then looked for
    // the org's Continuous subscription.
    assert.strictEqual(scanArgs.repoUrl, 'https://gluecron.com/alice/webapp');
  });

  it('labels a GitHub-host job with github.com so the subscription lookup hits the right host', async () => {
    const qs = makeQueueStore({ nextJob: makeJob({ host: 'github' }) });
    let scanArgs = null;
    const runScan = async (repoUrl, tier, opts) => { scanArgs = { repoUrl, tier, opts }; return { status: 'complete', totalIssues: 0, modules: [] }; };
    await runWorkerTick({ sql: SQL, queueStore: qs, runScan, sendCallback: async () => ({ sent: true }) });
    assert.strictEqual(scanArgs.repoUrl, 'https://github.com/alice/webapp');
  });

  it('does not crash when sendCallback fails', async () => {
    const qs = makeQueueStore({ nextJob: makeJob() });
    const runScan = async () => makeScanResult();
    const sendCallback = async () => {
      throw new Error('gluecron down');
    };

    const result = await runWorkerTick({
      sql: SQL,
      queueStore: qs,
      runScan,
      sendCallback,
    });

    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.ran, 42);
  });
});

describe('runWorkerTick — job failure with retry', () => {
  it('calls markFailed(willRetry=true) and does NOT send callback when attempts < MAX', async () => {
    const qs = makeQueueStore({
      nextJob: makeJob({ id: 7, attempts: 2 }), // 2 < MAX_ATTEMPTS(5)
    });
    const runScan = async () =>
      // Fixture text changed 2026-08-25: '404' is now (correctly) a
      // TERMINAL error that dead-letters immediately; this test's intent is
      // the attempts-below-MAX retry path, so it needs a retryable error.
      makeScanResult({ status: 'failed', error: 'upstream returned 503' });
    const callbackCalls = [];
    const sendCallback = async (args) => {
      callbackCalls.push(args);
    };

    const result = await runWorkerTick({
      sql: SQL,
      queueStore: qs,
      runScan,
      sendCallback,
    });

    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.jobId, 7);
    assert.strictEqual(result.willRetry, true);
    assert.strictEqual(qs.calls.markFailed.length, 1);
    assert.strictEqual(qs.calls.markFailed[0].willRetry, true);
    assert.match(qs.calls.markFailed[0].err, /upstream returned 503/);
    assert.strictEqual(callbackCalls.length, 0, 'no callback on retryable failure');
  });

  it('catches a throwing runScan and treats it as a failed attempt', async () => {
    const qs = makeQueueStore({ nextJob: makeJob({ attempts: 1 }) });
    const runScan = async () => {
      throw new Error('runScan blew up');
    };
    const result = await runWorkerTick({
      sql: SQL,
      queueStore: qs,
      runScan,
      sendCallback: async () => {},
    });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(qs.calls.markFailed.length, 1);
    assert.match(qs.calls.markFailed[0].err, /runScan blew up/);
  });
});

describe('runWorkerTick — dead-letter', () => {
  it('calls markFailed(willRetry=false) and fires error callback on final attempt', async () => {
    const qs = makeQueueStore({
      nextJob: makeJob({ id: 99, attempts: MAX_ATTEMPTS }),
    });
    const runScan = async () =>
      makeScanResult({ status: 'failed', error: 'permanent failure' });
    const callbackCalls = [];
    const sendCallback = async (args) => {
      callbackCalls.push(args);
    };

    const result = await runWorkerTick({
      sql: SQL,
      queueStore: qs,
      runScan,
      sendCallback,
    });

    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.jobId, 99);
    assert.strictEqual(result.willRetry, false);
    assert.strictEqual(qs.calls.markFailed.length, 1);
    assert.strictEqual(qs.calls.markFailed[0].willRetry, false);
    assert.strictEqual(callbackCalls.length, 1, 'dead-letter must notify Gluecron');
    assert.match(callbackCalls[0].scanResult.error, /permanent failure/);
  });
});

// GT-3.13: at most GATETEST_SCAN_CONCURRENCY scans run at once. A tick that
// finds work due but every slot taken must say so — "idle" would read as
// "nothing to do" while a backlog grows (Doctrine #1: the third answer).
describe('runWorkerTick — concurrency cap (GT-3.13)', () => {
  function withOutcome(qs, outcome) {
    qs.calls.claimNextJobOutcome = 0;
    qs.claimNextJobOutcome = async () => {
      qs.calls.claimNextJobOutcome++;
      return outcome;
    };
    return qs;
  }
  const noScan = async () => { throw new Error('no scan may run'); };
  const noCallback = async () => { throw new Error('no callback may be sent'); };

  it('DEFERRED — due work but no free slot: { ok, deferred: "concurrency-cap", concurrency, reclaimed }, not idle', async () => {
    const qs = withOutcome(makeQueueStore({ reclaimCount: 1 }), { job: null, deferred: 'concurrency-cap', concurrency: 2 });
    const result = await runWorkerTick({ sql: SQL, queueStore: qs, runScan: noScan, sendCallback: noCallback });
    assert.deepStrictEqual(result, { ok: true, deferred: 'concurrency-cap', concurrency: 2, reclaimed: 1, claimed: false });
    assert.strictEqual(result.idle, undefined, 'a deferral is never reported as idle');
    assert.strictEqual(qs.calls.claimNextJobOutcome, 1);
    assert.strictEqual(qs.calls.claimNextJob, 0, 'the outcome form is used when the store has it');
    assert.strictEqual(qs.calls.markDone.length + qs.calls.markFailed.length + qs.calls.markNotChecked.length, 0);
  });

  it('CONTROL — nothing due is still idle (and carries no deferral)', async () => {
    const qs = withOutcome(makeQueueStore(), { job: null, deferred: null, concurrency: 2 });
    const result = await runWorkerTick({ sql: SQL, queueStore: qs, runScan: noScan, sendCallback: noCallback });
    assert.deepStrictEqual(result, { ok: true, idle: true, reclaimed: 0, claimed: false });
  });

  it('CONTROL — a claimed job still runs normally through the outcome form', async () => {
    const job = makeJob();
    const qs = withOutcome(makeQueueStore(), { job, deferred: null, concurrency: 2 });
    const sent = [];
    const result = await runWorkerTick({
      sql: SQL,
      queueStore: qs,
      runScan: async () => makeScanResult(),
      sendCallback: async (a) => { sent.push(a); },
    });
    assert.strictEqual(result.ran, job.id);
    assert.strictEqual(qs.calls.markDone.length, 1);
    assert.deepStrictEqual(qs.calls.markDone[0].claim, { attempts: job.attempts }, 'the claim token still travels');
    assert.strictEqual(sent.length, 1);
  });

  it('a deferral still reports the rows this tick dead-lettered (the extension, not a replacement)', async () => {
    const dead = [{ id: 7, repository: 'o/r', sha: 'a'.repeat(40), host: 'github', attempts: 5, last_error: 'lost' }];
    const qs = withOutcome(makeQueueStore({ reclaimDead: dead }), { job: null, deferred: 'concurrency-cap', concurrency: 1 });
    const sent = [];
    const result = await runWorkerTick({ sql: SQL, queueStore: qs, runScan: noScan, sendCallback: async (a) => { sent.push(a); } });
    assert.strictEqual(result.deferred, 'concurrency-cap');
    assert.strictEqual(result.deadLettered, 1);
    assert.strictEqual(sent.length, 1);
  });

  it('a claim error is still { ok: false } — never turned into a deferral or idle', async () => {
    const qs = makeQueueStore();
    qs.claimNextJobOutcome = async () => { throw new Error('relation "scan_slots" does not exist'); };
    const result = await runWorkerTick({ sql: SQL, queueStore: qs, runScan: noScan, sendCallback: noCallback });
    assert.strictEqual(result.ok, false);
    assert.equal(result.error, 'claimNextJob failed');
    assert.doesNotMatch(result.error, /scan_slots/);
  });

  it('a queue-store double without claimNextJobOutcome falls back to claimNextJob (job or null)', async () => {
    const qs = makeQueueStore({ nextJob: null });
    assert.strictEqual(qs.claimNextJobOutcome, undefined);
    const result = await runWorkerTick({ sql: SQL, queueStore: qs, runScan: noScan, sendCallback: noCallback });
    assert.deepStrictEqual(result, { ok: true, idle: true, reclaimed: 0, claimed: false });
    assert.strictEqual(qs.calls.claimNextJob, 1);
  });

  it('the real store module exports the outcome form the worker prefers', () => {
    const real = require(path.resolve(__dirname, '..', 'website', 'app', 'lib', 'scan-queue-store.js'));
    assert.strictEqual(typeof real.claimNextJobOutcome, 'function');
    assert.strictEqual(real.DEFERRED_CONCURRENCY_CAP, 'concurrency-cap');
  });
});

// GT-3.13 slot heartbeat: while a claimed job's scan runs, its slot is
// refreshed on an unref'd interval that is always cleared. The interval is
// injected (`timers`) so no real 30 s wait is needed.
describe('runWorkerTick — slot heartbeat (GT-3.13)', () => {
  function fakeTimers() {
    const t = { started: [], cleared: [], fns: [] };
    t.setInterval = (fn, ms) => {
      const handle = { unrefCalled: false, unref() { this.unrefCalled = true; return this; } };
      t.started.push({ ms, handle }); t.fns.push(fn);
      return handle;
    };
    t.clearInterval = (h) => { t.cleared.push(h); };
    t.fire = () => t.fns.forEach((f) => f());
    return t;
  }
  function storeWithHeartbeat(opts) {
    const qs = makeQueueStore(opts);
    qs.calls.heartbeat = [];
    qs.heartbeatResult = true;
    qs.heartbeatSlot = async (_sql, claim, id) => {
      qs.calls.heartbeat.push({ claim, id });
      if (qs.heartbeatThrows) throw qs.heartbeatThrows;
      return qs.heartbeatResult;
    };
    return qs;
  }
  const tick = (qs, timers, runScan, job) => runWorkerTick({
    sql: SQL, queueStore: qs, runScan, sendCallback: async () => ({}), timers,
  });
  const flush = () => new Promise((r) => setImmediate(r));

  it('repo-host, success: beats every 30 s with the claim token, the interval is unref\'d and cleared', async () => {
    const job = makeJob();
    const qs = storeWithHeartbeat({ nextJob: job });
    const timers = fakeTimers();
    const result = await tick(qs, timers, async () => {
      timers.fire(); await flush(); timers.fire(); await flush(); // two beats while the scan runs
      return makeScanResult();
    });
    assert.strictEqual(result.ran, job.id);
    assert.strictEqual(timers.started.length, 1);
    assert.strictEqual(timers.started[0].ms, 30_000);
    assert.strictEqual(timers.started[0].handle.unrefCalled, true);
    assert.deepStrictEqual(qs.calls.heartbeat, [
      { claim: { attempts: job.attempts }, id: job.id },
      { claim: { attempts: job.attempts }, id: job.id },
    ]);
    assert.deepStrictEqual(timers.cleared, [timers.started[0].handle]);
  });

  it('repo-host, scan throws: the interval is still cleared', async () => {
    const qs = storeWithHeartbeat({ nextJob: makeJob() });
    const timers = fakeTimers();
    await tick(qs, timers, async () => { throw new Error('engine exploded'); });
    assert.strictEqual(timers.cleared.length, 1);
    assert.strictEqual(timers.cleared[0], timers.started[0].handle);
    assert.strictEqual(qs.calls.markFailed.length, 1, 'the failure is still recorded');
  });

  it('repo-host, stale run (row reclaimed while it ran): the interval is cleared and the result is still stale', async () => {
    const qs = storeWithHeartbeat({ nextJob: makeJob(), staleDone: true });
    const timers = fakeTimers();
    const result = await tick(qs, timers, async () => makeScanResult());
    assert.strictEqual(result.stale, true);
    assert.strictEqual(timers.cleared.length, 1);
  });

  it('api-host (git URL): the same heartbeat wraps the scan and is cleared', async () => {
    const job = makeJob({ host: 'api', metadata: { url: 'https://github.com/o/r' }, triggered_by: 'api_key:k' });
    const qs = storeWithHeartbeat({ nextJob: job });
    const timers = fakeTimers();
    let beats = 0;
    const result = await tick(qs, timers, async () => { timers.fire(); await flush(); beats = qs.calls.heartbeat.length; return makeScanResult(); });
    assert.strictEqual(result.ran, job.id);
    assert.strictEqual(beats, 1);
    assert.deepStrictEqual(qs.calls.heartbeat[0], { claim: { attempts: job.attempts }, id: job.id });
    assert.strictEqual(timers.cleared.length, 1);
  });

  it('api-host row that never scans (bare URL, not-checked) starts no interval at all', async () => {
    const job = makeJob({ host: 'api', metadata: { url: 'https://example.com' } });
    const qs = storeWithHeartbeat({ nextJob: job });
    const timers = fakeTimers();
    await tick(qs, timers, async () => { throw new Error('no scan'); });
    assert.strictEqual(timers.started.length, 0);
  });

  it('a heartbeat that THROWS does not fail the scan (warned, scan result unchanged)', async () => {
    const qs = storeWithHeartbeat({ nextJob: makeJob() });
    qs.heartbeatThrows = new Error('neon down');
    const timers = fakeTimers();
    const warns = []; const w = console.warn; console.warn = (...a) => warns.push(a.join(' '));
    let result;
    try {
      result = await tick(qs, timers, async () => { timers.fire(); await flush(); return makeScanResult(); });
    } finally { console.warn = w; }
    assert.strictEqual(result.ok, true);
    assert.strictEqual(qs.calls.markDone.length, 1);
    assert.ok(warns.some((m) => /slot heartbeat failed/.test(m) && /neon down/.test(m)));
  });

  it('a heartbeat that finds the slot gone is warned once and the scan still completes', async () => {
    const qs = storeWithHeartbeat({ nextJob: makeJob() });
    qs.heartbeatResult = false;
    const timers = fakeTimers();
    const warns = []; const w = console.warn; console.warn = (...a) => warns.push(a.join(' '));
    let result;
    try {
      result = await tick(qs, timers, async () => { timers.fire(); await flush(); timers.fire(); await flush(); return makeScanResult(); });
    } finally { console.warn = w; }
    assert.strictEqual(result.ok, true);
    assert.strictEqual(warns.filter((m) => /no longer holds its capacity slot/.test(m)).length, 1);
  });

  it('CONTROL — a store without heartbeatSlot (the legacy double) runs the scan with no timer', async () => {
    const qs = makeQueueStore({ nextJob: makeJob() });
    const timers = fakeTimers();
    const result = await tick(qs, timers, async () => makeScanResult());
    assert.strictEqual(result.ok, true);
    assert.strictEqual(timers.started.length, 0);
  });

  it('the real store exports heartbeatSlot and the worker uses the store\'s beat interval', () => {
    const real = require(path.resolve(__dirname, '..', 'website', 'app', 'lib', 'scan-queue-store.js'));
    assert.strictEqual(typeof real.heartbeatSlot, 'function');
    assert.strictEqual(real.SLOT_HEARTBEAT_SECONDS, 30);
  });
});

describe('runWorkerTick — reclaim-stuck path', () => {
  it('calls reclaimStuck before claimNextJob and reports the count', async () => {
    const qs = makeQueueStore({ reclaimCount: 3, nextJob: null });
    const result = await runWorkerTick({
      sql: SQL,
      queueStore: qs,
      runScan: async () => ({}),
      sendCallback: async () => ({}),
    });
    assert.strictEqual(result.reclaimed, 3);
    assert.strictEqual(qs.calls.reclaimStuck, 1);
    assert.strictEqual(qs.calls.claimNextJob, 1);
  });
});

describe('runWorkerTick — contract guards', () => {
  it('returns { ok: false } when sql is missing', async () => {
    const result = await runWorkerTick({
      queueStore: makeQueueStore(),
      runScan: async () => ({}),
      sendCallback: async () => ({}),
    });
    assert.strictEqual(result.ok, false);
    assert.match(result.error, /sql/);
  });

  it('returns { ok: false } when queueStore is missing', async () => {
    const result = await runWorkerTick({
      sql: SQL,
      runScan: async () => ({}),
      sendCallback: async () => ({}),
    });
    assert.strictEqual(result.ok, false);
  });
});

// ---------------------------------------------------------------------------
// runWorkerTick — Continuous ($49/mo) AI budget gate (Known Issue #34)
// ---------------------------------------------------------------------------

describe('runWorkerTick — continuous AI budget gate', () => {
  it('runs the default tier unchanged when continuousStore is not provided', async () => {
    const qs = makeQueueStore({ nextJob: makeJob() });
    let tierUsed = null;
    const runScan = async (_repoUrl, tier) => {
      tierUsed = tier;
      return makeScanResult();
    };
    await runWorkerTick({ sql: SQL, queueStore: qs, runScan, sendCallback: async () => ({}) });
    assert.strictEqual(tierUsed, 'deterministic', 'every-push scans run the full deterministic engine, not the 4-module quick sample');
  });

  it('stays on deterministic when the repo has no active continuous subscription', async () => {
    const qs = makeQueueStore({ nextJob: makeJob() });
    const cs = makeContinuousStore({ subscription: null });
    let tierUsed = null;
    const runScan = async (_repoUrl, tier) => {
      tierUsed = tier;
      return makeScanResult();
    };
    await runWorkerTick({ sql: SQL, queueStore: qs, runScan, sendCallback: async () => ({}), continuousStore: cs });
    assert.strictEqual(tierUsed, 'deterministic');
    assert.strictEqual(cs.calls.checkAiAllowance.length, 0, 'never checks allowance without a subscription');
  });

  it('escalates to the full (AI-inclusive) tier when the subscription has budget remaining', async () => {
    const qs = makeQueueStore({ nextJob: makeJob() });
    const cs = makeContinuousStore({
      subscription: { stripe_subscription_id: 'sub_123' },
      allowance: { allowed: true, spentUsd: 1, remainingUsd: 9, budgetUsd: 10 },
    });
    let tierUsed = null;
    const runScan = async (_repoUrl, tier) => {
      tierUsed = tier;
      return makeScanResult();
    };
    await runWorkerTick({ sql: SQL, queueStore: qs, runScan, sendCallback: async () => ({}), continuousStore: cs });
    assert.strictEqual(tierUsed, 'full');
    assert.deepStrictEqual(cs.calls.checkAiAllowance, ['sub_123']);
  });

  it('GT-3.3: a queued run is a PAID run (never gated by the daily server-key ceiling) only when the allowance allowed it', async () => {
    const { isPaidRun } = require('../website/app/lib/server-spend-guard');
    const seen = async (cs) => {
      let paid = null;
      const runScan = async () => { paid = isPaidRun(); return makeScanResult(); };
      await runWorkerTick({ sql: SQL, queueStore: makeQueueStore({ nextJob: makeJob() }), runScan, sendCallback: async () => ({}), continuousStore: cs });
      return paid;
    };
    const sub = { stripe_subscription_id: 'sub_123' };
    assert.strictEqual(await seen(makeContinuousStore({ subscription: sub, allowance: { allowed: true } })), true, 'allowance allowed: paid');
    assert.strictEqual(await seen(makeContinuousStore({ subscription: sub, allowance: { allowed: false } })), false, 'allowance exhausted: unpaid');
    assert.strictEqual(await seen(makeContinuousStore({ subscription: null })), false, 'no subscription: unpaid');
    assert.strictEqual(await seen(undefined), false, 'no store at all: unpaid');
  });

  it('falls back to quick when the monthly AI budget is exhausted', async () => {
    const qs = makeQueueStore({ nextJob: makeJob() });
    const cs = makeContinuousStore({
      subscription: { stripe_subscription_id: 'sub_123' },
      allowance: { allowed: false, spentUsd: 10, remainingUsd: 0, budgetUsd: 10 },
    });
    let tierUsed = null;
    const runScan = async (_repoUrl, tier) => {
      tierUsed = tier;
      return makeScanResult();
    };
    await runWorkerTick({ sql: SQL, queueStore: qs, runScan, sendCallback: async () => ({}), continuousStore: cs });
    assert.strictEqual(tierUsed, 'deterministic', 'exhausted budget must not grant AI-inclusive tier');
  });

  it('fails CLOSED to quick when checkAiAllowance throws', async () => {
    const qs = makeQueueStore({ nextJob: makeJob() });
    const cs = makeContinuousStore({
      subscription: { stripe_subscription_id: 'sub_123' },
      allowanceThrows: new Error('db down'),
    });
    let tierUsed = null;
    const runScan = async (_repoUrl, tier) => {
      tierUsed = tier;
      return makeScanResult();
    };
    const result = await runWorkerTick({ sql: SQL, queueStore: qs, runScan, sendCallback: async () => ({}), continuousStore: cs });
    assert.strictEqual(tierUsed, 'deterministic', 'a budget-check error must never grant unmetered AI spend');
    assert.strictEqual(result.ok, true, 'the tick itself still completes');
  });

  it('fails CLOSED to the deterministic tier when findActiveByRepo throws', async () => {
    const qs = makeQueueStore({ nextJob: makeJob() });
    const cs = makeContinuousStore({ findThrows: new Error('db down') });
    let tierUsed = null;
    const runScan = async (_repoUrl, tier) => {
      tierUsed = tier;
      return makeScanResult();
    };
    await runWorkerTick({ sql: SQL, queueStore: qs, runScan, sendCallback: async () => ({}), continuousStore: cs });
    assert.strictEqual(tierUsed, 'deterministic');
  });

  it('records AI spend against the subscription ledger after a scan that incurred cost', async () => {
    const qs = makeQueueStore({ nextJob: makeJob() });
    const cs = makeContinuousStore({ subscription: { stripe_subscription_id: 'sub_123' } });
    const runScan = async () =>
      makeScanResult({
        modules: [
          { name: 'lint', status: 'passed', checks: 10, issues: 0, duration: 100 },
          { name: 'aiReview', status: 'passed', checks: 3, issues: 1, duration: 900, costUsd: 0.042 },
        ],
      });
    await runWorkerTick({ sql: SQL, queueStore: qs, runScan, sendCallback: async () => ({}), continuousStore: cs });
    assert.strictEqual(cs.calls.recordAiSpend.length, 1);
    assert.strictEqual(cs.calls.recordAiSpend[0].subscriptionId, 'sub_123');
    assert.ok(Math.abs(cs.calls.recordAiSpend[0].usd - 0.042) < 1e-9);
  });

  it('does not record spend when no module incurred a cost', async () => {
    const qs = makeQueueStore({ nextJob: makeJob() });
    const cs = makeContinuousStore({ subscription: { stripe_subscription_id: 'sub_123' } });
    const runScan = async () => makeScanResult(); // default module has no costUsd
    await runWorkerTick({ sql: SQL, queueStore: qs, runScan, sendCallback: async () => ({}), continuousStore: cs });
    assert.strictEqual(cs.calls.recordAiSpend.length, 0);
  });

  it('does not crash the tick when recordAiSpend throws', async () => {
    const qs = makeQueueStore({ nextJob: makeJob() });
    const cs = makeContinuousStore({ subscription: { stripe_subscription_id: 'sub_123' } });
    cs.recordAiSpend = async () => { throw new Error('ledger write failed'); };
    const runScan = async () =>
      makeScanResult({
        modules: [{ name: 'aiReview', status: 'passed', checks: 1, issues: 0, duration: 900, costUsd: 0.01 }],
      });
    const result = await runWorkerTick({ sql: SQL, queueStore: qs, runScan, sendCallback: async () => ({}), continuousStore: cs });
    assert.strictEqual(result.ok, true);
  });
});

// ---------------------------------------------------------------------------
// MAX_DIFF_FILES — Continuous-tier ($49/mo) diff-size circuit breaker
// ---------------------------------------------------------------------------

describe('MAX_DIFF_FILES', () => {
  it('is exported as a number', () => {
    assert.strictEqual(typeof MAX_DIFF_FILES, 'number');
  });

  it('equals 20 (Continuous-tier AI-fix file cap)', () => {
    assert.strictEqual(MAX_DIFF_FILES, 20);
  });

  it('is less than 50 (the scan_fix tier fix-cap default)', () => {
    // Sanity: the $49 Continuous cap must be tighter than the $199 Scan+Fix
    // file-fix cap (default 50) to create an incentive to upgrade.
    assert.ok(MAX_DIFF_FILES < 50, 'MAX_DIFF_FILES should be below Scan+Fix cap of 50');
  });
});

// ---------------------------------------------------------------------------
// Route header contract — Vercel cron sends `Authorization: Bearer <secret>`,
// never a custom header. The internal kicks (events-push.js,
// github-events.js) send `X-Vercel-Cron-Secret`. The route must read BOTH:
// before this regression test existed, the route only read the custom header,
// so setting CRON_SECRET (fail-closed, KI #57e) would have 401'd every real
// Vercel cron invocation and silently stopped queue processing.
// ---------------------------------------------------------------------------

describe('worker tick route — cron header contract (source-text)', () => {
  const fs = require('fs');
  const routeSrc = fs.readFileSync(
    path.resolve(
      __dirname,
      '..',
      'website',
      'app',
      'api',
      'scan',
      'worker',
      'tick',
      'route.ts'
    ),
    'utf8'
  );

  it('reads the internal kick header (x-vercel-cron-secret)', () => {
    assert.match(routeSrc, /x-vercel-cron-secret/);
  });

  it('reads the Vercel cron Authorization bearer token', () => {
    assert.match(routeSrc, /headers\.get\(\s*["']authorization["']\s*\)/);
    assert.match(routeSrc, /Bearer /);
  });

  it('feeds either credential into isAuthorisedTick as cronHeader', () => {
    assert.match(
      routeSrc,
      /x-vercel-cron-secret["']\s*\)\s*\|\|\s*bearer/,
      'custom header must fall back to the bearer token'
    );
  });
});

// ── advancement #11: terminal dead-letter + callback retry ─────────────────
const { callWithRetry } = require(path.resolve(
  __dirname, '..', 'website', 'app', 'lib', 'scan-worker.js'));

describe('terminal classification in the tick', () => {
  it('a 404 scan error dead-letters on attempt 1 instead of burning retries', async () => {
    const store = makeQueueStore({ nextJob: { id: 7, event_id: 'e', repository: 'o/r', sha: 'a'.repeat(40), ref: null, pull_request_number: null, attempts: 1 } });
    const result = await runWorkerTick({
      sql: async () => [],
      queueStore: store,
      runScan: async () => ({ status: 'failed', modules: [], error: 'GitHub API 404: Not Found' }),
      sendCallback: async () => ({}),
    });
    assert.strictEqual(result.ok, false);
    assert.strictEqual(result.terminal, true);
    assert.strictEqual(result.willRetry, false, 'terminal errors must not retry even on attempt 1');
    assert.strictEqual(store.calls.markFailed.length, 1);
    assert.strictEqual(store.calls.markFailed[0].willRetry, false);
    assert.match(store.calls.markFailed[0].err, /^\[terminal\] /);
  });

  it('a rate-limit error still retries below MAX_ATTEMPTS', async () => {
    const store = makeQueueStore({ nextJob: { id: 8, event_id: 'e', repository: 'o/r', sha: 'a'.repeat(40), ref: null, pull_request_number: null, attempts: 1 } });
    const result = await runWorkerTick({
      sql: async () => [],
      queueStore: store,
      runScan: async () => ({ status: 'failed', modules: [], error: '403 rate limit exceeded' }),
      sendCallback: async () => ({}),
    });
    assert.strictEqual(result.terminal, false);
    assert.strictEqual(result.willRetry, true);
    assert.strictEqual(store.calls.markFailed[0].willRetry, true);
  });
});

describe('callback retry', () => {
  it('callWithRetry retries transient failures then succeeds', async () => {
    let n = 0;
    const out = await callWithRetry(async () => {
      n += 1;
      if (n < 3) throw new Error('blip');
      return 'ok';
    }, { attempts: 3, delayMs: 1 });
    assert.strictEqual(out, 'ok');
    assert.strictEqual(n, 3);
  });

  it('callWithRetry throws the last error after exhausting attempts', async () => {
    let n = 0;
    await assert.rejects(
      () => callWithRetry(async () => { n += 1; throw new Error('always'); }, { attempts: 3, delayMs: 1 }),
      /always/);
    assert.strictEqual(n, 3);
  });

  it('the success callback is retried inside the tick (two blips → still delivered)', async () => {
    const store = makeQueueStore({ nextJob: { id: 9, event_id: 'e', repository: 'o/r', sha: 'a'.repeat(40), ref: null, pull_request_number: null, attempts: 1 } });
    let calls = 0;
    const result = await runWorkerTick({
      sql: async () => [],
      queueStore: store,
      runScan: async () => ({ status: 'complete', modules: [], totalModules: 1, completedModules: 1, totalIssues: 0, totalFixed: 0, duration: 1 }),
      sendCallback: async () => {
        calls += 1;
        if (calls < 3) throw new Error('network blip');
        return {};
      },
    });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(calls, 3, 'callback must be retried through transient failures');
  });
});

// ── GT-3.1 follow-up: a reclaimed run's stale worker must not overwrite or
// out-post the newer run. The store reports stale when its claim-guarded write
// matched no row; the worker then records nothing more and calls nobody back.
describe('stale run (row reclaimed and re-claimed while this scan ran)', () => {
  function recorder() {
    const callbackCalls = [];
    return { callbackCalls, sendCallback: async (a) => { callbackCalls.push(a); } };
  }

  it('CONTROL — a current run passes its claim token to markDone, calls back, and is not stale', async () => {
    const qs = makeQueueStore({ nextJob: makeJob({ attempts: 3 }) });
    const usage = makeUsageStore();
    const { callbackCalls, sendCallback } = recorder();
    const result = await runWorkerTick({ sql: SQL, queueStore: qs, runScan: async () => makeScanResult(), sendCallback, usageStore: usage });
    assert.deepStrictEqual(qs.calls.markDone[0].claim, { attempts: 3 }, 'worker hands over the attempts the claim returned');
    assert.strictEqual(result.stale, undefined);
    assert.strictEqual(result.ran, 42);
    assert.strictEqual(callbackCalls.length, 1);
    assert.strictEqual(usage.calls.recordUsage.length, 1);
  });

  it('STALE markDone — no host callback, no usage row, tick reports { ok:true, stale:true }', async () => {
    const qs = makeQueueStore({ nextJob: makeJob({ attempts: 1 }), staleDone: true });
    const usage = makeUsageStore();
    const { callbackCalls, sendCallback } = recorder();
    const result = await runWorkerTick({ sql: SQL, queueStore: qs, runScan: async () => makeScanResult(), sendCallback, usageStore: usage });
    assert.strictEqual(result.ok, true);
    assert.strictEqual(result.stale, true);
    assert.strictEqual(result.jobId, 42);
    assert.strictEqual(result.ran, undefined, 'a stale run is not reported as having run the job');
    assert.strictEqual(callbackCalls.length, 0, 'the newer run owns the commit status / PR comment');
    assert.strictEqual(usage.calls.recordUsage.length, 0);
  });

  it('STALE markFailed on the final attempt — no dead-letter callback', async () => {
    const qs = makeQueueStore({ nextJob: makeJob({ attempts: MAX_ATTEMPTS }), staleFailed: true });
    const { callbackCalls, sendCallback } = recorder();
    const result = await runWorkerTick({ sql: SQL, queueStore: qs, runScan: async () => makeScanResult({ status: 'failed', error: 'permanent failure' }), sendCallback });
    assert.deepStrictEqual(qs.calls.markFailed[0].claim, { attempts: MAX_ATTEMPTS });
    assert.strictEqual(result.stale, true);
    assert.strictEqual(result.ok, true);
    assert.strictEqual(callbackCalls.length, 0);
  });

  it('STALE api-host markDone — no usage row, reported stale', async () => {
    const qs = makeQueueStore({
      nextJob: makeJob({ host: 'api', attempts: 2, metadata: { url: 'https://github.com/a/b' }, triggered_by: 'api_key:k1' }),
      staleDone: true,
    });
    const usage = makeUsageStore();
    const result = await runWorkerTick({ sql: SQL, queueStore: qs, runScan: async () => makeScanResult(), sendCallback: async () => {}, usageStore: usage });
    assert.deepStrictEqual(qs.calls.markDone[0].claim, { attempts: 2 });
    assert.strictEqual(result.stale, true);
    assert.strictEqual(usage.calls.recordUsage.length, 0);
  });

  it('STALE api-host markNotChecked — reported stale, claim passed', async () => {
    const qs = makeQueueStore({
      nextJob: makeJob({ host: 'api', attempts: 2, metadata: { url: 'https://example.com' } }),
      staleNotChecked: true,
    });
    const result = await runWorkerTick({ sql: SQL, queueStore: qs, runScan: async () => makeScanResult(), sendCallback: async () => {}, env: {} });
    assert.deepStrictEqual(qs.calls.markNotChecked[0].claim, { attempts: 2 });
    assert.strictEqual(result.stale, true);
    assert.strictEqual(result.notChecked, undefined);
  });
});

// ── GT-3.14: a row whose worker keeps dying is dead-lettered by reclaim, and
// the customer's host is told — once. The store decides (reclaimStuck returns
// the rows it moved running -> dead); the tick sends their callback.
describe('runWorkerTick — reclaim dead-letters (worker lost MAX_ATTEMPTS times)', () => {
  const LOST = `scan abandoned: the worker running it was lost ${MAX_ATTEMPTS} times without reporting a result (limit ${MAX_ATTEMPTS} attempts). This is not a finding in your code.`;
  const deadRow = (overrides = {}) => ({
    id: 77, event_id: 'evt-77', repository: 'alice/huge-repo', sha: 'd'.repeat(40),
    ref: 'refs/heads/main', pull_request_number: 12, host: 'github',
    attempts: MAX_ATTEMPTS, status: 'dead', last_error: LOST, ...overrides,
  });
  function recorder() {
    const calls = [];
    return { calls, sendCallback: async (a) => { calls.push(a); } };
  }

  it('CONTROL — rows reclaimed below the cap are requeued: no callback, payload unchanged', async () => {
    const qs = makeQueueStore({ reclaimCount: 2, reclaimDead: [], nextJob: null });
    const { calls, sendCallback } = recorder();
    const result = await runWorkerTick({ sql: SQL, queueStore: qs, runScan: async () => ({}), sendCallback });
    assert.deepStrictEqual(result, { ok: true, idle: true, reclaimed: 2, claimed: false });
    assert.strictEqual(calls.length, 0, 'a requeued row is still in flight; nobody is told anything');
  });

  it('DEAD-LETTER — a row at the cap gets its error callback, with the worker-lost text, not a findings verdict', async () => {
    const qs = makeQueueStore({ reclaimDead: [deadRow()], nextJob: null });
    const { calls, sendCallback } = recorder();
    const result = await runWorkerTick({ sql: SQL, queueStore: qs, runScan: async () => ({}), sendCallback });
    assert.strictEqual(calls.length, 1, 'exactly one callback for the one dead-lettered row');
    assert.strictEqual(calls[0].repository, 'alice/huge-repo');
    assert.strictEqual(calls[0].sha, 'd'.repeat(40));
    assert.strictEqual(calls[0].host, 'github');
    assert.strictEqual(calls[0].pullRequestNumber, 12);
    assert.strictEqual(calls[0].scanResult.status, 'failed');
    assert.strictEqual(calls[0].scanResult.error, LOST);
    assert.strictEqual(calls[0].scanResult.totalIssues, 0);
    assert.match(calls[0].scanResult.error, /worker running it was lost/);
    assert.strictEqual(result.deadLettered, 1);
    assert.deepStrictEqual(result.deadLetterCallbacks, { sent: 1, failed: 0, skipped: 0 });
    assert.strictEqual(result.ok, true);
  });

  it('EXACTLY ONCE — a second tick gets an empty dead-letter set from the store and sends nothing more', async () => {
    // The store hands a row to exactly one reclaimStuck call (the UPDATE moves
    // it out of 'running'); model that: the first tick receives it, the second
    // receives nothing.
    const sets = [[deadRow()], []];
    const qs = makeQueueStore({ nextJob: null });
    qs.reclaimStuck = async () => ({ requeued: 0, deadLettered: sets.shift() });
    const { calls, sendCallback } = recorder();
    await runWorkerTick({ sql: SQL, queueStore: qs, runScan: async () => ({}), sendCallback });
    await runWorkerTick({ sql: SQL, queueStore: qs, runScan: async () => ({}), sendCallback });
    assert.strictEqual(calls.length, 1);
  });

  it('api-host and non-repo-host dead rows get no callback (their caller polls), and are counted as skipped', async () => {
    const qs = makeQueueStore({ reclaimDead: [deadRow({ host: 'api' }), deadRow({ id: 78, host: 'other' })], nextJob: null });
    const { calls, sendCallback } = recorder();
    const result = await runWorkerTick({ sql: SQL, queueStore: qs, runScan: async () => ({}), sendCallback });
    assert.strictEqual(calls.length, 0);
    assert.deepStrictEqual(result.deadLetterCallbacks, { sent: 0, failed: 0, skipped: 2 });
  });

  it('a callback that fails every retry is reported as failed, never thrown, and the tick still claims the next job', async () => {
    const qs = makeQueueStore({ reclaimDead: [deadRow()], nextJob: makeJob() });
    let attempts = 0;
    // The dead-letter's 3 tries fail; the next job's callback succeeds.
    const sendCallback = async () => { attempts += 1; if (attempts <= 3) throw new Error('host down'); };
    const origError = console.error; console.error = () => {};
    let result;
    try {
      result = await runWorkerTick({ sql: SQL, queueStore: qs, runScan: async () => makeScanResult(), sendCallback });
    } finally { console.error = origError; }
    assert.strictEqual(result.deadLetterCallbacks.failed, 1);
    assert.strictEqual(result.ran, 42, 'the next job still ran');
    assert.strictEqual(qs.calls.claimNextJob, 1);
  });

  it('a store double that still returns a bare number is treated as that many requeued, nothing dead-lettered', async () => {
    const qs = makeQueueStore({ nextJob: null });
    qs.reclaimStuck = async () => 0;
    const { calls, sendCallback } = recorder();
    const result = await runWorkerTick({ sql: SQL, queueStore: qs, runScan: async () => ({}), sendCallback });
    assert.deepStrictEqual(result, { ok: true, idle: true, reclaimed: 0, claimed: false });
    assert.strictEqual(calls.length, 0);
  });
});

describe('both runs of one repo-host job read the repository with the same options', () => {
  // The public-view re-run only happens when the first run reports a committed config
  // (engineMeta.trust.configPresent), so the first double returns one.
  const trustMeta = (mode) => ({ trust: { mode, configPresent: ['.gatetest.json'], inlineMarkers: { honoured: [] } } });
  async function runOne(jobOverrides) {
    const recorded = [];
    const qs = makeQueueStore({ nextJob: makeJob({ host: 'github', base_sha: 'b'.repeat(40), metadata: { repoVisibility: 'public' }, ...jobOverrides }) });
    const sendCallback = async () => {};
    await runWorkerTick({
      sql: SQL, queueStore: qs, sendCallback,
      runScan: async (url, tier, opts) => {
        recorded.push({ tier, opts });
        return makeScanResult({ findings: [], engineMeta: trustMeta(recorded.length === 1 ? 'trusted' : 'untrusted') });
      },
    });
    return recorded;
  }

  it('the audience re-run gets the same ref, branchRef, baseRef and licensedModules as the first run', async () => {
    const recorded = await runOne({});
    assert.strictEqual(recorded.length, 2, 'control: the config-softened run is re-run once');
    assert.strictEqual(recorded[1].tier, 'deterministic');
    assert.strictEqual(recorded[0].opts.branchRef, 'refs/heads/main', 'branchRef is present when the job has a ref');
    assert.strictEqual(recorded[0].opts.baseRef, 'b'.repeat(40));
    assert.deepStrictEqual(recorded[1].opts, recorded[0].opts);
  });
});

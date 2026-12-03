'use strict';

/**
 * GT-F.250 — Callback contract `verdict-coverage.v3`: top-level `retryable: boolean`.
 *
 * Tells the git host whether a rescan of the same commit could judge differently:
 *   - true:  deadline / time-budget cut, transient read or fetch error (429/5xx/network/timeout),
 *            host or worker restart / interruption, memory deferral / busy / load-dependent cut
 *   - false: complete deterministic pass or block, module that cannot load or crashed
 *            deterministically, deterministic engine error, refused (401/403) or not-found (404)
 *            blob/repo/ref, deterministic file cap / oversize unread
 *
 * Strictly additive: every `verdict-coverage.v2` field is unchanged.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const {
  buildGluecronPayload,
  classifyCallbackRetryable,
  sendGluecronCallback,
  resendUndeliveredVerdict,
} = require(path.join(ROOT, 'website', 'app', 'lib', 'gluecron-callback.js'));

const v2Contract = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs', 'contracts', 'verdict-coverage.v2.json'), 'utf8'));
const v3Contract = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs', 'contracts', 'verdict-coverage.v3.json'), 'utf8'));

const SHA = 'a'.repeat(40);
const BASE_SHA = 'b'.repeat(40);
const ENV = { GLUECRON_CALLBACK_URL: 'https://host.example.test/api/hooks/gatetest', GLUECRON_CALLBACK_SECRET: 'tok' };
const build = (scanResult, extra = {}) => buildGluecronPayload({ repository: 'o/r', sha: SHA, scanResult, ...extra });

const cleanScan = () => ({
  status: 'complete',
  totalIssues: 0,
  modules: [{ name: 'syntax', status: 'passed', checks: 4, issues: 0 }],
  duration: 15,
  filesAnalysed: 50,
  filesInRepo: 50,
  findings: [],
  findingSummary: { total: 0, blocking: 0, softErrors: 0 },
  engineMeta: { gateStatus: 'PASSED', deferred: [], budget: null },
});

const blockedScan = () => ({
  ...cleanScan(),
  totalIssues: 1,
  baseRef: BASE_SHA,
  changedFiles: 1,
  modules: [{ name: 'security', status: 'failed', checks: 4, issues: 1 }],
  findings: [{
    module: 'security',
    rule: 'security:eval',
    severity: 'error',
    blocking: true,
    inDiff: true,
    file: 'src/a.js',
    line: 4,
    message: 'unsafe dynamic execution',
  }],
  findingSummary: { total: 1, blocking: 1, softErrors: 0 },
  engineMeta: { gateStatus: 'BLOCKED', deferred: [], budget: null },
});

describe('verdict-coverage.v3 contract schema & examples', () => {
  it('declares additive verdict-coverage.v3 with both retryable true and false examples', () => {
    assert.equal(v3Contract.contract, 'verdict-coverage.v3');
    assert.equal(v3Contract.field, 'retryable');
    assert.equal(v3Contract.additive, true);
    assert.ok(Array.isArray(v3Contract.examples) && v3Contract.examples.length >= 10);
    assert.ok(v3Contract.examples.some((ex) => ex.expect.retryable === true), 'must include retryable: true examples');
    assert.ok(v3Contract.examples.some((ex) => ex.expect.retryable === false), 'must include retryable: false examples');
  });

  for (const ex of v3Contract.examples) {
    it(`builder matches v3 example "${ex.name}"`, () => {
      const p = build(ex.scanResult, ex.pullRequestNumber ? { pullRequestNumber: ex.pullRequestNumber } : {});
      assert.equal(typeof p.retryable, 'boolean');
      assert.equal(p.retryable, ex.expect.retryable);
      assert.equal(p.status, ex.expect.status);
      assert.equal(p.pullRequestNumber, ex.expect.pullRequestNumber);
      if ('coverage' in ex.expect) {
        assert.deepEqual(p.coverage, ex.expect.coverage);
      } else {
        assert.ok(!('coverage' in p), 'error results with no finished scan omit coverage');
      }
      assert.equal(classifyCallbackRetryable(ex.scanResult), ex.expect.retryable);
    });
  }
});

describe('backwards compatibility with verdict-coverage.v2', () => {
  for (const ex of v2Contract.examples) {
    it(`v2 example "${ex.name}" preserves every v2 field unchanged and adds boolean retryable`, () => {
      const p = build(ex.scanResult, ex.pullRequestNumber ? { pullRequestNumber: ex.pullRequestNumber } : {});
      assert.equal(p.status, ex.expect.status);
      assert.deepEqual(p.coverage, ex.expect.coverage);
      assert.equal(p.pullRequestNumber, ex.expect.pullRequestNumber);
      assert.equal(typeof p.retryable, 'boolean');
    });
  }
});

describe('control pair 1: deadline / time-budget partial vs complete deterministic pass/block', () => {
  it('deadline read partial -> retryable: true (both final error and interim pending)', () => {
    const deadlinePartial = {
      ...cleanScan(),
      filesAnalysed: 120,
      filesInRepo: 200,
      readCoverage: { intended: 200, unread: 80, statuses: { deadline: 80 }, unreadPaths: [] },
    };
    const finalPayload = build(deadlinePartial);
    assert.equal(finalPayload.status, 'error');
    assert.equal(finalPayload.retryable, true);

    const interimPayload = build(deadlinePartial, { readRetrying: true });
    assert.equal(interimPayload.status, 'pending');
    assert.equal(interimPayload.retryable, true);
  });

  it('time-budget cut (PARTIAL and NOT_CHECKED, and engine:timeout) -> retryable: true', () => {
    const budgetPartial = {
      ...cleanScan(),
      engineMeta: {
        gateStatus: 'PARTIAL',
        deferred: [{ module: 'security', reason: 'budget 240s' }],
        budget: { seconds: 240, intended: 42, ran: 30, deferredCount: 12 },
      },
    };
    const budgetNotChecked = {
      ...cleanScan(),
      modules: [],
      engineMeta: {
        gateStatus: 'NOT_CHECKED',
        deferred: [{ module: 'syntax', reason: 'budget 240s' }],
        budget: { seconds: 240, intended: 42, ran: 0, deferredCount: 42 },
      },
    };
    const engineTimeout = {
      status: 'failed',
      modules: [],
      totalIssues: 0,
      duration: 240000,
      notCheckedReason: 'engine:timeout',
      error: 'The scan did not finish inside its time budget, so it was not checked. This is not a finding in your code.',
      engineMeta: { engineReason: 'engine:timeout', gateStatus: 'NOT_CHECKED' },
    };
    for (const r of [budgetPartial, budgetNotChecked, engineTimeout]) {
      const p = build(r);
      assert.equal(p.status, 'error');
      assert.equal(p.retryable, true);
    }
  });

  it('CONTROL: complete deterministic pass or block -> retryable: false', () => {
    const passPayload = build(cleanScan());
    assert.equal(passPayload.status, 'passed');
    assert.equal(passPayload.retryable, false);

    const blockPayload = build(blockedScan());
    assert.equal(blockPayload.status, 'failed');
    assert.equal(blockPayload.retryable, false);

    // Even when a budget cut also occurred, a real in-change blocker deterministically blocks.
    const blockedWithBudgetCut = {
      ...blockedScan(),
      engineMeta: {
        gateStatus: 'BLOCKED',
        deferred: [{ module: 'deep', reason: 'budget 240s' }],
        budget: { seconds: 240, intended: 10, ran: 4, deferredCount: 6 },
      },
    };
    const p = build(blockedWithBudgetCut);
    assert.equal(p.status, 'failed');
    assert.equal(p.retryable, false);
  });
});

describe('control pair 2: transient fetch/read error vs refused/not-found blob or repo', () => {
  it('transient readCoverage (429, 500, 502, 503, 504, network, timeout) -> retryable: true', () => {
    const cases = [
      { '429': 12 },
      { '500': 2 },
      { '502': 3 },
      { '503': 4 },
      { '504': 1 },
      { network: 5 },
      { timeout: 2 },
      { '429': 3, '503': 2, deadline: 1 },
    ];
    for (const statuses of cases) {
      const unread = Object.values(statuses).reduce((a, b) => a + b, 0);
      const p = build({ ...cleanScan(), readCoverage: { intended: 100, unread, statuses, unreadPaths: [] } });
      assert.equal(p.status, 'error');
      assert.equal(p.retryable, true, `expected retryable: true for ${JSON.stringify(statuses)}`);
    }
  });

  it('transient git-host errors and network errors -> retryable: true', () => {
    const transientFailures = [
      { status: 'failed', modules: [], totalIssues: 0, notCheckedReason: 'git-host:host_error', error: 'The git host answered HTTP 503 while reading o/r' },
      { status: 'failed', modules: [], totalIssues: 0, notCheckedReason: 'git-host:unreachable', error: 'The git host could not be reached while reading o/r (ETIMEDOUT)' },
      { status: 'failed', modules: [], totalIssues: 0, notCheckedReason: 'git-host:host_busy', error: 'Merjax is busy, try again in a minute' },
      { status: 'failed', modules: [], totalIssues: 0, notCheckedReason: 'git-host:server_credential_rejected', error: 'GateTest could not read o/r just now: its own access to the git host was refused.' },
      { status: 'failed', modules: [], totalIssues: 0, error: 'Cannot access repository o/r: fetch failed (ECONNRESET)' },
      { status: 'failed', modules: [], totalIssues: 0, error: 'Cannot access repository o/r: HTTP 403 secondary rate limit exceeded' },
      { ...cleanScan(), changedAllRead: false, changedUnread: { count: 2, paths: ['src/a.js', 'src/b.js'], byReason: { 'fetch-failed': 2 } } },
    ];
    for (const r of transientFailures) {
      const p = build(r);
      assert.equal(p.status, 'error');
      assert.equal(p.retryable, true, `expected retryable: true for ${JSON.stringify(r.notCheckedReason || r.error || r.changedUnread)}`);
    }
  });

  it('CONTROL: refused (401/403) or not-found (404) blob/repo/ref and mixed partial -> retryable: false', () => {
    const permanentReadCases = [
      { '404': 3 },
      { '401': 1 },
      { '403': 2 },
      { deadline: 5, '404': 1 },
      { '503': 2, '403': 1 },
      {},
    ];
    for (const statuses of permanentReadCases) {
      const unread = Math.max(1, Object.values(statuses).reduce((a, b) => a + b, 0));
      const p = build({ ...cleanScan(), readCoverage: { intended: 100, unread, statuses, unreadPaths: [] } });
      assert.equal(p.status, 'error');
      assert.equal(p.retryable, false, `expected retryable: false for ${JSON.stringify(statuses)}`);
    }

    const permanentErrors = [
      { status: 'failed', modules: [], totalIssues: 0, notCheckedReason: 'git-host:credential_rejected', error: 'The git host rejected the credential supplied for o/r (HTTP 401)' },
      { status: 'failed', modules: [], totalIssues: 0, notCheckedReason: 'git-host:tree_refused', error: 'The repository o/r is readable but the tree at commit sha abc was refused or not found (HTTP 404)' },
      { status: 'failed', modules: [], totalIssues: 0, notCheckedReason: 'git-host:no_credential', error: 'o/r is not readable with the access this scan has' },
      { status: 'failed', modules: [], totalIssues: 0, notCheckedReason: 'git-host:ref_moved', error: 'commit abc is no longer the head of main' },
      { status: 'failed', modules: [], totalIssues: 0, notCheckedReason: 'git-host:archive_missing', error: 'o/r is public but the git host returned no archive' },
      { status: 'failed', modules: [], totalIssues: 0, error: 'Cannot access repo: 404' },
      { status: 'failed', modules: [], totalIssues: 0, error: 'Cannot access repository o/r: repository or ref not found (check the owner, name and ref)' },
      { ...cleanScan(), changedAllRead: false, changedUnread: { count: 1, paths: ['big.js'], byReason: { 'oversize-changed-over-cap': 1 } } },
      { ...cleanScan(), changedAllRead: false, changedUnread: { count: 2, paths: ['a.js'], byReason: { 'file-cap': 2 } } },
    ];
    for (const r of permanentErrors) {
      const p = build(r);
      assert.equal(p.status, 'error');
      assert.equal(p.retryable, false, `expected retryable: false for ${JSON.stringify(r.notCheckedReason || r.error || r.changedUnread)}`);
    }
  });
});

describe('control pair 3: host restart / load-dependent cut vs module load failure / deterministic engine error', () => {
  it('host/worker restart, interruption, memory deferral, busy -> retryable: true', () => {
    const transientHostCases = [
      {
        status: 'failed', modules: [], totalModules: 0, completedModules: 0, totalIssues: 0, totalFixed: 0, duration: 0,
        error: 'scan abandoned: the worker running it was lost 3 times without reporting a result (limit 5 attempts). This is not a finding in your code.',
      },
      {
        status: 'failed', modules: [], totalIssues: 0,
        notCheckedReason: 'engine:memory-budget',
        error: 'The server did not have enough free memory to run this scan right now, so it was not checked; it will be tried again. This is not a finding in your code.',
        engineMeta: { engineReason: 'engine:memory-budget', gateStatus: 'NOT_CHECKED' },
      },
      {
        status: 'failed', modules: [], totalIssues: 0,
        notCheckedReason: 'engine:busy',
        error: 'Not checked: nothing was scanned because our scanners are busy.',
        engineMeta: { engineReason: 'engine:busy', gateStatus: 'NOT_CHECKED' },
      },
      {
        status: 'failed', modules: [], totalIssues: 0,
        notCheckedReason: 'engine:could-not-start',
        error: 'The scan engine could not be started on the server, so it was not checked; it will be tried again.',
        engineMeta: { engineReason: 'engine:could-not-start', gateStatus: 'NOT_CHECKED' },
      },
      {
        status: 'failed', modules: [], totalIssues: 0,
        notCheckedReason: 'engine:crashed',
        error: 'The scan engine stopped unexpectedly.',
        engineMeta: { engineReason: 'engine:crashed', threadKilled: 'killed by SIGTERM', gateStatus: 'NOT_CHECKED' },
      },
      {
        ...cleanScan(),
        engineMeta: {
          gateStatus: 'PARTIAL',
          interrupted: { signal: 'SIGTERM', running: ['security'], notStarted: ['secrets'] },
        },
      },
      {
        ...cleanScan(),
        modules: [
          { name: 'syntax', status: 'passed', checks: 4, issues: 0 },
          { name: 'security', status: 'skipped', checks: 0, issues: 0, crashed: 'module timed out after 60s' },
        ],
        engineMeta: { gateStatus: 'BLOCKED' },
      },
    ];
    for (const r of transientHostCases) {
      const p = build(r);
      assert.equal(p.status, 'error');
      assert.equal(p.retryable, true, `expected retryable: true for ${JSON.stringify(r.notCheckedReason || r.error || r.engineMeta)}`);
    }
  });

  it('CONTROL: module load failure and deterministic engine errors -> retryable: false', () => {
    const deterministicCases = [
      {
        ...cleanScan(),
        modules: [
          { name: 'syntax', status: 'passed', checks: 4, issues: 0 },
          { name: 'security', status: 'skipped', checks: 0, issues: 0, crashed: "Cannot find module './broken-rule'" },
        ],
        engineMeta: { gateStatus: 'BLOCKED' },
      },
      {
        ...cleanScan(),
        modules: [
          { name: 'syntax', status: 'passed', checks: 4, issues: 0 },
          { name: 'syntax2', status: 'skipped', checks: 0, issues: 0, crashed: 'Error: boom from syntax' },
        ],
        engineMeta: { gateStatus: 'BLOCKED' },
      },
      {
        ...cleanScan(),
        modules: [
          { name: 'syntax', status: 'passed', checks: 4, issues: 0 },
          { name: 'heavy', status: 'skipped', checks: 0, issues: 0, crashed: 'out of memory' },
        ],
        engineMeta: { gateStatus: 'BLOCKED' },
      },
      {
        status: 'failed', modules: [], totalIssues: 0,
        notCheckedReason: 'engine:out-of-memory',
        error: 'The scan ran out of memory on this repository, so it was not checked. This is not a finding in your code.',
        engineMeta: { engineReason: 'engine:out-of-memory', gateStatus: 'NOT_CHECKED' },
      },
      {
        status: 'failed', modules: [], totalIssues: 0,
        notCheckedReason: 'engine:result-too-large',
        error: 'The scan produced a result larger than the server accepts, so it was not checked. This is not a finding in your code.',
        engineMeta: { engineReason: 'engine:result-too-large', gateStatus: 'NOT_CHECKED' },
      },
      {
        status: 'failed', modules: [], totalIssues: 0,
        notCheckedReason: 'engine:crashed',
        error: 'The scan engine stopped unexpectedly.',
        engineMeta: { engineReason: 'engine:crashed', threadKilled: 'the engine threw: TypeError: Cannot read properties of undefined', gateStatus: 'NOT_CHECKED' },
      },
      {
        status: 'failed', modules: [], totalIssues: 0,
        error: "Cannot find module './nonexistent-module'",
      },
      {
        status: 'failed', modules: [], totalIssues: 0,
        error: 'boom',
      },
      {
        ...cleanScan(),
        modules: [],
        engineMeta: {
          gateStatus: 'NOT_CHECKED',
          licenseNotChecked: [{ module: 'proSec', reason: 'license key required' }],
        },
      },
    ];
    for (const r of deterministicCases) {
      const p = build(r);
      assert.equal(p.status, 'error');
      assert.equal(p.retryable, false, `expected retryable: false for ${JSON.stringify(r)}`);
    }
    assert.equal(classifyCallbackRetryable(null), false);
    assert.equal(build(null).retryable, false);
  });
});

describe('end-to-end callback payload & wire delivery', () => {
  it('sendGluecronCallback serializes top-level boolean retryable while preserving every v2 field', async () => {
    const bodies = [];
    const fetchImpl = async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      return { ok: true, status: 200, headers: { get: () => null } };
    };

    const deadlineScan = {
      ...cleanScan(),
      baseRef: BASE_SHA,
      changedFiles: 2,
      filesAnalysed: 150,
      filesInRepo: 200,
      readCoverage: { intended: 200, unread: 50, statuses: { deadline: 50 }, unreadPaths: [] },
    };
    const r1 = await sendGluecronCallback({
      repository: 'o/r', sha: SHA, pullRequestNumber: 42, scanResult: deadlineScan, env: ENV, fetchImpl,
    });
    assert.equal(r1.sent, true);

    const r2 = await sendGluecronCallback({
      repository: 'o/r', sha: SHA, pullRequestNumber: 42, scanResult: cleanScan(), env: ENV, fetchImpl,
    });
    assert.equal(r2.sent, true);

    assert.equal(bodies.length, 2);
    assert.equal(typeof bodies[0].retryable, 'boolean');
    assert.equal(bodies[0].retryable, true);
    assert.equal(bodies[0].status, 'error');
    assert.deepEqual(bodies[0].coverage, { scope: 'full', base: BASE_SHA, attribution: 'base', filesChecked: 150, filesNotChecked: 50 });
    assert.equal(bodies[0].pullRequestNumber, 42);

    assert.equal(typeof bodies[1].retryable, 'boolean');
    assert.equal(bodies[1].retryable, false);
    assert.equal(bodies[1].status, 'passed');
    assert.deepEqual(bodies[1].coverage, { scope: 'full', base: null, attribution: 'none', filesChecked: 50, filesNotChecked: 0 });
    assert.equal(bodies[1].pullRequestNumber, 42);
  });

  it('resendUndeliveredVerdict preserves top-level boolean retryable', async () => {
    const bodies = [];
    const fetchImpl = async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      return { ok: true, status: 200, headers: { get: () => null } };
    };
    const row = {
      id: 1,
      repository: 'o/r',
      sha: SHA,
      status: 'done',
      result_json: {
        ...cleanScan(),
        engineMeta: { gateStatus: 'PARTIAL', deferred: [{ module: 'deep', reason: 'budget 240s' }], budget: { seconds: 240, intended: 10, ran: 5, deferredCount: 5 } },
      },
      pull_request_number: 11,
      metadata: { callback: { state: 'undelivered', status: 503 } },
    };
    const queueStore = { getScanByEventId: async () => row, recordCallbackDelivery: async () => {} };
    const out = await resendUndeliveredVerdict({ eventId: 'e', repository: 'o/r', sha: SHA, sql: {}, queueStore, env: ENV, fetchImpl });
    assert.equal(out.resent, true);
    assert.equal(bodies[0].status, 'error');
    assert.equal(typeof bodies[0].retryable, 'boolean');
    assert.equal(bodies[0].retryable, true);
  });
});

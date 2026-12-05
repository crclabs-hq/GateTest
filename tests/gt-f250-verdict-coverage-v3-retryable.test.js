'use strict';

// GT-F.250 — Callback contract `verdict-coverage.v3`: additive top-level `retryable: boolean`.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const {
  buildGluecronPayload: buildPayload, classifyCallbackRetryable, sendGluecronCallback: sendCallback, resendUndeliveredVerdict, // retired-ok
} = require(path.join(ROOT, 'website', 'app', 'lib', 'gluecron-callback.js')); // retired-ok

const v2Contract = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs', 'contracts', 'verdict-coverage.v2.json'), 'utf8'));
const v3Contract = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs', 'contracts', 'verdict-coverage.v3.json'), 'utf8'));

const SHA = 'a'.repeat(40);
const BASE_SHA = 'b'.repeat(40);
const ENV = { GLUECRON_CALLBACK_URL: 'https://host.example.test/api/hooks/gatetest', GLUECRON_CALLBACK_SECRET: 'tok' }; // retired-ok
const build = (scanResult, extra = {}) => buildPayload({ repository: 'o/r', sha: SHA, scanResult, ...extra });

const cleanScan = (over = {}) => ({
  status: 'complete', totalIssues: 0, modules: [{ name: 'syntax', status: 'passed', checks: 4, issues: 0 }],
  duration: 15, filesAnalysed: 50, filesInRepo: 50, findings: [],
  findingSummary: { total: 0, blocking: 0, softErrors: 0 },
  engineMeta: { gateStatus: 'PASSED', deferred: [], budget: null },
  ...over,
});
const blockedScan = (over = {}) => cleanScan({
  totalIssues: 1, baseRef: BASE_SHA, changedFiles: 1,
  modules: [{ name: 'security', status: 'failed', checks: 4, issues: 1 }],
  findings: [{ module: 'security', rule: 'security:eval', severity: 'error', blocking: true, inDiff: true, file: 'src/a.js', line: 4, message: 'unsafe dynamic execution' }],
  findingSummary: { total: 1, blocking: 1, softErrors: 0 },
  engineMeta: { gateStatus: 'BLOCKED', deferred: [], budget: null },
  ...over,
});
const failedScan = (extra = {}) => ({ status: 'failed', modules: [], totalIssues: 0, ...extra });
const crashedMod = (name, crashed) => cleanScan({
  modules: [{ name: 'syntax', status: 'passed', checks: 4, issues: 0 }, { name, status: 'skipped', checks: 0, issues: 0, crashed }],
  engineMeta: { gateStatus: 'BLOCKED' },
});
const assertAllError = (cases, expected) => {
  for (const r of cases) {
    const p = build(r);
    assert.equal(p.status, 'error');
    assert.equal(p.retryable, expected, `expected retryable: ${expected} for ${JSON.stringify(r.notCheckedReason || r.error || r.changedUnread || r.engineMeta || r)}`);
  }
};

describe('verdict-coverage.v3 contract schema & examples', () => {
  it('declares additive verdict-coverage.v3 with both retryable true and false examples', () => {
    assert.equal(v3Contract.contract, 'verdict-coverage.v3');
    assert.equal(v3Contract.field, 'retryable');
    assert.equal(v3Contract.additive, true);
    assert.ok(Array.isArray(v3Contract.examples) && v3Contract.examples.length >= 10);
    assert.ok(v3Contract.examples.some((ex) => ex.expect.retryable === true));
    assert.ok(v3Contract.examples.some((ex) => ex.expect.retryable === false));
  });

  for (const ex of v3Contract.examples) {
    it(`builder matches v3 example "${ex.name}"`, () => {
      const p = build(ex.scanResult, ex.pullRequestNumber ? { pullRequestNumber: ex.pullRequestNumber } : {});
      assert.equal(typeof p.retryable, 'boolean');
      assert.equal(p.retryable, ex.expect.retryable);
      assert.equal(p.status, ex.expect.status);
      assert.equal(p.pullRequestNumber, ex.expect.pullRequestNumber);
      if ('coverage' in ex.expect) assert.deepEqual(p.coverage, ex.expect.coverage);
      else assert.ok(!('coverage' in p));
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
  it('deadline read partial -> retryable: true (final error and interim pending)', () => {
    const deadlinePartial = cleanScan({ filesAnalysed: 120, filesInRepo: 200, readCoverage: { intended: 200, unread: 80, statuses: { deadline: 80 }, unreadPaths: [] } });
    const finalPayload = build(deadlinePartial);
    assert.equal(finalPayload.status, 'error');
    assert.equal(finalPayload.retryable, true);
    const interimPayload = build(deadlinePartial, { readRetrying: true });
    assert.equal(interimPayload.status, 'pending');
    assert.equal(interimPayload.retryable, true);
  });

  it('time-budget cut (PARTIAL, NOT_CHECKED, engine:timeout) -> retryable: true', () => {
    assertAllError([
      cleanScan({ engineMeta: { gateStatus: 'PARTIAL', deferred: [{ module: 'security', reason: 'budget 240s' }], budget: { seconds: 240, intended: 42, ran: 30, deferredCount: 12 } } }),
      cleanScan({ modules: [], engineMeta: { gateStatus: 'NOT_CHECKED', deferred: [{ module: 'syntax', reason: 'budget 240s' }], budget: { seconds: 240, intended: 42, ran: 0, deferredCount: 42 } } }),
      failedScan({ duration: 240000, notCheckedReason: 'engine:timeout', error: 'The scan did not finish inside its time budget, so it was not checked.', engineMeta: { engineReason: 'engine:timeout', gateStatus: 'NOT_CHECKED' } }),
    ], true);
  });

  it('CONTROL: complete deterministic pass or block -> retryable: false', () => {
    assert.deepEqual([build(cleanScan()).status, build(cleanScan()).retryable], ['passed', false]);
    assert.deepEqual([build(blockedScan()).status, build(blockedScan()).retryable], ['failed', false]);
    const blockedWithBudget = blockedScan({ engineMeta: { gateStatus: 'BLOCKED', deferred: [{ module: 'deep', reason: 'budget 240s' }], budget: { seconds: 240, intended: 10, ran: 4, deferredCount: 6 } } });
    assert.deepEqual([build(blockedWithBudget).status, build(blockedWithBudget).retryable], ['failed', false]);
  });
});

describe('control pair 2: transient fetch/read error vs refused/not-found blob or repo', () => {
  it('transient readCoverage (429, 5xx, network, timeout, deadline) -> retryable: true', () => {
    for (const statuses of [{ '429': 12 }, { '500': 2 }, { '502': 3 }, { '503': 4 }, { '504': 1 }, { network: 5 }, { timeout: 2 }, { '429': 3, '503': 2, deadline: 1 }]) {
      const unread = Object.values(statuses).reduce((a, b) => a + b, 0);
      const p = build(cleanScan({ readCoverage: { intended: 100, unread, statuses, unreadPaths: [] } }));
      assert.deepEqual([p.status, p.retryable], ['error', true]);
    }
  });

  it('transient git-host / network / fetch-failed changedUnread -> retryable: true', () => {
    assertAllError([
      failedScan({ notCheckedReason: 'git-host:host_error', error: 'The git host answered HTTP 503 while reading o/r' }),
      failedScan({ notCheckedReason: 'git-host:unreachable', error: 'The git host could not be reached while reading o/r (ETIMEDOUT)' }),
      failedScan({ notCheckedReason: 'git-host:host_busy', error: 'Merjax is busy, try again in a minute' }),
      failedScan({ notCheckedReason: 'git-host:server_credential_rejected', error: 'GateTest could not read o/r just now: its own access to the git host was refused.' }),
      failedScan({ error: 'Cannot access repository o/r: fetch failed (ECONNRESET)' }),
      failedScan({ error: 'Cannot access repository o/r: HTTP 403 secondary rate limit exceeded' }),
      cleanScan({ changedAllRead: false, changedUnread: { count: 2, paths: ['src/a.js', 'src/b.js'], byReason: { 'fetch-failed': 2 } } }),
    ], true);
  });

  it('CONTROL: refused (401/403), not-found (404), mixed partial, file-cap/oversize -> retryable: false', () => {
    for (const statuses of [{ '404': 3 }, { '401': 1 }, { '403': 2 }, { deadline: 5, '404': 1 }, { '503': 2, '403': 1 }, {}]) {
      const unread = Math.max(1, Object.values(statuses).reduce((a, b) => a + b, 0));
      const p = build(cleanScan({ readCoverage: { intended: 100, unread, statuses, unreadPaths: [] } }));
      assert.deepEqual([p.status, p.retryable], ['error', false]);
    }
    assertAllError([
      failedScan({ notCheckedReason: 'git-host:credential_rejected', error: 'The git host rejected the credential supplied for o/r (HTTP 401)' }),
      failedScan({ notCheckedReason: 'git-host:tree_refused', error: 'The repository o/r is readable but the tree at commit sha abc was refused or not found (HTTP 404)' }),
      failedScan({ notCheckedReason: 'git-host:no_credential', error: 'o/r is not readable with the access this scan has' }),
      failedScan({ notCheckedReason: 'git-host:ref_moved', error: 'commit abc is no longer the head of main' }),
      failedScan({ notCheckedReason: 'git-host:archive_missing', error: 'o/r is public but the git host returned no archive' }),
      failedScan({ error: 'Cannot access repo: 404' }),
      failedScan({ error: 'Cannot access repository o/r: repository or ref not found' }),
      cleanScan({ changedAllRead: false, changedUnread: { count: 1, paths: ['big.js'], byReason: { 'oversize-changed-over-cap': 1 } } }),
      cleanScan({ changedAllRead: false, changedUnread: { count: 2, paths: ['a.js'], byReason: { 'file-cap': 2 } } }),
    ], false);
  });
});

describe('control pair 3: host restart / load-dependent cut vs module load failure / deterministic engine error', () => {
  it('host/worker restart, interruption, memory deferral, busy -> retryable: true', () => {
    assertAllError([
      failedScan({ totalModules: 0, completedModules: 0, totalFixed: 0, duration: 0, error: 'scan abandoned: the worker running it was lost 3 times without reporting a result (limit 5 attempts).' }),
      failedScan({ notCheckedReason: 'engine:memory-budget', error: 'The server did not have enough free memory to run this scan right now.', engineMeta: { engineReason: 'engine:memory-budget', gateStatus: 'NOT_CHECKED' } }),
      failedScan({ notCheckedReason: 'engine:busy', error: 'Not checked: nothing was scanned because our scanners are busy.', engineMeta: { engineReason: 'engine:busy', gateStatus: 'NOT_CHECKED' } }),
      failedScan({ notCheckedReason: 'engine:could-not-start', error: 'The scan engine could not be started on the server.', engineMeta: { engineReason: 'engine:could-not-start', gateStatus: 'NOT_CHECKED' } }),
      failedScan({ notCheckedReason: 'engine:crashed', error: 'The scan engine stopped unexpectedly.', engineMeta: { engineReason: 'engine:crashed', threadKilled: 'killed by SIGTERM', gateStatus: 'NOT_CHECKED' } }),
      cleanScan({ engineMeta: { gateStatus: 'PARTIAL', interrupted: { signal: 'SIGTERM', running: ['security'], notStarted: ['secrets'] } } }),
      crashedMod('security', 'module timed out after 60s'),
    ], true);
  });

  it('CONTROL: module load failure and deterministic engine errors -> retryable: false', () => {
    assertAllError([
      crashedMod('security', "Cannot find module './broken-rule'"),
      crashedMod('syntax2', 'Error: boom from syntax'),
      crashedMod('heavy', 'out of memory'),
      failedScan({ notCheckedReason: 'engine:out-of-memory', error: 'The scan ran out of memory on this repository.', engineMeta: { engineReason: 'engine:out-of-memory', gateStatus: 'NOT_CHECKED' } }),
      failedScan({ notCheckedReason: 'engine:result-too-large', error: 'The scan produced a result larger than the server accepts.', engineMeta: { engineReason: 'engine:result-too-large', gateStatus: 'NOT_CHECKED' } }),
      failedScan({ notCheckedReason: 'engine:crashed', error: 'The scan engine stopped unexpectedly.', engineMeta: { engineReason: 'engine:crashed', threadKilled: 'the engine threw: TypeError: Cannot read properties of undefined', gateStatus: 'NOT_CHECKED' } }),
      failedScan({ error: "Cannot find module './nonexistent-module'" }),
      failedScan({ error: 'boom' }),
      cleanScan({ modules: [], engineMeta: { gateStatus: 'NOT_CHECKED', licenseNotChecked: [{ module: 'proSec', reason: 'license key required' }] } }),
    ], false);
    assert.equal(classifyCallbackRetryable(null), false);
    assert.equal(build(null).retryable, false);
  });
});

describe('end-to-end callback payload & wire delivery', () => {
  it('callback sender serializes top-level boolean retryable while preserving every v2 field', async () => {
    const bodies = [];
    const fetchImpl = async (_url, init) => { bodies.push(JSON.parse(init.body)); return { ok: true, status: 200, headers: { get: () => null } }; };
    const deadlineScan = cleanScan({ baseRef: BASE_SHA, changedFiles: 2, filesAnalysed: 150, filesInRepo: 200, readCoverage: { intended: 200, unread: 50, statuses: { deadline: 50 }, unreadPaths: [] } });
    assert.equal((await sendCallback({ repository: 'o/r', sha: SHA, pullRequestNumber: 42, scanResult: deadlineScan, env: ENV, fetchImpl })).sent, true);
    assert.equal((await sendCallback({ repository: 'o/r', sha: SHA, pullRequestNumber: 42, scanResult: cleanScan(), env: ENV, fetchImpl })).sent, true);
    assert.equal(bodies.length, 2);
    assert.deepEqual([bodies[0].retryable, bodies[0].status, bodies[0].pullRequestNumber], [true, 'error', 42]);
    assert.deepEqual(bodies[0].coverage, { scope: 'full', base: BASE_SHA, attribution: 'base', filesChecked: 150, filesNotChecked: 50 });
    assert.deepEqual([bodies[1].retryable, bodies[1].status, bodies[1].pullRequestNumber], [false, 'passed', 42]);
    assert.deepEqual(bodies[1].coverage, { scope: 'full', base: null, attribution: 'none', filesChecked: 50, filesNotChecked: 0 });
  });

  it('resendUndeliveredVerdict preserves top-level boolean retryable', async () => {
    const bodies = [];
    const fetchImpl = async (_url, init) => { bodies.push(JSON.parse(init.body)); return { ok: true, status: 200, headers: { get: () => null } }; };
    const row = {
      id: 1, repository: 'o/r', sha: SHA, status: 'done', pull_request_number: 11,
      result_json: cleanScan({ engineMeta: { gateStatus: 'PARTIAL', deferred: [{ module: 'deep', reason: 'budget 240s' }], budget: { seconds: 240, intended: 10, ran: 5, deferredCount: 5 } } }),
      metadata: { callback: { state: 'undelivered', status: 503 } },
    };
    const queueStore = { getScanByEventId: async () => row, recordCallbackDelivery: async () => {} };
    const out = await resendUndeliveredVerdict({ eventId: 'e', repository: 'o/r', sha: SHA, sql: {}, queueStore, env: ENV, fetchImpl });
    assert.equal(out.resent, true);
    assert.deepEqual([bodies[0].status, bodies[0].retryable], ['error', true]);
  });
});

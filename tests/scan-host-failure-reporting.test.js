'use strict';

/**
 * AUDIT-4 (A), executor and worker half: a git-host read failure reaches the
 * dead-letter text unchanged, is reported as NOT CHECKED (an error verdict,
 * never a finding about the repository and never a pass), and the worker hands
 * the queued branch ref to runScan.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { loadTsTree } = require('./helpers/load-ts-tree');
const { runWorkerTick } = require('../website/app/lib/scan-worker.js');
const { isTerminalScanError, isTerminalScanResult } = require('../website/app/lib/scan-queue-store.js');

const TOKEN = 'glc_' + 'f'.repeat(64);
const SHA = 'a'.repeat(40);

function executorThrowing(err) {
  const real = loadTsTree('app/lib/gluecron-client.ts', {});
  const { runScan } = loadTsTree('app/lib/scan-executor.ts', {
    './db': { getDb: () => { throw new Error('no database'); } },
    './gluecron-client': {
      ...real,
      loadRepoFiles: async () => { throw err; },
      resolveRepoAuth: async () => ({ token: TOKEN, source: 'gluecron' }),
    },
  });
  return runScan('https://gluecron.com/acme/app', 'quick', { ref: SHA, branchRef: 'refs/heads/main' });
}

const KINDS = [
  ['credential_rejected', 401, /rejected the credential supplied for acme\/app \(HTTP 401\).*still has access/, true, true],
  // OUR token refused: retryable (not flagged not-checked, not terminal), and never "your credential".
  ['server_credential_rejected', 401, /own access to the git host was refused.*on our side, not a problem with your repository or your credentials.*retried/, false, false],
  ['no_credential', 0, /no git-host credential configured/, true, false],
  ['host_error', 502, /HTTP 502.*not a problem with your repository/, false, false],
  ['unreachable', 0, /could not be reached/, false, false],
  ['tree_refused', 404, /readable but the tree at commit sha a{40} was refused or not found \(HTTP 404\)/, true, true],
  ['ref_moved', 404, /commit a{40} is no longer the head of main/, true, true],
];

describe('runScan reports a git-host read failure as not checked, with the real reason', () => {
  for (const [kind, status, re, notChecked, terminal] of KINDS) {
    it(`${kind}: the reason reaches the result; notChecked=${notChecked}; terminal=${terminal}; no token anywhere`, async () => {
      const { GitHostReadError } = loadTsTree('app/lib/gluecron-client.ts', {});
      const err = new GitHostReadError(kind, 'acme', 'app', SHA, status, kind === 'ref_moved' ? 'main' : kind === 'unreachable' ? 'timed out' : '');
      const res = await executorThrowing(err);
      assert.equal(res.status, 'failed');
      assert.match(res.error, re);
      assert.match(res.error, /not checked: no findings were produced about this repository/);
      assert.doesNotMatch(res.error, /ref not found \(check the owner/, 'never the old lie');
      assert.equal(Boolean(res.notChecked), notChecked);
      assert.equal(res.totalIssues, 0);
      assert.ok(!JSON.stringify(res).includes(TOKEN));
      assert.equal(isTerminalScanError(res.error), terminal, `terminal classification of: ${res.error}`);
    });
  }

  it('control: a real not-found stays "repository or ref not found"', async () => {
    const { RepoNotFoundError } = loadTsTree('app/lib/gluecron-client.ts', {});
    const res = await executorThrowing(new RepoNotFoundError('acme', 'app', SHA));
    assert.match(res.error, /repository or ref not found \(check the owner, name and ref\)/);
    assert.ok(!res.notChecked);
  });
});

describe('the worker', () => {
  function qs(job) {
    const calls = { markFailed: [] };
    return {
      calls,
      reclaimStuck: async () => ({ requeued: 0, deadLettered: [] }),
      claimNextJob: async () => job,
      markDone: async () => ({ updated: true, stale: false }),
      markFailed: async (id, err, willRetry) => { calls.markFailed.push({ err: String(err), willRetry }); return { updated: true, stale: false }; },
      markNotChecked: async () => ({ updated: true, stale: false }),
    };
  }
  const job = { id: 1, event_id: 'e', repository: 'acme/app', sha: SHA, ref: 'refs/heads/main', pull_request_number: null, attempts: 1, host: 'gluecron' };

  it('passes the row\'s branch ref to runScan', async () => {
    let opts;
    await runWorkerTick({ sql: () => [], queueStore: qs(job), runScan: async (_u, _t, o) => { opts = o; return { status: 'failed', error: 'x' }; }, sendCallback: async () => {} });
    assert.equal(opts.ref, SHA);
    assert.equal(opts.branchRef, 'refs/heads/main');
  });

  it('dead-letters a rejected credential with the real text, once, and tells the host "error" text unchanged', async () => {
    const text = `Cannot access repository acme/app: The git host rejected our credential for acme/app (HTTP 401): this is our configuration, not your repository (not checked: no findings were produced about this repository)`;
    const store = qs(job);
    const sent = [];
    const out = await runWorkerTick({ sql: () => [], queueStore: store, runScan: async () => ({ status: 'failed', modules: [], error: text }), sendCallback: async (a) => { sent.push(a); } });
    assert.equal(out.terminal, true);
    assert.equal(store.calls.markFailed[0].willRetry, false);
    assert.equal(store.calls.markFailed[0].err, `[terminal] ${text}`);
    assert.equal(sent[0].scanResult.error, text);
  });

  describe('our own token refused: the text matches the attempt', () => {
    const text = 'Cannot access repository acme/app: GateTest could not read acme/app just now: its own access to the git host was refused. This is on our side, not a problem with your repository or your credentials, and the scan is being retried (not checked: no findings were produced about this repository)';
    const failing = { status: 'failed', modules: [], error: text, notCheckedReason: 'git-host:server_credential_rejected' };
    it('attempt 1: retried, and the text may say so', async () => {
      const store = qs(job);
      const out = await runWorkerTick({ sql: () => [], queueStore: store, runScan: async () => failing, sendCallback: async () => {} });
      assert.equal(out.willRetry, true);
      assert.match(store.calls.markFailed[0].err, /the scan is being retried/);
    });
    it('FINAL attempt: dead-lettered with "retries are exhausted ... not checked", in the row AND the host callback, never "being retried"', async () => {
      const last = { ...job, attempts: 5 };
      const store = qs(last);
      const sent = [];
      const out = await runWorkerTick({ sql: () => [], queueStore: store, runScan: async () => failing, sendCallback: async (a) => { sent.push(a); } });
      assert.equal(out.willRetry, false);
      assert.equal(store.calls.markFailed[0].willRetry, false);
      assert.match(store.calls.markFailed[0].err, /retries are exhausted and the scan was not checked/);
      assert.doesNotMatch(store.calls.markFailed[0].err, /being retried/);
      assert.match(sent[0].scanResult.error, /retries are exhausted and the scan was not checked/);
      assert.doesNotMatch(sent[0].scanResult.error, /being retried/);
    });
  });

  it('control: a host 5xx is retried, not dead-lettered on the first attempt', async () => {
    const store = qs(job);
    const out = await runWorkerTick({ sql: () => [], queueStore: store, runScan: async () => ({ status: 'failed', modules: [], error: 'Cannot access repository acme/app: The git host answered HTTP 500 while reading acme/app' }), sendCallback: async () => {} });
    assert.equal(out.willRetry, true);
  });
});

describe('terminal by the typed kind, not by a status number in the text', () => {
  const res = (kind, status) => ({ status: 'failed', error: `Cannot access repository acme/app: The git host rejected our credential (HTTP ${status})`, notChecked: true, notCheckedReason: `git-host:${kind}` });
  it('credential_rejected is terminal for 401 AND 403 (403 used to retry five times)', () => {
    for (const status of [401, 403]) {
      const r = res('credential_rejected', status);
      assert.equal(isTerminalScanResult(r, r.error), true, String(status));
    }
    assert.equal(isTerminalScanError(res('credential_rejected', 403).error), false, 'the text rule alone never knew 403: the kind decides');
  });
  it('tree_refused and ref_moved are terminal by kind', () => {
    for (const kind of ['tree_refused', 'ref_moved']) assert.equal(isTerminalScanResult({ notChecked: true, notCheckedReason: `git-host:${kind}`, error: 'x' }, 'x'), true, kind);
  });
  it('CONTROL: host_error, unreachable and no_credential are not terminal by kind; a plain failure falls back to the text rule', () => {
    for (const kind of ['host_error', 'unreachable', 'no_credential', 'server_credential_rejected']) assert.equal(isTerminalScanResult({ notCheckedReason: `git-host:${kind}`, error: 'x' }, 'x'), false, kind);
    assert.equal(isTerminalScanResult({ error: 'HTTP 404' }, 'HTTP 404'), true);
    assert.equal(isTerminalScanResult(null, ''), false);
  });
  it('the worker dead-letters a 403 credential rejection at once, with no retry', async () => {
    const store = (() => {
      const calls = { markFailed: [] };
      return { calls, reclaimStuck: async () => ({ requeued: 0, deadLettered: [] }), claimNextJob: async () => ({ id: 1, event_id: 'e', repository: 'acme/app', sha: SHA, ref: 'refs/heads/main', pull_request_number: null, attempts: 1, host: 'gluecron' }), markDone: async () => ({}), markFailed: async (id, err, willRetry) => { calls.markFailed.push({ err, willRetry }); return { updated: true, stale: false }; }, markNotChecked: async () => ({}) };
    })();
    const out = await runWorkerTick({ sql: () => [], queueStore: store, runScan: async () => res('credential_rejected', 403), sendCallback: async () => {} });
    assert.equal(out.terminal, true);
    assert.equal(store.calls.markFailed[0].willRetry, false);
  });
});

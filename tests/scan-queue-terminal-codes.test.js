'use strict';

// A deleted, empty, archived or invalid repository (a 404, bad credentials) fails identically on every attempt:
// the customer gets the answer at once, not after five retries over ~22 minutes. Transient failures still retry.
// The executor decides on the RAW cause before replacing it with the closed sentence (errorPermanent); the queue
// rule reads that, then the code, then the legacy text rule.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { loadTsTree } = require('./helpers/load-ts-tree');
const queue = require('../website/app/lib/scan-queue-store');

function load(treeError) {
  return loadTsTree('app/lib/scan-executor.ts', {
    './db': { getDb: () => { throw new Error('no database in this test'); } },
    './gluecron-client': {  // retired-ok: compatibility identifier
      loadRepoFiles: async () => { throw treeError; },
      loadGitlabRepoFiles: async () => { throw new Error('not used'); },
      resolveRepoAuth: async () => ({ token: '', source: 'none' }),
      isRepoNotFound: () => false, isGitHostReadError: () => false,
      withoutServerCredential: async (_h, _t, fn) => fn(),
    },
  });
}
const run = async (raw, repoUrl = 'https://github.com/acme/app') => {
  const ow = console.warn; const oe = console.error; console.warn = () => {}; console.error = (...a) => { run.errors.push(a.join(' ')); };
  try { return await load(new Error(raw)).runScan(repoUrl, 'quick', { credential: { token: '', source: 'anonymous' } }); } finally { console.warn = ow; console.error = oe; }
};
run.errors = [];

describe('untyped read failures: permanent ones are terminal at once, transient ones retry', () => {
  const PERMANENT = [
    'public archive for acme/app not found (404)', 'empty repository',
    'repository is archived', 'has been archived', 'invalid repository', 'unknown revision or path', 'no commit found for HEAD',
    'repository access blocked', 'repository disabled', 'repository unavailable for legal reasons',
  ];
  const TRANSIENT = ['read ECONNRESET', 'Timed out after 30000ms', 'rate limit exceeded', 'secondary limit hit', 'HTTP 503 service unavailable', 'connect ETIMEDOUT 1.2.3.4:443', 'socket hang up'];

  for (const raw of PERMANENT) {
    it(`permanent: ${JSON.stringify(raw)} -> terminal`, async () => {
      const res = await run(raw);
      assert.equal(res.errorPermanent, true, `${res.errorCode}`);
      assert.equal(queue.isTerminalScanResult(res, res.error), true);
    });
  }
  for (const raw of TRANSIENT) {
    it(`transient: ${JSON.stringify(raw)} -> retries`, async () => {
      const res = await run(raw);
      assert.notEqual(res.errorPermanent, true);
      assert.equal(queue.isTerminalScanResult(res, res.error), false);
    });
  }
});

describe('the queue rule, every code and the legacy text path', () => {
  it('by code: not-found and private are terminal; every other code retries unless the executor said permanent', () => {
    for (const code of ['repo-not-found', 'private-or-missing']) assert.equal(queue.isTerminalScanResult({ errorCode: code }, 'x'), true, code);
    for (const code of ['host-credential', 'rate-limit', 'timeout', 'scan-failed', 'network', 'no-source', 'stream-ended']) {
      assert.equal(queue.isTerminalScanResult({ errorCode: code }, 'repository not found 404'), false, code);
      assert.equal(queue.isTerminalScanResult({ errorCode: code, errorPermanent: true }, 'x'), true, `${code} + permanent`);
    }
  });
  it('typed git-host kinds still decide by kind', () => {
    for (const [kind, want] of [['credential_rejected', true], ['tree_refused', true], ['ref_moved', true], ['host_error', false], ['unreachable', false], ['no_credential', false]]) {
      assert.equal(queue.isTerminalScanResult({ notCheckedReason: `git-host:${kind}` }, 'x'), want, kind);
    }
  });
  it('legacy text (a result with no code): 404 / not found / bad credentials terminal, throttling and network not', () => {
    for (const m of ['Cannot access o/r (public archive not found (404))', 'Bad credentials', 'empty repository']) assert.equal(queue.isTerminalScanResult({}, m), true, m);
    for (const m of ['read ECONNRESET', 'rate limit', '503']) assert.equal(queue.isTerminalScanResult({}, m), false, m);
  });
});

describe('a repository NAMED like a status code or a phrase does not change the verdict (the name is repository-controlled)', () => {
  for (const name of ['svc-404', 'repo-401', 'not-found', 'empty-repository', 'bad-credentials']) {
    it(`${name}: a transient 500 stays retryable`, async () => {
      const res = await run(`The git host answered HTTP 500 while reading acme/${name}`, `https://github.com/acme/${name}`);
      assert.notEqual(res.errorPermanent, true);
      assert.equal(queue.isTerminalScanResult(res, res.error), false);
    });
  }
  it('CONTROL: the same name with a real permanent cause is still permanent', async () => {
    const res = await run('public archive for acme/svc-404 not found (404)', 'https://github.com/acme/svc-404');
    assert.equal(res.errorPermanent, true);
  });
  it('a typed outage (host_error / unreachable) is retryable whatever the repository is called', () => {
    for (const kind of ['host_error', 'unreachable']) {
      assert.equal(queue.isTerminalScanResult({ errorKind: kind, error: 'The git host answered HTTP 500 while reading acme/svc-404' }, 'The git host answered HTTP 500 while reading acme/svc-404'), false, kind);
    }
  });
});

describe('our own git-host credential refused (401 / Bad credentials): ours, retried, and raised to the operator', () => {
  for (const raw of ['Bad credentials', 'HTTP 401 Unauthorized', 'The git host answered 401']) {
    it(`${JSON.stringify(raw)} -> retryable + operator signal`, async () => {
      run.errors.length = 0;
      const res = await run(raw);
      assert.notEqual(res.errorPermanent, true);
      assert.equal(queue.isTerminalScanResult(res, res.error), false);
      assert.equal(res.operatorSignal, 'host-credential');
      assert.ok(run.errors.some((l) => /^\[operator\]/.test(l)), 'the operator line is logged');
    });
  }
  it('CONTROL: a customer-side permanent failure raises no operator signal', async () => {
    run.errors.length = 0;
    const res = await run('empty repository');
    assert.equal(res.operatorSignal, undefined);
    assert.equal(run.errors.filter((l) => /^\[operator\]/.test(l)).length, 0, 'no operator line for a customer-side failure');
  });
});

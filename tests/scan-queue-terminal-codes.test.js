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
    './gluecron-client': {
      loadRepoFiles: async () => { throw treeError; },
      loadGitlabRepoFiles: async () => { throw new Error('not used'); },
      resolveRepoAuth: async () => ({ token: '', source: 'none' }),
      isRepoNotFound: () => false, isGitHostReadError: () => false,
      withoutServerCredential: async (_h, _t, fn) => fn(),
    },
  });
}
const run = async (raw) => {
  const orig = console.warn; console.warn = () => {};
  try { return await load(new Error(raw)).runScan('https://github.com/acme/app', 'quick', { credential: { token: '', source: 'anonymous' } }); } finally { console.warn = orig; }
};

describe('untyped read failures: permanent ones are terminal at once, transient ones retry', () => {
  const PERMANENT = [
    'public archive for acme/app not found (404)', 'Bad credentials', 'HTTP 401 Unauthorized', 'empty repository',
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

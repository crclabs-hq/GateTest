'use strict';
/**
 * The base-commit load is a refinement (attribution of findings to the change).
 * It is skipped when the head load already lost files to the git host, or the
 * scan deadline has passed, so a struggling or hanging host cannot cost two
 * full loads (a double run past the stuck-row threshold). Behavioural: the real
 * runScan (scan-executor.ts) with a stubbed loadRepoFiles that counts calls.
 *
 *   clean head load            -> base load called (control)
 *   head load with unread > 0  -> base load NOT called; the result carries readCoverage
 *   head load past the deadline-> base load NOT called
 */
const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const { loadTsTree } = require('./helpers/load-ts-tree');

const BASE_SHA = 'b'.repeat(40);
const FILES = [
  { path: 'package.json', content: '{"name":"x","version":"1.0.0"}\n' },
  { path: 'src/a.js', content: 'module.exports = 1;\n' },
];

const state = { calls: [], headExtra: {}, onHead: null };
let runScan;
before(() => {
  ({ runScan } = loadTsTree('app/lib/scan-executor.ts', {
    './db': { getDb: () => { throw new Error('no database in this test'); } },
    './gluecron-client': {
      withoutServerCredential: async (_h, _t, fn) => fn(),
        isGitHostReadError: () => false,
        loadRepoFiles: async (_o, _r, ref) => {
        state.calls.push(ref);
        if (ref !== BASE_SHA && state.onHead) state.onHead();
        return { paths: FILES.map((f) => f.path), fileContents: FILES, truncated: false, ...(ref !== BASE_SHA ? state.headExtra : {}) };
      },
      loadGitlabRepoFiles: async () => { throw new Error('not used'); },
      resolveRepoAuth: async () => ({ token: '', source: 'none' }),
      isRepoNotFound: () => false,
    },
  }));
});

async function scan(headExtra, onHead) {
  state.calls = []; state.headExtra = headExtra; state.onHead = onHead || null;
  const realNow = Date.now;
  try {
    const res = await runScan('https://github.com/acme/x', 'quick', { baseRef: BASE_SHA });
    return { res, calls: [...state.calls] };
  } finally { Date.now = realNow; }
}

describe('base-commit load skip', () => {
  it('control: a clean head load also loads the base', async () => {
    const { calls } = await scan({});
    assert.equal(calls.length, 2);
    assert.equal(calls[1], BASE_SHA);
  });

  it('head load with unread files: the base is not loaded, the result carries readCoverage', async () => {
    const rc = { intended: 2, unread: 1, statuses: { 429: 1 }, unreadPaths: ['src/a.js'] };
    const { res, calls } = await scan({ readCoverage: rc });
    assert.deepEqual(calls.filter((r) => r === BASE_SHA), []);
    assert.deepEqual(res.readCoverage, rc);
  });

  it('control: a head load whose readCoverage has nothing unread still loads the base', async () => {
    const { calls } = await scan({ readCoverage: { intended: 2, unread: 0, statuses: {}, unreadPaths: [] } });
    assert.ok(calls.includes(BASE_SHA));
  });

  it('head load that ran past the deadline: the base is not loaded', async () => {
    const realNow = Date.now;
    const { calls } = await scan({}, () => { Date.now = () => realNow() + 30 * 60_000; });
    assert.deepEqual(calls.filter((r) => r === BASE_SHA), []);
  });
});

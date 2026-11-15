'use strict';
/**
 * runScan (the hosted scan, scan-executor.ts): when the caller supplies a
 * credential (a customer's, or the anonymous one), the BASE-commit load runs
 * under withoutServerCredential exactly like the head load, so no request on
 * either load carries the server's git token. Real client, recording Gluecron
 * transport (every request's Authorization header).
 *
 * Mutation this pins: "the base load uses the server token when a credential is
 * supplied" (drop `withoutServerCredential` from the base load) fails the first
 * test: the base-commit tree request would carry the server token.
 * Control: with no credential (the operator path) the same scan DOES send the
 * server token on head and base, so the assertion cannot pass vacuously.
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { loadTsTree } = require('./helpers/load-ts-tree');
const { loadRecordingClient, setHostEnv, fastClient, GLC } = require('./helpers/recording-host-client');

const BASE_SHA = 'b'.repeat(40);
const CUSTOMER = 'glc_' + 'c'.repeat(64);
let restoreEnv; let savedFetch;
beforeEach(() => { savedFetch = global.fetch; });
afterEach(() => { global.fetch = savedFetch; if (restoreEnv) restoreEnv(); });

async function scan(opts) {
  restoreEnv = setHostEnv({ pat: true });
  const { client, log } = loadRecordingClient({});
  const { runScan } = loadTsTree('app/lib/scan-executor.ts', {
    './db': { getDb: () => { throw new Error('no database in this test'); } },
    './gluecron-client': fastClient(client),
  });
  const res = await runScan('https://gluecron.com/acme/x', 'quick', { baseRef: BASE_SHA, ...opts });
  return { res, log };
}

const treeCalls = (log) => log.gluecronAuth.filter((r) => r.path.includes('/tree/'));

describe('hosted scan with a supplied credential: head and base loads never carry the server token', () => {
  it('customer credential: both tree reads (head and base commit) and every other request carry only the customer token', async () => {
    const { log } = await scan({ credential: { token: CUSTOMER, source: 'customer' } });
    const trees = treeCalls(log);
    assert.ok(trees.length >= 2, `head and base were both loaded (saw ${trees.map((t) => t.path)})`);
    assert.ok(trees.some((t) => t.path.includes(`/tree/${BASE_SHA}`)), 'the base-commit tree was read');
    assert.ok(log.gluecronAuth.length >= 3);
    for (const r of log.gluecronAuth) assert.equal(r.auth, `Bearer ${CUSTOMER}`, `${r.path} carried ${r.auth}`);
    assert.deepEqual(log.github, [], 'a Gluecron-hosted scan never touches GitHub');
  });

  it('anonymous credential: no request to the Gluecron host carries any token', async () => {
    const { log } = await scan({ credential: { token: '', source: 'anonymous' } });
    for (const r of log.gluecronAuth) assert.ok(!r.auth || !r.auth.includes(GLC), `${r.path} carried ${r.auth}`);
    assert.ok(!log.gluecronAuth.some((r) => r.auth === `Bearer ${GLC}`));
  });

  it('CONTROL: with no credential the operator path sends the server token on the head and the base load', async () => {
    const { log } = await scan({});
    const trees = treeCalls(log);
    assert.ok(trees.some((t) => t.path.includes(`/tree/${BASE_SHA}`)), 'the base-commit tree was read');
    assert.ok(trees.length >= 2);
    for (const t of trees) assert.equal(t.auth, `Bearer ${GLC}`);
  });
});

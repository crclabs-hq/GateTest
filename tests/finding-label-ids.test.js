'use strict';
// ADR-025 stage 1: every finding the Merjax callback lists carries a stable findingId
// (src/core/finding-label-id.js, built on rule-identity.js), the store keeps the ids per tenant,
// and an id the store could not keep is never sent.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const ledger = require('./helpers/schema-ledger');
const lib = (f) => require(path.resolve(__dirname, '..', 'website', 'app', 'lib', f));
const { mintFindingIds, scanKeyOf, FINDING_ID_RE } = require('../src/core/finding-label-id');
const { buildGluecronPayload, sendGluecronCallback } = lib('gluecron-callback.js');
const store = lib('scan-finding-ids-store.js');

const SHA = 'a'.repeat(40);
const EVENT = '0f8fad5b-d9cb-469f-a165-70867728950e';
const finding = (over = {}) => ({ module: 'secrets', rule: 'secrets:hardcoded-key', file: 'src/a.js', line: 42, message: 'key', blocking: true, inDiff: true, ...over });
const result = (findings) => ({ totalIssues: findings.length, modules: [{ name: 'secrets', status: 'failed' }], duration: 5, findings, summary: { trust: { mode: 'trusted' } } });
const payloadOf = (findings, over = {}) => buildGluecronPayload({ repository: 'acme/widgets', sha: SHA, scanResult: result(findings), eventId: EVENT, ...over });
const idsOf = (p) => p.blockingInChange.findings.map((f) => f.findingId);

describe('the callback payload names each listed finding', () => {
  it('every listed finding has an opaque f1_ id and findingIdsMinted counts them', () => {
    const p = payloadOf([finding(), finding({ line: 50 }), finding({ file: 'src/b.js' })]);
    assert.equal(p.blockingInChange.findings.length, 3);
    for (const f of p.blockingInChange.findings) assert.match(f.findingId, FINDING_ID_RE);
    assert.equal(p.findingIdsMinted, 3);
    assert.equal(new Set(idsOf(p)).size, 3);
  });

  it('determinism: the same input gives the same ids, twice', () => {
    const list = [finding(), finding({ line: 50 })];
    assert.deepEqual(idsOf(payloadOf(list)), idsOf(payloadOf(list)));
  });

  it('control: a different rule, file, line, scan or head changes the id', () => {
    const base = idsOf(payloadOf([finding()]))[0];
    assert.notEqual(idsOf(payloadOf([finding({ rule: 'secrets:other' })]))[0], base);
    assert.notEqual(idsOf(payloadOf([finding({ file: 'src/z.js' })]))[0], base);
    assert.notEqual(idsOf(payloadOf([finding({ line: 43 })]))[0], base);
    assert.notEqual(idsOf(payloadOf([finding()], { eventId: '1f8fad5b-d9cb-469f-a165-70867728950e' }))[0], base);
    assert.notEqual(idsOf(payloadOf([finding()], { eventId: undefined }))[0], base, 'no event id: scoped by repository@sha');
    assert.notEqual(idsOf(payloadOf([finding()], { eventId: undefined, sha: 'b'.repeat(40) }))[0], idsOf(payloadOf([finding()], { eventId: undefined }))[0], 'the next head gets a new id');
  });

  it('two findings of one rule on one line get two distinct ids; a name that embeds file:line maps to the rule identity', () => {
    const [a, b] = mintFindingIds(scanKeyOf({ eventId: EVENT }), [finding(), finding()]);
    assert.notEqual(a, b);
    const [x] = mintFindingIds('k', [{ rule: 'hardcodedUrl:hardcoded-url:localhost:src/cfg.js:1', file: 'src/cfg.js', line: 1 }]);
    const [y] = mintFindingIds('k', [{ rule: 'hardcodedUrl:hardcoded-url:localhost', file: 'src/cfg.js', line: 1 }]);
    assert.equal(x, y);
  });

  it('a finding past the cap gets no id and truncated says so', () => {
    const many = Array.from({ length: 30 }, (_, i) => finding({ line: i + 1 }));
    const p = payloadOf(many);
    assert.equal(p.blockingInChange.truncated, true);
    assert.equal(p.findingIdsMinted, 25);
    assert.equal(p.blockingInChange.findings.filter((f) => f.findingId).length, 25);
  });

  it('a result with nothing blocking in the change has no id fields at all (key set unchanged)', () => {
    const p = payloadOf([finding({ blocking: false })]);
    assert.ok(!('blockingInChange' in p));
    assert.ok(!('findingIdsMinted' in p));
  });
});

describe('sending: the ids are stored first, and withdrawn if they cannot be', () => {
  const env = { MERJAX_CALLBACK_URL: 'https://merjax.test/hook', MERJAX_CALLBACK_SECRET: 'tok' };
  const send = async (findingIdsStore) => {
    let body = null;
    const fetchImpl = async (_u, init) => { body = JSON.parse(init.body); return { ok: true, status: 200, text: async () => '' }; };
    const origErr = console.error;
    console.error = () => {};
    try { await sendGluecronCallback({ repository: 'acme/widgets', sha: SHA, scanResult: result([finding()]), eventId: EVENT, prNumber: 9, env, fetchImpl, findingIdsStore }); }
    finally { console.error = origErr; }
    return body;
  };

  it('the store receives exactly the ids the host is sent, with tenant, host, sha, pr and trust', async () => {
    let seen = null;
    const body = await send({ recordFindingIds: async (_sql, scan) => { seen = scan; return scan.findings.length; } });
    assert.equal(seen.host, 'gluecron');
    assert.equal(seen.repository, 'acme/widgets');
    assert.equal(seen.sha, SHA);
    assert.equal(seen.prNumber, 9);
    assert.equal(seen.trusted, true);
    assert.deepEqual(seen.findings.map((f) => f.findingId), idsOf(body));
    assert.equal(body.findingIdsMinted, 1);
  });

  it('control: when the store throws, no id is sent and the verdict is still delivered', async () => {
    const body = await send({ recordFindingIds: async () => { throw new Error('db down'); } });
    assert.ok(body, 'the callback was still posted');
    assert.ok(!('findingIdsMinted' in body));
    assert.ok(body.blockingInChange.findings.every((f) => !('findingId' in f)));
    assert.equal(body.blockingInChange.total, 1);
  });
});

describe('the store is scoped by tenant, host and repository', () => {
  beforeEach(() => ledger.at(store.SCHEMA_VERSION));
  afterEach(() => ledger.reset());
  const fakeSql = () => {
    const calls = [];
    const sql = async (strings, ...values) => { calls.push({ text: strings.join('?'), values }); return []; };
    sql.calls = calls;
    return sql;
  };

  it('scopeOf takes the tenant from the repository owner, lowercased', () => {
    assert.deepEqual(store.scopeOf('Gluecron', 'Acme/Widgets'), { tenant: 'acme', host: 'gluecron', repository: 'acme/widgets' });
  });

  it('a read binds tenant, host and repository, never the id alone', async () => {
    const sql = fakeSql();
    await store.readFindingId(sql, { host: 'gluecron', repository: 'acme/widgets', findingId: 'f1_x' });
    const c = sql.calls[0];
    assert.match(c.text, /tenant = \?/);
    assert.match(c.text, /host = \?/);
    assert.match(c.text, /repository = \?/);
    assert.deepEqual(c.values, ['f1_x', 'acme', 'gluecron', 'acme/widgets']);
  });

  it('a write is idempotent (ON CONFLICT DO NOTHING) and carries the scope', async () => {
    const sql = fakeSql();
    await store.recordFindingIds(sql, { host: 'gluecron', repository: 'acme/widgets', sha: SHA, trusted: false, findings: [{ findingId: 'f1_x', rule: 'r', module: 'm', file: 'a', line: 1 }] });
    assert.match(sql.calls[0].text, /ON CONFLICT \(finding_id\) DO NOTHING/);
    assert.ok(sql.calls[0].values.includes('acme'));
  });

  it('control: a database behind the schema throws schema_not_checked and runs zero statements', async () => {
    ledger.at(store.SCHEMA_VERSION - 1);
    const sql = fakeSql();
    await assert.rejects(store.readFindingId(sql, { host: 'gluecron', repository: 'a/b', findingId: 'f1_x' }), (e) => e.code === 'schema_not_checked');
    assert.equal(sql.calls.length, 0);
  });
});

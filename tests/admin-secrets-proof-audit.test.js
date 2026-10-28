'use strict';

// =============================================================================
// GT-F.97 (e) — proof-on-save is audited (ADR-002 stage 1): action `proof`,
// outcome ok | failed | not_checked, never the value. Control pair: the manual
// verify path (which audits itself) writes no proof row; an unconfirmed saved
// value is not_checked even when the probe answered alive.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');

const LIB = path.join(__dirname, '..', 'website', 'app', 'lib', 'secrets');
const { createMemoryAdapter } = require('./helpers/secrets-memory-adapter');
const { createSecretsStore } = require(path.join(LIB, 'store.js'));
const { verifyAuditChain } = require(path.join(LIB, 'audit.js'));
const sc = require(path.join(LIB, 'crypto.js'));
const panel = require(path.join(LIB, 'panel.js'));

const WHO = { actor: 'admin', ip: '203.0.113.9' };

describe('proof-on-save is audited: ok | failed | not_checked, never the value', () => {
  const STRIPE = 'sk_' + 'live_hygiene_fixture_9f8e7d6c5b4a';
  async function saved(name, value) {
    const adapter = createMemoryAdapter({ atomic: true });
    const store = createSecretsStore({ adapter, env: { GATETEST_SECRETS_MASTER_KEY: crypto.randomBytes(32).toString('base64') }, exampleFiles: [] });
    await store.set(name, value, WHO);
    return { adapter, store };
  }
  const answer = (status) => async () => ({ status, text: async () => '' });
  const proofRows = (adapter) => adapter.audit.filter((a) => a.action === 'proof');

  it('alive -> ok, dead -> failed, no definite answer -> not_checked; one row each, no value bytes', async () => {
    const cases = [
      ['alive', answer(200), 'ok'],
      ['dead', answer(401), 'failed'],
      ['cannot-tell (vendor 500)', answer(500), 'not_checked'],
      ['cannot-tell (network error)', async () => { throw new Error('ECONNRESET'); }, 'not_checked'],
    ];
    for (const [label, fetch, outcome] of cases) {
      const { adapter, store } = await saved('STRIPE_SECRET_KEY', STRIPE);
      const r = await panel.verifyOne({ store, name: 'STRIPE_SECRET_KEY', runtimeEnv: {}, fetch, proofAudit: WHO });
      const rows = proofRows(adapter);
      assert.equal(rows.length, 1, label);
      assert.equal(rows[0].outcome, outcome, label);
      assert.equal(rows[0].name, 'STRIPE_SECRET_KEY');
      assert.equal(rows[0].actor, 'admin');
      assert.equal(r.proofAudited, true);
      assert.ok(!JSON.stringify(adapter.audit).includes(STRIPE), `${label}: no value bytes in the trail`);
      assert.equal(verifyAuditChain(await adapter.allAudit()).ok, true, `${label}: chain intact`);
    }
  });

  it('a name with no vendor probe is not_checked, never ok', async () => {
    const { adapter, store } = await saved('CRON_SECRET', 'cron-fixture-value-123456');
    await panel.verifyOne({ store, name: 'CRON_SECRET', runtimeEnv: {}, fetch: answer(200), proofAudit: WHO });
    assert.equal(proofRows(adapter)[0].outcome, 'not_checked');
    assert.match(proofRows(adapter)[0].detail, /liveness=cannot-tell/);
  });

  it('when the saved value cannot be confirmed as the one probed, the row is not_checked even if the runtime value is alive', async () => {
    const { adapter, store } = await saved('STRIPE_SECRET_KEY', STRIPE);
    const unreadable = { ...store, list: async () => { throw new Error('db down'); } };
    const r = await panel.verifyOne({ store: unreadable, name: 'STRIPE_SECRET_KEY', runtimeEnv: { STRIPE_SECRET_KEY: 'sk_' + 'live_runtime_value_aaaaaaaa' }, fetch: answer(200), proofAudit: WHO });
    assert.equal(r.liveness, 'alive', 'control: the probe itself answered alive');
    assert.equal(proofRows(adapter)[0].outcome, 'not_checked');
    assert.match(proofRows(adapter)[0].detail, /saved_value_not_probed/);
  });

  it('control: without proofAudit (the manual verify route, which audits itself) no proof row is written', async () => {
    const { adapter, store } = await saved('STRIPE_SECRET_KEY', STRIPE);
    const r = await panel.verifyOne({ store, name: 'STRIPE_SECRET_KEY', runtimeEnv: {}, fetch: answer(200) });
    assert.equal(r.liveness, 'alive');
    assert.equal('proofAudited' in r, false);
    assert.deepEqual(proofRows(adapter), []);
  });

  it('an audit that cannot be written is reported (proofAudited:false) and never throws', async () => {
    const { adapter, store } = await saved('STRIPE_SECRET_KEY', STRIPE);
    adapter.insertAudit = async () => { throw new Error('db down'); };
    const r = await panel.verifyOne({ store, name: 'STRIPE_SECRET_KEY', runtimeEnv: {}, fetch: answer(200), proofAudit: WHO });
    assert.equal(r.proofAudited, false);
    assert.equal(r.liveness, 'alive');
  });
});

describe('the routes: the proof-on-save audit is wired, and only there', () => {
  const fs = require('node:fs');
  const API = path.join(__dirname, '..', 'website', 'app', 'api', 'admin', 'secrets', '[name]');
  /** The argument object of every verifyOne({ ... }) call in a route source. */
  const verifyCalls = (src) => [...src.matchAll(/verifyOne\(\{([\s\S]*?)\}\)/g)].map((m) => m[1]);

  it('the PUT route passes proofAudit: who to the probe it runs after the response', () => {
    const calls = verifyCalls(fs.readFileSync(path.join(API, 'route.ts'), 'utf8'));
    assert.equal(calls.length, 1, 'control: the PUT route has exactly one probe call');
    assert.match(calls[0], /\bproofAudit:\s*who\b/);
    assert.match(calls[0], /timeoutMs:\s*PROOF_ON_SAVE_TIMEOUT_MS/, 'control: it is the proof-on-save call');
  });

  it('the manual verify route does not pass it: it writes its own `verify` row, so no double audit', () => {
    const src = fs.readFileSync(path.join(API, 'verify', 'route.ts'), 'utf8');
    const calls = verifyCalls(src);
    assert.equal(calls.length, 1);
    assert.doesNotMatch(calls[0], /proofAudit/);
    assert.match(src, /action:\s*"verify"/);
  });
});

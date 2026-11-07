'use strict';
/**
 * ADR-003: the secrets store and the step-up counters run no DDL and FAIL CLOSED when the schema
 * ledger cannot vouch for the tables. A current schema reads, writes and counts; a schema that is
 * behind or unreadable answers not_checked with ZERO statements, and nothing passes: no empty
 * store, no free step-up, no empty rendered env file, no pass in the import script.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const ledger = require('./helpers/schema-ledger');
const { makeTempDir } = require('./helpers/tmp-dir');

const ROOT = path.resolve(__dirname, '..');
const LIB = path.join(ROOT, 'website', 'app', 'lib', 'secrets');
const { createPgAdapter } = require(path.join(LIB, 'store-pg.js'));
const { createSecretsStore } = require(path.join(LIB, 'store.js'));
const { applyNow, buildListing, verifyOne } = require(path.join(LIB, 'panel.js'));
const { migrate, MARKER_FILE } = require(path.join(ROOT, 'scripts', 'deploy', 'import-tallrig-env.js'));
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const ENV = { GATETEST_SECRETS_MASTER_KEY: crypto.randomBytes(32).toString('base64') };
const WHO = { actor: 'admin', ip: '127.0.0.1' };
const notChecked = (e) => e && e.code === 'schema_not_checked';

/** A tagged-template stand-in that counts every statement it is sent and answers a canned row set. */
function countingSql(rows = []) {
  const sql = async () => { sql.sent += 1; return rows; };
  sql.sent = 0;
  return sql;
}

describe('store-pg runs no DDL; the baseline owns the four tables and their indexes', () => {
  it('no CREATE or ALTER in the adapter, and the baseline carries every removed statement', () => {
    assert.doesNotMatch(read('website/app/lib/secrets/store-pg.js'), /CREATE\s+(UNIQUE\s+)?(TABLE|INDEX)|ALTER\s+TABLE/i);
    const baseline = read('website/migrations/schema/0001_baseline.sql').replace(/\s+/g, ' ');
    for (const t of ['platform_secrets', 'platform_secret_audit', 'admin_step_up_attempts', 'platform_secret_history']) {
      assert.match(baseline, new RegExp(`CREATE TABLE IF NOT EXISTS ${t} \\(`));
    }
    assert.match(baseline, /prev_hash TEXT NOT NULL UNIQUE/);
    assert.match(baseline, /UNIQUE \(name, iv\)/);
    assert.match(baseline, /CREATE INDEX IF NOT EXISTS idx_admin_step_up_key_time ON admin_step_up_attempts\(scope_key, attempted_at\)/);
    assert.match(baseline, /CREATE UNIQUE INDEX IF NOT EXISTS idx_admin_step_up_claims ON admin_step_up_attempts\(scope_key\) WHERE scope_key LIKE 'used:%' OR scope_key LIKE 'esc:%'/);
    assert.match(baseline, /CREATE INDEX IF NOT EXISTS idx_platform_secret_history_name ON platform_secret_history\(name, id DESC\)/);
  });
});

describe('the adapter: every method refuses with zero statements when the schema is not checked', () => {
  afterEach(() => ledger.reset());
  const CALLS = {
    listSecrets: (a) => a.listSecrets(),
    getSecret: (a) => a.getSecret('X'),
    upsertSecret: (a) => a.upsertSecret({ name: 'X', ciphertext: 'c', iv: 'i', tag: 't', keyVersion: 'v', fingerprint: 'f', updatedAt: 'now', updatedBy: 'u' }),
    deleteSecret: (a) => a.deleteSecret('X'),
    lastAudit: (a) => a.lastAudit(),
    insertAudit: (a) => a.insertAudit({ at: 'now', actor: 'a', action: 'x', name: null, ip: null, outcome: 'ok', detail: null, prevHash: 'p', hash: 'h' }),
    allAudit: (a) => a.allAudit(),
    countStepUp: (a) => a.countStepUp('k', 'now'),
    listStepUp: (a) => a.listStepUp('k', 'now', 10),
    recordStepUp: (a) => a.recordStepUp('k', 'now'),
    claimStepUp: (a) => a.claimStepUp('used:k', 'now'),
    pushHistory: (a) => a.pushHistory({ name: 'X', ciphertext: 'c', iv: 'i', tag: 't', keyVersion: 'v', fingerprint: 'f' }, 'u', 'now'),
    allHistory: (a) => a.allHistory(),
  };
  for (const [label, arm] of [['behind', () => ledger.at(0)], ['unreadable', () => ledger.unreadable()]]) {
    it(`ledger ${label}: ${Object.keys(CALLS).length} methods reject schema_not_checked and send nothing`, async () => {
      arm();
      const sql = countingSql();
      const adapter = createPgAdapter(sql);
      for (const [name, call] of Object.entries(CALLS)) await assert.rejects(() => call(adapter), notChecked, name);
      assert.equal(sql.sent, 0);
    });
  }
  it('control: a current schema proceeds and reads, writes and counts', async () => {
    ledger.at(1);
    const sql = countingSql([{ id: 1, n: 0 }]);
    const adapter = createPgAdapter(sql);
    for (const [name, call] of Object.entries(CALLS)) await call(adapter).catch((e) => assert.fail(`${name}: ${e && e.message}`));
    assert.ok(sql.sent >= Object.keys(CALLS).length, 'anti-vacuity: statements were sent');
  });
});

describe('step-up fails closed: no free pass, 503 not_checked', () => {
  afterEach(() => ledger.reset());
  const proof = { password: 'whatever', code: '' };

  it('confirmStepUp on a schema that is behind or unreadable refuses; the password is never even tried', async () => {
    for (const arm of [() => ledger.at(0), () => ledger.unreadable()]) {
      arm();
      let tried = 0;
      const sql = countingSql();
      const store = createSecretsStore({ adapter: createPgAdapter(sql), env: ENV });
      await assert.rejects(
        () => store.confirmStepUp({ actor: 'admin', proof, verifyPassword: () => { tried += 1; return true; } }),
        (e) => e.name === 'GuardRefusal' && e.code === 'not_checked' && e.status === 503,
      );
      assert.equal(tried, 0, 'a correct password does not pass when the counters cannot be read');
      assert.equal(sql.sent, 0);
    }
  });
  it('control: a current schema lets a correct password through', async () => {
    ledger.at(1);
    const store = createSecretsStore({ adapter: createPgAdapter(countingSql([{ id: 1, n: 0 }])), env: ENV });
    const verdict = await store.confirmStepUp({ actor: 'admin', proof, verifyPassword: () => true });
    assert.equal(verdict.ok, true);
  });
  it('the routes map it: GuardRefusal not_checked and schema_not_checked both answer 503 not_checked', () => {
    const http = read('website/app/lib/secrets/http.ts');
    assert.match(http, /e\.code === "schema_not_checked"\) return notChecked\(e\.reason\)/);
    assert.match(http, /g\.code === "not_checked"\) return notChecked\(\)/);
    assert.match(http, /error: "not_checked", state: "not_checked"[\s\S]*?503/);
    assert.match(read('website/app/api/admin/secrets/apply/route.ts'), /flagged\.state === "not_checked"\) return notChecked\(flagged\.reason\)/);
    assert.match(read('website/app/api/admin/secrets/audit/route.ts'), /catch \(err\) \{\s*return errorResponse\(err\)/);
    assert.match(read('website/app/api/admin/secrets/route.ts'), /catch \(err\) \{\s*return errorResponse\(err\)/);
  });
});

describe('the panel and the render path', () => {
  afterEach(() => ledger.reset());

  it('apply on a schema that is not checked writes no env file (not even an empty one) and says not_checked', async () => {
    const dir = makeTempDir('gt-secrets-nc-');
    const unitEnvFile = path.join(dir, 'platform.env');
    for (const arm of [() => ledger.at(0), () => ledger.unreadable()]) {
      arm();
      const sql = countingSql();
      const store = createSecretsStore({ adapter: createPgAdapter(sql), env: ENV });
      const out = await applyNow({ store, unitEnvFile, allowRemoving: [], ctx: WHO });
      assert.deepEqual([out.applied, out.reason, out.state, out.count], [false, 'not_checked', 'not_checked', 0]);
      assert.equal(fs.existsSync(unitEnvFile), false, 'no file written');
      assert.deepEqual(fs.readdirSync(dir), [], 'no temp or backup left behind');
      assert.equal(sql.sent, 0);
    }
  });
  it('control: a current schema renders the file', async () => {
    ledger.at(1);
    const dir = makeTempDir('gt-secrets-ok-');
    const unitEnvFile = path.join(dir, 'platform.env');
    const store = createSecretsStore({ adapter: createPgAdapter(countingSql([])), env: ENV });
    const out = await applyNow({ store, unitEnvFile, allowRemoving: [], ctx: WHO });
    assert.equal(out.applied, true);
    assert.equal(fs.existsSync(unitEnvFile), true);
  });
  it('verify on a schema that is not checked refuses before any probe; control: a current schema probes', async () => {
    let probes = 0;
    const fetch = async () => { probes += 1; return { ok: true, status: 200, json: async () => ({}) }; };
    for (const arm of [() => ledger.at(0), () => ledger.unreadable()]) {
      arm();
      const sql = countingSql();
      const store = createSecretsStore({ adapter: createPgAdapter(sql), env: ENV });
      await assert.rejects(() => verifyOne({ store, name: 'RESEND_API_KEY', runtimeEnv: { RESEND_API_KEY: 're_fixture_not_real' }, fetch, timeoutMs: 50 }), notChecked); // gluecron:allow-secret fixture value, never sent
      assert.equal(probes, 0, 'no vendor probe');
      assert.equal(sql.sent, 0);
    }
    ledger.at(1);
    const store = createSecretsStore({ adapter: createPgAdapter(countingSql([])), env: ENV });
    const out = await verifyOne({ store, name: 'RESEND_API_KEY', runtimeEnv: { RESEND_API_KEY: 're_fixture_not_real' }, fetch, timeoutMs: 50 }); // gluecron:allow-secret fixture value, never sent
    assert.ok(['alive', 'dead', 'cannot-tell'].includes(out.liveness), out.liveness);
  });
  it('the listing throws schema_not_checked instead of showing an empty panel', async () => {
    ledger.at(0);
    const store = createSecretsStore({ adapter: createPgAdapter(countingSql()), env: ENV });
    await assert.rejects(() => buildListing({ store, runtimeEnv: {}, appEnv: null, unitEnvFile: path.join(makeTempDir('gt-list-'), 'x.env') }), notChecked);
  });
});

describe('scripts/deploy/import-tallrig-env.js: not_checked, no vault write, no platform.env, no marker', () => {
  afterEach(() => ledger.reset());
  function box() {
    const dir = makeTempDir('gt-import-');
    fs.writeFileSync(path.join(dir, 'tallrig.env'), 'LEGACY_ONLY_NAME=legacy-value-1\n', { mode: 0o600 });
    return { dir, env: { GATETEST_UNIT_ENV_PATH: path.join(dir, 'platform.env') } };
  }
  it('a schema that is behind: state not_checked, nothing written', async () => {
    ledger.at(0);
    const { dir, env } = box();
    const sql = countingSql();
    const r = await migrate({ store: createSecretsStore({ adapter: createPgAdapter(sql), env: ENV }), env });
    assert.deepEqual([r.state, r.reason], ['not_checked', 'schema_not_checked']);
    assert.equal(sql.sent, 0);
    assert.deepEqual(fs.readdirSync(dir).sort(), ['tallrig.env'], 'legacy file kept, no platform.env, no marker');
    assert.ok(!fs.existsSync(path.join(dir, MARKER_FILE)));
  });
  it('control: a current schema imports, renders platform.env and writes the marker', async () => {
    ledger.at(1);
    const { dir, env } = box();
    const rows = [];
    const sql = async (strings, ...values) => {
      const text = strings.join('?');
      if (/FROM platform_secret_audit ORDER BY id DESC LIMIT 1/.test(text)) return [];
      if (/^\s*SELECT \* FROM platform_secrets ORDER BY name/.test(text)) return rows;
      return [{ id: 1 }, values].slice(0, 1);
    };
    const adapter = createPgAdapter(sql);
    adapter.upsertSecretAudited = async (s) => { rows.push({ name: s.name, ciphertext: s.ciphertext, iv: s.iv, tag: s.tag, key_version: s.keyVersion, fingerprint: s.fingerprint }); return true; };
    const store = createSecretsStore({ adapter, env: ENV });
    const r = await migrate({ store, env });
    assert.equal(r.state, 'imported', JSON.stringify(r));
    assert.ok(fs.existsSync(path.join(dir, 'platform.env')));
    assert.ok(fs.existsSync(path.join(dir, MARKER_FILE)));
  });
});

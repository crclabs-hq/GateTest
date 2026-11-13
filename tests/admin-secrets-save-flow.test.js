'use strict';
/**
 * The /admin/secrets save path, run for real (2026-11-05, "i cant add anything
 * to gatetest ... nothing works in secrets"): a Google-session admin steps up
 * with the right password and gets a plain refusal for a wrong one, a secret
 * set through the PUT route reads back and never echoes its value, the name
 * field turns how people type into a valid name (or says exactly what is
 * wrong), Generate fills a visible value, and a failed env-file write is worded.
 * Each assertion has its control beside it.
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { loadTsRoute, WEB } = require('./helpers/load-ts-route');
const { createMemoryAdapter } = require('./helpers/secrets-memory-adapter');
const { makeTempDir } = require('./helpers/tmp-dir');

const LIB = path.join(WEB, 'app', 'lib');
const stepUp = require(path.join(LIB, 'secrets', 'step-up.js'));
const { confirmStepUp } = require(path.join(LIB, 'secrets', 'step-up-flow.js'));
const { createSecretsStore } = require(path.join(LIB, 'secrets', 'store.js'));
const { materialize } = require(path.join(LIB, 'secrets', 'materialize.js'));
const logic = require(path.join(WEB, 'app', 'admin', 'secrets', 'logic.js'));

const PASSWORD = 'google-admin-test-password';
const KEY = crypto.randomBytes(32).toString('base64');
const BINDING = 'customer:' + crypto.createHash('sha256').update('google-session-cookie').digest('hex');
const VALUE = 'round-trip-value-' + crypto.randomBytes(6).toString('hex');
const res = (body, init = {}) => ({ status: init.status ?? 200, body, headers: init.headers || {} });
const json = (b, s = 200, h = {}) => res(b, { status: s, headers: h });

let saved;
before(() => { saved = process.env.GATETEST_ADMIN_PASSWORD; process.env.GATETEST_ADMIN_PASSWORD = PASSWORD; });
after(() => { if (saved === undefined) delete process.env.GATETEST_ADMIN_PASSWORD; else process.env.GATETEST_ADMIN_PASSWORD = saved; });

function world() {
  const adapter = createMemoryAdapter();
  const store = createSecretsStore({ adapter, env: { GATETEST_SECRETS_MASTER_KEY: KEY }, exampleFiles: [] });
  const dir = makeTempDir('secrets-save-');
  const unitEnvFile = path.join(dir, 'platform.env');
  const who = { actor: 'email:craig@example.test', ip: '192.0.2.9' };
  const fakeStore = { ...store, confirmStepUp: (a) => confirmStepUp({ ...a, adapter }) };
  // The REAL freshness check, bound to the Google session's binding.
  const requireAdminAsync = async (req, opts = {}) => {
    if (!opts.fresh) return null;
    const v = stepUp.verifyFreshToken(req.fresh || '', stepUp.freshKey(process.env), BINDING, Date.now());
    return v.ok ? null : json({ error: 'step_up_required', reason: v.reason }, 403);
  };
  const http = {
    requireAdminAsync, actorOfAsync: async () => who, auditQuietly: async () => {},
    errorResponse: (e) => json({ error: e.code || 'store_unavailable' }, e.status || 503), noStoreJson: json,
    openStore: () => fakeStore, storeUnavailable: () => json({ error: 'store_unavailable' }, 503),
    nameParam: async (ctx) => (await ctx.params).name, paths: () => ({ unitEnvFile, appEnvFile: path.join(dir, 'none') }),
  };
  const step = loadTsRoute('app/api/admin/step-up/route.ts', {
    'next/server': { NextResponse: { json: res }, NextRequest: class {} },
    '@/app/lib/admin-auth': { verifyAdminPassword: (pw) => pw === process.env.GATETEST_ADMIN_PASSWORD },
    '@/app/lib/admin-session': { adminStepUpBindingAsync: async () => BINDING },
    '@/app/lib/secrets/http': http,
  });
  const panel = require(path.join(LIB, 'secrets', 'panel.js'));
  const put = loadTsRoute('app/api/admin/secrets/[name]/route.ts', {
    'next/server': { NextRequest: class {}, after: () => {} },
    '@/app/lib/secrets/http': http,
    '@/app/lib/secrets/panel': { applyNow: (d) => panel.applyNow({ ...d, now: Date.now() }), verifyOne: async () => {}, PROOF_ON_SAVE_TIMEOUT_MS: 1 },
    '@/app/lib/secrets/reserved': require(path.join(LIB, 'secrets', 'reserved.js')),
  });
  return { store, dir, unitEnvFile, step, put };
}
const stepReq = (body) => ({ json: async () => body, cookies: { get: () => undefined }, headers: new Headers() });
const putReq = (value, fresh) => ({ json: async () => ({ value }), fresh, cookies: { get: () => undefined }, headers: new Headers() });
const ctx = (name) => ({ params: Promise.resolve({ name }) });
const cookieOf = (r) => /gt_admin_fresh=([^;]+)/.exec(r.headers['Set-Cookie'] || '')?.[1];

describe('step-up then save, as a Google-session admin', () => {
  it('right password: step-up mints a cookie, the PUT stores it, the store reads it back, the response never echoes the value', async () => {
    const w = world();
    const s = await w.step.POST(stepReq({ password: PASSWORD }));
    assert.equal(s.status, 200);
    const r = await w.put.PUT(putReq(VALUE, cookieOf(s)), ctx('MY_SERVICE_TOKEN'));
    assert.equal(r.status, 200);
    assert.equal(r.body.ok, true);
    assert.equal(r.body.apply.applied, true, JSON.stringify(r.body.apply));
    assert.equal(await w.store.get('MY_SERVICE_TOKEN'), VALUE);
    assert.ok(!JSON.stringify(r).includes(VALUE), 'the value must not be echoed');
    assert.ok(fs.readFileSync(w.unitEnvFile, 'utf8').includes('MY_SERVICE_TOKEN='));
    // Control: the same PUT without a cookie is refused and stores nothing.
    const w2 = world();
    const refused = await w2.put.PUT(putReq(VALUE, undefined), ctx('MY_SERVICE_TOKEN'));
    assert.equal(refused.status, 403);
    assert.equal(await w2.store.get('MY_SERVICE_TOKEN'), null);
  });

  it('wrong password: 401 bad_password with plain copy, no cookie, and the next right password still works', async () => {
    const w = world();
    const bad = await w.step.POST(stepReq({ password: 'not-it' }));
    assert.equal(bad.status, 401);
    assert.equal(bad.body.error, 'bad_password');
    assert.equal(bad.headers['Set-Cookie'], undefined);
    assert.match(logic.errorCopy('bad_password', 401), /not correct/);
    const ok = await w.step.POST(stepReq({ password: PASSWORD }));
    assert.equal(ok.status, 200);
  });

  it('no admin password on the server is said as such, never "wrong password" (control: set, it works)', async () => {
    const w = world();
    delete process.env.GATETEST_ADMIN_PASSWORD;
    try {
      const r = await w.step.POST(stepReq({ password: 'anything' }));
      assert.equal(r.status, 503);
      assert.equal(r.body.error, 'admin_password_not_set');
      assert.match(logic.errorCopy('admin_password_not_set', 503), /GATETEST_ADMIN_PASSWORD/);
    } finally {
      process.env.GATETEST_ADMIN_PASSWORD = PASSWORD;
    }
    assert.equal((await w.step.POST(stepReq({ password: PASSWORD }))).status, 200);
  });

  it('a cookie minted for another sign-in is refused, and the panel words why', async () => {
    const w = world();
    const other = stepUp.mintFreshToken(stepUp.freshKey(process.env), 'customer:someone-else').token;
    const r = await w.put.PUT(putReq(VALUE, other), ctx('MY_SERVICE_TOKEN'));
    assert.equal(r.status, 403);
    assert.equal(r.body.reason, 'bad_signature');
    assert.match(logic.errorCopy('step_up_not_carried'), /sign in again/);
    assert.notEqual(logic.errorCopy('step_up_not_carried'), logic.errorCopy('step_up_required'));
  });
});

describe('the Name field', () => {
  it('normalises how people type into a valid name (control: already-valid names are unchanged)', () => {
    for (const [typed, want] of [['my service token', 'MY_SERVICE_TOKEN'], ['my-service.token', 'MY_SERVICE_TOKEN'], ['  openai_key', '_OPENAI_KEY'], ['STRIPE_KEY_2', 'STRIPE_KEY_2']]) {
      assert.equal(logic.normalizeName(typed), want);
    }
    assert.equal(logic.nameProblem(logic.normalizeName('my service token').trim()), null);
    assert.equal(logic.nameProblem('STRIPE_KEY_2'), null);
  });

  it('what cannot be normalised gets a precise message, and the client agrees with the server', () => {
    assert.match(logic.nameProblem('MY$TOKEN'), /Remove: "\$"/);
    assert.match(logic.nameProblem('1TOKEN'), /starts with a capital letter/);
    assert.match(logic.nameProblem('A'), /at least 2/);
    assert.match(logic.nameProblem('A'.repeat(65)), /at most 64/);
    // Same verdicts as the server's checkName, for valid and invalid names alike.
    const { checkName } = require(path.join(LIB, 'secrets', 'reserved.js'));
    for (const n of ['MY_TOKEN', 'A', 'A'.repeat(64), 'A'.repeat(65), '1X', 'my_token', 'A-B']) {
      assert.equal(logic.nameProblem(n) === null, checkName(n).ok || checkName(n).error === 'reserved_name', n);
    }
  });
});

describe('Generate', () => {
  it('produces a 64-character url-safe value, different each time, and the dialog shows it (not masked)', () => {
    const a = logic.generateSecretValue(48);
    assert.match(a, /^[A-Za-z0-9_-]{64}$/);
    assert.notEqual(a, logic.generateSecretValue(48));
    const src = fs.readFileSync(path.join(WEB, 'app', 'admin', 'secrets', 'SetSecretDialog.tsx'), 'utf8');
    const body = /function onGenerate\(\) \{[\s\S]*?\n  \}/.exec(src)[0];
    assert.match(body, /setShowValue\(true\)/);
    assert.doesNotMatch(body, /setShowValue\(false\)/);
    assert.match(src, /was generated and is shown above/);
  });
});

describe('a failed env-file write is worded, not shown raw', () => {
  it('permission denied and read-only say what to check (control: an applied write has no failure copy)', () => {
    const dir = makeTempDir('secrets-ro-');
    const ok = materialize({ entries: [{ name: 'AB_KEY', value: 'v' }], path: path.join(dir, 'platform.env') });
    assert.equal(ok.applied, true);
    assert.equal(logic.applyResultCopy({ applied: true }).ok, true);
    const missing = materialize({ entries: [{ name: 'AB_KEY', value: 'v' }], path: path.join(dir, 'nope', 'platform.env') });
    assert.equal(missing.applied, false);
    assert.match(logic.applyResultCopy(missing).text, /does not exist/);
    for (const reason of ['write_failed: EACCES', 'unit_env_dir_not_writable: EROFS']) {
      const text = logic.applyResultCopy({ applied: false, reason }).text;
      assert.doesNotMatch(text, /write_failed|unit_env_dir/, text);
      assert.match(text, /service/);
    }
  });
});

describe('the step-up retry', () => {
  it('a refusal right after a successful confirmation is marked, a first refusal is not', async () => {
    const refusal = () => Object.assign(new Error('x'), { code: 'step_up_required', reason: 'bad_signature' });
    let calls = 0;
    await assert.rejects(logic.runWithStepUp(async () => { calls++; throw refusal(); }, async () => true), (e) => e.afterStepUp === true);
    assert.equal(calls, 2);
    // Control: the step-up was cancelled, so the first refusal stands unmarked.
    await assert.rejects(logic.runWithStepUp(async () => { throw refusal(); }, async () => false), (e) => e.afterStepUp === undefined);
    // Control: a retry that succeeds returns its value.
    let n = 0;
    assert.equal(await logic.runWithStepUp(async () => { if (n++ === 0) throw refusal(); return 'saved'; }, async () => true), 'saved');
  });
});

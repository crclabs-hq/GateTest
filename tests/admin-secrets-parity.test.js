'use strict';
/**
 * Admin secrets panel at parity with Tallrig's infra secrets panel design
 * (implemented inside GateTest, no runtime call). Every behaviour has a control
 * pair: the thing that must be refused beside the thing that must pass.
 * No database, no network: the in-memory adapter stands in for store-pg.js.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');

const LIB = path.join(__dirname, '..', 'website', 'app', 'lib', 'secrets');
const sc = require(path.join(LIB, 'crypto.js'));
const { createSecretsStore, HISTORY_KEEP } = require(path.join(LIB, 'store.js'));
const guard = require(path.join(LIB, 'reveal-guard.js'));
const { confirmStepUp } = require(path.join(LIB, 'step-up-flow.js'));
const totp = require(path.join(LIB, 'totp.js'));
const stepUpLib = require(path.join(LIB, 'step-up.js'));
const { planHistoryRekey, rekeyHistoryRow } = require(path.join(LIB, 'history-rekey.js'));
const { createMemoryAdapter } = require('./helpers/secrets-memory-adapter');

const KEY_A = crypto.randomBytes(32).toString('base64');
const KEY_B = crypto.randomBytes(32).toString('hex');
const NO_EX = { exampleFiles: [] };
const env = (extra = {}) => ({ GATETEST_SECRETS_MASTER_KEY: KEY_A, ...extra });
const WHO = { actor: 'admin', ip: '203.0.113.9' };
const T0 = Date.parse('2026-10-31T12:00:00.000Z');
const MIN = 60 * 1000;

function makeStore(opts = {}, deps = {}) {
  const adapter = createMemoryAdapter({ atomic: true, ...opts });
  let t = T0;
  const store = createSecretsStore({ adapter, env: env(), exampleFiles: [], now: () => t, ...deps });
  return { adapter, store, at: (ms) => { t = ms; } };
}

/** A pre-parity (v1, name-only AAD) row, built by hand the way the old build wrote it. */
function legacyRow(name, value, keyB64 = KEY_A) {
  const ring = sc.loadKeyring({ GATETEST_SECRETS_MASTER_KEY: keyB64 }, NO_EX);
  const id = ring.writeVersion.slice(3);
  const key = ring.keyFor(ring.writeVersion);
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(`gatetest-secret:v1:${name}`, 'utf8'));
  const ct = Buffer.concat([c.update(value, 'utf8'), c.final()]);
  return { name, ciphertext: ct.toString('base64'), iv: iv.toString('base64'), tag: c.getAuthTag().toString('base64'), keyVersion: `v1:${id}`, fingerprint: sc.fingerprint(value), updatedAt: new Date(T0).toISOString(), updatedBy: 'old' };
}

describe('envelope: the AAD binds the secret name AND the key version (psv2 parity)', () => {
  it('swapped ciphertext between names fails; the right name decrypts (control)', () => {
    const ring = sc.loadKeyring(env(), NO_EX);
    const a = sc.encrypt(ring, 'NAME_A', 'value-a-only-1234');
    assert.equal(sc.decrypt(ring, 'NAME_A', a), 'value-a-only-1234');
    assert.throws(() => sc.decrypt(ring, 'NAME_B', a), (e) => e.name === 'DecryptFailed');
  });

  it('a v2 row relabelled v1 (or v1 relabelled v2) fails: the version picks the AAD, never a retry', () => {
    const ring = sc.loadKeyring(env(), NO_EX);
    const v2 = sc.encrypt(ring, 'X_TOKEN', 'v2-value-abcdef');
    const id = v2.keyVersion.slice(3);
    assert.throws(() => sc.decrypt(ring, 'X_TOKEN', { ...v2, keyVersion: `v1:${id}` }), (e) => e.name === 'DecryptFailed');
    const v1 = legacyRow('X_TOKEN', 'v1-value-abcdef');
    assert.equal(sc.decrypt(ring, 'X_TOKEN', v1), 'v1-value-abcdef', 'control: a genuine v1 row still reads');
    assert.throws(() => sc.decrypt(ring, 'X_TOKEN', { ...v1, keyVersion: `v2:${id}` }), (e) => e.name === 'DecryptFailed');
  });

  it('every write is v2; a v1 row upgrades on its next set and the old value is kept in history', async () => {
    const { adapter, store } = makeStore();
    await adapter.upsertSecret(legacyRow('Y_TOKEN', 'old-value-1234567'));
    assert.match((await adapter.getSecret('Y_TOKEN')).keyVersion, /^v1:/);
    assert.equal(await store.reveal('Y_TOKEN', WHO), 'old-value-1234567');
    await store.set('Y_TOKEN', 'new-value-1234567', WHO);
    assert.match((await adapter.getSecret('Y_TOKEN')).keyVersion, /^v2:/);
    assert.equal((await store.history('Y_TOKEN')).length, 1);
  });
});

describe('value history with restore', () => {
  it('a change keeps the replaced value; restore puts it back and keeps the one it replaced', async () => {
    const { store } = makeStore();
    await store.set('H_TOKEN', 'first-value-abcdef', WHO);
    assert.deepEqual(await store.history('H_TOKEN'), [], 'control: nothing replaced yet');
    await store.set('H_TOKEN', 'second-value-abcdef', WHO);
    const [v] = await store.history('H_TOKEN');
    assert.equal(v.fingerprint, sc.fingerprint('first-value-abcdef'));
    assert.equal(v.restorable, true);
    assert.ok(!JSON.stringify(v).includes('first-value'), 'history lists fingerprints, never values');
    await store.restore('H_TOKEN', v.id, WHO);
    assert.equal(await store.reveal('H_TOKEN', WHO), 'first-value-abcdef');
    const after = await store.history('H_TOKEN');
    assert.equal(after.length, 1);
    assert.equal(after[0].fingerprint, sc.fingerprint('second-value-abcdef'), 'the restore is itself undoable');
  });

  it('writing the same value again keeps nothing; delete keeps the value so it can be restored', async () => {
    const { store } = makeStore();
    await store.set('D_TOKEN', 'same-value-abcdef', WHO);
    await store.set('D_TOKEN', 'same-value-abcdef', WHO);
    assert.equal((await store.history('D_TOKEN')).length, 0);
    await store.remove('D_TOKEN', WHO);
    const [v] = await store.history('D_TOKEN');
    await store.restore('D_TOKEN', v.id, WHO);
    assert.equal(await store.reveal('D_TOKEN', WHO), 'same-value-abcdef');
  });

  it('keeps only the last HISTORY_KEEP versions', async () => {
    const { store } = makeStore();
    for (let i = 0; i <= HISTORY_KEEP + 3; i += 1) await store.set('K_TOKEN', `value-number-${i}-abcdef`, WHO);
    assert.equal((await store.history('K_TOKEN')).length, HISTORY_KEEP);
  });

  it('fails closed: if the old value cannot be kept, nothing is changed (control: it works when history is up)', async () => {
    const down = makeStore({ failHistory: true });
    await down.store.set('F_TOKEN', 'original-value-abc', WHO);
    await assert.rejects(down.store.set('F_TOKEN', 'replacement-abc-123', WHO), (e) => e.reason === 'history_unavailable');
    assert.equal(await down.store.reveal('F_TOKEN', WHO), 'original-value-abc');
    await assert.rejects(down.store.remove('F_TOKEN', WHO), (e) => e.reason === 'history_unavailable');
    assert.equal((await down.adapter.getSecret('F_TOKEN')).name, 'F_TOKEN', 'the row survived');
    const up = makeStore();
    await up.store.set('F_TOKEN', 'original-value-abc', WHO);
    await up.store.set('F_TOKEN', 'replacement-abc-123', WHO);
  });

  it('restore is audited as `restore`; an unknown or foreign history id is refused', async () => {
    const { store, adapter } = makeStore();
    await store.set('R_TOKEN', 'aaaa-value-123456', WHO);
    await store.set('R_TOKEN', 'bbbb-value-123456', WHO);
    await store.set('OTHER_TOKEN', 'cccc-value-123456', WHO);
    await store.set('OTHER_TOKEN', 'dddd-value-123456', WHO);
    const [mine] = await store.history('R_TOKEN');
    const [theirs] = await store.history('OTHER_TOKEN');
    await assert.rejects(store.restore('R_TOKEN', theirs.id, WHO), (e) => e.code === 'not_found', 'another secret\'s version is not restorable here');
    await assert.rejects(store.restore('R_TOKEN', 'x', WHO), (e) => e.code === 'invalid_history_id');
    await store.restore('R_TOKEN', mine.id, WHO);
    assert.ok(adapter.audit.some((a) => a.action === 'restore' && a.name === 'R_TOKEN' && a.outcome === 'ok'));
  });

  it('the history sweep moves a v1 kept version onto v2 under the write key (control: a v2 one is left alone)', async () => {
    const { adapter } = makeStore();
    const ring = sc.loadKeyring(env(), NO_EX);
    const old = legacyRow('S_TOKEN', 'kept-old-value-123');
    await adapter.pushHistory(old, 'admin', new Date(T0).toISOString());
    const fresh = { ...sc.encrypt(ring, 'S_TOKEN', 'kept-new-value-123'), name: 'S_TOKEN', fingerprint: 'f' };
    await adapter.pushHistory(fresh, 'admin', new Date(T0).toISOString());
    const plan = planHistoryRekey(await adapter.allHistory(), ring);
    assert.equal(plan.length, 1);
    assert.equal(await rekeyHistoryRow(adapter, ring, plan[0], false), 'pending');
    assert.equal(await rekeyHistoryRow(adapter, ring, plan[0], true), 'rekeyed');
    assert.match((await adapter.getHistory('S_TOKEN', plan[0].id)).keyVersion, /^v2:/);
    assert.equal(sc.decrypt(ring, 'S_TOKEN', await adapter.getHistory('S_TOKEN', plan[0].id)), 'kept-old-value-123');
  });
});

describe('reveal limits: 10 per 10 minutes, then refused; audit down means refused', () => {
  it('the 10th reveal succeeds, the 11th is refused with a retry time, and it frees as the window moves', async () => {
    const { store, at } = makeStore();
    await store.set('L_TOKEN', 'limit-value-123456', WHO);
    for (let i = 1; i <= 10; i += 1) assert.equal(await store.reveal('L_TOKEN', WHO), 'limit-value-123456', `reveal ${i}`);
    await assert.rejects(store.reveal('L_TOKEN', WHO), (e) => e.name === 'GuardRefusal' && e.code === 'rate_limited' && e.status === 429 && e.retryAfter > 0);
    at(T0 + 11 * MIN);
    assert.equal(await store.reveal('L_TOKEN', WHO), 'limit-value-123456', 'control: the budget frees after the window');
  });

  it('a name that does not exist does not spend the budget', async () => {
    const { store } = makeStore();
    await store.set('E_TOKEN', 'exists-value-123456', WHO);
    for (let i = 0; i < 12; i += 1) await assert.rejects(store.reveal('MISSING_TOKEN', WHO), (e) => e.code === 'not_found');
    assert.equal(await store.reveal('E_TOKEN', WHO), 'exists-value-123456');
  });

  it('audit down: the reveal is refused and no value leaves (control: audit up reveals)', async () => {
    const { store, adapter } = makeStore();
    await store.set('A_TOKEN', 'audited-value-12345', WHO);
    assert.equal(await store.reveal('A_TOKEN', WHO), 'audited-value-12345');
    adapter.insertAudit = async () => { throw new Error('audit down'); };
    await assert.rejects(store.reveal('A_TOKEN', WHO), (e) => e.name === 'StoreUnavailable' && e.reason === 'audit_unavailable');
  });

  it('the grant is counted before decrypt, and an unwritable counter refuses (fail closed)', async () => {
    const { store, adapter } = makeStore();
    await store.set('C_TOKEN', 'counted-value-12345', WHO);
    adapter.recordStepUp = async () => { throw new Error('counter down'); };
    await assert.rejects(store.reveal('C_TOKEN', WHO), (e) => e.name === 'GuardRefusal' && e.code === 'limits_unavailable' && e.status === 503);
  });
});

describe('step-up: password, authenticator or recovery code (a recent sign-in is not a proof)', () => {
  const SEED = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ'; // RFC 6238 test seed "12345678901234567890"
  const verifyPassword = (pw) => pw === 'correct horse';
  const run = (adapter, proof, extra = {}) => confirmStepUp({ adapter, actor: 'admin', now: T0, proof, verifyPassword, env: { GATETEST_ADMIN_TOTP_SECRET: SEED, ...(extra.env || {}) }, alert: extra.alert, ...extra.rest });

  it('RFC 6238 vector: the 59 s code is 287082 (control: a wrong code is null)', () => {
    assert.equal(totp.verifyTotp(SEED, '287082', 59 * 1000), Math.floor(59 / 30));
    assert.equal(totp.verifyTotp(SEED, '287083', 59 * 1000), null);
    assert.equal(totp.verifyTotp(SEED, '28708', 59 * 1000), null);
  });

  it('password: right passes, wrong fails and is counted, no proof at all is step_up_required and uncounted', async () => {
    const adapter = createMemoryAdapter();
    assert.deepEqual(await run(adapter, { password: 'correct horse' }), { ok: true, via: 'password' });
    assert.equal(adapter.stepUps.length, 0, 'a success erases its own pending row');
    assert.deepEqual(await run(adapter, { password: 'nope' }), { ok: false, error: 'bad_password' });
    assert.equal(adapter.stepUps.length, 1, 'the failure row is the counter');
    assert.deepEqual(await run(adapter, {}), { ok: false, error: 'step_up_required' });
    assert.equal(adapter.stepUps.length, 1);
  });

  it('a recent sign-in is NOT a proof: even a flag saying so changes nothing (control: the password still passes)', async () => {
    const adapter = createMemoryAdapter();
    assert.equal(stepUpLib.isRecentSignIn, undefined, 'the recent-sign-in helper is gone');
    assert.deepEqual(await run(adapter, { recentSignIn: true }), { ok: false, error: 'step_up_required' });
    assert.deepEqual(await run(adapter, {}), { ok: false, error: 'step_up_required' });
    assert.deepEqual(await run(adapter, { recentSignIn: true, password: 'correct horse' }), { ok: true, via: 'password' });
  });

  it('an authenticator code works once (replay refused); the next step\'s code works', async () => {
    const adapter = createMemoryAdapter();
    const nowMs = 59 * 1000;
    const ok = await confirmStepUp({ adapter, actor: 'admin', now: nowMs, proof: { code: '287082' }, verifyPassword, env: { GATETEST_ADMIN_TOTP_SECRET: SEED } });
    assert.deepEqual(ok, { ok: true, via: 'totp' });
    const replay = await confirmStepUp({ adapter, actor: 'admin', now: nowMs + 1000, proof: { code: '287082' }, verifyPassword, env: { GATETEST_ADMIN_TOTP_SECRET: SEED } });
    assert.deepEqual(replay, { ok: false, error: 'step_up_failed' });
  });

  it('a recovery code works exactly once', async () => {
    const adapter = createMemoryAdapter();
    const code = 'abcd-efgh-2345';
    const list = `${'0'.repeat(64)},${totp.recoveryHash(code)}`;
    const e = { GATETEST_ADMIN_RECOVERY_CODES: list };
    assert.deepEqual(await run(adapter, { code }, { env: e }), { ok: true, via: 'recovery' });
    assert.deepEqual(await run(adapter, { code }, { env: e }), { ok: false, error: 'step_up_failed' });
    assert.deepEqual(await run(adapter, { code: 'wrong-wrong-0000' }, { env: e }), { ok: false, error: 'step_up_failed' });
  });

  it('5 failures per 10 minutes: the 6th attempt is refused WITHOUT checking the password (control: the 5th is checked)', async () => {
    const adapter = createMemoryAdapter();
    let checked = 0;
    const spy = (pw) => { checked += 1; return pw === 'correct horse'; };
    const go = (pw) => confirmStepUp({ adapter, actor: 'admin', now: T0, proof: { password: pw }, verifyPassword: spy, env: {} });
    for (let i = 0; i < 5; i += 1) assert.deepEqual(await go('wrong'), { ok: false, error: 'bad_password' });
    assert.equal(checked, 5);
    await assert.rejects(go('correct horse'), (e) => e.name === 'GuardRefusal' && e.code === 'too_many_failed' && e.status === 429);
    assert.equal(checked, 5, 'a capped caller costs no verification and gets no oracle');
    const later = await confirmStepUp({ adapter, actor: 'admin', now: T0 + 11 * MIN, proof: { password: 'correct horse' }, verifyPassword: spy, env: {} });
    assert.equal(later.ok, true, 'control: the cap frees after the window');
  });

  it('a failure row that cannot be written refuses the attempt (fail closed)', async () => {
    const adapter = createMemoryAdapter();
    adapter.recordStepUp = async () => { throw new Error('down'); };
    await assert.rejects(run(adapter, { password: 'correct horse' }), (e) => e.code === 'limits_unavailable' && e.status === 503);
  });
});

describe('escalation: capped in 3 windows within 24 h locks step-up and reveal for 24 h, and alarms once', () => {
  const failures = (starts) => starts.flatMap((s) => [0, 1, 2, 3, 4].map((i) => new Date(s + i * 1000).toISOString()));

  it('pure: 3 capped windows inside 24 h fire; 2 do not; 3 spread over 3 days do not', () => {
    const h = 60 * MIN;
    assert.notEqual(guard.evaluateEscalation(failures([T0, T0 + 11 * MIN, T0 + 22 * MIN])).escalatedAt, null);
    assert.equal(guard.evaluateEscalation(failures([T0, T0 + 11 * MIN])).escalatedAt, null);
    assert.equal(guard.evaluateEscalation(failures([T0, T0 + 30 * h, T0 + 60 * h])).escalatedAt, null);
    assert.equal(guard.evaluateEscalation(failures([T0]).slice(0, 4)).cappedWindows, 0, 'control: 4 failures never cap');
  });

  it('three capped windows lock the right password out for 24 h; the alert goes out once; it ends after 24 h', async () => {
    const adapter = createMemoryAdapter();
    const alerts = [];
    const alert = async (t) => { alerts.push(t); };
    const verifyPassword = (pw) => pw === 'correct horse';
    const at = (ms, pw) => confirmStepUp({ adapter, actor: 'admin', now: ms, proof: { password: pw }, verifyPassword, env: {}, alert });
    for (const start of [T0, T0 + 11 * MIN, T0 + 22 * MIN]) {
      for (let i = 0; i < 5; i += 1) await at(start + i * 1000, 'wrong');
    }
    const during = T0 + 23 * MIN;
    await assert.rejects(at(during, 'correct horse'), (e) => e.code === 'locked' && e.status === 429 && e.retryAfter > 3600);
    await assert.rejects(at(during + MIN, 'correct horse'), (e) => e.code === 'locked');
    assert.equal(alerts.length, 1, 'one alert per escalation');
    assert.match(alerts[0], /CRITICAL/);
    assert.ok(!/correct horse|wrong/.test(alerts[0]), 'no credential in the alert');
    assert.deepEqual(await at(T0 + 22 * MIN + 25 * 60 * MIN, 'correct horse'), { ok: true, via: 'password' }, 'control: the lock ends');
  });

  it('a locked actor cannot reveal either, even with a fresh cookie', async () => {
    const { store, adapter } = makeStore();
    await store.set('Z_TOKEN', 'locked-value-123456', WHO);
    const key = `fail:${guard.actorKey('admin')}`;
    for (const s of [T0, T0 + 11 * MIN, T0 + 22 * MIN]) for (let i = 0; i < 5; i += 1) adapter.stepUps.push({ id: 900 + adapter.stepUps.length, key, at: new Date(s + i * 1000).toISOString() });
    const lockedStore = createSecretsStore({ adapter, env: env(), exampleFiles: [], now: () => T0 + 23 * MIN });
    await assert.rejects(lockedStore.reveal('Z_TOKEN', WHO), (e) => e.code === 'locked');
    const other = await lockedStore.reveal('Z_TOKEN', { actor: 'github:someone-else', ip: '203.0.113.9' });
    assert.equal(other, 'locked-value-123456', 'control: the lock is per actor');
  });
});

describe('per-row audit trail', () => {
  it('listAudit(name) returns only that secret\'s rows (control: without a name, all)', async () => {
    const { store } = makeStore();
    await store.set('P_ONE', 'one-value-123456789', WHO);
    await store.set('P_TWO', 'two-value-123456789', WHO);
    const mine = await store.listAudit(50, 'P_ONE');
    assert.ok(mine.length > 0 && mine.every((r) => r.name === 'P_ONE'));
    const all = await store.listAudit(50);
    assert.ok(all.some((r) => r.name === 'P_TWO'));
  });
});

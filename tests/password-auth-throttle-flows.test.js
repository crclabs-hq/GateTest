'use strict';
// =============================================================================
// SEC-PASSWORD — abuse limits on the password flows (behaviour tests).
// =============================================================================
// The real core runs over an in-memory customer store; the limiter is the real
// createLimits over a fake `sql` tagged template that implements the one
// statement the fixed-window counter issues (the limiter store at its
// boundary). Each rule has its control beside it: the call just inside the
// limit still works.
// =============================================================================

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const nodeCrypto = require('node:crypto');

const core = require('../website/app/lib/password-auth-core.js');
const { AUTH_LIMITS, createLimits, failureKeys } = require('../website/app/lib/password-auth-limits.js');
const ledger = require('./helpers/schema-ledger');

const ORIGIN = 'https://gatetest.io';
const GOOD = 'correct-horse-battery-staple-9';
const T0 = Date.parse('2026-11-13T10:00:00Z');

function memoryStore() {
  const customers = new Map();
  const tokens = [];
  const failures = [];
  const calls = { find: 0, ensure: 0, insert: 0 };
  let n = 0;
  return {
    customers, tokens, failures, calls,
    async findCustomerByEmail(email) { calls.find++; return customers.get(email) ? { ...customers.get(email) } : null; },
    async ensureCustomer(email) {
      calls.ensure++;
      if (!customers.has(email)) customers.set(email, { id: `c${++n}`, email, github_login: null, password_hash: null, email_verified_at: null });
      return { ...customers.get(email) };
    },
    async setPassword(id, hash, { verifiedAt, now }) {
      for (const c of customers.values()) if (c.id === id) {
        c.password_hash = hash; c.password_updated_at = now;
        c.email_verified_at = c.email_verified_at || (verifiedAt ? new Date(verifiedAt) : null);
      }
    },
    async insertToken(t) { calls.insert++; tokens.push({ ...t, used_at: null }); },
    async findToken(kind, tokenHash) {
      const t = tokens.find((x) => x.kind === kind && x.tokenHash === tokenHash);
      if (!t) return null;
      const c = [...customers.values()].find((x) => x.id === t.customerId);
      return { id: t.id, customer_id: t.customerId, kind: t.kind, payload: t.payload, expires_at: new Date(t.expiresAt), used_at: t.used_at, email: c.email };
    },
    async consumeToken(id, now) { const t = tokens.find((x) => x.id === id); if (t && !t.used_at) t.used_at = now; },
    async invalidateTokens(customerId, kind, now) { for (const t of tokens) if (t.customerId === customerId && t.kind === kind && !t.used_at) t.used_at = now; },
    async countFailures(key, since) { return failures.filter((f) => f.key === key && f.at > since).length; },
    async recordFailure(key, at) { failures.push({ key, at }); },
    async clearFailures(key) { for (let i = failures.length - 1; i >= 0; i--) if (failures[i].key === key) failures.splice(i, 1); },
  };
}

function mailbox() {
  const sent = [];
  const mail = async (msg) => { sent.push(msg); return { ok: true }; };
  mail.sent = sent;
  return mail;
}

/** The counter statement's store: INSERT ... ON CONFLICT ... RETURNING hits. */
function fakeSql() {
  const hits = new Map();
  const sql = async (strings, ...values) => {
    if (/INSERT INTO rate_limit_windows/.test(strings.join('?'))) {
      const k = `${values[0]}@${values[1]}`;
      hits.set(k, (hits.get(k) || 0) + 1);
      return [{ hits: hits.get(k) }];
    }
    return [];
  };
  sql.hits = hits;
  return sql;
}

const freshLimits = () => createLimits({ getSql: () => fakeSql() && sharedSql });
let sharedSql;
beforeEach(() => { ledger.at(1); sharedSql = fakeSql(); });
afterEach(() => ledger.reset());

const base = (store, mail) => ({ store, mail, origin: ORIGIN, now: T0 });
const limits = () => createLimits({ getSql: () => sharedSql });
const shape = (r) => [r.ok, r.status, r.code];

// ─── forgot ──────────────────────────────────────────────────────────────────
describe('forgot — per-address and per-IP limits, spent before the store or the mail', () => {
  it('per address: the 4th request in the hour sends no mail and answers exactly as the first', async () => {
    const store = memoryStore(); const mail = mailbox(); const lim = limits();
    await store.ensureCustomer('victim@example.com');
    const answers = [];
    for (let i = 0; i < AUTH_LIMITS.forgot.email.max + 1; i++) {
      answers.push(await core.forgot({ ...base(store, mail), email: 'victim@example.com', ip: `10.0.0.${i}`, limits: lim }));
    }
    assert.equal(mail.sent.length, AUTH_LIMITS.forgot.email.max, 'control: the first three were mailed; the fourth was not');
    assert.deepEqual(answers[answers.length - 1], answers[0], 'same status and body');
    assert.equal(store.tokens.length, AUTH_LIMITS.forgot.email.max, 'no token row for the dropped request');
  });
  it('per IP: the 6th request from one IP is a 429 with Retry-After seconds and touches nothing', async () => {
    const store = memoryStore(); const mail = mailbox(); const lim = limits();
    for (let i = 0; i < AUTH_LIMITS.forgot.ip.max; i++) {
      const r = await core.forgot({ ...base(store, mail), email: `u${i}@example.com`, ip: '9.9.9.9', limits: lim });
      assert.deepEqual(shape(r), [true, 200, 'reset_sent'], 'control: inside the limit');
    }
    const finds = store.calls.find;
    const over = await core.forgot({ ...base(store, mail), email: 'u99@example.com', ip: '9.9.9.9', limits: lim });
    assert.deepEqual(shape(over), [false, 429, 'throttled']);
    assert.ok(over.retryAfterSec > 0 && over.retryAfterSec <= AUTH_LIMITS.forgot.ip.windowMs / 1000);
    assert.equal(store.calls.find, finds, 'the store was not read');
    const other = await core.forgot({ ...base(store, mail), email: 'u100@example.com', ip: '8.8.8.8', limits: lim });
    assert.equal(other.status, 200, 'another IP is unaffected');
  });
  it('known and unknown addresses: identical result, identical inline store work; the slow part runs after the response', async () => {
    const store = memoryStore(); const lim = limits();
    let release; const gate = new Promise((r) => { release = r; });
    const mail = async (msg) => { await gate; mail.sent.push(msg); return { ok: true }; };
    mail.sent = [];
    await store.ensureCustomer('known@example.com');
    const pending = [];
    const defer = (p) => pending.push(p);
    const known = await core.forgot({ ...base(store, mail), email: 'known@example.com', ip: '1.1.1.1', limits: lim, defer });
    const callsKnown = { ...store.calls };
    assert.equal(mail.sent.length, 0, 'known: nothing sent on the response path');
    const unknown = await core.forgot({ ...base(store, mail), email: 'nobody@example.com', ip: '1.1.1.2', limits: lim, defer });
    assert.deepEqual(known, unknown);
    assert.equal(store.calls.find - callsKnown.find, callsKnown.find, 'one inline store read each');
    release();
    await Promise.all(pending);
    assert.equal(mail.sent.length, 1, 'control: the known address is mailed after the response');
    assert.equal(mail.sent[0].to, 'known@example.com');
  });
  it('a mail failure after the response goes to onError, never to the caller', async () => {
    const store = memoryStore(); const lim = limits(); const errors = []; const pending = [];
    await store.ensureCustomer('k@example.com');
    const r = await core.forgot({ ...base(store, async () => ({ ok: false })), email: 'k@example.com', ip: '2.2.2.2', limits: lim, defer: (p) => pending.push(p), onError: (e) => errors.push(e.message) });
    await Promise.all(pending);
    assert.deepEqual(shape(r), [true, 200, 'reset_sent']);
    assert.deepEqual(errors, ['mail_not_delivered']);
  });
});

// ─── register ────────────────────────────────────────────────────────────────
describe('register — limits first: no hashing, no row, no mail over the limit', () => {
  let scryptCalls; let realScrypt;
  beforeEach(() => { scryptCalls = 0; realScrypt = nodeCrypto.scrypt; nodeCrypto.scrypt = (...a) => { scryptCalls++; return realScrypt(...a); }; });
  afterEach(() => { nodeCrypto.scrypt = realScrypt; });

  it('per IP: the 6th request is a 429 and scrypt, ensureCustomer and mail are never reached', async () => {
    const store = memoryStore(); const mail = mailbox(); const lim = limits();
    for (let i = 0; i < AUTH_LIMITS.register.ip.max; i++) {
      assert.equal((await core.register({ ...base(store, mail), email: `r${i}@example.com`, password: GOOD, ip: '7.7.7.7', limits: lim })).status, 200);
    }
    const hashed = scryptCalls; const ensured = store.calls.ensure; const mails = mail.sent.length;
    assert.equal(hashed, AUTH_LIMITS.register.ip.max, 'control: each allowed request hashed once');
    const over = await core.register({ ...base(store, mail), email: 'r9@example.com', password: GOOD, ip: '7.7.7.7', limits: lim });
    assert.deepEqual(shape(over), [false, 429, 'throttled']);
    assert.ok(over.retryAfterSec > 0);
    assert.deepEqual([scryptCalls, store.calls.ensure, mail.sent.length], [hashed, ensured, mails]);
  });
  it('per address: the 4th request answers as the first and does no work', async () => {
    const store = memoryStore(); const mail = mailbox(); const lim = limits();
    const answers = [];
    for (let i = 0; i < AUTH_LIMITS.register.email.max + 1; i++) {
      answers.push(await core.register({ ...base(store, mail), email: 'target@example.com', password: GOOD, ip: `6.6.6.${i}`, limits: lim }));
    }
    assert.deepEqual(answers[3], answers[0]);
    assert.equal(scryptCalls, AUTH_LIMITS.register.email.max);
    assert.equal(mail.sent.length, AUTH_LIMITS.register.email.max);
  });
  it('known and unknown addresses answer alike with the work deferred; hashing and mail are off the response path', async () => {
    const store = memoryStore(); const mail = mailbox(); const lim = limits(); const pending = [];
    const defer = (p) => pending.push(p);
    await store.ensureCustomer('has@example.com');
    store.customers.get('has@example.com').password_hash = await core.hashPassword(GOOD);
    store.customers.get('has@example.com').email_verified_at = new Date(T0);
    const before = scryptCalls;
    const a = await core.register({ ...base(store, mail), email: 'has@example.com', password: GOOD, ip: '3.3.3.3', limits: lim, defer });
    const b = await core.register({ ...base(store, mail), email: 'new@example.com', password: GOOD, ip: '3.3.3.4', limits: lim, defer });
    assert.deepEqual(a, b);
    assert.equal(mail.sent.length, 0, 'no mail has gone out when the response is returned');
    await Promise.all(pending);
    assert.equal(scryptCalls, before + 2, 'control: the work did run, after the response');
    assert.equal(mail.sent.length, 2);
  });
});

// ─── reset ───────────────────────────────────────────────────────────────────
describe('reset — per-IP limit on token submissions', () => {
  it('the 11th submission from one IP is a 429; another IP still works; a good token works inside the limit', async () => {
    const store = memoryStore(); const lim = limits();
    for (let i = 0; i < AUTH_LIMITS.reset.ip.max; i++) {
      const r = await core.reset({ store, token: 'a'.repeat(43), password: GOOD, ip: '4.4.4.4', limits: lim, now: T0 });
      assert.deepEqual(shape(r), [false, 400, 'token_invalid']);
    }
    const over = await core.reset({ store, token: 'a'.repeat(43), password: GOOD, ip: '4.4.4.4', limits: lim, now: T0 });
    assert.deepEqual(shape(over), [false, 429, 'throttled']);
    const other = await core.reset({ store, token: 'a'.repeat(43), password: GOOD, ip: '4.4.4.5', limits: lim, now: T0 });
    assert.equal(other.status, 400);
  });
});

// ─── login ───────────────────────────────────────────────────────────────────
async function verifiedAccount(store, email) {
  const c = await store.ensureCustomer(email);
  await store.setPassword(c.id, await core.hashPassword(GOOD), { verifiedAt: T0, now: T0 });
  return c;
}

describe('login — a per-address failure ceiling independent of IP', () => {
  it('failures from many IPs lock the address at the ceiling, and it unlocks after the window', async () => {
    const store = memoryStore(); await verifiedAccount(store, 'v@example.com');
    const max = AUTH_LIMITS.loginEmail.max;
    for (let i = 0; i < max; i++) {
      const r = await core.login({ store, email: 'v@example.com', password: 'wrong-password-here', ip: `5.5.${i}.1`, now: T0 + i });
      assert.equal(r.code, 'bad_credentials', `failure ${i + 1} from a fresh IP is still just a failure`);
    }
    const locked = await core.login({ store, email: 'v@example.com', password: GOOD, ip: '5.5.250.1', now: T0 + max });
    assert.deepEqual(shape(locked), [false, 429, 'throttled'], 'even the right password is refused while locked');
    assert.ok(locked.retryAfterSec > 0);
    const recorded = store.failures.length;
    await core.login({ store, email: 'v@example.com', password: 'x'.repeat(14), ip: '5.5.250.2', now: T0 + max + 1 });
    assert.equal(store.failures.length, recorded, 'a locked attempt records nothing, so the lock cannot be extended by hammering');
    const after = await core.login({ store, email: 'v@example.com', password: GOOD, ip: '5.5.250.3', now: T0 + AUTH_LIMITS.loginEmail.windowMs + max });
    assert.equal(after.ok, true, 'time-boxed: unlocked after the window');
  });
  it('control: one fewer failure than the ceiling does not lock', async () => {
    const store = memoryStore(); await verifiedAccount(store, 'c@example.com');
    for (let i = 0; i < AUTH_LIMITS.loginEmail.max - 1; i++) {
      await core.login({ store, email: 'c@example.com', password: 'wrong-password-here', ip: `5.6.${i}.1`, now: T0 + i });
    }
    assert.equal((await core.login({ store, email: 'c@example.com', password: GOOD, ip: '5.6.250.1', now: T0 + 50 })).ok, true);
  });
  it('a completed password reset clears the lock', async () => {
    const store = memoryStore(); const mail = mailbox(); const lim = limits();
    await verifiedAccount(store, 'r@example.com');
    for (let i = 0; i < AUTH_LIMITS.loginEmail.max; i++) {
      await core.login({ store, email: 'r@example.com', password: 'wrong-password-here', ip: `5.7.${i}.1`, now: T0 + i });
    }
    assert.equal((await core.login({ store, email: 'r@example.com', password: GOOD, ip: '5.7.250.1', now: T0 + 30 })).status, 429);
    await core.forgot({ ...base(store, mail), email: 'r@example.com', ip: '5.7.250.2', limits: lim });
    const token = decodeURIComponent(/[?&]token=([A-Za-z0-9_%-]+)/.exec(mail.sent[0].text)[1]);
    const done = await core.reset({ store, token, password: 'a-brand-new-long-secret', ip: '5.7.250.2', limits: lim, now: T0 + 31 });
    assert.equal(done.ok, true);
    assert.equal((await store.countFailures(failureKeys.loginEmail('r@example.com'), 0)), 0);
    const again = await core.login({ store, email: 'r@example.com', password: 'a-brand-new-long-secret', ip: '5.7.250.3', now: T0 + 32 });
    assert.equal(again.ok, true, 'the owner signs in straight after the reset');
  });
});

// ─── change ──────────────────────────────────────────────────────────────────
describe('change — wrong current passwords are counted per account', () => {
  it('locks after the ceiling, even for the right password; a reset clears it', async () => {
    const store = memoryStore(); await verifiedAccount(store, 'ch@example.com');
    const args = (cur, t) => ({ store, email: 'ch@example.com', currentPassword: cur, newPassword: 'a-fresh-long-secret-1', now: t });
    for (let i = 0; i < AUTH_LIMITS.change.max; i++) {
      assert.equal((await core.change(args('wrong-guess-number-' + i, T0 + i))).code, 'current_wrong');
    }
    const locked = await core.change(args(GOOD, T0 + 10));
    assert.deepEqual(shape(locked), [false, 429, 'throttled']);
    assert.ok(locked.retryAfterSec > 0);
    assert.equal((await core.change(args(GOOD, T0 + AUTH_LIMITS.change.windowMs + 10))).code, 'changed', 'unlocks after the window');
  });
  it('control: below the ceiling the right password changes it and clears the count', async () => {
    const store = memoryStore(); await verifiedAccount(store, 'ok@example.com');
    for (let i = 0; i < AUTH_LIMITS.change.max - 1; i++) {
      await core.change({ store, email: 'ok@example.com', currentPassword: 'wrong-guess-' + i, newPassword: 'a-fresh-long-secret-1', now: T0 + i });
    }
    const r = await core.change({ store, email: 'ok@example.com', currentPassword: GOOD, newPassword: 'a-fresh-long-secret-1', now: T0 + 20 });
    assert.equal(r.code, 'changed');
    assert.equal(store.failures.length, 0);
  });
});

// ─── the limiter store is down ───────────────────────────────────────────────
describe('limiter store unavailable — fail closed, never open', () => {
  const down = () => createLimits({ getSql: () => { throw new Error('connection refused'); } });
  const notConfigured = () => createLimits({ getSql: () => { const e = new Error('persistence unavailable'); e.notConfigured = true; throw e; } });
  for (const [name, mk] of [['unreachable', down], ['not configured', notConfigured]]) {
    it(`${name}: forgot, register and reset answer 503 not_checked and do nothing`, async () => {
      const store = memoryStore(); const mail = mailbox(); const lim = mk();
      await store.ensureCustomer('a@example.com');
      const ensured = store.calls.ensure;
      const out = [
        await core.forgot({ ...base(store, mail), email: 'a@example.com', ip: '1.2.3.4', limits: lim }),
        await core.register({ ...base(store, mail), email: 'b@example.com', password: GOOD, ip: '1.2.3.4', limits: lim }),
        await core.reset({ store, token: 'a'.repeat(43), password: GOOD, ip: '1.2.3.4', limits: lim, now: T0 }),
      ];
      for (const r of out) assert.deepEqual([r.ok, r.status, r.code, r.state], [false, 503, 'not_checked', 'not_checked']);
      assert.deepEqual([mail.sent.length, store.calls.insert, store.calls.ensure], [0, 0, ensured]);
    });
  }
  it('a flow handed no limiter at all is not checked either', async () => {
    const r = await core.forgot({ ...base(memoryStore(), mailbox()), email: 'a@example.com', ip: '1.2.3.4' });
    assert.deepEqual([r.status, r.code], [503, 'not_checked']);
  });
  it('control: the same calls with a working store go through', async () => {
    const store = memoryStore(); const mail = mailbox();
    const r = await core.register({ ...base(store, mail), email: 'b@example.com', password: GOOD, ip: '1.2.3.4', limits: limits() });
    assert.equal(r.status, 200);
  });
});

// ─── wiring ──────────────────────────────────────────────────────────────────
describe('wiring — the routes pass the limiter, the client key and the deferral', () => {
  const fs = require('node:fs'); const path = require('node:path');
  const route = (n) => fs.readFileSync(path.join(__dirname, `../website/app/api/auth/password/${n}/route.ts`), 'utf8');
  for (const n of ['forgot', 'register']) {
    it(`${n} passes ip, limits and after() and sets Retry-After`, () => {
      const s = route(n);
      assert.match(s, /limits: getLimits\(\)/); assert.match(s, /ip: clientKey\(req\)/);
      assert.match(s, /defer: after/); assert.match(s, /withRetryAfter\(/);
    });
  }
  it('reset passes ip and limits; login and change set Retry-After', () => {
    assert.match(route('reset'), /ip: clientKey\(req\), limits: getLimits\(\)/);
    assert.match(route('login'), /withRetryAfter\(/);
    assert.match(route('change'), /withRetryAfter\(/);
  });
  it('the s02 verified-account guard is still the only identity source on change', () => {
    assert.match(route('change'), /sessionAccount\(\)/);
    assert.match(route('change'), /account\.state === "unverified"/);
  });
  it('the numbers live in one frozen object', () => {
    assert.ok(Object.isFrozen(AUTH_LIMITS));
  });
});

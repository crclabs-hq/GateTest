'use strict';
/**
 * Two rules from code-verified AlecRae defects, both in dataIntegrity:
 *   1. a refresh/session token persisted in web storage (apps/web/lib/auth-token.ts)
 *   2. a relay ACCEPT recorded as DELIVERED (services/mta/src/worker.ts)
 * Each rule has its FIRES case (the real shape and its nearest variant) and a
 * QUIET case per idiom it must leave alone, so silence has a positive control.
 */
const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const DataIntegrityModule = require('../src/modules/data-integrity');

function makeResult() {
  return { checks: [], addCheck(name, passed, d = {}) { this.checks.push({ name, passed, ...d }); } };
}

let tmp;
beforeEach(() => { tmp = makeTempDir('gt-di-ws-'); });

async function scan(files, prefix) {
  for (const e of fs.readdirSync(tmp)) fs.rmSync(path.join(tmp, e), { recursive: true, force: true });
  for (const [rel, src] of Object.entries(files)) {
    const abs = path.join(tmp, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, src);
  }
  fs.writeFileSync(path.join(tmp, 'package.json'), '{"name":"t","version":"1.0.0"}\n');
  const result = makeResult();
  await new DataIntegrityModule().run(result, { projectRoot: tmp });
  return result.checks.filter((c) => c.name.startsWith(prefix));
}
const fired = (cs) => cs.filter((c) => !c.passed && !c.notChecked);
const notChecked = (cs) => cs.filter((c) => c.notChecked);

const STORE = 'data:pii:Sensitive data in ';

describe('tokens in web storage: FIRES', () => {
  it('the AlecRae shape: a constant key naming a refresh token, localStorage', async () => {
    const f = fired(await scan({ 'web/lib/auth-token.ts': [
      'const ACCESS_KEY = "alecrae_api_key";',
      'const REFRESH_KEY = "alecrae_refresh_token";',
      'export function setSession(token: string, refreshToken?: string | null): void {',
      '  localStorage.setItem(ACCESS_KEY, token);',
      '  if (refreshToken) localStorage.setItem(REFRESH_KEY, refreshToken);',
      '}',
    ].join('\n') }, STORE));
    assert.deepStrictEqual(f.map((c) => [c.name, c.line]), [[`${STORE}localStorage:web/lib/auth-token.ts`, 4]]);
  });
  it('sessionStorage, a JWT, and a wrapper bound to web storage', async () => {
    assert.strictEqual(fired(await scan({ 'a/s.js': 'sessionStorage.setItem("x", jwt);\n' }, STORE)).length, 1);
    assert.strictEqual(fired(await scan({ 'b/w.js': 'const storage = window.localStorage;\nstorage.setItem(KEY, data.accessToken);\n' }, STORE)).length, 1);
  });
  it('property and bracket assignment', async () => {
    assert.strictEqual(fired(await scan({ 'c/p.js': 'localStorage.accessToken = tok;\n' }, STORE)).length, 1);
    assert.strictEqual(fired(await scan({ 'd/b.js': 'localStorage["refresh_token"] = r;\n' }, STORE)).length, 1);
  });
  it('a non-secret-looking key holding a token value, and an expiry key holding a token', async () => {
    assert.strictEqual(fired(await scan({ 'e/v.js': 'localStorage.setItem("session", JSON.stringify({ token: s.token }));\n' }, STORE)).length, 1);
    assert.strictEqual(fired(await scan({ 'f/x.js': 'localStorage.setItem("tokenExpiresAt", token);\n' }, STORE)).length, 1);
  });
});

describe('tokens in web storage: QUIET', () => {
  it('non-secret keys: theme, locale, a token EXPIRY timestamp, a CSRF header name', async () => {
    const src = [
      'localStorage.setItem("theme", t);',
      'localStorage.setItem("locale", "en");',
      'localStorage.setItem("tokenExpiresAt", String(exp));',
      'localStorage.setItem("csrf-header", CSRF_HEADER_NAME);',
      'localStorage.setItem("csrf-token", csrfToken);',
    ].join('\n');
    assert.deepStrictEqual(fired(await scan({ 'g/q.js': src }, STORE)), []);
  });
  it('an httpOnly cookie is the fix, not a finding', async () => {
    const src = 'res.cookie("refreshToken", token, { httpOnly: true, secure: true, sameSite: "lax" });\n';
    assert.deepStrictEqual(fired(await scan({ 'server/login.js': src }, STORE)), []);
  });
  it('a value proven public by its own text: pk_ literal, bundle-inlined env var', async () => {
    const src = [
      'const PK = "pk_live_abc123";',
      'localStorage.setItem("stripe_token", PK);',
      'localStorage.setItem("map_token", process.env.NEXT_PUBLIC_MAP_TOKEN);',
    ].join('\n');
    assert.deepStrictEqual(fired(await scan({ 'h/pub.js': src }, STORE)), []);
  });
  it('control: a NAME that merely says publishable is not proof', async () => {
    assert.strictEqual(fired(await scan({ 'i/n.js': 'localStorage.setItem("publishable_token", publishableToken);\n' }, STORE)).length, 1);
  });
  it('test files and a secure store are skipped', async () => {
    assert.deepStrictEqual(fired(await scan({ 'tests/auth.test.js': 'localStorage.setItem("refresh_token", r);\n' }, STORE)), []);
    assert.deepStrictEqual(fired(await scan({ 'j/s.js': 'SecureStore.setItem("refresh_token", r);\n' }, STORE)), []);
  });
  it('a store in memory (zustand/redux) named *Store is not web storage', async () => {
    assert.deepStrictEqual(fired(await scan({ 'k/m.js': 'authStore.token = tok;\n' }, STORE)), []);
  });
});

describe('tokens in web storage: dynamic keys and other client stores', () => {
  const one = async (src, name = 'm/x.js') => fired(await scan({ [name]: src + '\n' }, STORE));
  it('FIRES: a credential word in a literal fragment of a computed key (main fired on both)', async () => {
    assert.strictEqual((await one('localStorage.setItem(`${prefix}_token`, v);')).length, 1);
    assert.strictEqual((await one("localStorage.setItem(prefix + '_token', v);")).length, 1);
    assert.strictEqual((await one("localStorage.setItem(prefix.concat('_refresh_token'), v);")).length, 1);
  });
  it('QUIET: a preference fragment, and a CSRF fragment (same exemption as a literal key)', async () => {
    assert.deepStrictEqual(await one('localStorage.setItem(`${prefix}_theme`, v);'), []);
    assert.deepStrictEqual(await one('localStorage.setItem(`${prefix}_csrf_token`, v);'), []);
  });
  it('NOT CHECKED: a fully opaque key and value stays undecided', async () => {
    const cs = await scan({ 'm/o.js': 'localStorage.setItem(k, v);\n' }, 'data:pii');
    assert.deepStrictEqual(fired(cs), []);
    assert.strictEqual(notChecked(cs).length, 1);
  });
  it('localforage: FIRES on a token key and on setItems entries, QUIET on a preference', async () => {
    assert.strictEqual((await one("localforage.setItem('token', t);")).length, 1);
    assert.strictEqual((await one('localforage.setItems({ accessToken: tok, theme: x });')).length, 1);
    assert.deepStrictEqual(await one("localforage.setItem('theme', t);"), []);
    assert.strictEqual((await one('const store = localforage.createInstance({});\nstore.setItem("refresh_token", r);')).length, 1);
  });
  it('idb-keyval: FIRES on set/setMany/namespace, QUIET on a preference and on an unrelated set()', async () => {
    assert.strictEqual((await one('import { set } from "idb-keyval";\nawait set("refresh_token", r);')).length, 1);
    assert.strictEqual((await one('import { setMany as sm } from "idb-keyval";\nawait sm([["theme", a], ["jwt", b]]);')).length, 1);
    assert.strictEqual((await one('import * as idb from "idb-keyval";\nawait idb.set("session_token", r);')).length, 1);
    assert.deepStrictEqual(await one('import { set } from "idb-keyval";\nawait set("theme", r);'), []);
    assert.deepStrictEqual(await one('const set = makeSet();\nset("token", t);'), []);
  });
});

describe('tokens in web storage: NOT CHECKED', () => {
  it('an unreadable key with an opaque value is said, not passed', async () => {
    const cs = await scan({ 'l/u.js': 'localStorage.setItem(K, compute(x));\n' }, 'data:pii');
    assert.deepStrictEqual(fired(cs), []);
    assert.strictEqual(notChecked(cs).length, 1);
    assert.match(notChecked(cs)[0].message, /NOT CHECKED/);
  });
});

const RELAY = 'data:relay';

describe('relay accept recorded as delivered: FIRES', () => {
  it('the AlecRae shape: relay success branch updates status to delivered', async () => {
    const f = fired(await scan({ 'mta/worker.ts': [
      'async function process(rcpts) {',
      '  const relayResult = await this.relayClient.send(returnPath, rcpts, msg);',
      '  if (relayResult.success) {',
      '    for (const recipient of rcpts) {',
      '      await db.update(deliveryResults).set({ status: "delivered", deliveredAt: now });',
      '    }',
      '  }',
      '}',
    ].join('\n') }, RELAY));
    assert.deepStrictEqual(f.map((c) => [c.name, c.line]), [[`${RELAY}-accept-as-delivered:mta/worker.ts:5`, 5]]);
  });
  it('nearest variants: sendMail resolves then enum status; SQL SET', async () => {
    assert.strictEqual(fired(await scan({ 'a/m.ts': 'async function go(){ await transporter.sendMail(m); msg.status = DeliveryStatus.DELIVERED; }\n' }, RELAY)).length, 1);
    assert.strictEqual(fired(await scan({ 'b/q.js': 'async function go(){ await smtp.send(m); await pool.query(`UPDATE emails SET status = \'delivered\' WHERE id = $1`, [id]); }\n' }, RELAY)).length, 1);
  });
});

describe('relay accept recorded as delivered: QUIET', () => {
  it('accepted / sent / queued / relayed are the honest words', async () => {
    const src = 'async function go(){ await transporter.sendMail(m); job.status = "accepted"; await db.set({ status: "relayed" }); await db.set({ status: "sent" }); }\n';
    assert.deepStrictEqual(fired(await scan({ 'c/ok.ts': src }, RELAY)), []);
  });
  it('delivered set only in a DSN / webhook / receipt handler', async () => {
    const src = [
      'async function sendIt(m) { await transporter.sendMail(m); }',
      'app.post("/webhooks/dsn", async (req, res) => { await db.update(t).set({ status: "delivered" }); res.send("ok"); });',
    ].join('\n');
    assert.deepStrictEqual(fired(await scan({ 'd/dsn.ts': src }, RELAY)), []);
    const src2 = 'async function handleDeliveryReceipt(e){ await mailer.send(ack); await db.update(t).set({ status: "delivered" }); }\n';
    assert.deepStrictEqual(fired(await scan({ 'e/rc.ts': src2 }, RELAY)), []);
  });
  it('delivered only READ (where / comparison) is not a claim', async () => {
    const src = 'async function go(){ await transporter.sendMail(m); const r = await db.select().from(t).where(eq(t.status, "delivered")); if (m.status === "delivered") return; }\n';
    assert.deepStrictEqual(fired(await scan({ 'f/rd.ts': src }, RELAY)), []);
  });
  it('test files are skipped', async () => {
    const src = 'async function go(){ await transporter.sendMail(m); job.status = "delivered"; }\n';
    assert.deepStrictEqual(fired(await scan({ 'tests/w.test.ts': src }, RELAY)), []);
  });
  it('a delivered claim on a send call that has CLOSED before it is a different path', async () => {
    const src = 'async function a(){ if (x) { await transporter.sendMail(m); } }\nasync function b(){ job.status = "delivered"; }\n';
    assert.deepStrictEqual(fired(await scan({ 'g/sep.ts': src }, RELAY)), []);
  });
});

describe('relay accept recorded as delivered: NOT CHECKED', () => {
  it('a file that relays and records delivered in different functions says so', async () => {
    const src = 'async function a(){ await transporter.sendMail(m); }\nasync function b(){ markDelivered(id); }\n';
    const cs = await scan({ 'h/split.ts': src }, RELAY);
    assert.deepStrictEqual(fired(cs), []);
    assert.strictEqual(notChecked(cs).length, 1);
    assert.match(notChecked(cs)[0].message, /NOT CHECKED/);
  });
});

// DavenRoe PR #9691 (frontend/src/services/api.js:150). The write sits inside
// `if (MOCK_MODE)`, but MOCK_MODE is `import.meta.env.VITE_USE_MOCK_DATA !== 'false'`:
// ON unless an env var turns it off, so it ships to production. A mock/demo flag is a
// deploy-time setting, not a proof the branch is dead, so the rule does NOT exempt it.
// This pins that decision; the finding stays reported for the owner to accept.
describe('tokens in web storage: a mock-mode guard is not an exemption', () => {
  it('FIRES: write inside `if (MOCK_MODE)` whose flag defaults on', async () => {
    const f = fired(await scan({ 'src/services/api.js': [
      "const LEGACY_TOKEN_KEY = 'davenroe_token';",
      "const MOCK_MODE = import.meta.env.VITE_USE_MOCK_DATA !== 'false';",
      'export function startSession(data) {',
      '  if (MOCK_MODE) {',
      '    localStorage.setItem(LEGACY_TOKEN_KEY, data.access_token);',
      '  } else {',
      '    localStorage.removeItem(LEGACY_TOKEN_KEY);',
      '  }',
      '}',
    ].join('\n') }, STORE));
    assert.strictEqual(f.length, 1);
    assert.strictEqual(f[0].line, 5);
  });
  it('QUIET control: the same file with no credential key', async () => {
    const f = fired(await scan({ 'src/services/api.js': [
      "const THEME_KEY = 'davenroe_theme';",
      'export function setTheme(t) { localStorage.setItem(THEME_KEY, t); }',
    ].join('\n') }, STORE));
    assert.deepStrictEqual(f, []);
  });
});

/**
 * GT-C.28: the test-only `capture` mail provider writes one JSON file per
 * message so the Sandbox proof can read the key e-mails. Control pair: dev
 * captures exactly one correct file; production and an unset dir write
 * nothing and report an error; resend and tallrig are untouched.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const { makeTempDir } = require('./helpers/tmp-dir');
const T = require(path.join(__dirname, '..', 'website', 'app', 'lib', 'mail-transport.js'));

const MSG = { to: 'buyer@example.com', subject: 'Your key', text: 'gtmcp_x', html: '<p>gtmcp_x</p>', from: 'GateTest <a@b.io>' };

describe('mail-transport capture provider', () => {
  it('dev: writes exactly one file with the right fields, 0700 dir / 0600 file', async () => {
    const dir = path.join(makeTempDir('gt-c28-'), 'cap');
    const env = { MAIL_PROVIDER: 'capture', GATETEST_MAIL_CAPTURE_DIR: dir, NODE_ENV: 'development' };
    assert.strictEqual(T.mailProvider(env), 'capture');
    const res = await T.deliver(MSG, { env, request: async () => { throw new Error('must not send'); } });
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.provider, 'capture');
    const files = fs.readdirSync(dir);
    assert.strictEqual(files.length, 1);
    const rec = JSON.parse(fs.readFileSync(path.join(dir, files[0]), 'utf8'));
    assert.deepStrictEqual(rec.to, ['buyer@example.com']);
    assert.strictEqual(rec.from, MSG.from);
    assert.strictEqual(rec.subject, 'Your key');
    assert.strictEqual(rec.text, 'gtmcp_x');
    assert.strictEqual(rec.html, '<p>gtmcp_x</p>');
    assert.ok(!Number.isNaN(Date.parse(rec.timestamp)));
    if (process.platform !== 'win32') {
      assert.strictEqual(fs.statSync(dir).mode & 0o777, 0o700);
      assert.strictEqual(fs.statSync(path.join(dir, files[0])).mode & 0o777, 0o600);
    }
  });
  it('production: refuses visibly and writes nothing', async () => {
    const dir = path.join(makeTempDir('gt-c28-'), 'cap');
    const env = { MAIL_PROVIDER: 'capture', GATETEST_MAIL_CAPTURE_DIR: dir, NODE_ENV: 'production' };
    const res = await T.deliver(MSG, { env, request: async () => { throw new Error('must not send'); } });
    assert.strictEqual(res.ok, false);
    assert.match(res.error, /production/);
    assert.strictEqual(fs.existsSync(dir), false);
    assert.strictEqual(T.mailConfigured(env), false);
  });
  it('dir unset: NOT CHECKED-style error, never a fake success', async () => {
    const res = await T.deliver(MSG, { env: { MAIL_PROVIDER: 'capture' } });
    assert.strictEqual(res.ok, false);
    assert.match(res.error, /NOT CHECKED/);
  });
  it('resend and tallrig behaviour is unchanged', async () => {
    const calls = [];
    const request = async (target, bearer, payload) => { calls.push({ target, bearer, payload }); return { status: 200, body: '{"id":"m1"}' }; };
    const r = await T.deliver(MSG, { env: { RESEND_API_KEY: 're_x', GATETEST_MAIL_CAPTURE_DIR: '/nonexistent/x' }, request });
    assert.strictEqual(r.provider, 'resend');
    assert.strictEqual(calls[0].target.hostname, 'api.resend.com');
    const t = await T.deliver(MSG, { env: { MAIL_PROVIDER: 'tallrig', TALLRIG_API_KEY: 'tpk_x' }, request });
    assert.strictEqual(t.provider, 'tallrig');
    assert.strictEqual(T.mailProvider({}), 'none');
  });
});

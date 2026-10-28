'use strict';
/**
 * GT-F.95 — the box pulls its runtime secrets from Tallrig.
 * A local http server stands in for Tallrig (shapes as read from Tallrig's
 * platform routes: whoami {ok, tenant:{name, slug, plan, status}} and
 * self/env {ok, env, keys, unreadable}); a temp dir stands in for
 * /var/lib/gatetest/unit-env. No real network, no real /var/lib.
 * Every rule has a control: the case that must act beside the one that must not.
 */

const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { makeTempDir } = require('./helpers/tmp-dir');

const ROOT = path.join(__dirname, '..');
const LIB = path.join(ROOT, 'website', 'app', 'lib');
const SCRIPT = path.join(ROOT, 'scripts', 'deploy', 'tallrig-env-pull.js');
const UNIT_DIR = path.join(ROOT, 'scripts', 'deploy', 'systemd');
const pull = require(SCRIPT);
const contract = require(path.join(LIB, 'secrets', 'tallrig-pull-contract.js'));
const { renderEnv, parseEnvFile } = require(path.join(LIB, 'secrets', 'render-env.js'));
const { fingerprint } = require(path.join(LIB, 'secrets', 'crypto.js'));
const { platformEnvNames } = require(path.join(LIB, 'platform-config.js'));
const { tierOf } = require(path.join(LIB, 'env-catalogue.js'));

const KEY = 'vpk_live_0123456789abcdef0123456789abcdef0123456789abcdef';
const T0 = Date.UTC(2026, 9, 28, 12, 0, 0);
const STEP = 130000; // longer than the 2-minute rate limit, so consecutive run()s each really pull
const WHO_OK = { ok: true, tenant: { name: 'GateTest', slug: 'gatetest', plan: 'pro', status: 'active' }, services: [], keyScoped: false };

/** Fixture Tallrig. `state` is mutated by each test. */
function startTallrig() {
  const state = { who: { status: 200, body: WHO_OK }, env: { status: 200, body: { ok: true, env: {}, keys: [], unreadable: [] } }, hang: false, reqs: [] };
  const server = http.createServer((req, res) => {
    state.reqs.push({ path: req.url, auth: req.headers.authorization });
    if (req.headers.authorization !== `Bearer ${KEY}`) { res.writeHead(401); res.end('{}'); return; }
    if (state.hang) return; // never answers
    const r = req.url === '/api/platform/whoami' ? state.who : req.url === '/api/platform/self/env' ? state.env : { status: 404, body: {} };
    res.writeHead(r.status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(typeof r.body === 'string' ? r.body : JSON.stringify(r.body));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({
    state, origin: `http://127.0.0.1:${server.address().port}`,
    close: () => { server.closeAllConnections(); return new Promise((r) => server.close(r)); },
  })));
}

const setEnv = (t, env, unreadable = []) => { t.state.env = { status: 200, body: { ok: true, env, keys: Object.keys(env).sort(), unreadable } }; };
const envCalls = (t) => t.state.reqs.filter((r) => r.path === '/api/platform/self/env').length;

describe('tallrig-env-pull', () => {
  let tallrig;
  let dir;
  let env;
  let clock;
  const files = () => ({ env: contract.envFilePath(env), status: contract.statusFilePath(env) });
  const run = (extra = {}) => { clock += STEP; return pull.pullOnce({ env, now: clock, ...extra }); };
  const readEnv = () => parseEnvFile(fs.readFileSync(files().env, 'utf8'));

  before(async () => { tallrig = await startTallrig(); });
  after(async () => { await tallrig.close(); });
  beforeEach(() => {
    dir = makeTempDir('gt-envpull-');
    env = { GATETEST_UNIT_ENV_DIR: dir, TALLRIG_ENV_PULL_KEY: KEY, TALLRIG_API_URL: tallrig.origin };
    clock = T0;
    tallrig.state.who = { status: 200, body: WHO_OK };
    tallrig.state.hang = false;
    tallrig.state.reqs = [];
    setEnv(tallrig, { STRIPE_SECRET_KEY: 'sk_test_AAAA1111', RESEND_API_KEY: 're_BBBB2222' });
  });

  describe('tenant guard', () => {
    it('matching tenant: pulled, written, status fresh', async () => {
      const r = await run();
      assert.equal(r.state, 'fresh');
      assert.equal(r.wrote, true);
      assert.equal(r.exitCode, 0);
      assert.deepEqual([...readEnv()].sort(), [['RESEND_API_KEY', 're_BBBB2222'], ['STRIPE_SECRET_KEY', 'sk_test_AAAA1111']]);
      assert.equal(contract.parseStatus(JSON.parse(fs.readFileSync(files().status, 'utf8'))).tenant, 'gatetest');
      assert.deepEqual(tallrig.state.reqs.map((q) => q.path), ['/api/platform/whoami', '/api/platform/self/env'], 'whoami first, then self/env');
    });

    it('another tenant: nothing written, self/env never requested', async () => {
      tallrig.state.who = { status: 200, body: { ...WHO_OK, tenant: { name: 'Gluecron', slug: 'gluecron', plan: 'pro', status: 'active' } } };
      const r = await run();
      assert.equal(r.reason, 'tenant_mismatch');
      assert.equal(r.state, 'never');
      assert.equal(r.exitCode, 1);
      assert.equal(fs.existsSync(files().env), false, 'no env file');
      assert.equal(envCalls(tallrig), 0, "another tenant's env is never pulled");
    });

    it('a mismatch after a good pull keeps the file and says stale', async () => {
      await run();
      const before = fs.readFileSync(files().env, 'utf8');
      tallrig.state.who = { status: 200, body: { ...WHO_OK, tenant: { ...WHO_OK.tenant, slug: 'tallrig' } } };
      setEnv(tallrig, { OTHER_PRODUCT_SECRET: 'must-not-arrive' });
      const r = await run();
      assert.deepEqual([r.state, r.reason], ['stale', 'tenant_mismatch']);
      assert.equal(fs.readFileSync(files().env, 'utf8'), before);
      assert.doesNotMatch(fs.readFileSync(files().env, 'utf8'), /must-not-arrive/);
    });

    it('no tenant identity: nothing written', async () => {
      for (const body of [{ ok: true }, { ok: true, tenant: { name: 'GateTest' } }, { ok: true, tenant: { slug: '' } }, { tenant: { slug: 'gatetest' } }]) {
        tallrig.state.who = { status: 200, body };
        const r = await run();
        assert.equal(r.reason, 'tenant_unverifiable', JSON.stringify(body));
        assert.equal(fs.existsSync(files().env), false);
      }
      assert.equal(envCalls(tallrig), 0);
    });

    it('GATETEST_TALLRIG_TENANT changes the expected slug (control: default stays gatetest)', async () => {
      assert.equal(pull.expectedTenant({}), 'gatetest');
      env.GATETEST_TALLRIG_TENANT = 'gatetest-prod';
      assert.equal((await run()).reason, 'tenant_mismatch');
      tallrig.state.who = { status: 200, body: { ...WHO_OK, tenant: { ...WHO_OK.tenant, slug: 'GateTest-Prod' } } };
      assert.equal((await run()).state, 'fresh', 'compared case-insensitively on the slug');
    });
  });

  describe('write only on change', () => {
    it('changed entries are written, identical entries are not (inode and mtime untouched)', async () => {
      await run();
      const a = fs.statSync(files().env);
      const bytes = fs.readFileSync(files().env, 'utf8');
      await new Promise((r) => setTimeout(r, 20));
      const same = await run();
      const b = fs.statSync(files().env);
      assert.equal(same.wrote, false);
      assert.equal(same.state, 'fresh');
      assert.equal(b.ino, a.ino, 'same inode: not renamed over');
      assert.equal(b.mtimeMs, a.mtimeMs);
      assert.equal(fs.readFileSync(files().env, 'utf8'), bytes);

      setEnv(tallrig, { STRIPE_SECRET_KEY: 'sk_test_CHANGED9', RESEND_API_KEY: 're_BBBB2222' });
      const changed = await run();
      assert.equal(changed.wrote, true);
      assert.notEqual(fs.statSync(files().env).ino, a.ino, 'renamed into place');
      assert.equal(readEnv().get('STRIPE_SECRET_KEY'), 'sk_test_CHANGED9');
    });

    it('the file carries no timestamp, is 0600, and leaves no temp file behind', async () => {
      await run();
      const text = fs.readFileSync(files().env, 'utf8');
      assert.doesNotMatch(text, /20\d\d-\d\d-\d\dT|rendered_at/);
      if (process.platform !== 'win32') assert.equal(fs.statSync(files().env).mode & 0o777, 0o600);
      assert.deepEqual(fs.readdirSync(dir).sort(), ['tallrig-pull.json', 'tallrig.env']);
    });

    it('a removed secret leaves the file (entries compared, not appended)', async () => {
      await run();
      setEnv(tallrig, { RESEND_API_KEY: 're_BBBB2222' });
      assert.equal((await run()).wrote, true);
      assert.deepEqual([...readEnv().keys()], ['RESEND_API_KEY']);
    });
  });

  describe('validation', () => {
    it('reserved, bootstrap, newline, NUL and malformed entries are refused and listed; the rest are written', async () => {
      const big = 'x'.repeat(16 * 1024 + 1);
      // Extras are the box owner's allow-list on top of the catalogue; they bypass neither the reserved list nor the value rules.
      env.GATETEST_TALLRIG_EXTRA_NAMES = 'GOOD_ONE_TOKEN,ANOTHER_GOOD_KEY,SESSION_SECRET,NEWLINE_TOKEN,CR_TOKEN,NUL_TOKEN,BIG_TOKEN,NUM_TOKEN,EMPTY_TOKEN,lower_name,TALLRIG_ENV_PULL_KEY';
      setEnv(tallrig, {
        GOOD_ONE_TOKEN: 'good-value-1',
        SESSION_SECRET: 'reserved-value',
        NODE_OPTIONS: '--require /tmp/evil.js',
        TALLRIG_API_KEY: 'replacement-key',
        VAPRON_API_KEY: 'replacement-key',
        TALLRIG_ENV_PULL_KEY: 'replacement-key',
        CRONTECH_ENV_PULL_KEY: 'replacement-key',
        GATETEST_TALLRIG_EXTRA_NAMES: 'ANYTHING',
        TALLRIG_API_URL: 'https://evil.example',
        GATETEST_TALLRIG_TENANT: 'other',
        GATETEST_UNIT_ENV_DIR: '/tmp/elsewhere',
        NEWLINE_TOKEN: 'line1\nline2',
        CR_TOKEN: 'line1\rline2',
        NUL_TOKEN: 'a\0b',
        BIG_TOKEN: big,
        lower_name: 'x',
        NUM_TOKEN: 12345,
        EMPTY_TOKEN: '',
        ANOTHER_GOOD_KEY: 'with spaces and "quotes" and $dollar',
      });
      const r = await run();
      assert.equal(r.state, 'fresh', 'refusals never abort the pull');
      assert.deepEqual([...readEnv().keys()].sort(), ['ANOTHER_GOOD_KEY', 'GOOD_ONE_TOKEN']);
      const refused = Object.fromEntries(r.status.refused.map((x) => [x.name, x.reason]));
      assert.deepEqual(refused, {
        SESSION_SECRET: 'reserved_name', NODE_OPTIONS: 'reserved_name',
        TALLRIG_API_KEY: 'bootstrap_name', VAPRON_API_KEY: 'bootstrap_name', TALLRIG_API_URL: 'bootstrap_name',
        TALLRIG_ENV_PULL_KEY: 'reserved_name', CRONTECH_ENV_PULL_KEY: 'reserved_name', GATETEST_TALLRIG_EXTRA_NAMES: 'reserved_name',
        GATETEST_TALLRIG_TENANT: 'reserved_name', GATETEST_UNIT_ENV_DIR: 'reserved_name',
        NEWLINE_TOKEN: 'value_invalid_chars', CR_TOKEN: 'value_invalid_chars', NUL_TOKEN: 'value_invalid_chars',
        BIG_TOKEN: 'value_too_long', lower_name: 'invalid_name', NUM_TOKEN: 'value_not_string', EMPTY_TOKEN: 'value_empty',
      });
    });

    it('every alias of the platform key and API url is a bootstrap name', () => {
      const boot = pull.bootstrapNames();
      for (const n of [...platformEnvNames('ENV_PULL_KEY'), ...platformEnvNames('API_KEY'), ...platformEnvNames('API_URL')]) assert.ok(boot.has(n), n);
      assert.ok(!boot.has('STRIPE_SECRET_KEY'), 'control: an ordinary secret is not bootstrap');
    });

    it('CRON_SECRET stays box-local: the tick timers read it from .env.local only', () => {
      assert.ok(pull.bootstrapNames().has('CRON_SECRET'));
      const tick = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'deploy', 'tick.sh'), 'utf8');
      assert.match(tick, /\.env\.local/, 'tick.sh still reads .env.local; if it ever reads tallrig.env too, CRON_SECRET may leave this list');
    });
  });

  describe('allow-list: the tenant secrets PLUS account-level rows come back; only catalogued names are accepted', () => {
    it('a name outside the catalogue is refused as not_in_catalogue; the same name is accepted once the box lists it', async () => {
      assert.notEqual(tierOf('STRIPE_SECRET_KEY'), null, 'control: catalogued names exist');
      assert.equal(tierOf('SOME_OTHER_PRODUCT_TOKEN'), null);
      setEnv(tallrig, { STRIPE_SECRET_KEY: 'sk_test_AAAA1111', SOME_OTHER_PRODUCT_TOKEN: 'account-level-row' });
      const r = await run();
      assert.deepEqual([...readEnv().keys()], ['STRIPE_SECRET_KEY']);
      assert.deepEqual(r.status.refused, [{ name: 'SOME_OTHER_PRODUCT_TOKEN', reason: 'not_in_catalogue' }]);
      env.GATETEST_TALLRIG_EXTRA_NAMES = ' SOME_OTHER_PRODUCT_TOKEN , not a name,';
      assert.deepEqual([...pull.extraNames(env)], ['SOME_OTHER_PRODUCT_TOKEN']);
      await run();
      assert.equal(readEnv().get('SOME_OTHER_PRODUCT_TOKEN'), 'account-level-row');
    });

    it('only EXACT names are refused, never a whole prefix: TALLRIG_API_TOKEN and TALLRIG_DISPATCH_SECRET arrive, TALLRIG_ENV_PULL_KEY does not', async () => {
      for (const n of ['TALLRIG_API_TOKEN', 'TALLRIG_DISPATCH_SECRET']) assert.notEqual(tierOf(n), null, `control: ${n} is catalogued`);
      setEnv(tallrig, {
        TALLRIG_API_TOKEN: 'tok-dispatch-1', TALLRIG_DISPATCH_SECRET: 'sig-dispatch-2',
        TALLRIG_ENV_PULL_KEY: 'vpk_live_replacement', TALLRIG_API_KEY: 'mail-key-replacement',
      });
      const r = await run();
      assert.deepEqual([...readEnv().keys()].sort(), ['TALLRIG_API_TOKEN', 'TALLRIG_DISPATCH_SECRET']);
      assert.deepEqual(Object.fromEntries(r.status.refused.map((x) => [x.name, x.reason])), { TALLRIG_API_KEY: 'bootstrap_name', TALLRIG_ENV_PULL_KEY: 'reserved_name' });
    });

    it('the pull key is reserved (every alias) and catalogued as a box-only name', () => {
      const { isReserved } = require(path.join(LIB, 'secrets', 'reserved.js'));
      for (const n of platformEnvNames('ENV_PULL_KEY')) assert.ok(isReserved(n), `${n} reserved`);
      assert.ok(!isReserved('TALLRIG_API_TOKEN'), 'control: a neighbouring catalogue secret is storable');
      assert.equal(tierOf('TALLRIG_ENV_PULL_KEY'), 'optional');
      for (const n of ['GATETEST_UNIT_ENV_DIR', 'GATETEST_TALLRIG_TENANT', 'GATETEST_TALLRIG_EXTRA_NAMES']) assert.ok(isReserved(n), n);
      for (const n of ['GATETEST_TALLRIG_TENANT', 'GATETEST_TALLRIG_EXTRA_NAMES']) assert.equal(tierOf(n), 'optional', `${n} catalogued`);
    });

    it('overdue detection: fresh at 5 minutes stays fresh, fresh at 20 minutes reads pull_overdue (control pair)', () => {
      assert.equal(contract.STALE_AFTER_MS, 15 * 60 * 1000);
      const t = Date.UTC(2026, 9, 28, 12, 0, 0);
      const doc = (lastAttemptAt) => ({ schema: 1, state: 'fresh', reason: null, pulledAt: lastAttemptAt, lastAttemptAt, tenant: 'gatetest', keys: [{ name: 'A_KEY', fingerprint: 'deadbeef' }], unreadable: [], refused: [] });
      const at = (min) => new Date(t - min * 60000).toISOString();
      const young = contract.parseStatus(doc(at(5)), t);
      assert.deepEqual([young.state, young.reason], ['fresh', null]);
      const old = contract.parseStatus(doc(at(20)), t);
      assert.deepEqual([old.state, old.reason], ['stale', 'pull_overdue']);
      assert.equal(old.keys.length, 1, 'the rest of the record is intact');
      assert.equal(contract.parseStatus(doc(at(15)), t).state, 'fresh', 'the boundary: exactly three cycles is still fresh');
      assert.equal(contract.parseStatus({ ...doc(at(1)), lastAttemptAt: 'garbage' }, t).reason, 'pull_overdue', 'an unreadable timestamp is not a pass');
      assert.equal(contract.parseStatus({ ...doc(at(20)), state: 'stale', reason: 'http_5xx' }, t).reason, 'http_5xx', 'a stale status keeps its own reason');
    });

    it('the pull key is TALLRIG_ENV_PULL_KEY only: a valid TALLRIG_API_KEY alone pulls nothing', async () => {
      const mailOnly = { GATETEST_UNIT_ENV_DIR: dir, TALLRIG_API_KEY: KEY, TALLRIG_API_URL: tallrig.origin };
      const r = await pull.pullOnce({ env: mailOnly, now: (clock += STEP) });
      assert.deepEqual([r.state, r.reason], ['never', 'no_pull_key']);
      assert.equal(tallrig.state.reqs.length, 0, 'no request without the dedicated key');
      const alias = await pull.pullOnce({ env: { GATETEST_UNIT_ENV_DIR: dir, VAPRON_ENV_PULL_KEY: KEY, TALLRIG_API_URL: tallrig.origin }, now: (clock += STEP) });
      assert.equal(alias.state, 'fresh', 'control: the alias works');
    });
  });

  describe('deletion and the would-drop guard', () => {
    const REQ = () => contract.pullRequestPath(env);
    const seed = async () => {
      setEnv(tallrig, { STRIPE_SECRET_KEY: 'sk_test_AAAA1111', RESEND_API_KEY: 're_BBBB2222', ANTHROPIC_API_KEY: 'ak-CCCC3333' });
      await run();
    };
    const confirmAt = (now, content = 'allow-drop\n', ageMs = 5000) => {
      fs.writeFileSync(REQ(), content);
      const t = (now - ageMs) / 1000;
      fs.utimesSync(REQ(), t, t);
    };

    it('a name absent from an ok:true map leaves the box (up to half of the keys)', async () => {
      await seed();
      setEnv(tallrig, { STRIPE_SECRET_KEY: 'sk_test_AAAA1111', RESEND_API_KEY: 're_BBBB2222' });
      const r = await run();
      assert.deepEqual([r.state, r.wrote], ['fresh', true]);
      assert.deepEqual([...readEnv().keys()].sort(), ['RESEND_API_KEY', 'STRIPE_SECRET_KEY']);
    });

    it('more than half going is held back: file kept, stale, wouldDrop lists the names, round-trips parseStatus', async () => {
      await seed();
      const before = fs.readFileSync(files().env, 'utf8');
      setEnv(tallrig, { STRIPE_SECRET_KEY: 'sk_test_AAAA1111' });
      const r = await run();
      assert.deepEqual([r.state, r.reason, r.wrote, r.exitCode], ['stale', 'would_drop_keys', false, 1]);
      assert.equal(fs.readFileSync(files().env, 'utf8'), before);
      const parsed = contract.parseStatus(JSON.parse(fs.readFileSync(files().status, 'utf8')));
      assert.deepEqual(parsed.wouldDrop, ['ANTHROPIC_API_KEY', 'RESEND_API_KEY']);
      assert.equal(parsed.keys.length, 3, 'the status still describes the file that is live');
      assert.deepEqual(contract.parseStatus(null).wouldDrop, [], 'additive: absent reads as none');
    });

    it('removing ALL keys is held back even when the response is non-empty (everything refused)', async () => {
      await seed();
      setEnv(tallrig, { SESSION_SECRET: 'reserved-so-refused' });
      const r = await run();
      assert.equal(r.reason, 'would_drop_keys');
      assert.equal(r.status.wouldDrop.length, 3);
      assert.equal(readEnv().size, 3);
    });

    it('allow-drop in the pull-request file applies the drop once and is consumed', async () => {
      await seed();
      setEnv(tallrig, { STRIPE_SECRET_KEY: 'sk_test_AAAA1111' });
      const now = (clock += STEP);
      confirmAt(now);
      const r = await pull.pullOnce({ env, now });
      assert.deepEqual([r.state, r.wrote], ['fresh', true]);
      assert.deepEqual([...readEnv().keys()], ['STRIPE_SECRET_KEY']);
      assert.equal(fs.existsSync(REQ()), false, 'consumed');
      assert.deepEqual(contract.parseStatus(JSON.parse(fs.readFileSync(files().status, 'utf8'))).wouldDrop, []);
      // control: the next would-drop is held again (the confirmation did not persist)
      setEnv(tallrig, { STRIPE_SECRET_KEY: 'sk_test_AAAA1111', RESEND_API_KEY: 're_BBBB2222', ANTHROPIC_API_KEY: 'ak-CCCC3333' });
      await run();
      setEnv(tallrig, { ANTHROPIC_API_KEY: 'ak-CCCC3333' });
      assert.equal((await run()).reason, 'would_drop_keys');
    });

    it('anything but exactly allow-drop does not confirm, and an expired confirmation does not either', async () => {
      await seed();
      setEnv(tallrig, { STRIPE_SECRET_KEY: 'sk_test_AAAA1111' });
      let now = (clock += STEP);
      confirmAt(now, 'pull-now');
      assert.equal((await pull.pullOnce({ env, now })).reason, 'would_drop_keys');
      assert.equal(fs.existsSync(REQ()), true, 'a plain pull-now marker is left alone');
      now = (clock += STEP);
      confirmAt(now, 'allow-drop, please');
      assert.equal((await pull.pullOnce({ env, now })).reason, 'would_drop_keys');
      now = (clock += STEP);
      confirmAt(now, 'allow-drop', 11 * 60 * 1000);
      assert.equal((await pull.pullOnce({ env, now })).reason, 'would_drop_keys', 'older than ten minutes');
      assert.equal(fs.existsSync(REQ()), false, 'an expired confirmation is still removed');
      assert.equal(readEnv().size, 3);
    });

    it('a failed request is never treated as empty: no keys are dropped on a 500', async () => {
      await seed();
      tallrig.state.env = { status: 500, body: {} };
      const r = await run();
      assert.deepEqual([r.state, r.reason], ['stale', 'http_5xx']);
      assert.equal(readEnv().size, 3);
    });
  });

  describe('safety', () => {
    it('an empty map with a prior good file keeps it, stale', async () => {
      await run();
      const before = fs.readFileSync(files().env, 'utf8');
      setEnv(tallrig, {});
      const r = await run();
      assert.deepEqual([r.state, r.reason, r.wrote, r.exitCode], ['stale', 'empty_response', false, 1]);
      assert.equal(fs.readFileSync(files().env, 'utf8'), before);
    });

    it('an empty map when nothing ever succeeded is never, not fresh', async () => {
      setEnv(tallrig, {});
      const r = await run();
      assert.deepEqual([r.state, r.reason], ['never', 'empty_response']);
      assert.equal(fs.existsSync(files().env), false);
    });

    it('a network error keeps the file (stale); with no success ever it is never', async () => {
      const dead = { ...env, TALLRIG_API_URL: 'http://127.0.0.1:9' };
      const first = await pull.pullOnce({ env: dead, now: (clock += STEP) });
      assert.deepEqual([first.state, first.reason], ['never', 'network']);
      await run();
      const before = fs.readFileSync(files().env, 'utf8');
      const again = await pull.pullOnce({ env: dead, now: (clock += STEP) });
      assert.deepEqual([again.state, again.reason], ['stale', 'network']);
      assert.equal(fs.readFileSync(files().env, 'utf8'), before);
    });

    it('http and body failures map to their reason codes and keep the file', async () => {
      await run();
      const before = fs.readFileSync(files().env, 'utf8');
      const cases = [
        [{ status: 500, body: {} }, 'http_5xx'], [{ status: 503, body: {} }, 'http_5xx'],
        [{ status: 403, body: {} }, 'http_403'], [{ status: 429, body: {} }, 'http_429'],
        [{ status: 404, body: {} }, 'http_4xx'],
        [{ status: 200, body: 'not json' }, 'bad_json'], [{ status: 200, body: { ok: true, env: 'nope' } }, 'bad_json'],
        [{ status: 200, body: { ok: false, env: {} } }, 'bad_json'], [{ status: 200, body: [] }, 'bad_json'],
      ];
      for (const [resp, reason] of cases) {
        tallrig.state.env = resp;
        const r = await run();
        assert.deepEqual([r.state, r.reason], ['stale', reason], reason);
      }
      assert.equal(fs.readFileSync(files().env, 'utf8'), before);
    });

    it('a wrong key is http_401 and nothing is written (control: the right key works)', async () => {
      const r = await pull.pullOnce({ env: { ...env, TALLRIG_ENV_PULL_KEY: 'vpk_live_wrong' }, now: (clock += STEP) });
      assert.deepEqual([r.state, r.reason], ['never', 'http_401']);
      assert.equal(fs.existsSync(files().env), false);
      assert.equal((await run()).state, 'fresh');
    });

    it('a hung Tallrig times out', async () => {
      tallrig.state.hang = true;
      const r = await run({ timeoutMs: 150 });
      assert.equal(r.reason, 'timeout');
      tallrig.state.hang = false;
    });

    it('an unreadable name keeps its last good value and is listed', async () => {
      await run();
      setEnv(tallrig, { RESEND_API_KEY: 're_NEW33333' }, ['STRIPE_SECRET_KEY']);
      const r = await run();
      assert.equal(readEnv().get('STRIPE_SECRET_KEY'), 'sk_test_AAAA1111', 'old value kept');
      assert.equal(readEnv().get('RESEND_API_KEY'), 're_NEW33333', 'the readable one still updates');
      assert.deepEqual(r.status.unreadable, ['STRIPE_SECRET_KEY']);
      assert.deepEqual([r.state, r.reason, r.exitCode], ['stale', 'unreadable_keys', 0], 'a partial pull never wears the green tick');
    });

    it('no key, a cleartext non-loopback url and an unreadable env file are reasons, not crashes', async () => {
      assert.equal((await pull.pullOnce({ env: { ...env, TALLRIG_ENV_PULL_KEY: '' }, now: (clock += STEP) })).reason, 'no_pull_key');
      const insecure = await pull.pullOnce({ env: { ...env, TALLRIG_API_URL: 'http://tallrig.example' }, now: (clock += STEP) });
      assert.equal(insecure.reason, 'bad_api_url');
      assert.equal(tallrig.state.reqs.length, 0, 'the key never left the box');
      assert.equal(pull.apiOrigin({ TALLRIG_API_URL: 'https://api.example.test/path' }), 'https://api.example.test');
      assert.equal(pull.apiOrigin({ TALLRIG_API_URL: 'http://localhost:3000' }), 'http://localhost:3000');
      assert.match(pull.apiOrigin({}), /^https:\/\//, 'default is the platform config origin');
    });
  });

  describe('status file', () => {
    it('holds names and fingerprints, no value and no key, and round-trips parseStatus', async () => {
      await run();
      setEnv(tallrig, { STRIPE_SECRET_KEY: 'sk_test_AAAA1111', RESEND_API_KEY: 're_BBBB2222', BAD_TOKEN: 'has\nnewline', SESSION_SECRET: 'sess-value-zzz' });
      const r = await run();
      const raw = fs.readFileSync(files().status, 'utf8');
      for (const v of ['sk_test_AAAA1111', 're_BBBB2222', 'has\\nnewline', 'sess-value-zzz', KEY]) assert.ok(!raw.includes(v), `status leaks ${v.slice(0, 6)}`);
      const parsed = contract.parseStatus(JSON.parse(raw));
      assert.equal(parsed.state, 'fresh');
      assert.equal(parsed.tenant, 'gatetest');
      assert.equal(parsed.pulledAt, new Date(clock).toISOString());
      assert.equal(parsed.lastAttemptAt, parsed.pulledAt);
      assert.deepEqual(parsed.keys, [
        { name: 'RESEND_API_KEY', fingerprint: fingerprint('re_BBBB2222') },
        { name: 'STRIPE_SECRET_KEY', fingerprint: fingerprint('sk_test_AAAA1111') },
      ]);
      assert.deepEqual(parsed.refused.map((x) => x.name).sort(), ['BAD_TOKEN', 'SESSION_SECRET']);
      assert.deepEqual(JSON.parse(raw), r.status);
    });

    it('a failed attempt keeps pulledAt and the last keys, and moves lastAttemptAt', async () => {
      await run();
      const good = contract.parseStatus(JSON.parse(fs.readFileSync(files().status, 'utf8')));
      tallrig.state.env = { status: 500, body: {} };
      await run();
      const bad = contract.parseStatus(JSON.parse(fs.readFileSync(files().status, 'utf8')));
      assert.equal(bad.state, 'stale');
      assert.equal(bad.pulledAt, good.pulledAt);
      assert.notEqual(bad.lastAttemptAt, good.lastAttemptAt);
      assert.deepEqual(bad.keys, good.keys);
    });
  });

  describe('serializer', () => {
    it('matches render-env.js line for line on tricky values, and parses back exactly', () => {
      const tricky = {
        SPACES_TOKEN: '  leading and trailing  ', QUOTES_TOKEN: 'say "hi" and \'bye\'', DOLLAR_TOKEN: 'a$HOME ${X} $$',
        HASH_TOKEN: 'abc # not a comment ; nor this', BACKSLASH_TOKEN: 'C:\\dir\\new\\n', TICK_TOKEN: 'a`id`b', UNICODE_TOKEN: 'päss-wörd-✓',
        MIX_TOKEN: '\\"$`#',
      };
      const entries = new Map(Object.entries(tricky));
      const mine = pull.renderTallrigEnv(entries);
      const theirs = renderEnv(Object.entries(tricky).map(([name, value]) => ({ name, value })), { now: 0 });
      const assignments = (t) => t.split('\n').filter((l) => /^[A-Z_]+="/.test(l));
      assert.deepEqual(assignments(mine), assignments(theirs));
      assert.equal(assignments(mine).length, Object.keys(tricky).length, 'control: the filter sees every line');
      const back = parseEnvFile(mine);
      for (const [k, v] of Object.entries(tricky)) assert.equal(back.get(k), v, k);
    });
  });

  describe('rate limit', () => {
    it('a second pull inside 2 minutes fetches nothing and changes no file; after 2 minutes it pulls', async () => {
      const first = await pull.pullOnce({ env, now: T0 });
      assert.equal(first.state, 'fresh');
      const calls = tallrig.state.reqs.length;
      const statusBytes = fs.readFileSync(files().status, 'utf8');
      const limited = await pull.pullOnce({ env, now: T0 + 5000 });
      assert.equal((await pull.pullOnce({ env, now: T0 + 119999 })).reason, 'rate_limited', 'the window is two minutes');
      assert.deepEqual([limited.reason, limited.fetched, limited.wrote, limited.exitCode], ['rate_limited', false, false, 0]);
      assert.equal(tallrig.state.reqs.length, calls, 'no request');
      assert.equal(fs.readFileSync(files().status, 'utf8'), statusBytes, 'the window is not reset by a limited run');
      assert.equal((await pull.pullOnce({ env, now: T0 + 5000 })).reason, 'rate_limited');
      const after30 = await pull.pullOnce({ env, now: T0 + 120001 });
      assert.equal(after30.fetched, true);
      assert.equal(tallrig.state.reqs.length, calls + 2);
    });
  });

  describe('cli', () => {
    const exec = (args, e) => new Promise((resolve) => {
      execFile(process.execPath, [SCRIPT, ...args], { env: { PATH: process.env.PATH, TMPDIR: process.env.TMPDIR, ...e } }, (err, stdout, stderr) => {
        resolve({ code: err ? err.code : 0, out: `${stdout}${stderr}` });
      });
    });

    it('one real run exits 0 and prints counts only; --status reads the file; a failure exits non-zero', async () => {
      const ok = await exec([], env);
      assert.equal(ok.code, 0, ok.out);
      assert.match(ok.out, /state=fresh .*wrote=true keys=2/);
      for (const v of ['sk_test_AAAA1111', 're_BBBB2222', KEY]) assert.ok(!ok.out.includes(v));
      const st = await exec(['--status'], env);
      assert.equal(st.code, 0);
      assert.match(st.out, /state=fresh .*tenant=gatetest keys=2/);
      const again = await exec([], env);
      assert.match(again.out, /reason=rate_limited/, 'control: a second run inside the window is limited');
      assert.equal(again.code, 0);
      const st0 = JSON.parse(fs.readFileSync(files().status, 'utf8'));
      fs.writeFileSync(files().status, JSON.stringify({ ...st0, lastAttemptAt: '2026-01-01T00:00:00.000Z' }));
      tallrig.state.who = { status: 200, body: { ok: true } };
      const bad = await exec([], env);
      assert.equal(bad.code, 1, 'a refusal is a failed unit, visible in systemctl');
      assert.match(bad.out, /reason=tenant_unverifiable/);
    });
  });

  describe('the files it relies on', () => {
    const read = (f) => fs.readFileSync(path.join(UNIT_DIR, f), 'utf8');
    const lines = (f, re) => read(f).split('\n').filter((l) => re.test(l));

    it('the web unit loads .env.local < tallrig.env < platform.env, and Wants/After the pull', () => {
      const order = lines('gatetest-web@.service', /^EnvironmentFile=/).map((l) => l.replace(/^EnvironmentFile=-?/, ''));
      assert.deepEqual(order, ['/opt/gatetest/website/.env.local', '/var/lib/gatetest/unit-env/tallrig.env', '/var/lib/gatetest/unit-env/platform.env']);
      assert.ok(order.indexOf(contract.envFilePath({})) > order.indexOf('/opt/gatetest/website/.env.local'), 'the contract path is the unit path');
      assert.equal(contract.envFilePath({}), '/var/lib/gatetest/unit-env/tallrig.env');
      assert.match(read('gatetest-web@.service'), /^Wants=gatetest-env-pull\.service$/m, 'Wants, never Requires: a failed pull must not stop the site');
      assert.match(read('gatetest-web@.service'), /^After=.*gatetest-env-pull\.service/m);
      assert.doesNotMatch(read('gatetest-web@.service'), /Requires=.*gatetest-env-pull/);
    });

    it('the apply path unit watches tallrig.env as well as platform.env', () => {
      assert.deepEqual(lines('gatetest-secrets-apply.path', /^PathChanged=/), [
        'PathChanged=/var/lib/gatetest/unit-env/platform.env', 'PathChanged=/var/lib/gatetest/unit-env/tallrig.env',
      ]);
    });

    it('timer: boot + 30 s then every 5 min; path unit: the contract\'s .pull-request; service: oneshot, loud on a missing env file', () => {
      assert.match(read('gatetest-env-pull.timer'), /^OnBootSec=30s$/m);
      assert.match(read('gatetest-env-pull.timer'), /^OnUnitActiveSec=5min$/m);
      assert.equal(pull.MIN_INTERVAL_MS, 120000, '8 pulls per 10 minutes at most: timer 2 + pull-now 5 + boot 1');
      assert.equal(lines('gatetest-env-pull.path', /^PathChanged=/)[0], `PathChanged=${contract.pullRequestPath({})}`);
      assert.match(read('gatetest-env-pull.path'), /^Unit=gatetest-env-pull\.service$/m);
      const svc = read('gatetest-env-pull.service');
      assert.match(svc, /^Type=oneshot$/m);
      assert.match(svc, /^EnvironmentFile=\/opt\/gatetest\/website\/\.env\.local$/m, 'no leading "-": a missing file fails the unit');
      assert.match(svc, /^NoNewPrivileges=true$/m);
      assert.match(svc, /^ProtectSystem=strict$/m);
      assert.doesNotMatch(svc, /^Environment=.*(KEY|SECRET|TOKEN)/m, 'the key is never an Environment= line');
    });

    it('the installer is root-only, idempotent in shape, checks the key by name and never prints a value', () => {
      const sh = fs.readFileSync(path.join(ROOT, 'scripts', 'deploy', 'install-env-pull.sh'), 'utf8');
      assert.match(sh, /id -u.*-ne 0/);
      assert.match(sh, /systemctl daemon-reload/);
      assert.match(sh, /systemctl enable --now gatetest-env-pull\.timer/);
      assert.match(sh, /systemctl enable --now gatetest-env-pull\.path/);
      assert.match(sh, /systemctl start gatetest-env-pull\.service/);
      assert.match(sh, /grep -Eq '\^\(TALLRIG\|VAPRON\|CRONTECH\)_ENV_PULL_KEY=/, 'name check only (-q)');
      assert.match(sh, /platform\.env[^\n]*\| sort -u/, 'lists the names already in platform.env');
      assert.match(sh, /OVERRIDE Tallrig/);
      assert.doesNotMatch(sh, /\bcat\b[^\n]*\.env|echo[^\n]*\$\{?(KEY|SECRET|TOKEN)/i);
    });

    it('the script defines no path of its own, never loosens TLS, and logs no value', () => {
      const src = fs.readFileSync(SCRIPT, 'utf8');
      assert.ok(!src.includes('/var/lib/gatetest'), 'paths come from the contract');
      const loosen = /rejectUnauthorized|NODE_TLS_REJECT_UNAUTHORIZED|--insecure/;
      assert.doesNotMatch(src, loosen);
      assert.match('rejectUnauthorized: false', loosen, 'control: the pattern catches the shape');
      const writes = src.split('\n').filter((l) => /process\.(stdout|stderr)\.write/.test(l));
      assert.ok(writes.length >= 3);
      for (const l of writes) assert.doesNotMatch(l, /value|\bkey\b(?!s)|env\[/i, l.trim());
    });
  });
});

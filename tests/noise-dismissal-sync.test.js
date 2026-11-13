'use strict';

// =============================================================================
// GT-F.44 part 2 — a dismissal made on the website softens the same module in
// the CLI, scoped to the key owner, rule ids and counts only.
// =============================================================================

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const http = require('http');
const { makeTempDir } = require('./helpers/tmp-dir');
const noise = require('../src/core/noise-model');
const remote = require('../src/core/noise-remote');
const { EventEmitter } = require('events');
const { ConsoleReporter } = require('../src/reporters/console-reporter');
const { handleDismissals, ownerHashFor, ownerHashFromRequest, ownerForDismissal } = require('../website/app/lib/noise-dismissals');
const ledger = require('./helpers/schema-ledger');

const KEY_A = 'gtmcp_' + 'a'.repeat(64);
const KEY_B = 'gtmcp_' + 'b'.repeat(64);
const OWNERS = {
  [KEY_A]: { id: 'mcp-sub_A', customer_email: 'a@example.com' },
  [KEY_B]: { id: 'mcp-sub_B', customer_email: 'b@example.com' },
};

// Fake store: rows carry owner_hash; the fake answers only what the handler's
// parameterised query asks for (WHERE owner_hash = $1).
function makeStore(rows) {
  const calls = [];
  return {
    calls,
    getSql: () => ({
      async query(text, params) {
        calls.push({ text, params });
        const agg = new Map();
        for (const r of rows.filter((x) => x.owner_hash === params[0])) {
          const k = `${r.rule}\0${r.file || ''}`;
          agg.set(k, { rule: r.rule, file: r.file || null, n: ((agg.get(k) || {}).n || 0) + 1 });
        }
        return [...agg.values()];
      },
    }),
  };
}

const authenticate = async (req) => {
  const key = (req.headers.authorization || '').replace(/^Bearer /, '');
  return OWNERS[key] ? { ok: true, key: OWNERS[key] } : { ok: false, status: 401, error: 'Invalid API key' };
};
const call = (store, auth) => handleDismissals({ req: { headers: auth ? { authorization: auth } : {} }, authenticate, getSql: store.getSql });

const rowsFor = (key, rule, n, file) => Array.from({ length: n }, () => ({
  owner_hash: ownerHashFor(OWNERS[key]), rule, file, comment: 'secret note', scan_id: 'pi_1',
}));

function seedMemory(root) {
  fs.mkdirSync(path.join(root, '.gatetest', 'memory'), { recursive: true });
  fs.writeFileSync(path.join(root, '.gatetest', 'memory.json'),
    JSON.stringify({ version: 2, modules: { security: { runs: 20, fires: 18, fireRate: 0.9, suppressions: 0 } } }));
}

// The CLI's sync runner, answered by the REAL handler behind the real key check
// (answers are computed ahead because the handler is async).
async function prepared(store) {
  const out = {};
  for (const key of [KEY_A, KEY_B]) out[key] = { body: (await call(store, `Bearer ${key}`)).body };
  return (t) => out[t.key] || { error: 'unreachable' };
}

const ENV = ['GATETEST_API_KEY', 'GATETEST_NO_TELEMETRY', 'GATETEST_TELEMETRY', 'GATETEST_API_BASE_URL', 'NEXT_PUBLIC_BASE_URL', 'GATETEST_PUBLIC_BASE_URL'];
let saved; let root;
beforeEach(() => {
  ledger.at(1); // the owner column and index are the migration runner's (ADR-003)
  saved = {};
  for (const k of ENV) { saved[k] = process.env[k]; delete process.env[k]; }
  root = makeTempDir('noise-sync-');
  seedMemory(root);
  remote._resetForTests();
});
afterEach(() => {
  ledger.reset();
  for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  remote._resetForTests();
});

describe('GT-F.44 part 2: website dismissals reach the CLI', () => {
  it('control pair: the key owner\'s dismissals soften the module; another owner\'s do not', async () => {
    const store = makeStore(rowsFor(KEY_A, 'security:eval', 6, 'src/a.js'));
    process.env.GATETEST_API_KEY = KEY_A;
    remote._resetForTests(await prepared(store));
    assert.ok(noise.computePenalties(root).security < 1, 'owner A dismissed 6 times: softened');

    process.env.GATETEST_API_KEY = KEY_B;
    remote._resetForTests(await prepared(store));
    assert.deepStrictEqual(noise.computePenalties(root), {}, 'owner B has none: not softened');
    assert.deepStrictEqual(noise.noiseStatus(root), { checked: true, reason: null });
  });

  it('no key: no fetch at all and the output is unchanged', () => {
    let fetched = 0;
    remote._resetForTests(() => { fetched++; return { error: 'x' }; });
    assert.deepStrictEqual(noise.computePenalties(root), {});
    assert.deepStrictEqual(noise.noiseStatus(root), { checked: true, reason: null });
    assert.strictEqual(fetched, 0);
  });

  it('telemetry off: no fetch even with a key', () => {
    process.env.GATETEST_API_KEY = KEY_A;
    process.env.GATETEST_NO_TELEMETRY = '1';
    let fetched = 0;
    remote._resetForTests(() => { fetched++; return { error: 'x' }; });
    noise.computePenalties(root);
    assert.strictEqual(fetched, 0);
  });

  it('a self-hosted API host never receives the key', () => {
    assert.strictEqual(remote.resolveRemote(root, { GATETEST_API_KEY: KEY_A, GATETEST_API_BASE_URL: 'https://example.invalid' }), null);
    assert.ok(remote.resolveRemote(root, { GATETEST_API_KEY: KEY_A }), 'default host is allowed');
  });

  it('a fetch failure is a not-checked reason and the model still answers', () => {
    process.env.GATETEST_API_KEY = KEY_A;
    remote._resetForTests(() => ({ error: 'unreachable' }));
    assert.deepStrictEqual(noise.computePenalties(root), {});
    assert.deepStrictEqual(noise.noiseStatus(root), { checked: false, reason: 'website dismissals: unreachable' });
  });

  it('the route: no key is 401 and a bad key is 401, and the store is not touched', async () => {
    const store = makeStore([]);
    assert.strictEqual((await call(store, null)).status, 401);
    assert.strictEqual((await call(store, 'Bearer nope')).status, 401);
    assert.strictEqual(store.calls.length, 0);
  });

  it('the route: rule ids and counts only, no path, code or comment fields', async () => {
    const store = makeStore([
      ...rowsFor(KEY_A, 'security:eval', 2, 'src/a.js'),
      ...rowsFor(KEY_A, 'lint:no-var:src/b.js:9', 1, 'src/b.js'),
      ...rowsFor(KEY_A, 'weird:/etc/passwd', 1, null),
    ]);
    const r = await call(store, `Bearer ${KEY_A}`);
    assert.strictEqual(r.status, 200);
    assert.deepStrictEqual(Object.keys(r.body).sort(), ['rules', 'scope', 'status']);
    assert.deepStrictEqual(r.body.rules, [{ rule: 'security:eval', count: 2 }, { rule: 'lint:no-var', count: 1 }]);
    const text = JSON.stringify(r.body);
    for (const leak of ['src/', 'passwd', 'secret note', 'pi_1', 'example.com']) assert.ok(!text.includes(leak), leak);
    for (const c of store.calls) {
      assert.ok(/owner_hash = \$1/.test(c.text), 'owner-scoped, parameterised');
      assert.ok(!c.text.includes(ownerHashFor(OWNERS[KEY_A])), 'the owner is a parameter, never inlined');
    }
  });

  it('schema behind: the route is not_checked with the fixed reason and runs no query', async () => {
    ledger.at(0);
    const store = makeStore(rowsFor(KEY_A, 'security:eval', 2, 'src/a.js'));
    const r = await call(store, `Bearer ${KEY_A}`);
    assert.strictEqual(r.status, 503);
    assert.strictEqual(r.body.status, 'not_checked');
    assert.strictEqual(store.calls.length, 0);
    assert.doesNotMatch(fs.readFileSync(path.join(__dirname, '..', 'website', 'app', 'lib', 'noise-dismissals.js'), 'utf8'), /CREATE\s+TABLE|ALTER\s+TABLE|CREATE\s+INDEX/i);
  });

  it('the route: an unreadable store is not_checked with fixed text, never err.message', async () => {
    const boom = { query: async () => { throw new Error('password=hunter2 at db.internal'); } };
    const r = await handleDismissals({ req: { headers: { authorization: `Bearer ${KEY_A}` } }, authenticate, getSql: () => boom });
    assert.deepStrictEqual(r.body, { status: 'not_checked', reason: 'the dismissal store could not be read' });
    assert.ok(!JSON.stringify(r).includes('hunter2'));
  });

  it('the client fetch speaks to a real server and drops malformed rules', async () => {
    const server = http.createServer((req, res) => {
      if (req.headers.authorization !== `Bearer ${KEY_A}`) { res.statusCode = 401; res.end('{"status":"unauthorized"}'); return; }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ status: 'ok', scope: 'key-owner', rules: [{ rule: 'security:eval', count: 3 }, { rule: '../x', count: 5 }, { rule: 'a:b', count: -1 }] }));
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${server.address().port}/api/noise/dismissals`;
    try {
      assert.deepStrictEqual(remote.parseBody(await remote.fetchBody(url, KEY_A)), { byModule: { security: 3 } });
      await assert.rejects(remote.fetchBody(url, KEY_B), /key not accepted/);
    } finally { server.close(); }
    await assert.rejects(remote.fetchBody('http://127.0.0.1:1/x', KEY_A, 500), /unreachable/);
  });

  it('write side: only a valid key attributes an owner; anonymous stays NULL and never authenticates', async () => {
    let checked = 0;
    const auth = async (req) => { checked++; return authenticate(req); };
    assert.strictEqual(await ownerHashFromRequest({ headers: {} }, auth), null);
    assert.strictEqual(checked, 0, 'no key presented: no key check');
    assert.strictEqual(await ownerHashFromRequest({ headers: { authorization: 'Bearer nope' } }, auth), null);
    assert.strictEqual(await ownerHashFromRequest({ headers: { authorization: `Bearer ${KEY_A}` } }, auth), ownerHashFor(OWNERS[KEY_A]));
    assert.notStrictEqual(ownerHashFor(OWNERS[KEY_A]), ownerHashFor(OWNERS[KEY_B]));
    const boom = async () => { throw new Error('db down'); };
    assert.strictEqual(await ownerHashFromRequest({ headers: { authorization: `Bearer ${KEY_A}` } }, boom), null);
  });

  it('the dismiss route and store use the shared owner derivation (one definition)', () => {
    const route = fs.readFileSync(path.join(__dirname, '..', 'website', 'app', 'api', 'finding', 'dismiss', 'route.ts'), 'utf8');
    const store = fs.readFileSync(path.join(__dirname, '..', 'website', 'app', 'lib', 'finding-feedback-store.ts'), 'utf8');
    assert.match(route, /ownerForDismissal\(\{[\s\S]*authenticate: authenticateTelemetryKey[\s\S]*scanId: body\.scanId/);
    assert.match(store, /insertDismissal\(/);
    assert.doesNotMatch(store, /INSERT INTO finding_dismissals/);
  });

  function consoleOut(noiseModel) {
    const lines = [];
    const orig = console.log;
    console.log = (...a) => lines.push(a.join(' '));
    try {
      const em = new EventEmitter();
      new ConsoleReporter(em);
      em.emit('suite:end', { gateStatus: 'passed', checks: { noiseModel }, modules: [], fixes: { total: 0 }, duration: 1, failedModules: [] });
    } finally { console.log = orig; }
    return lines.join('\n');
  }

  it('reporter: remote-only failure says local softening applied; whole-store failure keeps the old line', () => {
    const remoteOnly = consoleOut({ softened: 0, checked: false, reason: 'website dismissals: unreachable' });
    assert.match(remoteOnly, /Noise model: website dismissals not checked \(unreachable\); local softening applied/);
    assert.doesNotMatch(remoteOnly, /Noise model: not checked/);
    const whole = consoleOut({ softened: 0, checked: false, reason: 'memory.json is not valid JSON' });
    assert.match(whole, /Noise model: not checked \(memory\.json is not valid JSON\)/);
    assert.doesNotMatch(whole, /local softening applied/);
  });

  describe('a website dismissal (no key) takes the owner of the scan it holds the capability for', () => {
    const { accountKeyForEmail } = require('../website/app/lib/usage-ledger');
    const CAP_A = 'cs_test_' + 'A'.repeat(40);
    const CAP_B = 'cs_test_' + 'B'.repeat(40);
    const LEDGER = { [CAP_A]: accountKeyForEmail('a@example.com'), [CAP_B]: accountKeyForEmail('b@example.com'), '42': accountKeyForEmail('a@example.com'), 'webhook:abc': accountKeyForEmail('a@example.com') };
    const sqlFor = (rowFor) => ({
      calls: [],
      async query(text, params) {
        this.calls.push({ text, params });
        if (rowFor) return rowFor(params[0]);
        return LEDGER[params[0]] ? [{ scan_id: params[0], account_key: LEDGER[params[0]] }] : [];
      },
    });
    const noKey = { headers: {} };
    const owner = (scanId, req = noKey, sql = sqlFor()) => ownerForDismissal({ req, authenticate, getSql: () => sql, scanId });

    it('control pair: the right capability attributes; a guessed id without it does not', async () => {
      assert.strictEqual(await owner(CAP_A), ownerHashFor(OWNERS[KEY_A]), 'same string as the key path');
      assert.notStrictEqual(await owner(CAP_A), ownerHashFor(OWNERS[KEY_B]));
      const sql = sqlFor();
      assert.strictEqual(await owner('42', noKey, sql), null, 'a numeric queue id is not a capability');
      assert.strictEqual(await owner('webhook:abc', noKey, sql), null, 'a delivery id is not a capability');
      assert.strictEqual(await owner('cs_test_short', noKey, sql), null);
      assert.strictEqual(sql.calls.length, 0, 'a non-capability never reaches the ledger');
      assert.strictEqual(await owner(undefined), null);
      assert.strictEqual(await owner('cs_test_' + 'Z'.repeat(40)), null, 'a well-formed id the ledger does not know');
    });

    it('a capability for scan X used against scan Y does not attribute', async () => {
      // Even if the lookup answered with another scan\'s row, the stored id must equal the presented one.
      const wrongRow = sqlFor(() => [{ scan_id: CAP_B, account_key: LEDGER[CAP_B] }]);
      assert.strictEqual(await owner(CAP_A, noKey, wrongRow), null);
      assert.strictEqual(await owner(CAP_B), ownerHashFor(OWNERS[KEY_B]));
    });

    it('end to end: a dismissal on A\'s scan is in A\'s list and not B\'s; an ownerless one stays NULL', async () => {
      const store = makeStore([{ owner_hash: await owner(CAP_A), rule: 'security:eval', file: 'src/a.js' }, { owner_hash: await owner('42'), rule: 'lint:x', file: null }]);
      assert.deepStrictEqual((await call(store, `Bearer ${KEY_A}`)).body.rules, [{ rule: 'security:eval', count: 1 }]);
      assert.deepStrictEqual((await call(store, `Bearer ${KEY_B}`)).body.rules, []);
    });

    it('a valid key wins over the scan owner; a bad key falls back to the scan owner', async () => {
      assert.strictEqual(await owner(CAP_A, { headers: { authorization: `Bearer ${KEY_B}` } }), ownerHashFor(OWNERS[KEY_B]));
      assert.strictEqual(await owner(CAP_A, { headers: { authorization: 'Bearer nope' } }), ownerHashFor(OWNERS[KEY_A]));
    });

    it('the capability is a bound parameter; an unreadable ledger is anonymous, with no error text', async () => {
      const sql = sqlFor();
      await owner(CAP_A, noKey, sql);
      assert.ok(!sql.calls[0].text.includes('cs_test'), 'parameterised');
      const boom = { query: async () => { throw new Error('secret db detail'); } };
      assert.strictEqual(await owner(CAP_A, noKey, boom), null);
    });
  });

  it('the dismiss button is wired: component posts the capability, panel renders it, ledger indexes scan_id', () => {
    const read = (...p) => fs.readFileSync(path.join(__dirname, '..', ...p), 'utf8');
    const comp = read('website', 'app', 'components', 'FindingDismiss.tsx');
    assert.match(comp, /fetch\("\/api\/finding\/dismiss"/);
    assert.match(comp, /scanId: scanId \|\| undefined/);
    assert.match(comp, /aria-label=\{`Mark the/);
    for (const stage of ['pending', 'done', 'failed']) assert.ok(comp.includes(`"${stage}"`), stage);
    assert.doesNotMatch(comp, /#[0-9a-fA-F]{3,8}\b|rgb\(/, 'no colour literals');
    assert.match(read('website', 'app', 'components', 'FindingsPanel.tsx'), /<FindingDismiss[\s\S]*scanId=\{scanId\}/);
    assert.match(read('website', 'migrations', 'schema', '0001_baseline.sql'), /CREATE INDEX IF NOT EXISTS idx_usage_events_scan_id/);
  });
});

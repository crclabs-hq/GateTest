'use strict';

// GT-F.162: the MCP key lookup must answer not-checked (503) when the schema ledger is behind,
// never authenticate and never say "invalid key" (401).

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ledger = require('./helpers/schema-ledger');

const WEB = path.join(__dirname, '..', 'website');
const FILE = path.join(WEB, 'app', 'lib', 'api-key.ts');
const KEY = 'gtmcp_' + 'a'.repeat(64);

function loadTs(file, mocks) {
  const ts = require(path.join(WEB, 'node_modules', 'typescript', 'lib', 'typescript.js'));
  const { outputText } = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
    fileName: file,
  });
  const m = new Module(file, module);
  m.filename = file;
  m.paths = Module._nodeModulePaths(path.dirname(file));
  const realRequire = m.require.bind(m);
  m.require = (id) => (Object.prototype.hasOwnProperty.call(mocks, id) ? mocks[id] : realRequire(id));
  m._compile(outputText, file);
  return m.exports;
}

function load(rows, queries, failWith) {
  const sql = async () => {
    queries.push(1);
    if (failWith) throw failWith;
    return rows;
  };
  return loadTs(FILE, { './db': { getDb: () => sql } });
}
const req = (key) => ({ headers: { get: (n) => (n.toLowerCase() === 'authorization' ? `Bearer ${key}` : null) } });
const ACTIVE = [{ stripe_subscription_id: 's1', status: 'active', customer_email: 'a@b.c' }];

describe('authenticateTelemetryKey: gtmcp_ lookup vs the migration ledger', () => {
  afterEach(() => ledger.reset());

  describe('schema current (control)', () => {
    beforeEach(() => ledger.at(11));
    it('an active key authenticates', async () => {
      const q = [];
      const r = await load(ACTIVE, q).authenticateTelemetryKey(req(KEY));
      assert.equal(r.ok, true);
      assert.equal(r.key.id, 'mcp-s1');
      assert.equal(q.length, 1);
    });
    it('an unknown key is 401 invalid', async () => {
      const r = await load([], []).authenticateTelemetryKey(req(KEY));
      assert.deepEqual([r.ok, r.status, r.error], [false, 401, 'Invalid API key']);
    });
    it('a non-schema error still propagates as before', async () => {
      await assert.rejects(() => load([], [], new Error('boom')).authenticateTelemetryKey(req(KEY)), /boom/);
    });
  });

  for (const [name, set] of [['ledger at 0', () => ledger.at(0)], ['ledger unreadable', () => ledger.unreadable()]]) {
    describe(name, () => {
      beforeEach(set);
      it('503 not_checked, no key query, not authenticated, not 401', async () => {
        const q = [];
        const r = await load(ACTIVE, q).authenticateTelemetryKey(req(KEY));
        assert.equal(r.ok, false);
        assert.equal(r.status, 503);
        assert.equal(r.state, 'not_checked');
        assert.ok(r.reason);
        assert.equal(q.length, 0);
      });
    });
  }
});

describe('noise dismissals caller maps the 503 to not_checked, not unauthorized', () => {
  it('503 from authenticate answers 503 not_checked; a real 401 stays 401', async () => {
    const { handleDismissals } = require('../website/app/lib/noise-dismissals');
    const call = (auth) => handleDismissals({ req: {}, authenticate: async () => auth, getSql: () => { throw new Error('no query'); } });
    const a = await call({ ok: false, status: 503, error: 'x', state: 'not_checked', reason: 'r' });
    assert.equal(a.status, 503);
    assert.equal(a.body.status, 'not_checked');
    const b = await call({ ok: false, status: 401, error: 'Invalid API key' });
    assert.equal(b.status, 401);
    assert.equal(b.body.status, 'unauthorized');
  });
});

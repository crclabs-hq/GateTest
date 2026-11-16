'use strict';

// GT-F.162: /api/memory answers 503 { state: "not_checked", reason } when the schema ledger is behind.

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ledger = require('./helpers/schema-ledger');
const { assertSchema } = require('../website/app/lib/migrate/require-schema');

const WEB = path.join(__dirname, '..', 'website');
const FILE = path.join(WEB, 'app', 'api', 'memory', 'route.ts');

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

function load(calls, ensure) {
  const ok = (v) => ({ ok: true, value: v });
  return loadTs(FILE, {
    'next/server': { NextResponse: { json: (body, init) => ({ body, status: (init && init.status) || 200 }) } },
    '@/app/lib/json-body': require('../website/app/lib/json-body'),
    '@/app/lib/api-key': {
      authenticateApiKey: async () => ({ ok: true, key: { id: 'k1', tier_allowed: 'scan_fix', customer_email: 'a@b.c' } }),
      checkRateLimit: async () => null,
      recordApiCall: async () => { calls.push('record'); },
    },
    '@/app/lib/customer-memory': {
      ensureMemoryTable: ensure || (() => assertSchema(1)),
      tierAllowed: () => true,
      validateScope: () => ok('s'), validateKey: () => ok('k'), validateValue: () => ok('v'),
      setValue: async () => { calls.push('query'); },
      getValue: async () => { calls.push('query'); return { value: 'v' }; },
      listKeys: async () => { calls.push('query'); return []; },
      deleteValue: async () => { calls.push('query'); return true; },
    },
  });
}
const get = (q) => ({ url: 'http://x/api/memory?' + q, headers: { get: () => null } });
const post = () => ({ url: 'http://x/api/memory', headers: { get: () => null }, json: async () => ({ scope: 's', key: 'k', value: 'v' }) });
const del = () => get('scope=s&key=k');

describe('/api/memory vs the migration ledger', () => {
  afterEach(() => ledger.reset());

  describe('schema current (control)', () => {
    beforeEach(() => ledger.at(1));
    it('GET list, POST and DELETE proceed as before', async () => {
      const c = [];
      const r = load(c);
      assert.equal((await r.GET(get('scope=s'))).status, 200);
      assert.equal((await r.POST(post())).status, 200);
      assert.equal((await r.DELETE(del())).status, 200);
      assert.equal(c.filter((x) => x === 'query').length, 3);
    });
    it('a non-schema error is not swallowed: it is a fixed 500 (API-HARDEN), never the error text', async () => {
      const r = load([], async () => { throw new Error('boom'); });
      const res = await r.GET(get('scope=s'));
      assert.equal(res.status, 500);
      assert.deepEqual(res.body, { error: 'memory_store_failed', code: 'MEMORY_STORE_FAILED' });
    });
  });

  describe('ledger at 0', () => {
    beforeEach(() => ledger.at(0));
    for (const [verb, mk] of [['GET', () => get('scope=s')], ['POST', post], ['DELETE', del]]) {
      it(`${verb}: 503 not_checked, no query, no usage record`, async () => {
        const c = [];
        const res = await load(c)[verb](mk());
        assert.equal(res.status, 503);
        assert.equal(res.body.state, 'not_checked');
        assert.match(res.body.reason, /schema at 0, needs 1/);
        assert.deepEqual(c, []);
      });
    }
  });
});

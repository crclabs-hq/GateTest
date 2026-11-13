'use strict';
/**
 * DELETE /api/admin/notify — the removal route behind "Stored only to send
 * this one email; reply to remove." on /connect/gluecron
 * (docs/onboarding-audit/05-synthesis.md §7 PR 9).
 *
 * The route file is transpiled with the vendored `typescript` (the harness
 * tests/admin-route-guard.test.js uses) and run for real against the REAL
 * lib/notify-store.js over an in-memory notify_signups table. Only the
 * system edges are stood in for: `next/server` (NextResponse.json), the
 * database handle, and the admin gate (its own behaviour is proven in
 * tests/admin-route-guard.test.js; here it answers what a refusal or a pass
 * would, and the test asserts the route asked for the same-origin check).
 *
 * Who may call it: the admin only. Who may not: an anonymous visitor (401),
 * an admin's cookie riding a cross-site request (403) — and in neither case
 * is a row touched.
 */

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const ROOT = path.join(__dirname, '..');
const WEB = path.join(ROOT, 'website');
const ROUTE = path.join(WEB, 'app', 'api', 'admin', 'notify', 'route.ts');
const TS_COMPILER_PATH = path.join(WEB, 'node_modules', 'typescript', 'lib', 'typescript.js');
const Store = require('../website/app/lib/notify-store');
const ledger = require('./helpers/schema-ledger');

function loadTs(file, mocks) {
  const ts = require(TS_COMPILER_PATH);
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

const fakeNextServer = {
  NextResponse: {
    json(body, init = {}) {
      return { body, status: init.status ?? 200, headers: { ...(init.headers || {}) } };
    },
  },
};

/** notify_signups in memory: the same three statements the store issues. */
function tableSql() {
  const rows = [];
  let id = 1;
  const sql = (strings, ...values) => {
    const text = strings.join('?').replace(/\s+/g, ' ').trim();
    if (text.startsWith('INSERT INTO notify_signups')) {
      const [email, topic] = values;
      if (rows.some((r) => r.email === email && r.topic === topic)) return Promise.resolve([]);
      rows.push({ id: id++, email, topic });
      return Promise.resolve([{ id: id - 1 }]);
    }
    if (text.startsWith('DELETE FROM notify_signups')) {
      const [email, topic] = values;
      const i = rows.findIndex((r) => r.email === email && r.topic === topic);
      return Promise.resolve(i === -1 ? [] : rows.splice(i, 1).map((r) => ({ id: r.id })));
    }
    return Promise.reject(new Error(`unexpected statement: ${text}`));
  };
  sql.rows = rows;
  return sql;
}

function fakeReq(body, { raw } = {}) {
  return {
    method: 'DELETE',
    headers: new Headers({ origin: 'https://gatetest.example' }),
    cookies: { get: () => undefined },
    json: async () => {
      if (raw !== undefined) return JSON.parse(raw);
      return body;
    },
  };
}

let sql;
let gate; // what the stand-in admin gate answers: null (pass) or a refusal
let gateCalls;
let savedDbUrl;
let route;

beforeEach(async () => {
  ledger.at(1);
  sql = tableSql();
  await Store.addSignup(sql, { email: 'reader@example.com', topic: 'gluecron' });
  gate = null;
  gateCalls = [];
  savedDbUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = 'postgresql://test@db.test.invalid/gatetest';
  route = loadTs(ROUTE, {
    'next/server': fakeNextServer,
    '@/app/lib/admin-guard': {
      requireAdminRouteAsync: (req, opts) => {
        gateCalls.push(opts);
        return gate;
      },
    },
    '@/app/lib/db': { getDb: () => sql },
    '@/app/lib/notify-store': Store,
  });
});

afterEach(() => {
  ledger.reset();
  if (savedDbUrl === undefined) delete process.env.DATABASE_URL;
  else process.env.DATABASE_URL = savedDbUrl;
});

describe('DELETE /api/admin/notify — who may call it', () => {
  it('asks the admin gate for the same-origin check and step-up on this write', async () => {
    await route.DELETE(fakeReq({ email: 'reader@example.com', topic: 'gluecron' }));
    assert.deepEqual(gateCalls, [{ mutating: true, fresh: true }]);
  });

  it('an anonymous visitor gets the 401 and no row is touched', async () => {
    gate = { body: { error: 'unauthorized' }, status: 401, headers: { 'cache-control': 'no-store' } };
    const res = await route.DELETE(fakeReq({ email: 'reader@example.com', topic: 'gluecron' }));
    assert.equal(res.status, 401);
    assert.equal(sql.rows.length, 1, 'the signup is still there');
  });

  it('an admin cookie on a cross-site request gets the 403 and no row is touched', async () => {
    gate = { body: { error: 'cross_origin' }, status: 403, headers: { 'cache-control': 'no-store' } };
    const res = await route.DELETE(fakeReq({ email: 'reader@example.com', topic: 'gluecron' }));
    assert.equal(res.status, 403);
    assert.equal(sql.rows.length, 1);
  });
});

describe('DELETE /api/admin/notify — the removal', () => {
  it('the admin removes the row: 200 removed:true, and the table is empty', async () => {
    const res = await route.DELETE(fakeReq({ email: ' Reader@Example.com ', topic: 'gluecron' }));
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { ok: true, removed: true });
    assert.equal(res.headers['cache-control'], 'no-store');
    assert.deepEqual(sql.rows, []);
  });

  it('a removal that matched nothing is a 404 removed:false — never a false success', async () => {
    const res = await route.DELETE(fakeReq({ email: 'stranger@example.com', topic: 'gluecron' }));
    assert.equal(res.status, 404);
    assert.equal(res.body.ok, false);
    assert.equal(res.body.removed, false);
    assert.equal(sql.rows.length, 1, 'the other address is untouched');
  });

  it('the same address on another topic is not removed by this one', async () => {
    const res = await route.DELETE(fakeReq({ email: 'reader@example.com', topic: 'pentest' }));
    assert.equal(res.status, 404);
    assert.equal(sql.rows.length, 1);
  });

  it('bad input is a 400 before the database is asked', async () => {
    const cases = [
      [fakeReq(null, { raw: '{not json' }), /invalid JSON/],
      [fakeReq({ email: 'nope', topic: 'gluecron' }), /valid email/],
      [fakeReq({ email: 'reader@example.com', topic: 'jetpacks' }), /unknown topic/],
      [fakeReq({ topic: 'gluecron' }), /valid email/],
    ];
    for (const [req, re] of cases) {
      const res = await route.DELETE(req);
      assert.equal(res.status, 400);
      assert.match(res.body.error, re);
    }
    assert.equal(sql.rows.length, 1);
  });

  it('with no database configured it says so (503), not "removed"', async () => {
    delete process.env.DATABASE_URL;
    const res = await route.DELETE(fakeReq({ email: 'reader@example.com', topic: 'gluecron' }));
    assert.equal(res.status, 503);
    assert.equal(res.body.ok, false);
    assert.match(res.body.error, /DATABASE_URL unset/);
  });

  it('a schema the migrations have not reached is a 503, not "removed", and no row is touched', async () => {
    ledger.at(0);
    const logged = [];
    const orig = console.error;
    console.error = (...args) => logged.push(args.join(' '));
    try {
      const res = await route.DELETE(fakeReq({ email: 'reader@example.com', topic: 'gluecron' }));
      assert.equal(res.status, 503);
      assert.equal(res.body.ok, false);
    } finally {
      console.error = orig;
    }
    assert.match(logged.join('\n'), /schema not checked: schema at 0, needs 1/);
    assert.equal(sql.rows.length, 1, 'the row is still there');
  });

  it('a database failure is a 503 whose body and log never carry the address', async () => {
    const failing = () => Promise.reject(new Error('connection refused'));
    route = loadTs(ROUTE, {
      'next/server': fakeNextServer,
      '@/app/lib/admin-guard': { requireAdminRouteAsync: () => null },
      '@/app/lib/db': { getDb: () => failing },
      '@/app/lib/notify-store': Store,
    });
    const logged = [];
    const orig = console.error;
    console.error = (...args) => logged.push(args.join(' '));
    try {
      const res = await route.DELETE(fakeReq({ email: 'reader@example.com', topic: 'gluecron' }));
      assert.equal(res.status, 503);
      assert.doesNotMatch(JSON.stringify(res.body), /reader@example\.com/);
    } finally {
      console.error = orig;
    }
    assert.ok(logged.length > 0, 'the failure is logged');
    assert.doesNotMatch(logged.join('\n'), /reader@example\.com/);
  });
});

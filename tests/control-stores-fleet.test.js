'use strict';

// /api/scan/fleet persists its results instead of discarding them.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { loadTsRoute } = require('./helpers/load-ts-route');
const { makeDb, loadStore, okMigrated } = require('./control-stores-fakedb');

const nextServer = {
  NextResponse: { json: (body, init) => new Response(JSON.stringify(body), { status: (init && init.status) || 200, headers: { 'content-type': 'application/json' } }) },
};
const REPO = { name: 'a', full_name: 'o/a', html_url: 'https://github.com/o/a', archived: false, fork: false };
const limiter = { guard: async () => ({ allowed: true }) };

function loadFleet(sql) {
  const real = loadStore('estate');
  return loadTsRoute('app/api/scan/fleet/route.ts', {
    'next/server': nextServer,
    '@/app/lib/site-url': { SITE_URL: 'https://site.test' },
    '@/app/lib/admin-auth-origin': { isAdminRequestSameOriginAsync: async () => true },
    '@/app/lib/db-rate-limit': { dbLimiter: () => limiter },
    '@/app/lib/db': { getDb: () => sql },
    '@/app/lib/control/stores/estate': {
      findingKey: real.findingKey,
      recordRun: (s, r) => real.recordRun(s, r, { ensureMigrated: okMigrated }),
      upsertFindings: (s, a) => real.upsertFindings(s, a, { ensureMigrated: okMigrated }),
    },
  });
}

async function run(sql, modules) {
  const realFetch = global.fetch;
  global.fetch = async (url) => (String(url).startsWith('https://api.github.com/')
    ? new Response(JSON.stringify([REPO]), { status: 200 })
    : new Response(JSON.stringify({ modules, totalIssues: 1 }), { status: 200 }));
  try {
    const res = await loadFleet(sql).POST({ headers: new Headers(), json: async () => ({ org: 'o' }) });
    return await res.json();
  } finally { global.fetch = realFetch; }
}

const failed = [{ name: 'secrets', status: 'failed', issues: 1, details: ['src/a.js:3 hardcoded key'] }];

describe('fleet route persistence', () => {
  it('stores the run and the finding; a clean second run marks it not_reproduced', async () => {
    const { sql, t } = makeDb();
    const first = await run(sql, failed);
    assert.deepEqual(first.persistence, { state: 'ok' });
    assert.equal(t.runs.length, 1);
    const row = [...t.findings.values()][0];
    assert.equal(row.state, 'open');
    assert.equal(row.file, 'src/a.js');
    await run(sql, [{ name: 'secrets', status: 'passed', issues: 0 }]);
    assert.equal([...t.findings.values()][0].state, 'not_reproduced');
  });

  it('control: DB down, the report is still returned with persistence not_checked', async () => {
    const out = await run(makeDb({ down: true }).sql, failed);
    assert.equal(out.reposScanned, 1);
    assert.equal(out.persistence.state, 'not_checked');
  });
});

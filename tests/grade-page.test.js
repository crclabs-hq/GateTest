'use strict';

/**
 * GT-D.8 grade pages: the dark flag, the privacy gate, the untrusted-only grade.
 * Control pairs: flag off (no DB call) / on; private, unknown, absent / public;
 * trusted-or-unrecorded scan (no grade) / untrusted scan (grade).
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { resolveGradePage, gradePagesEnabled, modelFromRow, GRADE_HOST } = require('../website/app/lib/grade-page');

const ON = { GATETEST_GRADE_PAGES_ENABLED: '1' };
const MODS = [
  { name: 'syntax', status: 'passed' },
  { name: 'lint', status: 'passed' },
  { name: 'live', status: 'skipped' },
];
const FINDING = { module: 'lint', severity: 'warning', message: 'MSG-SECRET', file: 'src/private/path.js' };

function row(over = {}) {
  return {
    repository: 'acme/widget',
    sha: 'abcdef1234567',
    completed_at: '2026-10-30T10:00:00Z',
    metadata: { repoVisibility: 'public' },
    result_json: { modules: MODS, findings: [FINDING], summary: { trust: { mode: 'untrusted' } } },
    ...over,
  };
}

function fakeSql(rows) {
  const calls = [];
  const sql = (strings, ...vals) => { calls.push({ text: strings.join('?'), vals }); return Promise.resolve(rows); };
  return { sql, calls };
}

async function run(rows, env = ON, slug = ['acme', 'widget']) {
  const f = fakeSql(rows);
  let getSqlCalls = 0;
  const out = await resolveGradePage({ owner: slug[0], repo: slug[1], env, getSql: () => { getSqlCalls++; return f.sql; } });
  return { out, calls: f.calls, getSqlCalls };
}

describe('GT-D.8 flag', () => {
  it('only exactly "1" is on', () => {
    assert.equal(gradePagesEnabled({ GATETEST_GRADE_PAGES_ENABLED: '1' }), true);
    for (const v of [undefined, '', '0', 'true', ' 1', '1 ']) {
      assert.equal(gradePagesEnabled({ GATETEST_GRADE_PAGES_ENABLED: v }), false, String(v));
    }
  });
  it('off: not_found and no DB access at all', async () => {
    const r = await run([row()], {});
    assert.equal(r.out.kind, 'not_found');
    assert.equal(r.getSqlCalls, 0);
    assert.equal(r.calls.length, 0);
  });
  it('on (control): the same row renders', async () => {
    const r = await run([row()]);
    assert.equal(r.out.kind, 'page');
    assert.equal(r.calls.length, 1);
  });
  it('bad slug is not_found with no DB access', async () => {
    const r = await run([row()], ON, ['acme', '../etc']);
    assert.equal(r.out.kind, 'not_found');
    assert.equal(r.getSqlCalls, 0);
  });
  it('query is parameterised', async () => {
    const r = await run([row()]);
    assert.ok(r.calls[0].vals.includes('acme/widget'));
    assert.ok(!r.calls[0].text.includes('acme/widget'));
  });
});

describe('GT-D.8 privacy gate', () => {
  for (const [label, metadata] of [
    ['private', { repoVisibility: 'private' }],
    ['not checked', { repoVisibility: 'not checked' }],
    ['absent', {}],
    ['null metadata', null],
  ]) {
    it(`${label} repo is not_found`, async () => {
      assert.equal((await run([row({ metadata })])).out.kind, 'not_found');
    });
  }
  it('visibility is judged on the latest scan, not used to pick it', async () => {
    const r = await run([row()]);
    assert.ok(!r.calls[0].vals.includes('public'));
    assert.doesNotMatch(r.calls[0].text, /repoVisibility/);
    assert.match(r.calls[0].text, /ORDER BY completed_at DESC/);
  });
  it('a repo whose latest scan is private is not_found (control: latest public renders)', async () => {
    assert.equal((await run([row({ metadata: { repoVisibility: 'private' } })])).out.kind, 'not_found');
    assert.equal((await run([row()])).out.kind, 'page');
  });
  it('reads GitHub rows only, so a same-named repo on another host is never shown', async () => {
    const r = await run([row()]);
    assert.equal(GRADE_HOST, 'github');
    assert.match(r.calls[0].text, /host = \?/);
    assert.ok(r.calls[0].vals.includes('github'));
    assert.ok(!r.calls[0].vals.includes('gluecron'));
  });
  it('no stored scan is not_found', async () => {
    assert.equal((await run([])).out.kind, 'not_found');
  });
  it('a DB error is not_found, not a 500', async () => {
    const out = await resolveGradePage({ owner: 'a', repo: 'b', env: ON, getSql: () => () => Promise.reject(new Error('down')) });
    assert.equal(out.kind, 'not_found');
  });
});

describe('GT-D.8 model', () => {
  it('untrusted public scan: grade plus the not-checked list, no messages or paths', () => {
    const m = modelFromRow(row());
    assert.equal(m.grade, 'A');
    assert.deepEqual(m.notChecked.map((n) => n.name), ['live']);
    const json = JSON.stringify(m);
    assert.ok(!json.includes('MSG-SECRET') && !json.includes('src/private'));
  });
  it('trust unrecorded: no grade, says so', () => {
    const m = modelFromRow(row({ result_json: { modules: MODS, findings: [FINDING] } }));
    assert.equal(m.grade, null);
    assert.equal(m.notChecked[0].name, 'Grade');
  });
  it('trusted scan: no grade', () => {
    const m = modelFromRow(row({ result_json: { modules: MODS, findings: [], summary: { trust: { mode: 'trusted' } } } }));
    assert.equal(m.grade, null);
    assert.match(m.notChecked[0].reason, /not the untrusted view/);
  });
  it('no finding list: no grade, never a clean A', () => {
    const m = modelFromRow(row({ result_json: { modules: MODS, summary: { trust: { mode: 'untrusted' } } } }));
    assert.equal(m.grade, null);
    assert.ok(m.notChecked.some((n) => n.name === 'Findings'));
  });
});

describe('GT-D.8 route is dark', () => {
  const page = fs.readFileSync(path.join(__dirname, '..', 'website/app/r/[owner]/[repo]/page.tsx'), 'utf8');
  it('page delegates to resolveGradePage and calls notFound', () => {
    assert.match(page, /resolveGradePage/);
    assert.match(page, /notFound\(\)/);
  });
  it('is not linked from sitemap, nav or footer', () => {
    const app = path.join(__dirname, '..', 'website/app');
    for (const f of ['sitemap.ts', 'components/Footer.tsx', 'components/Nav.tsx']) {
      const p = path.join(app, f);
      if (fs.existsSync(p)) assert.ok(!/['"`]\/r\//.test(fs.readFileSync(p, 'utf8')), f);
    }
  });
  it('names no AI vendor', () => {
    assert.ok(!/claude|anthropic|openai/i.test(page));
  });
});

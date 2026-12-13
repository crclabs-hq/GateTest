'use strict';

/**
 * GT-F.240: Admin Console 26h Estate Daily Full-Scan Freshness Panel & Red Alert.
 * Control-pair tests covering:
 *   1. Fresh (< 26h): all registered estate repos fresh -> status: 'ok', overdueCount: 0
 *   2. Stale (> 26h) & Missing Red Alert -> status: 'alert', overdueCount >= 1, exact slug/age/timestamp
 *   3. Three-state honesty: DB error / null sql / empty registry -> status: 'not_checked' (never 'ok', zero raw err.message leak)
 *   4. Escaped React rendering, zero dangerouslySetInnerHTML, zero duplicated 26h literal, OverviewView wiring
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { loadControl, ROOT, WEB } = require('./control-harness');
const { ESTATE_FRESH_HOURS, ESTATE_FRESHNESS_MAX_AGE_MS } = require('../src/core/estate-daily-intake');

const ts = require(path.join(WEB, 'node_modules', 'typescript', 'lib', 'typescript.js'));
const React = require(path.join(WEB, 'node_modules', 'react'));
const { renderToStaticMarkup } = require(path.join(WEB, 'node_modules', 'react-dom', 'server'));

const HOUR_MS = 3600000;
const NOW_ISO = '2026-12-13T12:00:00.000Z';
const NOW_MS = Date.parse(NOW_ISO);
const SHA_A = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';
const SHA_B = 'b2c3d4e5f60718293a4b5c6d7e8f901234567890';

function makeSqlFromRows(rows) {
  return async () => rows;
}

function makeThrowingSql(message) {
  return async () => {
    throw new Error(message);
  };
}

function loadTsx(rel, overrides = {}) {
  const cache = new Map();
  function resolveFile(from, id) {
    let base;
    if (id.startsWith('@/')) base = path.join(WEB, id.slice(2));
    else if (id.startsWith('@lib/')) base = path.join(ROOT, 'lib', id.slice(5));
    else base = path.resolve(path.dirname(from), id);
    const tries = [base, `${base}.tsx`, `${base}.ts`, `${base}.js`, path.join(base, 'index.ts')];
    return tries.find((f) => fs.existsSync(f) && fs.statSync(f).isFile());
  }
  function load(file) {
    if (cache.has(file)) return cache.get(file).exports;
    if (file.endsWith('app/lib/db.ts')) return { getDb: () => { throw new Error('getDb unavailable in test'); } };
    if (!/\.(tsx|ts)$/.test(file)) return require(file);
    const m = new Module(file, module);
    m.filename = file;
    m.paths = [path.join(WEB, 'node_modules'), ...Module._nodeModulePaths(path.dirname(file))];
    cache.set(file, m);
    m.require = (id) => {
      if (id === 'react') return React;
      if (id === 'react/jsx-runtime') return require(path.join(WEB, 'node_modules', 'react', 'jsx-runtime.js'));
      if (id.startsWith('.') || id.startsWith('@/') || id.startsWith('@lib/')) {
        const target = resolveFile(file, id);
        if (!target) throw new Error(`cannot resolve ${id} from ${file}`);
        const hit = Object.keys(overrides).find((k) => target.endsWith(k));
        return hit ? overrides[hit] : load(target);
      }
      return require(id);
    };
    const { outputText } = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true, jsx: ts.JsxEmit.ReactJSX },
      fileName: file,
    });
    m._compile(outputText, file);
    return m.exports;
  }
  return load(path.join(WEB, rel));
}

const freshnessMod = loadControl('app/lib/control/read/estate-freshness.ts');
const { EstateFreshnessPanel } = loadTsx('app/admin/components/EstateFreshnessPanel.tsx');

describe('GT-F.240 Admin Estate Daily Full-Scan Freshness Read Model', () => {
  it('reuses canonical 26h SLA threshold from src/core/estate-daily-intake.js with zero duplicated constants', () => {
    assert.equal(freshnessMod.ESTATE_FRESH_HOURS, ESTATE_FRESH_HOURS);
    assert.equal(freshnessMod.ESTATE_FRESHNESS_MAX_AGE_MS, ESTATE_FRESHNESS_MAX_AGE_MS);
    const readSrc = fs.readFileSync(path.join(WEB, 'app/lib/control/read/estate-freshness.ts'), 'utf8');
    const panelSrc = fs.readFileSync(path.join(WEB, 'app/admin/components/EstateFreshnessPanel.tsx'), 'utf8');
    assert.doesNotMatch(readSrc, /\b26\b/, 'read module must not hardcode 26h threshold');
    assert.doesNotMatch(panelSrc, /dangerouslySetInnerHTML/, 'panel must never use dangerouslySetInnerHTML');
    assert.doesNotMatch(panelSrc, /#[0-9a-fA-F]{3,8}\b|rgba?\(|hsla?\(/, 'panel must carry zero raw color literals');
  });

  it('Control 1 (Fresh): all registered estate repos accepted < 26h ago -> status: ok, overdueCount: 0', async () => {
    const acceptedA = new Date(NOW_MS - 2 * HOUR_MS).toISOString();
    const acceptedB = new Date(NOW_MS - 25.5 * HOUR_MS).toISOString();
    const sql = makeSqlFromRows([
      { id: 10, repo: 'ccantynz/gatetest', sha: SHA_A, findings_total: 4, detail: { acceptedAt: acceptedA, blockingCount: 0, gateStatus: 'PASSED' }, created_at: acceptedA },
      { id: 11, repo: 'ccantynz/tallrig', sha: SHA_B, findings_total: 7, detail: { acceptedAt: acceptedB, blockingCount: 2, gateStatus: 'BLOCKED' }, created_at: acceptedB },
    ]);
    const summary = await freshnessMod.readEstateFreshnessSummary(sql, {
      expectedRepos: ['ccantynz/gatetest', 'ccantynz/tallrig'],
      now: NOW_MS,
    });
    assert.equal(summary.status, 'ok');
    assert.equal(summary.checked, true);
    assert.equal(summary.slaHours, ESTATE_FRESH_HOURS);
    assert.equal(summary.totalCount, 2);
    assert.equal(summary.freshCount, 2);
    assert.equal(summary.overdueCount, 0);
    assert.deepEqual(summary.overdueRepos, []);
    assert.deepEqual(summary.overdue, []);
    assert.equal(summary.platforms[0].blockingCount, 0);
    assert.equal(summary.platforms[1].blockingCount, 2);
    assert.equal(summary.platforms[1].acceptedAt, acceptedB);

    const html = renderToStaticMarkup(React.createElement(EstateFreshnessPanel, { summary }));
    assert.match(html, /FRESH \(&lt; 26h\)/);
    assert.match(html, /26h SLA/);
    assert.match(html, /ccantynz\/gatetest/);
    assert.match(html, /ccantynz\/tallrig/);
    assert.match(html, /2 \/ 2 fresh within 26h SLA/);
    assert.doesNotMatch(html, /role="alert"/);
  });

  it('Control 2a (Stale > 26h Red Alert): one repo 27h old -> status: alert, overdueCount: 1, exact slug & age & timestamp', async () => {
    const freshAt = new Date(NOW_MS - 3 * HOUR_MS).toISOString();
    const staleAt = new Date(NOW_MS - 27 * HOUR_MS).toISOString();
    const sql = makeSqlFromRows([
      { id: 20, repo: 'ccantynz/gatetest', sha: SHA_A, findings_total: 0, detail: { acceptedAt: freshAt, blockingCount: 0, gateStatus: 'PASSED' }, created_at: freshAt },
      { id: 21, repo: 'ccantynz/tallrig', sha: SHA_B, findings_total: 5, detail: { acceptedAt: staleAt, blockingCount: 3, gateStatus: 'BLOCKED' }, created_at: staleAt },
    ]);
    const summary = await freshnessMod.readEstateFreshnessSummary(sql, {
      expectedRepos: ['ccantynz/gatetest', 'ccantynz/tallrig'],
      now: NOW_MS,
    });
    assert.equal(summary.status, 'alert');
    assert.equal(summary.checked, true);
    assert.equal(summary.freshCount, 1);
    assert.equal(summary.overdueCount, 1);
    assert.deepEqual(summary.overdueRepos, ['ccantynz/tallrig']);
    assert.equal(summary.overdue.length, 1);
    assert.equal(summary.overdue[0].repo, 'ccantynz/tallrig');
    assert.equal(summary.overdue[0].ageHours, 27);
    assert.equal(summary.overdue[0].acceptedAt, staleAt);
    assert.equal(summary.overdue[0].blockingCount, 3);
    assert.equal(summary.overdue[0].reason, 'stale_over_26h');

    const html = renderToStaticMarkup(React.createElement(EstateFreshnessPanel, { summary }));
    assert.match(html, /role="alert"/);
    assert.match(html, /RED ALERT \(1 overdue\)/);
    assert.match(html, /ccantynz\/tallrig/);
    assert.match(html, /27h/);
    assert.ok(html.includes(staleAt), 'alert panel must show exact last accepted timestamp');
    assert.match(html, /OVERDUE/);
  });

  it('Control 2b (Missing / Never Reported Red Alert): missing repo -> status: alert, blockingCount null (never fake 0)', async () => {
    const freshAt = new Date(NOW_MS - 1 * HOUR_MS).toISOString();
    const sql = makeSqlFromRows([
      { id: 30, repo: 'ccantynz/gatetest', sha: SHA_A, findings_total: 0, detail: { acceptedAt: freshAt, blockingCount: 0, gateStatus: 'PASSED' }, created_at: freshAt },
    ]);
    const summary = await freshnessMod.readEstateFreshnessSummary(sql, {
      expectedRepos: ['ccantynz/gatetest', 'ccantynz/voxlen'],
      now: NOW_MS,
    });
    assert.equal(summary.status, 'alert');
    assert.equal(summary.overdueCount, 1);
    assert.deepEqual(summary.overdueRepos, ['ccantynz/voxlen']);
    assert.equal(summary.overdue[0].reason, 'never_reported');
    assert.equal(summary.overdue[0].ageHours, null);
    assert.equal(summary.overdue[0].acceptedAt, null);
    assert.equal(summary.overdue[0].blockingCount, null);

    const html = renderToStaticMarkup(React.createElement(EstateFreshnessPanel, { summary }));
    assert.match(html, /role="alert"/);
    assert.match(html, /ccantynz\/voxlen \(never reported\)/);
    assert.match(html, /MISSING/);
  });

  it('Control 3 (Three-State Honesty): DB throws, null sql, or empty registry -> status: not_checked (never ok, zero raw error leak)', async () => {
    const secretErr = 'FATAL: password authentication failed for user postgres_prod at 10.24.0.99:5432';
    const cases = [
      await freshnessMod.readEstateFreshnessSummary(makeThrowingSql(secretErr), { expectedRepos: ['ccantynz/gatetest'], now: NOW_MS }),
      await freshnessMod.readEstateFreshnessSummary(null, { expectedRepos: ['ccantynz/gatetest'], now: NOW_MS }),
      await freshnessMod.readEstateFreshnessSummary(makeSqlFromRows([]), { expectedRepos: [], now: NOW_MS }),
    ];
    for (const summary of cases) {
      assert.equal(summary.status, 'not_checked');
      assert.equal(summary.checked, false);
      assert.notEqual(summary.status, 'ok');
      assert.equal(summary.platforms.length, 0);
      const json = JSON.stringify(summary);
      assert.ok(!json.includes('postgres_prod') && !json.includes('10.24.0.99') && !json.includes('FATAL'), 'raw DB error must never leak');
    }

    const throwingStoreMod = loadControl('app/lib/control/read/estate-freshness.ts', {
      'app/lib/estate-intake-store.js': {
        ESTATE_FRESH_HOURS,
        ESTATE_FRESHNESS_MAX_AGE_MS,
        readEstateFreshness: async () => { throw new Error(secretErr); },
      },
    });
    const outerErr = await throwingStoreMod.readEstateFreshnessSummary(makeSqlFromRows([]), { expectedRepos: ['ccantynz/gatetest'], now: NOW_MS });
    assert.equal(outerErr.status, 'not_checked');
    assert.equal(outerErr.reason, 'estate_freshness_unreadable');
    assert.ok(!JSON.stringify(outerErr).includes('postgres_prod'));

    const html = renderToStaticMarkup(React.createElement(EstateFreshnessPanel, { summary: cases[0] }));
    assert.match(html, /NOT CHECKED/);
    assert.match(html, /No platform is shown as fresh/);
    assert.ok(!html.includes('postgres_prod') && !html.includes('10.24.0.99'));
    assert.doesNotMatch(html, /FRESH \(&lt;/);
  });

  it('XSS escaping & Mission Control OverviewView wiring', async () => {
    const xssSlug = '<script>alert("xss")</script>';
    const html = renderToStaticMarkup(React.createElement(EstateFreshnessPanel, {
      summary: {
        status: 'alert', checked: true, slaHours: ESTATE_FRESH_HOURS, maxAgeMs: ESTATE_FRESHNESS_MAX_AGE_MS,
        totalCount: 1, freshCount: 0, overdueCount: 1, overdueRepos: [xssSlug],
        overdue: [{ repo: xssSlug, status: 'alert', reason: 'never_reported', ageHours: null, acceptedAt: null, commitSha: null, blockingCount: null, findingsCount: null, gateStatus: null }],
        platforms: [{ repo: xssSlug, status: 'alert', reason: 'never_reported', ageHours: null, acceptedAt: null, commitSha: null, blockingCount: null, findingsCount: null, gateStatus: null }],
        reason: 'stale_platforms_present',
      },
    }));
    assert.ok(!html.includes('<script>'), 'script tag must be escaped');
    assert.ok(html.includes('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'));

    const savedDbUrl = process.env.DATABASE_URL;
    delete process.env.DATABASE_URL;
    try {
      const { OverviewView } = loadTsx('app/admin/(console)/overview/OverviewView.tsx');
      const el = await OverviewView();
      const ovHtml = renderToStaticMarkup(el);
      assert.match(ovHtml, /Estate daily full-scan freshness \(26h SLA\)/);
      assert.match(ovHtml, /NOT CHECKED/);
      assert.match(ovHtml, /Estate blocking findings/);
    } finally {
      if (savedDbUrl !== undefined) process.env.DATABASE_URL = savedDbUrl;
    }
  });
});

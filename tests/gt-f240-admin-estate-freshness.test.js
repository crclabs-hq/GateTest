'use strict';

/**
 * GT-F.240: Admin Console 26h Estate Daily Full-Scan Freshness Panel & Red Alert.
 * Control-pair tests covering:
 *   1. Fresh (< 26h): all registered estate repos fresh -> status: 'ok', overdueCount: 0
 *   2. Stale (> 26h) & Missing Red Alert -> status: 'alert', overdueCount >= 1, exact slug/age/timestamp
 *   3. Three-state honesty: DB error / null sql / empty registry / invalid maxAgeMs / unknown raw.status -> 'not_checked'
 *   4. Fail-closed numeric/timestamp/slug guards: future_timestamp, invalid_repo_slug, NaN/Infinity/negative, missing/corrupt blockingCount
 *   5. OverviewView fail-closed tile & SSR guard: all-missing, partial-missing, alert, fresh control, controlSql() throw
 *   6. Escaped React rendering, zero dangerouslySetInnerHTML, zero duplicated 26h literal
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

const makeSqlFromRows = (rows) => async () => rows;
const makeThrowingSql = (message) => async () => { throw new Error(message); };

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

const makeSummary = (overrides = {}) => ({
  status: 'ok', checked: true, slaHours: ESTATE_FRESH_HOURS, maxAgeMs: ESTATE_FRESHNESS_MAX_AGE_MS,
  totalCount: 2, freshCount: 2, overdueCount: 0, overdueRepos: [], overdue: [], platforms: [],
  reason: 'all_platforms_fresh', ...overrides,
});

describe('GT-F.240 Admin Estate Daily Full-Scan Freshness Read Model & Panel', () => {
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
    const summary = await freshnessMod.readEstateFreshnessSummary(sql, { expectedRepos: ['ccantynz/gatetest', 'ccantynz/tallrig'], now: NOW_MS });
    assert.deepEqual([summary.status, summary.checked, summary.slaHours, summary.totalCount, summary.freshCount, summary.overdueCount], ['ok', true, ESTATE_FRESH_HOURS, 2, 2, 0]);
    assert.deepEqual([summary.platforms[0].blockingCount, summary.platforms[1].blockingCount, summary.platforms[1].acceptedAt], [0, 2, acceptedB]);
    const html = renderToStaticMarkup(React.createElement(EstateFreshnessPanel, { summary }));
    assert.match(html, /FRESH \(&lt; 26h\)/);
    assert.match(html, /2 \/ 2 fresh within 26h SLA/);
    assert.doesNotMatch(html, /role="alert"/);
  });

  it('Control 2 (Stale > 26h & Never Reported Red Alert): exact slug, age, timestamp, and null blockingCount when missing', async () => {
    const freshAt = new Date(NOW_MS - 3 * HOUR_MS).toISOString();
    const staleAt = new Date(NOW_MS - 27 * HOUR_MS).toISOString();
    const sql = makeSqlFromRows([
      { id: 20, repo: 'ccantynz/gatetest', sha: SHA_A, findings_total: 0, detail: { acceptedAt: freshAt, blockingCount: 0, gateStatus: 'PASSED' }, created_at: freshAt },
      { id: 21, repo: 'ccantynz/tallrig', sha: SHA_B, findings_total: 5, detail: { acceptedAt: staleAt, blockingCount: 3, gateStatus: 'BLOCKED' }, created_at: staleAt },
    ]);
    const stale = await freshnessMod.readEstateFreshnessSummary(sql, { expectedRepos: ['ccantynz/gatetest', 'ccantynz/tallrig', 'ccantynz/voxlen'], now: NOW_MS });
    assert.deepEqual([stale.status, stale.checked, stale.freshCount, stale.overdueCount], ['alert', true, 1, 2]);
    assert.deepEqual(stale.overdueRepos, ['ccantynz/tallrig', 'ccantynz/voxlen']);
    assert.deepEqual([stale.overdue[0].ageHours, stale.overdue[0].acceptedAt, stale.overdue[0].blockingCount, stale.overdue[0].reason], [27, staleAt, 3, 'stale_over_26h']);
    assert.deepEqual([stale.overdue[1].ageHours, stale.overdue[1].acceptedAt, stale.overdue[1].blockingCount, stale.overdue[1].reason], [null, null, null, 'never_reported']);

    const html = renderToStaticMarkup(React.createElement(EstateFreshnessPanel, { summary: stale }));
    assert.match(html, /role="alert"/);
    assert.match(html, /RED ALERT \(2 overdue\)/);
    assert.ok(html.includes(`ccantynz/tallrig (27h, last ${staleAt})`));
    assert.ok(html.includes('ccantynz/voxlen (never reported)'));
    assert.ok(!html.includes('last null'));
    assert.match(html, /OVERDUE/);
    assert.match(html, /MISSING/);
  });

  it('Control 3 (Three-State Honesty): DB throws, null sql, empty registry, invalid maxAgeMs, unknown raw.status -> not_checked (zero raw leak)', async () => {
    const secretErr = 'FATAL: password authentication failed for user postgres_prod at 10.24.0.99:5432';
    const cases = [
      await freshnessMod.readEstateFreshnessSummary(makeThrowingSql(secretErr), { expectedRepos: ['ccantynz/gatetest'], now: NOW_MS }),
      await freshnessMod.readEstateFreshnessSummary(null, { expectedRepos: ['ccantynz/gatetest'], now: NOW_MS }),
      await freshnessMod.readEstateFreshnessSummary(makeSqlFromRows([]), { expectedRepos: [], now: NOW_MS }),
      await freshnessMod.readEstateFreshnessSummary(makeSqlFromRows([]), { expectedRepos: ['ccantynz/gatetest'], now: NOW_MS, maxAgeMs: NaN }),
      await freshnessMod.readEstateFreshnessSummary(makeSqlFromRows([]), { expectedRepos: ['ccantynz/gatetest'], now: NOW_MS, maxAgeMs: Infinity }),
      await freshnessMod.readEstateFreshnessSummary(makeSqlFromRows([]), { expectedRepos: ['ccantynz/gatetest'], now: NOW_MS, maxAgeMs: -5 }),
    ];
    for (const s of cases) {
      assert.equal(s.status, 'not_checked');
      assert.equal(s.checked, false);
      assert.equal(Number.isFinite(s.maxAgeMs) && s.maxAgeMs > 0, true);
      const json = JSON.stringify(s);
      assert.ok(!json.includes('postgres_prod') && !json.includes('10.24.0.99') && !json.includes('FATAL'));
    }

    const throwingStoreMod = loadControl('app/lib/control/read/estate-freshness.ts', {
      'app/lib/estate-intake-store.js': {
        ESTATE_FRESH_HOURS, ESTATE_FRESHNESS_MAX_AGE_MS,
        readEstateFreshness: async () => { throw new Error(secretErr); },
      },
    });
    const outerErr = await throwingStoreMod.readEstateFreshnessSummary(makeSqlFromRows([]), { expectedRepos: ['ccantynz/gatetest'], now: NOW_MS });
    assert.deepEqual([outerErr.status, outerErr.reason], ['not_checked', 'estate_freshness_unreadable']);
    assert.ok(!JSON.stringify(outerErr).includes('postgres_prod'));

    const bogusStatusMod = loadControl('app/lib/control/read/estate-freshness.ts', {
      'app/lib/estate-intake-store.js': {
        ESTATE_FRESH_HOURS, ESTATE_FRESHNESS_MAX_AGE_MS,
        readEstateFreshness: async () => ({ status: 'weird', checked: true, platforms: [{ repo: 'ccantynz/gatetest', status: 'green', reason: 'fresh', ageHours: 1, acceptedAt: NOW_ISO }] }),
      },
    });
    assert.equal((await bogusStatusMod.readEstateFreshnessSummary(makeSqlFromRows([]))).status, 'not_checked');

    const redMismatchMod = loadControl('app/lib/control/read/estate-freshness.ts', {
      'app/lib/estate-intake-store.js': {
        ESTATE_FRESH_HOURS, ESTATE_FRESHNESS_MAX_AGE_MS,
        readEstateFreshness: async () => ({ status: 'red', checked: true, platforms: [{ repo: 'ccantynz/gatetest', status: 'green', reason: 'fresh', ageHours: 1, acceptedAt: NOW_ISO, blockingCount: 0 }] }),
      },
    });
    const redRes = await redMismatchMod.readEstateFreshnessSummary(makeSqlFromRows([]));
    assert.equal(redRes.status, 'alert', 'raw.status === red must never return ok even when overdue is empty');
    const redHtml = renderToStaticMarkup(React.createElement(EstateFreshnessPanel, { summary: redRes }));
    assert.match(redHtml, /role="alert"/);
    assert.match(redHtml, /RED ALERT/);

    const html = renderToStaticMarkup(React.createElement(EstateFreshnessPanel, { summary: cases[0] }));
    assert.match(html, /NOT CHECKED/);
    assert.match(html, /No platform is shown as fresh/);
    assert.doesNotMatch(html, /FRESH \(&lt;/);
  });

  it('Control 4 (Fail-Closed Edge Cases): future_timestamp, invalid_repo_slug, corrupt/missing blockingCount, NaN/Infinity/negative', async () => {
    const futureAt = new Date(NOW_MS + 2 * HOUR_MS).toISOString();
    const freshAt = new Date(NOW_MS - 1 * HOUR_MS).toISOString();
    const sql = makeSqlFromRows([
      { id: 40, repo: 'ccantynz/tallrig', sha: SHA_A, findings_total: 'bad', detail: { acceptedAt: futureAt, blockingCount: -3 }, created_at: futureAt },
      { id: 41, repo: 'ccantynz/gatetest', sha: SHA_B, findings_total: null, detail: { acceptedAt: freshAt }, created_at: freshAt },
      { id: 42, repo: 'ccantynz/voxlen', sha: SHA_A, findings_total: '9', detail: { acceptedAt: freshAt, blockingCount: '4' }, created_at: freshAt },
      { id: 43, repo: 'ccantynz/davenroe', sha: SHA_A, findings_total: 2, detail: { acceptedAt: 'not-a-date', blockingCount: 5 }, created_at: null },
    ]);
    const summary = await freshnessMod.readEstateFreshnessSummary(sql, {
      expectedRepos: ['ccantynz/tallrig', 'ccantynz/gatetest', 'ccantynz/voxlen', 'ccantynz/davenroe', 'invalid-slug', ''],
      now: NOW_MS,
    });
    assert.equal(summary.status, 'alert');
    const byRepo = new Map(summary.platforms.map((p) => [p.repo, p]));
    assert.deepEqual([byRepo.get('ccantynz/tallrig').reason, byRepo.get('ccantynz/tallrig').blockingCount, byRepo.get('ccantynz/tallrig').findingsCount], ['future_timestamp', null, null]);
    assert.deepEqual([byRepo.get('ccantynz/gatetest').blockingCount, byRepo.get('ccantynz/gatetest').findingsCount], [null, null], 'missing detail.blockingCount must stay null, never coerce to 0');
    assert.deepEqual([byRepo.get('ccantynz/voxlen').blockingCount, byRepo.get('ccantynz/voxlen').findingsCount], [4, 9], 'numeric strings parse cleanly');
    assert.deepEqual([byRepo.get('ccantynz/davenroe').reason, byRepo.get('ccantynz/davenroe').acceptedAt, byRepo.get('ccantynz/davenroe').blockingCount], ['never_reported', null, null], 'no blockingCount attached when acceptedAt is null');

    const html = renderToStaticMarkup(React.createElement(EstateFreshnessPanel, { summary }));
    assert.match(html, /FUTURE TS/);
    assert.match(html, /future \(2h ahead\)/);
    assert.match(html, /future timestamp 2h ahead/);
    assert.match(html, /INVALID/);
    assert.match(html, /invalid repo slug/);
    assert.ok(!html.includes('NaN') && !html.includes('Infinity') && !html.includes('last null'));

    const corruptPanelHtml = renderToStaticMarkup(React.createElement(EstateFreshnessPanel, {
      summary: makeSummary({
        status: 'alert', overdueCount: 1, freshCount: 0, totalCount: 1, overdueRepos: ['ccantynz/bad'],
        overdue: [{ repo: 'ccantynz/bad', status: 'alert', reason: 'stale_over_26h', ageHours: NaN, acceptedAt: null, commitSha: null, blockingCount: Infinity, findingsCount: -1, gateStatus: null }],
        platforms: [{ repo: 'ccantynz/bad', status: 'alert', reason: 'stale_over_26h', ageHours: -4, acceptedAt: null, commitSha: null, blockingCount: -9, findingsCount: NaN, gateStatus: null }],
      }),
    }));
    assert.ok(!corruptPanelHtml.includes('NaN') && !corruptPanelHtml.includes('Infinity') && !corruptPanelHtml.includes('-9') && !corruptPanelHtml.includes('last null'));
  });

  it('Control 5 (OverviewView Fail-Closed Tile & SSR Guard): never fakes 0 on missing/partial/stale; controlSql() throw -> NOT CHECKED', async () => {
    const renderOverview = async (overrides) => {
      const { OverviewView } = loadTsx('app/admin/(console)/overview/OverviewView.tsx', overrides);
      return renderToStaticMarkup(await OverviewView());
    };
    const tileSection = (html) => {
      const m = html.match(/<section class="mc-tile"[^>]*aria-label="Estate blocking findings:[^"]*"[\s\S]*?<\/section>/);
      assert.ok(m, 'Estate blocking findings tile must be rendered');
      return m[0];
    };

    // 5a: controlSql() throws on malformed DATABASE_URL -> SSR does not crash, tile is NOT CHECKED
    const throwHtml = await renderOverview({
      'app/lib/control/contracts.ts': { controlSql: () => { throw new Error('malformed DATABASE_URL postgres://secret@host'); }, logFailure: (c) => c },
    });
    const throwTile = tileSection(throwHtml);
    assert.match(throwTile, /data-state="NOT CHECKED"/);
    assert.doesNotMatch(throwTile, /mc-tile-value/);
    assert.ok(!throwHtml.includes('postgres://secret'));

    // 5b: all-missing -> FLAGGED with "—" (never bare 0)
    const allMissingTile = tileSection(await renderOverview({
      'app/lib/control/read/estate-freshness.ts': {
        readEstateFreshnessSummary: async () => makeSummary({
          status: 'alert', totalCount: 2, freshCount: 0, overdueCount: 2, overdueRepos: ['ccantynz/a', 'ccantynz/b'],
          overdue: [
            { repo: 'ccantynz/a', status: 'alert', reason: 'never_reported', ageHours: null, acceptedAt: null, commitSha: null, blockingCount: null, findingsCount: null, gateStatus: null },
            { repo: 'ccantynz/b', status: 'alert', reason: 'never_reported', ageHours: null, acceptedAt: null, commitSha: null, blockingCount: null, findingsCount: null, gateStatus: null },
          ],
          platforms: [
            { repo: 'ccantynz/a', status: 'alert', reason: 'never_reported', ageHours: null, acceptedAt: null, commitSha: null, blockingCount: null, findingsCount: null, gateStatus: null },
            { repo: 'ccantynz/b', status: 'alert', reason: 'never_reported', ageHours: null, acceptedAt: null, commitSha: null, blockingCount: null, findingsCount: null, gateStatus: null },
          ],
        }),
      },
    }));
    assert.match(allMissingTile, /data-state="FLAGGED"/);
    assert.match(allMissingTile, /<div class="mc-tile-value mc-num">—<\/div>/);
    assert.match(allMissingTile, /Incomplete coverage \(0\/2 reported/);

    // 5c: partial-missing with 0 blocking on reported -> FLAGGED with "—" (never bare 0)
    const partialZeroTile = tileSection(await renderOverview({
      'app/lib/control/read/estate-freshness.ts': {
        readEstateFreshnessSummary: async () => makeSummary({
          status: 'alert', totalCount: 2, freshCount: 1, overdueCount: 1, overdueRepos: ['ccantynz/b'],
          overdue: [{ repo: 'ccantynz/b', status: 'alert', reason: 'never_reported', ageHours: null, acceptedAt: null, commitSha: null, blockingCount: null, findingsCount: null, gateStatus: null }],
          platforms: [
            { repo: 'ccantynz/a', status: 'ok', reason: 'fresh', ageHours: 1, acceptedAt: NOW_ISO, commitSha: SHA_A, blockingCount: 0, findingsCount: 0, gateStatus: 'PASSED' },
            { repo: 'ccantynz/b', status: 'alert', reason: 'never_reported', ageHours: null, acceptedAt: null, commitSha: null, blockingCount: null, findingsCount: null, gateStatus: null },
          ],
        }),
      },
    }));
    assert.match(partialZeroTile, /data-state="FLAGGED"/);
    assert.match(partialZeroTile, /<div class="mc-tile-value mc-num">—<\/div>/);
    assert.match(partialZeroTile, /Incomplete coverage \(1\/2 reported/);

    // 5d: partial-missing with non-zero blocking -> FLAGGED with "3+" qualified total
    const partialNonZeroTile = tileSection(await renderOverview({
      'app/lib/control/read/estate-freshness.ts': {
        readEstateFreshnessSummary: async () => makeSummary({
          status: 'alert', totalCount: 2, freshCount: 1, overdueCount: 1, overdueRepos: ['ccantynz/b'],
          overdue: [{ repo: 'ccantynz/b', status: 'alert', reason: 'never_reported', ageHours: null, acceptedAt: null, commitSha: null, blockingCount: null, findingsCount: null, gateStatus: null }],
          platforms: [
            { repo: 'ccantynz/a', status: 'ok', reason: 'fresh', ageHours: 1, acceptedAt: NOW_ISO, commitSha: SHA_A, blockingCount: 3, findingsCount: 5, gateStatus: 'BLOCKED' },
            { repo: 'ccantynz/b', status: 'alert', reason: 'never_reported', ageHours: null, acceptedAt: null, commitSha: null, blockingCount: null, findingsCount: null, gateStatus: null },
          ],
        }),
      },
    }));
    assert.match(partialNonZeroTile, /data-state="FLAGGED"/);
    assert.match(partialNonZeroTile, /<div class="mc-tile-value mc-num">3\+<\/div>/);
    assert.match(partialNonZeroTile, /Incomplete coverage \(1\/2 reported/);

    // 5e: control — all fresh & reported with 0 blocking -> LIVE with 0
    const allFreshTile = tileSection(await renderOverview({
      'app/lib/control/read/estate-freshness.ts': {
        readEstateFreshnessSummary: async () => makeSummary({
          status: 'ok', totalCount: 2, freshCount: 2, overdueCount: 0,
          platforms: [
            { repo: 'ccantynz/a', status: 'ok', reason: 'fresh', ageHours: 1, acceptedAt: NOW_ISO, commitSha: SHA_A, blockingCount: 0, findingsCount: 0, gateStatus: 'PASSED' },
            { repo: 'ccantynz/b', status: 'ok', reason: 'fresh', ageHours: 2, acceptedAt: NOW_ISO, commitSha: SHA_B, blockingCount: 0, findingsCount: 0, gateStatus: 'PASSED' },
          ],
        }),
      },
    }));
    assert.match(allFreshTile, /data-state="LIVE"/);
    assert.match(allFreshTile, /<div class="mc-tile-value mc-num">0<\/div>/);
    assert.match(allFreshTile, /2\/2 fresh within 26h SLA/);
  });

  it('Control 6 (XSS Escaping): script payload in repo slug is HTML-escaped', () => {
    const xssSlug = '<script>alert("xss")</script>';
    const html = renderToStaticMarkup(React.createElement(EstateFreshnessPanel, {
      summary: makeSummary({
        status: 'alert', totalCount: 1, freshCount: 0, overdueCount: 1, overdueRepos: [xssSlug],
        overdue: [{ repo: xssSlug, status: 'alert', reason: 'never_reported', ageHours: null, acceptedAt: null, commitSha: null, blockingCount: null, findingsCount: null, gateStatus: null }],
        platforms: [{ repo: xssSlug, status: 'alert', reason: 'never_reported', ageHours: null, acceptedAt: null, commitSha: null, blockingCount: null, findingsCount: null, gateStatus: null }],
      }),
    }));
    assert.ok(!html.includes('<script>'));
    assert.ok(html.includes('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;'));
  });
});

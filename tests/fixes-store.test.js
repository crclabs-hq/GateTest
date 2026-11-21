/**
 * Tests for website/app/lib/fixes-store.js
 */
const { test, describe, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { ensureFixesTable, recordFix, listFixes, getFixStats, PAGE_SIZE } = require('../website/app/lib/fixes-store');
const ledger = require('./helpers/schema-ledger');

// fixes_log is created by the migration runner (ADR-003); the store only asks the ledger.
beforeEach(() => ledger.at(1));
afterEach(() => ledger.reset());

// ---------------------------------------------------------------------------
// Fake-sql factory — records every call for assertion.
// ---------------------------------------------------------------------------
function makeFakeSql(rowsByQuery = {}) {
  const calls = [];
  const fn = async function sql(strings, ...values) {
    const query = Array.isArray(strings) ? strings.join('?') : String(strings);
    calls.push({ query, values });
    // Return specific rows if configured
    for (const [pattern, rows] of Object.entries(rowsByQuery)) {
      if (query.includes(pattern)) return rows;
    }
    return [];
  };
  // Make it callable as a tagged-template (sql`...`) and record calls
  fn.calls = calls;
  return fn;
}

// ---------------------------------------------------------------------------
describe('ensureFixesTable', () => {
  test('runs no DDL: the table and indexes belong to the migration runner', async () => {
    const sql = makeFakeSql();
    await ensureFixesTable(sql);
    assert.equal(sql.calls.length, 0);
  });

  test('control: a schema behind the migrations is schema_not_checked from every operation, with no statement issued', async () => {
    ledger.at(0);
    const sql = makeFakeSql({ 'COUNT': [{ total: 3 }] });
    const notChecked = (e) => e.code === 'schema_not_checked' && /schema at 0, needs 1/.test(e.message);
    await assert.rejects(() => ensureFixesTable(sql), notChecked);
    await assert.rejects(() => recordFix({ sql, repoName: 'a/b', prUrl: 'https://github.com/a/b/pull/1' }), notChecked);
    await assert.rejects(() => listFixes({ sql }), notChecked);
    await assert.rejects(() => getFixStats({ sql }), notChecked);
    assert.equal(sql.calls.length, 0);
  });

  test('throws if sql is not a function', async () => {
    await assert.rejects(() => ensureFixesTable(null), /sql is required/);
  });
});

// ---------------------------------------------------------------------------
describe('recordFix', () => {
  test('inserts a row and returns id + created_at', async () => {
    const sql = makeFakeSql({
      'INSERT INTO fixes_log': [{ id: 'abc123', created_at: new Date() }],
    });
    const result = await recordFix({
      sql,
      repoName: 'owner/repo',
      prUrl: 'https://github.com/owner/repo/pull/1',
    });
    assert.equal(result.id, 'abc123');
  });

  test('passes all fields through to SQL', async () => {
    const sql = makeFakeSql({ 'INSERT INTO fixes_log': [{ id: 'x', created_at: new Date('2026-01-01T00:00:00Z') }] });
    await recordFix({
      sql,
      repoName: 'a/b',
      prUrl: 'https://github.com/a/b/pull/2',
      tier: 'nuclear',
      errorsFixed: 5,
      warningsFixed: 10,
      modulesFired: ['lint', 'secrets'],
      message: 'Fixed 2 files',
    });
    const insert = sql.calls.find(c => c.query.includes('INSERT'));
    assert.ok(insert);
    assert.deepEqual(insert.values, ['a/b', 'https://github.com/a/b/pull/2', 'nuclear', 5, 10, ['lint', 'secrets'], 'Fixed 2 files']);
  });

  test('truncates message to 500 chars', async () => {
    const sql = makeFakeSql({ 'INSERT INTO fixes_log': [{ id: 'y', created_at: new Date('2026-01-01T00:00:00Z') }] });
    const longMsg = 'x'.repeat(600);
    await recordFix({ sql, repoName: 'a/b', prUrl: 'https://github.com/a/b/pull/3', message: longMsg });
    const insert = sql.calls.find(c => c.query.includes('INSERT'));
    const msgValue = insert.values[insert.values.length - 1];
    assert.equal(msgValue.length, 500);
  });

  test('coerces negative errorsFixed to 0', async () => {
    const sql = makeFakeSql({ 'INSERT INTO fixes_log': [{ id: 'z', created_at: new Date('2026-01-01T00:00:00Z') }] });
    await recordFix({ sql, repoName: 'a/b', prUrl: 'https://github.com/a/b/pull/4', errorsFixed: -5 });
    const insert = sql.calls.find(c => c.query.includes('INSERT'));
    assert.equal(insert.values[3], 0);
  });

  test('throws without repoName', async () => {
    const sql = makeFakeSql({ 'INSERT INTO fixes_log': [] });
    await assert.rejects(() => recordFix({ sql, prUrl: 'https://github.com/a/b/pull/1' }), /repoName/);
  });

  test('throws without prUrl', async () => {
    const sql = makeFakeSql({ 'INSERT INTO fixes_log': [] });
    await assert.rejects(() => recordFix({ sql, repoName: 'a/b' }), /prUrl/);
  });

  test('throws if sql is not a function', async () => {
    await assert.rejects(() => recordFix({ sql: null, repoName: 'a/b', prUrl: 'x' }), /sql is required/);
  });
});

// ---------------------------------------------------------------------------
// The public fix registry lists PUBLIC repositories only (privacy follow-up, Craig 2026-11-21). The double does what
// the store's SQL says: the repo names, the newest scan_history row per hash (public + no newer mark), and the
// fixes_log rows for `repo_name = ANY(names)`.
const store = require('../website/app/lib/scan-history-store');
const hist = (ownerRepo, visibility, at = '2026-11-20T10:00:00Z') => ({
  repo_hash: store.hashRepoUrl(store.repoUrlFor('github.com', ownerRepo)), visibility, scanned_at: at,
});
let fixSeq = 0;
const fixRow = (repo_name, extra = {}) => ({
  id: `fix-${(fixSeq += 1)}`, created_at: '2026-11-20T00:00:00Z', repo_name, pr_url: `https://github.com/${repo_name}/pull/1`,
  tier: 'full', errors_fixed: 2, warnings_fixed: 3, modules_fired: ['lint'], message: 'free text from the customer', ...extra,
});
function fixesDb(fixes, history = [], marks = []) {
  const calls = [];
  const sql = async (strings, ...values) => {
    const text = strings.join('?');
    calls.push({ text, values });
    if (text.includes('SELECT DISTINCT repo_name')) return [...new Set(fixes.map((f) => f.repo_name))].map((repo_name) => ({ repo_name }));
    if (text.includes('DISTINCT ON (repo_hash)')) {
      const wanted = new Set(values[0]);
      const newest = new Map();
      for (const r of [...history].sort((x, y) => (x.scanned_at < y.scanned_at ? 1 : -1))) if (wanted.has(r.repo_hash) && !newest.has(r.repo_hash)) newest.set(r.repo_hash, r);
      return [...newest.values()]
        .filter((r) => r.visibility === 'public')
        .filter((r) => !text.includes('repo_visibility_marks') || !marks.some((m) => m.repo_hash === r.repo_hash && m.marked_at >= (r.observed_at || r.scanned_at)))
        .map((r) => ({ repo_hash: r.repo_hash }));
    }
    const mine = fixes.filter((f) => values[0].includes(f.repo_name));
    if (text.includes('COUNT(DISTINCT repo_name)')) {
      return [{ total_fixes: mine.length, total_errors_fixed: mine.reduce((n, f) => n + f.errors_fixed, 0), total_warnings_fixed: mine.reduce((n, f) => n + f.warnings_fixed, 0), unique_repos: new Set(mine.map((f) => f.repo_name)).size }];
    }
    if (text.includes('COUNT(*)')) return [{ total: mine.length }];
    if (text.includes('FROM fixes_log')) {
      const wanted = text.match(/SELECT\s+([\s\S]*?)\s+FROM fixes_log/)[1].split(',').map((c) => c.trim());
      return mine.map((f) => Object.fromEntries(wanted.map((c) => [c, f[c]])));
    }
    return [];
  };
  sql.calls = calls;
  return sql;
}
const marksOn = (ownerRepo, marked_at) => ({ repo_hash: store.hashRepoUrl(store.repoUrlFor('github.com', ownerRepo)), marked_at });

describe('listFixes — public repositories only', () => {
  beforeEach(() => ledger.at(store.VISIBILITY_SCHEMA_VERSION));

  test('returns fixes + pagination on page 1', async () => {
    const sql = fixesDb([fixRow('a/b')], [hist('a/b', 'public')]);
    const result = await listFixes({ sql, page: 1 });
    assert.equal(result.pagination.page, 1);
    assert.equal(result.pagination.total, 1);
    assert.equal(result.pagination.totalPages, 1);
    assert.equal(result.fixes.length, 1);
  });

  test('control: a public repository\'s fix is listed with tier, counts and modules, and nothing that names it', async () => {
    const sql = fixesDb([fixRow('acme/open')], [hist('acme/open', 'public')]);
    const result = await listFixes({ sql, page: 1 });
    assert.equal(result.fixes.length, 1);
    assert.equal(result.pagination.total, 1);
    assert.equal(result.pagination.page, 1);
    assert.equal(result.pagination.totalPages, 1);
    assert.deepEqual(Object.keys(result.fixes[0]).sort(), ['created_at', 'errors_fixed', 'id', 'modules_fired', 'tier', 'warnings_fixed']);
    assert.doesNotMatch(JSON.stringify(result), /acme|open|pull|free text/);
  });

  test('computes totalPages correctly', async () => {
    const many = Array.from({ length: 175 }, () => fixRow('a/b'));
    const result = await listFixes({ sql: fixesDb(many, [hist('a/b', 'public')]) });
    assert.equal(result.pagination.totalPages, Math.ceil(175 / PAGE_SIZE));
  });

  test('defaults to page 1 when not specified', async () => {
    const result = await listFixes({ sql: fixesDb([], []) });
    assert.equal(result.pagination.page, 1);
  });

  test('a private repository, an unknown one, one never scanned and one marked since its scan are not listed', async () => {
    const fixes = ['acme/priv', 'acme/odd', 'acme/never', 'acme/flipped', 'acme/open'].map((n) => fixRow(n));
    const history = [hist('acme/priv', 'private'), hist('acme/odd', 'not checked'), hist('acme/flipped', 'public'), hist('acme/open', 'public')];
    const sql = fixesDb(fixes, history, [marksOn('acme/flipped', '2026-11-21T00:00:00Z')]);
    const result = await listFixes({ sql });
    assert.equal(result.fixes.length, 1);
    assert.equal(result.fixes[0].id, fixes[4].id);
    assert.equal(result.pagination.total, 1);
    assert.equal((await getFixStats({ sql })).total_fixes, 1);
    assert.equal((await getFixStats({ sql })).unique_repos, 1);
  });

  test('with no public repository the answer is empty and no fixes_log row is read', async () => {
    const sql = fixesDb([fixRow('acme/priv')], [hist('acme/priv', 'private')]);
    const result = await listFixes({ sql });
    assert.deepEqual(result.fixes, []);
    assert.equal(result.pagination.total, 0);
    assert.deepEqual(await getFixStats({ sql }), { total_fixes: 0, total_errors_fixed: 0, total_warnings_fixed: 0, unique_repos: 0 });
    assert.ok(!sql.calls.some((c) => /SELECT id, created_at/.test(c.text)));
  });

  test('the SQL itself filters on the public predicate (visibility and the newer-mark clause)', async () => {
    const sql = fixesDb([fixRow('acme/open')], [hist('acme/open', 'public')]);
    await listFixes({ sql });
    const q = sql.calls.find((c) => c.text.includes('DISTINCT ON (repo_hash)')).text;
    assert.match(q, /latest\.visibility = 'public'/);
    assert.match(q, /NOT EXISTS \(SELECT 1 FROM repo_visibility_marks/);
  });

  test('before the visibility migration nothing is listed (every row reads private)', async () => {
    ledger.at(store.VISIBILITY_SCHEMA_VERSION - 1);
    const sql = fixesDb([fixRow('acme/open')], [hist('acme/open', 'public')]);
    assert.deepEqual((await listFixes({ sql })).fixes, []);
  });

  test('computes totalPages from the public total; page defaults to 1; sql is required', async () => {
    const many = Array.from({ length: 175 }, (_, i) => fixRow('acme/open', { id: `f${i}` }));
    const sql = fixesDb(many, [hist('acme/open', 'public')]);
    const result = await listFixes({ sql });
    assert.equal(result.pagination.page, 1);
    assert.equal(result.pagination.totalPages, Math.ceil(175 / PAGE_SIZE));
    await assert.rejects(() => listFixes({ sql: null }), /sql is required/);
  });
});

describe('getFixStats', () => {
  beforeEach(() => ledger.at(store.VISIBILITY_SCHEMA_VERSION));

  test('control: aggregates over public repositories', async () => {
    const sql = fixesDb([fixRow('a/one'), fixRow('a/one'), fixRow('b/two')], [hist('a/one', 'public'), hist('b/two', 'public')]);
    const stats = await getFixStats({ sql });
    assert.equal(stats.total_fixes, 3);
    assert.equal(stats.unique_repos, 2);
    assert.deepEqual([stats.total_fixes, stats.total_errors_fixed, stats.total_warnings_fixed, stats.unique_repos], [3, 6, 9, 2]);
  });

  test('returns aggregate counts', async () => {
    const names = Array.from({ length: 15 }, (_, i) => `org/r${i}`);
    const fixes = Array.from({ length: 42 }, (_, i) => fixRow(names[i % 15]));
    const stats = await getFixStats({ sql: fixesDb(fixes, names.map((n) => hist(n, 'public'))) });
    assert.equal(stats.total_fixes, 42);
    assert.equal(stats.unique_repos, 15);
  });

  test('returns zero-object when table is empty', async () => {
    const stats = await getFixStats({ sql: fixesDb([fixRow('a/priv')], [hist('a/priv', 'private')]) });
    assert.equal(stats.total_fixes ?? 0, 0);
    assert.equal(stats.unique_repos, 0);
  });

  test('throws if sql is not a function', async () => {
    await assert.rejects(() => getFixStats({ sql: 42 }), /sql is required/);
  });
});

// ---------------------------------------------------------------------------
describe('PAGE_SIZE', () => {
  test('is a positive integer', () => {
    assert.ok(Number.isInteger(PAGE_SIZE));
    assert.ok(PAGE_SIZE > 0);
  });
});

'use strict';

/**
 * GT-F.90 — every reader of `scans.score` asks the one withhold rule.
 *
 * GT-F.84 put the rule in gate-verdict.js (`storedGradeWithheldOf`,
 * `storedScoreForRead`) and applied it to the badges, /api/scan/status and the
 * dashboard. Five readers still printed or averaged the stored number of a
 * scan the time budget had cut (a row stored before GT-F.15 kept
 * `100 - 5 * issues`):
 *
 *   - the support agent's own-account facts ("health score N")
 *   - /api/stats/public (AVG over every completed paid scan)
 *   - /api/admin/stats (the recent-scans list and the AVG)
 *   - the admin Overview (AVG)       - tests/admin-overview-honest.test.js
 *   - the admin pipeline-trace stream (the live scan feed)
 *
 * An aggregate cannot fetch every row to ask the JS rule, so the rule also
 * exists once as SQL (`storedScoreReadableSql`). This file proves, per reader,
 * a control pair: the withheld row is excluded or worded, and the full row is
 * unchanged. The statements are run by a fake `sql` that applies the JS rule
 * wherever (and only where) the statement carries the imported predicate, so a
 * reader that drops it reads the inflated number and fails here. That the SQL
 * itself equals the JS rule is proved on a real PostgreSQL by
 * tests/heavy/stored-score-sql-pg.test.js over the same fixtures
 * (tests/helpers/stored-score-fixtures.js).
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const gv = require('../website/app/lib/gate-verdict');
const gs = require('../src/core/gate-status');
const { ownAccountFacts } = require('../website/app/lib/support/account');
const { loadTsRoute } = require('./helpers/load-ts-route');
const { FIXTURES, RAN, CUT, N_A } = require('./helpers/stored-score-fixtures');

const REPO_ROOT = path.join(__dirname, '..');
const readRepo = (rel) => fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
const PRED = gv.storedScoreReadableSql();

describe('the stored-score rule as SQL: one definition beside the JS rule', () => {
  it('JS rule over the shared fixtures: readable exactly where the fixture says', () => {
    for (const f of FIXTURES) {
      assert.equal(gv.storedScoreForRead(f.row) !== null, f.readable, f.name);
    }
  });

  it('the fixtures hold both halves: rows that are withheld and rows that are kept', () => {
    assert.ok(FIXTURES.filter((f) => f.readable).length >= 6);
    assert.ok(FIXTURES.filter((f) => !f.readable).length >= 6);
  });

  it('the predicate text is built from the one skip-reason constant, never a second literal', () => {
    assert.ok(PRED.includes(JSON.stringify([{ skipped: gs.BUDGET_SKIP_REASON }])));
    const sources = [
      'website/app/api/stats/public/route.ts', 'website/app/api/admin/stats/route.ts',
      'website/app/api/admin/pipeline-trace/stream/route.ts', 'website/app/lib/admin-overview.ts', 'website/app/lib/support/account.js',
    ];
    for (const rel of sources) assert.ok(!readRepo(rel).includes(gs.BUDGET_SKIP_REASON), `${rel} writes the literal`);
  });

  it('an alias qualifies every column; no alias leaves them bare', () => {
    const aliased = gv.storedScoreReadableSql('s');
    assert.ok(aliased.includes('s.score') && aliased.includes('s.status') && aliased.includes('s.results'));
    assert.ok(!/(^|[^.\w])(score|status|results)\b/.test(aliased.replace(/'[^']*'/g, '')), 'a bare column leaked into the aliased form');
    assert.ok(/(^|[^.\w])score IS NOT NULL/.test(PRED) && !PRED.includes('s.score'));
  });

  it('control: the alias is an identifier, so no input can ride into the statement', () => {
    for (const bad of ['s; DROP TABLE scans', "s'", 's.x', '1s', ' s']) {
      assert.throws(() => gv.storedScoreReadableSql(bad), /plain identifier/, bad);
    }
  });

  it('control: the text carries no bind marker and no `?`, so it can be inlined as a raw fragment', () => {
    assert.ok(!/\$\d|\?/.test(PRED));
    assert.ok(PRED.startsWith('(') && PRED.endsWith(')'));
  });
});

// ── a fake `sql` that inlines raw fragments as the Neon driver does ──────────
function renderSql(strings, values) {
  return strings.reduce((acc, str, i) => acc + str + (i < values.length ? (values[i] && values[i].unsafe !== undefined ? values[i].unsafe : '?') : ''), '');
}
const squash = (t) => t.replace(/\s+/g, ' ');
const scanRow = (name, row, over = {}) => ({ id: name, repo_url: `o/${name}`, tier: 'full', created_at: new Date('2026-10-20T10:00:00Z'), duration_ms: 10, tier_price_usd: '99', ...row, ...over });

describe('support agent: own-account facts word a withheld scan, never number it', () => {
  const rowsOf = (rows) => {
    const seen = [];
    const sql = async (strings, ...values) => {
      const text = renderSql(strings, values);
      seen.push(text);
      if (/SELECT COUNT/.test(text)) return [{ n: rows.length }];
      if (/FROM scans/.test(text)) return rows;
      return [];
    };
    sql.seen = seen;
    return sql;
  };
  async function recent(rows) {
    const sql = rowsOf(rows);
    const { facts } = await ownAccountFacts(sql, 'a@example.com');
    return { text: facts.find((f) => f.id === 'own.recent_scans').text, sql, facts };
  }
  const dated = (row) => ({ created_at: new Date('2026-10-20T10:00:00Z'), repo_url: 'https://github.com/o/r', tier: 'full', ...row });

  it('a legacy budget-cut scan that stored 100 says "not graded: partial / not checked", not "health score 100"', async () => {
    const { text } = await recent([dated({ status: 'completed', score: 100, results: [RAN('a'), CUT('b')] })]);
    assert.match(text, /status completed, not graded: partial \/ not checked/);
    assert.doesNotMatch(text, /health score/);
    assert.doesNotMatch(text, /100/);
  });
  it('a zero-module scan and a scan that never stored a score are worded the same way', async () => {
    const { text } = await recent([
      dated({ status: 'completed', score: 100, results: [] }),
      dated({ status: 'completed', score: null, results: [RAN()] }),
    ]);
    assert.equal((text.match(/not graded: partial \/ not checked/g) || []).length, 2);
    assert.doesNotMatch(text, /health score/);
  });
  it('control: a full scan keeps its number, in the same words as before', async () => {
    const { text } = await recent([dated({ status: 'completed', score: 85, results: [RAN('a'), RAN('b')] })]);
    assert.match(text, /status completed, health score 85/);
    assert.doesNotMatch(text, /not graded/);
  });
  it('control: a module skipped because it does not apply is not a cut', async () => {
    const { text } = await recent([dated({ status: 'completed', score: 100, results: [RAN('a'), N_A('wp')] })]);
    assert.match(text, /health score 100/);
  });
  it('control: a pending scan says nothing about a score (it has no result, so nothing was cut)', async () => {
    const { text } = await recent([dated({ status: 'pending', score: null, results: null })]);
    assert.match(text, /status pending\./);
    assert.doesNotMatch(text, /not graded|health score/);
  });
  it('control: a row whose results are missing keeps its number (it cannot be told from a full scan)', async () => {
    const { text } = await recent([dated({ status: 'completed', score: 70 })]);
    assert.match(text, /health score 70/);
  });
  it('the words are vendor-neutral and `results` never reaches a fact', async () => {
    const { facts } = await recent([dated({ status: 'completed', score: 100, results: [CUT('secret-module-name')] })]);
    const all = facts.map((f) => `${f.title} ${f.text}`).join(' ');
    assert.doesNotMatch(all, /secret-module-name|scan time budget exceeded/);
    assert.doesNotMatch(all, /claude|anthropic|openai|gpt/i);
  });
  it('the statement reads `results` (the rule needs the modules) and is still one read-only SELECT', async () => {
    const sql = rowsOf([]);
    await ownAccountFacts(sql, 'a@example.com');
    const q = squash(sql.seen.find((t) => /FROM scans WHERE LOWER/.test(t) && !/COUNT/.test(t)));
    assert.match(q, /^SELECT tier, status, score, repo_url, created_at, results FROM scans WHERE LOWER\(customer_email\) = \?/);
  });
});

// ── the fixture-driven fake: applies the JS rule only where the SQL carries the predicate ──
const COMPLETED_PAID = [
  scanRow('full-a', { status: 'completed', score: 90, results: [RAN('a'), RAN('b')] }),
  scanRow('full-b', { status: 'completed', score: 80, results: [RAN('a')] }),
  scanRow('cut-all', { status: 'completed', score: 100, results: [CUT('a'), CUT('b')] }),
  scanRow('cut-some', { status: 'completed', score: 100, results: [RAN('a'), CUT('b')] }),
  scanRow('empty', { status: 'completed', score: 100, results: [] }),
  scanRow('no-score', { status: 'completed', score: null, results: [RAN('a')] }),
];
const FULL_ONLY_AVG = 85; // (90 + 80) / 2
const UNGRADED = 4;

function fixtureSql(rows) {
  const seen = [];
  const readable = (r) => gv.storedScoreForRead(r) !== null;
  const withPred = (text) => text.includes(PRED);
  const sql = async (strings, ...values) => {
    const text = squash(renderSql(strings, values));
    seen.push(text);
    if (/COUNT\(DISTINCT repo_url\)/.test(text)) return [{ repos: new Set(rows.map((r) => r.repo_url)).size }];
    if (/AS total, COUNT/.test(text)) return [{ total: rows.length, completed: rows.length }];
    if (/AS ungraded_scans/.test(text)) { // the admin aggregate
      const used = withPred(text) ? rows.filter(readable) : rows.filter((r) => r.score !== null);
      const avg = used.length ? Math.round(used.reduce((a, r) => a + r.score, 0) / used.length) : 0;
      return [{ total_scans: rows.length, completed_scans: rows.length, failed_scans: 0, total_revenue: '0', avg_score: avg, ungraded_scans: rows.filter((r) => r.status === 'completed' && !readable(r)).length, avg_duration_ms: 10 }];
    }
    if (/AS ungraded\b/.test(text)) { // the public aggregate
      const done = rows.filter((r) => r.status === 'completed');
      const used = withPred(text) ? done.filter(readable) : done.filter((r) => r.score !== null);
      const avg = used.length ? used.reduce((a, r) => a + r.score, 0) / used.length : null;
      return [{ avg_score: avg === null ? null : avg.toFixed(1), ungraded: withPred(text) ? done.length - used.length : 0 }];
    }
    if (/AS grade_withheld/.test(text)) { // a list: the admin recent scans, the pipeline feed
      return rows.map((r) => {
        const { results, ...rest } = r; // eslint-disable-line no-unused-vars
        const shown = text.includes(`CASE WHEN ${PRED} THEN score END AS score`) ? (readable(r) ? r.score : null) : r.score;
        return { ...rest, score: shown, grade_withheld: r.status === 'completed' && !readable(r) };
      });
    }
    return [];
  };
  sql.unsafe = (raw) => ({ unsafe: String(raw) });
  sql.seen = seen;
  return sql;
}

describe('/api/stats/public: the average is never inflated by a cut scan, and the count left out is said', () => {
  class FakeResponse { static json(body, init) { return { json: body, init }; } }
  const nextServer = { NextResponse: FakeResponse, NextRequest: class {} };
  const publicStats = async (rows) => {
    const sql = fixtureSql(rows);
    const route = loadTsRoute('app/api/stats/public/route.ts', {
      'next/server': nextServer,
      '@/app/lib/db': { getDb: () => sql },
      '@/app/lib/db-rate-limit': { dbLimiter: () => ({ guard: async () => ({ allowed: true }) }) },
      '@/app/lib/adoption-events': { weeklyAdoption: async () => ({ state: 'not_checked', reason: 'test' }) },
    });
    return { body: (await route.GET({})).json, sql };
  };

  it('cut, empty and unscored scans are left out of avg_score; the count left out is in the answer', async () => {
    const { body } = await publicStats(COMPLETED_PAID);
    assert.equal(body.avg_score, FULL_ONLY_AVG);
    assert.equal(body.scans_ungraded, UNGRADED);
  });
  it('control: with no withheld row the average is the plain mean and nothing is reported left out', async () => {
    const { body } = await publicStats(COMPLETED_PAID.slice(0, 2));
    assert.equal(body.avg_score, FULL_ONLY_AVG);
    assert.equal(body.scans_ungraded, 0);
  });
  it('control: only withheld rows -> no average at all (null), never a number made of cut rows', async () => {
    const { body } = await publicStats(COMPLETED_PAID.slice(2));
    assert.equal(body.avg_score, null);
    assert.equal(body.scans_ungraded, 4);
  });
  it('the statement carries the imported predicate in the AVG filter; the count queries are untouched', async () => {
    const { sql } = await publicStats(COMPLETED_PAID);
    const avg = sql.seen.find((t) => /AS avg_score/.test(t));
    assert.ok(avg.includes(`AVG(score) FILTER (WHERE ${PRED})`), avg);
    assert.ok(avg.includes(`COUNT(*) FILTER (WHERE NOT ${PRED})`), avg);
    assert.match(avg, /WHERE status = 'completed' AND tier <> \?/, 'still completed paid scans only');
    assert.equal(sql.seen.filter((t) => t.includes(PRED)).length, 1, 'only the score aggregate carries it');
  });
  it('mutation: a statement without the predicate reads the inflated number (the fake would show it)', async () => {
    const sql = fixtureSql(COMPLETED_PAID);
    const [row] = await sql`SELECT AVG(score) AS avg_score, COUNT(*) FILTER (WHERE NOT x)::int AS ungraded FROM scans`;
    assert.equal(Number(row.avg_score), 94, '(90 + 80 + 100 + 100 + 100) / 5: the cut rows inflate it');
  });
});

describe('/api/admin/stats: the list shows no number for a cut scan and the average leaves it out', () => {
  class FakeResponse { static json(body, init) { return { json: body, init }; } }
  const nextServer = { NextResponse: FakeResponse, NextRequest: class {} };
  const adminStats = async (rows) => {
    const sql = fixtureSql(rows);
    const route = loadTsRoute('app/api/admin/stats/route.ts', {
      'next/server': nextServer,
      '@/app/lib/admin-guard': { requireAdminRouteAsync: () => null },
      '../../../lib/db': { getDb: () => sql },
      '../../../lib/marketplace-purchase-store': { summarize: async () => ({ activeInstalls: 0 }) },
    });
    return { body: (await route.GET({})).json, sql };
  };

  it('a legacy cut row lists score null with grade_withheld true; the average is over the rest', async () => {
    const { body } = await adminStats(COMPLETED_PAID);
    const byId = Object.fromEntries(body.scans.map((s) => [s.id, s]));
    assert.equal(byId['cut-all'].score, null);
    assert.equal(byId['cut-all'].grade_withheld, true);
    assert.equal(byId['empty'].score, null);
    assert.equal(body.stats.avg_score, FULL_ONLY_AVG);
    assert.equal(body.stats.ungraded_scans, UNGRADED);
  });
  it('control: a full row lists its score and withholds nothing', async () => {
    const { body } = await adminStats(COMPLETED_PAID);
    const full = body.scans.find((s) => s.id === 'full-a');
    assert.equal(full.score, 90);
    assert.equal(full.grade_withheld, false);
  });
  it('control: a failed scan is not "cut": it is averaged and listed as before', async () => {
    const failed = scanRow('failed', { status: 'failed', score: 40, results: [CUT('a')] });
    const { body } = await adminStats([...COMPLETED_PAID.slice(0, 2), failed]);
    assert.equal(body.scans.find((s) => s.id === 'failed').score, 40);
    assert.equal(body.stats.avg_score, Math.round((90 + 80 + 40) / 3));
  });
  it('both statements carry the imported predicate', async () => {
    const { sql } = await adminStats(COMPLETED_PAID);
    const list = sql.seen.find((t) => /LIMIT 50/.test(t));
    const agg = sql.seen.find((t) => /COALESCE\(AVG\(score\)/.test(t));
    assert.ok(list.includes(`CASE WHEN ${PRED} THEN score END AS score`), list);
    assert.ok(agg.includes(`AVG(score) FILTER (WHERE ${PRED})`), agg);
  });
});

describe('the admin pipeline-trace stream sends no number for a cut scan', () => {
  class FakeResponse { static json(body, init) { return { json: body, init }; } }
  const nextServer = { NextResponse: FakeResponse, NextRequest: class {} };

  async function initialBatch(rows) {
    const sql = fixtureSql(rows);
    const route = loadTsRoute('app/api/admin/pipeline-trace/stream/route.ts', {
      'next/server': nextServer,
      '@/app/lib/admin-guard': { requireAdminRouteAsync: () => null },
      '@/app/lib/db': { getDb: () => sql },
    });
    const res = await route.GET({});
    const reader = res.body.getReader();
    let text = '';
    try {
      while (!text.includes('initial batch')) {
        const { value, done } = await reader.read();
        if (done) break;
        text += Buffer.from(value).toString('utf8');
      }
    } finally {
      await reader.cancel(); // the route's own cancel() clears its timers
    }
    const events = [...text.matchAll(/event: scan\ndata: (.*)\n/g)].map((m) => JSON.parse(m[1]));
    return { events, sql };
  }

  it('a legacy cut scan streams score null and grade_withheld true', async () => {
    const { events } = await initialBatch(COMPLETED_PAID);
    const cut = events.find((e) => e.id === 'cut-some');
    assert.equal(cut.score, null);
    assert.equal(cut.grade_withheld, true);
  });
  it('control: a full scan streams its score and grade_withheld false', async () => {
    const { events } = await initialBatch(COMPLETED_PAID);
    const full = events.find((e) => e.id === 'full-a');
    assert.equal(full.score, 90);
    assert.equal(full.grade_withheld, false);
  });
  it('both statements (the first batch and the poll) carry the imported predicate', () => {
    const src = readRepo('website/app/api/admin/pipeline-trace/stream/route.ts');
    assert.equal((src.match(/CASE WHEN \$\{sql\.unsafe\(storedScoreReadableSql\(\)\)\} THEN score END AS score/g) || []).length, 2);
    assert.ok(!/SELECT id, repo_url, tier, status, score,/.test(src), 'a statement still reads the bare score');
  });
});

describe('no reader of scans.score is left outside the rule', () => {
  // Every file under website/app that SELECTs score from the scans table, with
  // the one definition it must import. A new reader fails here until it is added
  // (and so until it is judged).
  const ROUTED = new Set([
    'website/app/api/admin/pipeline-trace/stream/route.ts', 'website/app/api/admin/stats/route.ts', 'website/app/api/stats/public/route.ts',
    'website/app/lib/admin-overview.ts', 'website/app/lib/support/account.js',
    // GT-F.84
    'website/app/api/badge/[repo]/route.ts', 'website/app/badge/[owner]/[repo]/route.ts', 'website/app/api/scan/status/route.ts', 'website/app/api/dashboard/route.ts',
  ]);
  // Writers and non-readers that name `score` and `scans` together.
  const NOT_READERS = new Set(['website/app/lib/scan-claim.js', 'website/app/api/db/init/route.ts']);

  function walk(dir, out = []) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name === '.next') continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p, out);
      else if (/\.(ts|tsx|js)$/.test(e.name)) out.push(p);
    }
    return out;
  }

  it('every file that reads score from `scans` goes through the rule', () => {
    const readers = [];
    for (const file of walk(path.join(REPO_ROOT, 'website/app'))) {
      const rel = path.relative(REPO_ROOT, file).split(path.sep).join('/');
      const src = fs.readFileSync(file, 'utf8');
      if (!/(FROM|JOIN)\s+scans\b/.test(src)) continue;
      const touchesScore = [...src.matchAll(/(FROM|JOIN)\s+scans\b/g)].some((m) => /\bscore\b/.test(src.slice(Math.max(0, m.index - 700), m.index + 300)));
      if (touchesScore && !NOT_READERS.has(rel)) readers.push(rel);
    }
    assert.ok(readers.length >= ROUTED.size - 1, `found ${readers.join(', ')}`);
    for (const rel of readers) {
      assert.ok(ROUTED.has(rel), `${rel} reads scans.score and is not on the list of routed readers`);
      assert.match(readRepo(rel), /storedScoreReadableSql|storedScoreForRead|storedGradeWithheldOf|storedVerdictOf/, `${rel} does not use the rule`);
    }
  });

  it('control: the module-confidence score (a different table) is not a scans reader', () => {
    const src = readRepo('website/app/api/admin/learning/refresh/route.ts');
    assert.ok(!/(FROM|JOIN)\s+scans\b/.test(src));
    assert.match(src, /FROM module_confidence/);
  });
});

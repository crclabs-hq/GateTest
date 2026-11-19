'use strict';
/**
 * ADMIN SCREENS B2 — Learning and Pipeline trace in the
 * glossy admin (DESIGN.md, 2026-11-16). Rendered for real: the pages are
 * server-rendered with the one read hook (useAdminFetch) answering from a
 * fixture, so every state each screen can be in is drawn and asserted:
 *
 *   loading      no table, no figure, no zero
 *   ok           the data, with its marks and words
 *   empty        "None. Verified: GET … → 200, 0 rows" (a zero only after a read that worked)
 *   not checked  "Cannot tell", with the reason, in the header of the part that was not read
 *   failed       "Failed", with the endpoint and status, never an empty table
 *
 * Each ok / found case has its control beside it (a failed read does not
 * render rows; a stuck pipeline stage is amber-marked and an in-sync chain
 * is not), so a probe that reports silence has proved it can speak.
 *
 * TS/TSX goes through the vendored TypeScript, as tests/admin-primitives.test.js
 * does; a stylesheet import is a no-op here (the CSS is read as text below).
 */

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const ROOT = path.join(__dirname, '..');
const WEB = path.join(ROOT, 'website');
const ADMIN = path.join(WEB, 'app', 'admin');
const ts = require(path.join(WEB, 'node_modules', 'typescript', 'lib', 'typescript.js'));
const read = (...p) => fs.readFileSync(path.join(...p), 'utf8');

// ─── harness ────────────────────────────────────────────────────────────────
const saved = {};
function installLoaders() {
  for (const ext of ['.ts', '.tsx']) {
    saved[ext] = Module._extensions[ext];
    Module._extensions[ext] = (mod, filename) => {
      const { outputText } = ts.transpileModule(read(filename), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true, jsx: ts.JsxEmit.ReactJSX },
        fileName: filename,
      });
      mod._compile(outputText, filename);
    };
  }
  saved['.css'] = Module._extensions['.css'];
  Module._extensions['.css'] = () => {};
}
function removeLoaders() {
  for (const ext of ['.ts', '.tsx', '.css']) {
    if (saved[ext]) Module._extensions[ext] = saved[ext];
    else delete Module._extensions[ext];
  }
}

// The one read hook answers from this table, keyed by endpoint.
const FIXTURE = new Map();
const meta = (endpoint, status = 200, method = 'GET') => ({ endpoint, method, status, requestId: null, at: Date.now() });
const view = (current, lastOk = null) => ({ current, lastOk, loadingSince: null, attempts: current && current.state !== 'ok' ? 1 : 0, notOkSince: null, retry: () => {} });
const ok = (endpoint, data) => view({ state: 'ok', data, meta: meta(endpoint) });
const failed = (endpoint, status, message) => view({ state: 'failed', kind: 'http', message, meta: meta(endpoint, status) });
const loading = () => ({ current: null, lastOk: null, loadingSince: Date.now(), attempts: 0, notOkSince: null, retry: () => {} });

let React;
let render;
const pages = {};

before(() => {
  installLoaders();
  React = require(path.join(WEB, 'node_modules', 'react'));
  ({ renderToStaticMarkup: render } = require(path.join(WEB, 'node_modules', 'react-dom', 'server.node.js')));
  // Patch the hook's module, not the barrel: _ui/index.ts re-exports it lazily.
  const hook = require(path.join(ADMIN, '_ui', 'useAdminFetch.ts'));
  hook.useAdminFetch = (endpoint) => FIXTURE.get(endpoint) || loading();
  pages.learning = require(path.join(ADMIN, 'learning', 'page.tsx')).default;
  pages.trace = require(path.join(ADMIN, 'pipeline-trace', 'page.tsx')).default;
  pages.TraceResult = require(path.join(ADMIN, 'pipeline-trace', 'TraceResult.tsx')).TraceResult;
});
after(removeLoaders);

const html = (Page, props = {}) => render(React.createElement(Page, props));
const count = (s, re) => (s.match(re) || []).length;
const plain = (s) => s.replace(/<[^>]*>/g, ' ').replace(/&#x27;/g, "'").replace(/\s+/g, ' ');

// ─── Learning ───────────────────────────────────────────────────────────────
describe('/admin/learning', () => {
  const L = '/api/admin/learning';
  const S = '/api/admin/learning/refresh';
  const T = '/api/admin/learning/trend';
  const LEARN = {
    ok: true,
    meta: { windowDays: 30 },
    trackedModules: [
      { module: 'security', patternHash: 'abc123', score: 0.42, action: 'suppress', dissentCount: 9, distinctRepos: 4, updatedAt: '2026-11-15T00:00:00Z' },
      { module: 'lint', patternHash: null, score: 0.91, action: 'trust', dissentCount: 0, distinctRepos: 0, updatedAt: '2026-11-15T00:00:00Z' },
      { module: 'secrets', patternHash: 'f00', score: 0.6, action: 'downgrade', dissentCount: 3, distinctRepos: 2, updatedAt: '2026-11-15T00:00:00Z' },
    ],
    kindsBreakdown: [{ kind: 'false_positive', n: 6 }, { kind: 'rolled_back', n: 2 }],
    recentDissent: [{ id: 1, createdAt: '2026-11-16T00:00:00Z', module: 'security', patternHash: 'abc123', kind: 'false_positive', fixPrNumber: 12 }],
  };
  const STATUS = { ok: true, lastUpdated: null, tracked: 3, minScore: 0.42, maxScore: 0.91, lowestScoreModule: 'security' };
  const TREND = {
    ok: true,
    meta: { daysBack: 90, bucketDays: 7, totalDissentRows: 8 },
    buckets: [
      { date: '2026-10-26', totalDissent: 2, byModule: {}, byKind: {}, distinctRepos: 1, fpRate: 0.2 },
      { date: '2026-11-02', totalDissent: 6, byModule: {}, byKind: {}, distinctRepos: 3, fpRate: null },
      { date: '2026-11-09', totalDissent: 0, byModule: {}, byKind: {}, distinctRepos: 0, fpRate: null },
    ],
    summary: { firstBucketRate: 0.2, lastBucketRate: 0.4, deltaPercent: 100, direction: 'regressing' },
  };
  const all = () => { FIXTURE.clear(); FIXTURE.set(L, ok(L, LEARN)); FIXTURE.set(S, ok(S, STATUS)); FIXTURE.set(T, ok(T, TREND)); };

  it('ok: four figures in one strip, each its own value; actions are marks plus words; bars are lacquered and carry their numbers', () => {
    all();
    const out = html(pages.learning);
    assert.match(out, /role="group" aria-label="Learning figures"/);
    assert.equal(count(out, /class="gt-stat"/g), 4);
    assert.match(plain(out), /Modules tracked 3/);
    assert.match(plain(out), /Lowest score 0\.42/);
    assert.match(plain(out), /Highest score 0\.91/);
    assert.match(plain(out), /Dissent in window 8/);
    for (const [word, mark] of [['suppress', 'blocker'], ['trust', 'pass'], ['downgrade', 'medium']]) {
      assert.match(out, new RegExp(`data-mark="${mark}"[^>]*>(?:<svg[^]*?</svg>)<span>${word}</span>`), `${word} → ${mark}`);
    }
    assert.match(plain(out), /False positive 6 \(75%\)/);
    assert.match(out, /class="gt-meter" aria-hidden="true"><i style="width:75%"/);
    assert.match(out, /aria-label="2026-11-02: 6 dissent, no FP rate computed, 3 repos"/);
    assert.match(plain(out), /↑ 100%/);
    assert.match(out, /data-mark="high"[^>]*>(?:<svg[^]*?<\/svg>)<span>Regressing<\/span>/, 'a regressing trend is a finding');
    assert.doesNotMatch(plain(out), /Reading…/);
  });
  it('the star tile is a drawn shape (no pictographic glyph) and decorative', () => {
    all();
    const out = html(pages.learning);
    assert.match(out, /<span class="gt-learn-tile" aria-hidden="true"><svg/);
    assert.doesNotMatch(out, /✦/);
  });
  it('control: an improving trend is the pass orb, not a finding', () => {
    all();
    FIXTURE.set(T, ok(T, { ...TREND, summary: { firstBucketRate: 0.4, lastBucketRate: 0.2, deltaPercent: -50, direction: 'improving' } }));
    const out = html(pages.learning);
    assert.match(out, /<span>Improving<\/span>/);
    assert.doesNotMatch(out, /<span>Regressing<\/span>/);
  });
  it('the refresh-status read FAILED: its three figures say "Failed" (never 0 or a dash); the dissent figure from the other read is still a number', () => {
    all();
    FIXTURE.set(S, failed(S, 500, 'status failed'));
    const out = html(pages.learning);
    assert.equal(count(out, /data-state="failed"/g), 3);
    assert.match(plain(out), /Modules tracked Failed status failed/);
    assert.match(plain(out), /Dissent in window 8/);
    assert.doesNotMatch(plain(out), /Modules tracked 0|Lowest score —|Highest score —/);
  });
  it('the trend read could not check: only the trend panel says Cannot tell; the tables still read', () => {
    all();
    FIXTURE.set(T, view({ state: 'cannot-tell', reason: 'scans table not configured', meta: meta(T, 503) }));
    const out = html(pages.learning);
    assert.equal(count(out, /gt-cannot/g), 1);
    assert.match(plain(out), /Cannot tell — scans table not configured/);
    assert.match(plain(out), /security abc123 0\.420/);
  });
  it('the dissent read FAILED: three panels failed, no table, no kind bar; the trend still draws', () => {
    all();
    FIXTURE.set(L, failed(L, 401, 'Signed out'));
    const out = html(pages.learning);
    assert.equal(count(out, /gt-fail/g), 3);
    assert.doesNotMatch(plain(out), /Tracked modules \(|security abc123/);
    assert.match(out, /aria-label="Dissent per bucket"/);
  });
  it('nothing tracked, nothing dissented: each panel is "None. Verified: … 0 rows" with what would fill it', () => {
    all();
    FIXTURE.set(L, ok(L, { ok: true, meta: { windowDays: 30 }, trackedModules: [], kindsBreakdown: [], recentDissent: [] }));
    FIXTURE.set(S, ok(S, { ...STATUS, tracked: 0, minScore: null, maxScore: null, lowestScoreModule: null }));
    FIXTURE.set(T, ok(T, { ok: true, meta: { daysBack: 90, bucketDays: 7, totalDissentRows: 0 }, buckets: [], summary: { direction: 'no-data', deltaPercent: 0, firstBucketRate: null, lastBucketRate: null } }));
    const out = html(pages.learning);
    assert.equal(count(out, /gt-verified/g), 4);
    assert.match(plain(out), /No modules tracked yet\./);
    assert.match(plain(out), /Lowest score None yet/, 'no score yet is a word, not a number');
    assert.match(plain(out), /Modules tracked 0/, 'a tracked count of 0 after a read that worked is a real zero');
  });
  it('loading: four figures say "Reading…", no table, no bars', () => {
    FIXTURE.clear();
    const out = html(pages.learning);
    assert.equal(count(plain(out), /Reading…/g), 4);
    assert.doesNotMatch(out, /<table|gt-meter|gt-trend-col/);
  });
});

// ─── Pipeline trace ─────────────────────────────────────────────────────────
describe('/admin/pipeline-trace', () => {
  const stage = (name, status, state = {}) => ({ name, status, state: { ok: true, sha: 'abc1234abc', shortSha: 'abc1234', timestamp: null, ageMinutes: 10, ...state } });
  const RESULT = (stages, extra = {}) => ({
    ok: true, tracedAt: new Date().toISOString(), durationMs: 1800,
    inputs: { repoUrl: 'https://github.com/o/r', liveUrl: 'https://example.com' },
    verdict: { layer: 'deploy', confidence: 'high', headline: 'Deploy is behind CI', rationale: 'CI built abc1234; deploy is on 9f9f9f9.', recommendedNext: 'Redeploy the CI build.', divergencePoint: 'deploy-behind' },
    stages, commitDelta: null, markdown: '## Pipeline trace\nbody', ...extra,
  });
  const STUCK = RESULT([
    stage('source', 'in-sync'),
    stage('ci', 'in-sync', { conclusion: 'success', url: 'https://ci.example/1' }),
    stage('deploy', 'behind', { sha: '9f9f9f9', shortSha: '9f9f9f9', state: 'failure', ok: false, error: 'deployment failed', details: ['env: production'] }),
    stage('live', 'unknown', { sha: null, shortSha: null, ageMinutes: null }),
  ], { commitDelta: { behind: 2, commits: [{ sha: 'abc1234', message: 'fix: thing', author: 'dev' }, { sha: 'def5678', message: 'feat: other' }] } });

  it('before a trace: four stages say "Not traced yet" with the ring; nothing reads as passing; the feed is still there', () => {
    const out = html(pages.trace);
    assert.equal(count(out, /Not traced yet/g), 4, 'four stages; the recommended-next panel is a ring and a sentence');
    assert.match(out, /aria-label="Pipeline stages, not traced yet"/);
    assert.match(plain(out), /Run a trace to see the one step that brings the chain back in sync\./);
    assert.doesNotMatch(out, /data-mark="pass"|data-mark="high"/);
    assert.match(out, /aria-label="Live scan execution events"/);
    assert.match(out, /role="status" aria-live="polite" aria-atomic="true"/);
    assert.match(plain(out), /Waiting for scan events…/);
    assert.match(out, /<button type="submit" disabled=""[^>]*>Trace pipeline<\/button>/, 'both URLs empty: submit disabled');
  });
  it('a stuck deploy: the layer, the behind stage, the failed state and the stuck commits are findings; in-sync stages are the orb', () => {
    const out = html(pages.TraceResult, { result: STUCK });
    assert.match(plain(out), /Deploy is behind CI/);
    assert.match(plain(out), /Recommended next/);
    assert.match(plain(out), /Deploy behind/);
    for (const label of ['Source', 'CI', 'Deploy', 'Live']) assert.match(out, new RegExp(`gt-flow-name">${label}<`));
    assert.match(out, /data-mark="high"[^>]*>(?:<svg[^]*?<\/svg>)<span>Behind<\/span>/);
    assert.match(out, /data-mark="pass"[^>]*>(?:<svg[^]*?<\/svg>)<span>In sync<\/span>/);
    assert.match(out, /data-mark="notrun"[^>]*>(?:<svg[^]*?<\/svg>)<span>Not checked<\/span>/, 'a stage with no SHA is not checked, not passing');
    assert.match(out, /data-mark="high"[^>]*>(?:<svg[^]*?<\/svg>)<span>failure<\/span>/, 'a failed deploy state is a finding');
    assert.match(out, /data-mark="pass"[^>]*>(?:<svg[^]*?<\/svg>)<span>success<\/span>/);
    assert.match(plain(out), /against Source: in sync/);
    assert.match(plain(out), /against CI: deploy on older SHA/);
    assert.match(plain(out), /against Deploy: not checked/);
    assert.match(plain(out), /2 commits stuck in pipeline/);
    assert.match(out, /class="gt-admin-callout"/);
    assert.match(plain(out), /abc1234 fix: thing dev/);
    assert.match(out, /<details class="gt-trace-row"><summary>/, 'the deploy stage has details to open');
    assert.match(plain(out), /env: production/);
    assert.equal(count(out, /<div class="gt-trace-row">/g), 3, 'the other three stages have no details and are not expandable');
    assert.match(out, /<a href="https:\/\/ci\.example\/1"[^>]*>View/);
    assert.equal(count(out, />Copy all<|>Copy markdown</g), 2);
    assert.match(plain(out), /## Pipeline trace body/);
    assert.match(out, /role="status">Trace complete: Deploy is behind CI</);
  });
  it('control: an in-sync chain with nothing stuck draws no finding mark and no commit panel', () => {
    const clean = RESULT([stage('source', 'in-sync'), stage('ci', 'in-sync', { conclusion: 'success' }), stage('deploy', 'in-sync', { state: 'succeeded' }), stage('live', 'in-sync')], {
      verdict: { layer: 'synced', confidence: 'high', headline: 'Everything is in sync', rationale: 'All four stages serve abc1234.', recommendedNext: 'Nothing to do.', divergencePoint: 'in-sync' },
    });
    const out = html(pages.TraceResult, { result: clean });
    assert.doesNotMatch(out, /data-mark="high"|data-mark="failed"|gt-admin-callout|stuck in pipeline/);
    assert.equal(count(out, /<span>In sync<\/span>/g), 8, 'four in the chain, four in the details');
  });
  it('a stage missing from the result is "Not checked" with the ring, never dropped (control: all four present draws none)', () => {
    const present = RESULT([stage('source', 'in-sync'), stage('ci', 'in-sync', { conclusion: 'success' }), stage('deploy', 'in-sync', { state: 'succeeded' }), stage('live', 'in-sync')]);
    const full = html(pages.TraceResult, { result: present });
    assert.equal(count(full, /data-missing/g), 0, 'control: every stage present, nothing is marked missing');
    assert.doesNotMatch(plain(full), /Not checked/);
    assert.equal(count(full, /gt-flow-name">/g), 4);

    const gap = RESULT([stage('source', 'in-sync'), stage('ci', 'in-sync', { conclusion: 'success' }), stage('live', 'in-sync')]);
    const out = html(pages.TraceResult, { result: gap });
    assert.deepEqual([...out.matchAll(/gt-flow-name">(\w+)</g)].map((m) => m[1]), ['Source', 'CI', 'Deploy', 'Live'], 'the missing stage keeps its place in the chain');
    const cell = out.match(/<li class="gt-flow-cell" data-stage="deploy" data-missing="true">[^]*?<\/li>/);
    assert.ok(cell, 'the deploy cell is drawn');
    assert.match(cell[0], /data-mark="notrun"[^>]*>(?:<svg[^]*?<\/svg>)<span>Not checked<\/span>/, 'the ring and the words');
    assert.doesNotMatch(cell[0], /data-mark="(?:pass|high|failed|blocker|medium|low)"/, 'no pass or finding mark on a stage nobody checked');
    assert.equal(count(plain(out), /Not checked/g), 2, 'once in the chain, once in the per-stage details');
    assert.match(out, /<div class="gt-trace-row"><span class="gt-trace-stage">deploy<\/span>/, 'the details row for deploy exists');
  });
  it('stages arrive out of order: drawn source, CI, deploy, live', () => {
    const shuffled = { ...STUCK, stages: [STUCK.stages[3], STUCK.stages[1], STUCK.stages[0], STUCK.stages[2]] };
    const out = html(pages.TraceResult, { result: shuffled });
    const order = [...out.matchAll(/gt-flow-name">(\w+)</g)].map((m) => m[1]);
    assert.deepEqual(order, ['Source', 'CI', 'Deploy', 'Live']);
  });
});

// =============================================================================
// PR-COMMENT TEST — lib/pr-comment.js and every poster that uses it (move 7)
// =============================================================================
// The 2026-10-15 audit (re-verified on gcom/main 24570bcf before any edit):
//   - the Action wrote `<!-- gatetest-scan-summary -->`, the App wrote
//     `<!-- gatetest-bot:gate-summary:v1 -->` — two GateTest verdicts per PR;
//   - the Action read ONE page of 100 comments (post-scan-summary-comment.js
//     :319), so on a long PR it posted a new comment every run;
//   - the Action listed findings in module order (:87-107), not blocking first;
//   - the hosted comment had no model-judged label and no root cause;
//   - /api/scan/fix posted up to four comments nothing ever updated;
//   - src/app-server.js POSTed a new comment on every PR event;
//   - the Gluecron path posted no PR comment at all.
// Each `describe` below names the defect it pins; every one fails on the old
// code (the PR body carries the red run).
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const REPO = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(REPO, rel), 'utf8');

const lib = require('../lib/pr-comment');
const action = require('../scripts/post-scan-summary-comment');
const hosted = require('../website/app/lib/github-callback');
const { findHueBreaches } = require('../website/app/lib/admin-hue');

/** GateTest's own App identity, as GitHub reports it on a comment. */
const GT = { login: 'gatetest[bot]', type: 'Bot' };

/**
 * A fake GitHub REST host: comments in memory, every call recorded. `self`
 * is the identity the token posts as (a bot gets 403 on GET /user, as an
 * App or Actions token does on GitHub).
 */
function fakeGithub(initial = [], { refuse = new Set(), listStatus = 200, self = GT } = {}) {
  const comments = initial.map((c) => ({ ...c }));
  const calls = [];
  let nextId = 10_000;
  const request = async (method, apiPath, body) => {
    calls.push({ method, apiPath, body });
    if (method === 'GET' && apiPath === '/user') {
      return self.type === 'Bot' ? { status: 403, data: { message: 'Resource not accessible by integration' } } : { status: 200, data: self };
    }
    const list = apiPath.match(/\/issues\/(\d+)\/comments\?per_page=(\d+)&page=(\d+)$/);
    if (method === 'GET' && list) {
      if (listStatus !== 200) return { status: listStatus, data: { message: 'boom' } };
      const per = Number(list[2]);
      const page = Number(list[3]);
      return { status: 200, data: comments.slice((page - 1) * per, page * per) };
    }
    const patch = apiPath.match(/\/issues\/comments\/(\d+)$/);
    if (method === 'PATCH' && patch) {
      const id = Number(patch[1]);
      if (refuse.has(id)) return { status: 403, data: { message: 'Resource not accessible' } };
      const c = comments.find((x) => x.id === id);
      if (!c) return { status: 404, data: null };
      c.body = body.body;
      return { status: 200, data: c };
    }
    if (method === 'POST' && /\/issues\/\d+\/comments$/.test(apiPath)) {
      const c = { id: nextId++, body: body.body, user: self };
      comments.push(c);
      return { status: 201, data: c };
    }
    return { status: 404, data: null };
  };
  return { comments, calls, request };
}

const filler = (n, from = 1) => Array.from({ length: n }, (_, i) => ({ id: from + i, body: `human comment ${i}` }));

// ── One marker ───────────────────────────────────────────────────────────────
describe('one marker: the Action and the App write the same one', () => {
  it('both bodies carry lib PR_COMMENT_MARKER, and neither writes the old Action marker', () => {
    const actionBody = action.renderBody({
      grade: { grade: 'B', score: 80, passed: 8, total: 10, errors: 0, warnings: 1, findings: [] },
      runUrl: 'https://example.test/run',
    });
    const appBody = hosted.buildMarkdownComment('o/r', 'a'.repeat(40), { status: 'complete', totalIssues: 0, duration: 1, modules: [] }, null, 'strict');
    for (const body of [actionBody, appBody]) {
      assert.ok(body.includes(lib.PR_COMMENT_MARKER), body.slice(0, 120));
      for (const legacy of lib.LEGACY_PR_COMMENT_MARKERS) assert.ok(!body.includes(legacy), `writes legacy ${legacy}`);
    }
  });

  it('no file outside lib/ declares a gate-summary marker literal of its own', () => {
    const offenders = [];
    for (const rel of [
      'scripts/post-scan-summary-comment.js', 'website/app/lib/github-callback.js', 'src/core/host-bridge.js',
      'src/app-server.js', 'website/app/lib/gluecron-client.ts', 'website/app/api/scan/fix/route.ts',
    ]) {
      if (/['"`]<!-- gatetest-(?:bot:gate-summary|scan-summary)/.test(read(rel))) offenders.push(rel);
    }
    assert.deepStrictEqual(offenders, [], 'import PR_COMMENT_MARKER from lib/pr-comment.js');
  });
});

// ── The upsert ───────────────────────────────────────────────────────────────
describe('upsert: paging, adopting the old marker, collapsing duplicates', () => {
  it('the Action finds its comment on page 2 of a 150-comment PR and updates it (old code read one page and posted again)', async () => {
    const gh = fakeGithub([...filler(130), { id: 500, user: GT, body: `old\n${lib.PR_COMMENT_MARKER}\n${lib.sourceMarker('action')}` }, ...filler(19, 131)]);
    const r = await action.postSummary({ owner: 'o', repo: 'r', prNumber: 7, body: `new\n${lib.PR_COMMENT_MARKER}`, request: gh.request });
    assert.strictEqual(r.action, 'updated');
    assert.strictEqual(r.commentId, 500);
    assert.strictEqual(r.pagesRead, 2);
    assert.strictEqual(gh.calls.filter((c) => c.method === 'POST').length, 0, 'no second comment');
    assert.match(gh.comments.find((c) => c.id === 500).body, /^new/);
  });

  it('updates the gate\'s own comment and collapses its own duplicate into one', async () => {
    const gh = fakeGithub([
      { id: 1, user: GT, body: `## old App verdict\n${lib.PR_COMMENT_MARKER}` },
      { id: 2, user: GT, body: `## older App duplicate\n${lib.PR_COMMENT_MARKER}` },
    ]);
    const r = await lib.upsertPrComment({ port: lib.githubCommentPort({ request: gh.request, owner: 'o', repo: 'r', prNumber: 3 }), body: `## fresh\n${lib.PR_COMMENT_MARKER}` });
    assert.strictEqual(r.action, 'updated');
    assert.strictEqual(r.commentId, 1);
    assert.strictEqual(r.superseded, 1);
    assert.match(gh.comments[0].body, /## fresh/);
    assert.ok(gh.comments[0].body.includes(lib.sourceMarker('app')), 'the written body names its gate');
    assert.ok(gh.comments[1].body.includes(lib.SUPERSEDED_MARKER));
    assert.ok(!gh.comments[1].body.includes(lib.PR_COMMENT_MARKER), 'a collapsed duplicate is never matched again');
  });

  it('an unchanged body is not rewritten', async () => {
    const body = `same\n${lib.PR_COMMENT_MARKER}\n${lib.sourceMarker('app')}`;
    const gh = fakeGithub([{ id: 9, user: GT, body }]);
    const r = await lib.upsertPrComment({ port: lib.githubCommentPort({ request: gh.request, owner: 'o', repo: 'r', prNumber: 1 }), body });
    assert.strictEqual(r.action, 'unchanged');
    assert.strictEqual(gh.calls.filter((c) => c.method !== 'GET').length, 0);
  });

  it('a match this identity may not edit is skipped for the next; all refused → one fresh comment, reported', async () => {
    const gh = fakeGithub([{ id: 1, user: GT, body: lib.PR_COMMENT_MARKER }, { id: 2, user: GT, body: lib.PR_COMMENT_MARKER }], { refuse: new Set([1]) });
    const port = lib.githubCommentPort({ request: gh.request, owner: 'o', repo: 'r', prNumber: 1 });
    const r = await lib.upsertPrComment({ port, body: `x\n${lib.PR_COMMENT_MARKER}` });
    assert.strictEqual(r.action, 'updated');
    assert.strictEqual(r.commentId, 2);
    assert.strictEqual(r.refused, 1);

    const gh2 = fakeGithub([{ id: 1, user: GT, body: lib.PR_COMMENT_MARKER }], { refuse: new Set([1]) });
    const r2 = await lib.upsertPrComment({ port: lib.githubCommentPort({ request: gh2.request, owner: 'o', repo: 'r', prNumber: 1 }), body: `y\n${lib.PR_COMMENT_MARKER}` });
    assert.strictEqual(r2.action, 'created');
    assert.strictEqual(r2.refused, 1);
    assert.match(lib.describeUpsert(r2), /1 match refused the update/);
  });

  it('a failed lookup posts and says so; a failed write is ok:false, never a success', async () => {
    const gh = fakeGithub([], { listStatus: 500 });
    const r = await lib.upsertPrComment({ port: lib.githubCommentPort({ request: gh.request, owner: 'o', repo: 'r', prNumber: 1 }), body: 'b' });
    assert.strictEqual(r.lookup, 'failed');
    assert.strictEqual(r.action, 'created');
    assert.ok(gh.comments[0].body.includes(lib.PR_COMMENT_MARKER), 'a body without the marker gets it');

    const down = { listPage: async () => [], update: async () => ({ ok: false }), create: async () => ({ ok: false, status: 502 }) };
    const r2 = await lib.upsertPrComment({ port: down, body: 'b' });
    assert.strictEqual(r2.ok, false);
    assert.strictEqual(r2.action, 'failed');
    assert.match(r2.reason, /HTTP 502/);
  });

  it('a search cut at the page cap is reported as partial, never as complete', async () => {
    const full = { listPage: async (page, per) => filler(per, page * 1000), update: async () => ({ ok: true }), create: async () => ({ ok: true, status: 201, id: 1 }) };
    const r = await lib.upsertPrComment({ port: full, body: 'b', maxPages: 3 });
    assert.strictEqual(r.lookup, 'partial');
    assert.strictEqual(r.pagesRead, 3);
  });
});

// ── Gluecron ─────────────────────────────────────────────────────────────────
describe('Gluecron port: the routes Gluecron serves, and an honest answer to the one it does not', () => {
  it('lists through /api/v3 issues, creates through /api/v2 pulls, edits through /api/v3', async () => {
    const calls = [];
    const request = async (method, apiPath) => {
      calls.push(`${method} ${apiPath.split('?')[0]}`);
      // Gluecron types every author "User" (github-compat-shapes.ts): GateTest's own comment is known by login.
      if (method === 'GET' && apiPath === '/api/v3/user') return { status: 200, data: { login: 'gatetest', type: 'User' } };
      if (method === 'GET') return { status: 200, data: [{ id: 'c0', user: { login: 'alice', type: 'User' }, body: `quoting ${lib.PR_COMMENT_MARKER}` }, { id: 'c1', user: { login: 'gatetest', type: 'User' }, body: `old\n${lib.PR_COMMENT_MARKER}` }] };
      if (method === 'PATCH') return { status: 404, data: { error: 'Not Found' } }; // measured 2026-10-15: no REST comment edit
      return { status: 201, data: { id: 'c2' } };
    };
    const r = await lib.upsertPrComment({ port: lib.gluecronCommentPort({ request, owner: 'ccantynz', repo: 'gatetest', prNumber: 12 }), body: 'new' });
    assert.deepStrictEqual(calls, [
      'GET /api/v3/repos/ccantynz/gatetest/issues/12/comments',
      'GET /api/v3/user',
      'PATCH /api/v3/repos/ccantynz/gatetest/issues/comments/c1',
      'POST /api/v2/repos/ccantynz/gatetest/pulls/12/comments',
    ]);
    assert.strictEqual(r.action, 'created', 'a fresh verdict, not a stale one');
    assert.strictEqual(r.refused, 1, 'and the refusal is in the result');
    assert.strictEqual(r.ignored, 1, 'alice\'s comment quoting the marker is never written');
  });

  it('the worker tick posts the ranked comment on a Gluecron PR (it posted none before)', () => {
    const src = read('website/app/api/scan/worker/tick/route.ts');
    assert.match(src, /postGluecronPrComment\(/);
    assert.match(src, /upsertGluecronPrComment\(owner, repo, prNumber, body, "", PR_COMMENT_MARKER, "gluecron"\)/);
    assert.match(src, /host: "gluecron"/, 'no GitHub-only reply affordances on a Gluecron PR');
  });

  it('a Gluecron comment offers no `@gatetest ignore` reply (no handler on that host) and links to the Gluecron origin', () => {
    const scan = {
      status: 'complete', totalIssues: 1, duration: 1, engine: 'cli',
      modules: [{ name: 'secrets', status: 'failed', issues: 1, details: ['src/a.js:3 key'] }],
      findings: [{ id: 's:k', module: 'secrets', rule: 'secrets:key', severity: 'error', confidence: 1, blocking: true, file: 'src/a.js', line: 3, message: 'key', ignoreLine: 'secrets:key@src/a.js' }],
      findingSummary: { total: 1, blocking: 1, softErrors: 0, warnings: 0, info: 0, duplicatesCollapsed: 0, hiddenLowConfidence: 0 },
    };
    const gh = hosted.buildMarkdownComment('o/r', 'a'.repeat(40), scan, null, 'strict');
    const gc = hosted.buildMarkdownComment('o/r', 'a'.repeat(40), scan, null, 'strict', { host: 'gluecron', webBase: 'https://gluecron.com' });
    assert.match(gh, /@gatetest ignore/);
    assert.doesNotMatch(gc, /@gatetest ignore/);
    assert.match(gc, /https:\/\/gluecron\.com\/o\/r\/blob\/a{40}\/src\/a\.js#L3/);
    assert.doesNotMatch(gc, /Secrets and variables → Actions/);
  });
});

// ── Blocking first ───────────────────────────────────────────────────────────
describe('blocking first: the Action lists what blocks before anything else', () => {
  // Module order puts eleven warnings before the one blocking secret; the old
  // walk took the first ten failed checks and never reached it.
  const results = [
    { module: 'accessibility', checks: Array.from({ length: 11 }, (_, i) => ({ name: `a11y:alt:${i}`, severity: 'warning', passed: false, message: `missing alt ${i}`, file: `p${i}.html`, line: 1 })) },
    { module: 'secrets', checks: [{ name: 'secrets:aws-key', severity: 'error', passed: false, message: 'AWS key committed', file: 'src/config.js', line: 4, confidence: 1 }] },
  ];

  it('an older report (results only) is ranked by the finding registry', () => {
    const top = action.topFindings({ results });
    assert.strictEqual(top[0].module, 'secrets');
    assert.strictEqual(top[0].blocking, true);
  });

  it('a current report\'s ranked `findings` is honoured as written', () => {
    const { normalizeFindings } = require('../src/core/finding-registry');
    const report = { results, findings: normalizeFindings(results) };
    const body = action.renderBody({
      grade: { grade: 'F', score: 0, passed: 0, total: 2, errors: 1, warnings: 11, findings: action.topFindings(report), findingsTotal: action.countListable(report) },
      runUrl: 'https://example.test/run',
    });
    const items = body.split('\n').filter((l) => /^- [■◆◐○] /.test(l));
    assert.match(items[0], /^- ■ \*\*blocking\*\* `secrets` — AWS key committed · `src\/config\.js:4`$/);
    assert.match(body, /### What matters \(5 of 12, blocking first\)/);
    const beforeDetails = body.split('<details>')[0];
    assert.match(beforeDetails, /AWS key committed/, 'the blocking finding is above every collapsed block');
  });
});

// ── Hosted comment: model-judged label and root cause ────────────────────────
describe('hosted comment: model-judged label and root cause, like the Action', () => {
  const scan = (over = {}) => ({
    status: 'complete', totalIssues: 2, duration: 1, engine: 'cli',
    modules: [{ name: 'aiReview', status: 'failed', issues: 2, details: [] }],
    findings: [
      { id: 'x:1', module: 'secrets', rule: 'secrets:key', severity: 'error', confidence: 1, blocking: true, verdictSource: 'deterministic', file: 'a.js', line: 1, message: 'key' },
      { id: 'x:2', module: 'aiReview', rule: 'aiReview:race', severity: 'error', confidence: 0.9, blocking: false, verdictSource: 'model', file: 'b.js', line: 2, message: 'race' },
    ],
    findingSummary: { total: 2, blocking: 1, softErrors: 0, warnings: 0, info: 0, duplicatesCollapsed: 0, hiddenLowConfidence: 0, modelJudged: 1 },
    ...over,
  });

  it('labels the model\'s finding and only that one', () => {
    const body = hosted.buildMarkdownComment('o/r', 'a'.repeat(40), scan(), null, 'strict');
    assert.match(body, /\*\*aiReview:race\*\* _\(model-judged\)_/);
    assert.doesNotMatch(body, /\*\*secrets:key\*\* _\(model-judged\)_/);
  });

  it('a red check carries the root cause; a red check without one says "not checked"', () => {
    const rootCause = { why: '1 new secrets finding', since: { sha: null, subject: 'not checked — a hosted scan reads a snapshot' }, replay: 'gatetest --suite full --project .' };
    const red = hosted.buildMarkdownComment('o/r', 'a'.repeat(40), scan({ rootCause }), null, 'strict');
    assert.match(red, /<summary>Root cause<\/summary>/);
    assert.match(red, /\*\*why:\*\* 1 new secrets finding/);
    assert.match(red, /\*\*replay:\*\* `gatetest --suite full --project \.`/);

    const noCause = hosted.buildMarkdownComment('o/r', 'a'.repeat(40), scan(), null, 'strict');
    assert.match(noCause, /\*\*Root cause:\*\* not checked/);

    const green = hosted.buildMarkdownComment('o/r', 'a'.repeat(40), { status: 'complete', totalIssues: 0, duration: 1, modules: [], rootCause }, null, 'strict');
    assert.doesNotMatch(green, /Root cause/, 'never on a green check');
  });

  it('cli-engine-runner carries the root cause, made true for a hosted scan', () => {
    const { hostedRootCause } = require('../website/app/lib/cli-engine-runner');
    const ws = '/tmp/gatetest-cli-abc123';
    const rc = hostedRootCause({ why: 'w', since: { sha: 'deadbeef', subject: 'scan seed' }, replay: `gatetest --suite full --project ${ws}` }, ws);
    assert.strictEqual(rc.why, 'w');
    assert.strictEqual(rc.since.sha, null, 'the synthetic seed commit is never named as the culprit');
    assert.match(rc.sinceText, /^not checked/);
    assert.strictEqual(rc.replay, 'gatetest --suite full --project .');
    assert.strictEqual(hostedRootCause(null, ws), null, 'null on a passed run');
    assert.match(read('website/app/lib/cli-engine-runner.js'), /rootCause: hostedRootCause\(summary\.rootCause, workspaceRoot\)/);
  });
});

// ── Design law: shape, never hue ─────────────────────────────────────────────
describe('design law: comment bodies carry no colour emoji, and the shapes are the console\'s', () => {
  it('Action, hosted and HostBridge bodies have zero pictographic glyphs across every state', () => {
    const { HostBridge } = require('../src/core/host-bridge');
    const finding = { id: 'x', module: 'secrets', rule: 'secrets:k', severity: 'error', confidence: 1, blocking: true, file: 'a.js', line: 1, message: 'k' };
    const bodies = [
      action.renderBody({ grade: { grade: 'A', score: 100, passed: 1, total: 1, errors: 0, warnings: 0, findings: [] }, runUrl: 'u' }),
      action.renderBody({ grade: { grade: 'D', score: 45, passed: 1, total: 2, errors: 1, warnings: 0, findings: [{ module: 'm', severity: 'warning', message: 'w' }] }, runUrl: 'u', budgetLimited: true }),
      action.renderBody({ grade: { grade: 'F', score: 0, passed: 0, total: 1, errors: 1, warnings: 0, findings: [] }, runUrl: 'u', enforcing: false, wouldBlock: true, reportOnlyUntil: { active: true, date: '2026-11-01', daysLeft: 3 } }),
      hosted.buildMarkdownComment('o/r', 'a'.repeat(40), { status: 'complete', totalIssues: 0, duration: 1, modules: [{ name: 'lint', status: 'passed', issues: 0 }] }, 't', 'strict'),
      hosted.buildMarkdownComment('o/r', 'a'.repeat(40), { status: 'complete', totalIssues: 1, duration: 1, engine: 'cli', modules: [{ name: 'secrets', status: 'failed', issues: 1, details: [] }], findings: [finding], findingSummary: { total: 1, blocking: 1 } }, 't', 'strict'),
      hosted.buildMarkdownComment('o/r', 'a'.repeat(40), { status: 'complete', totalIssues: 1, duration: 1, modules: [{ name: 'lint', status: 'failed', issues: 1, details: ['x'] }] }, 't', 'advisory'),
      hosted.buildMarkdownComment('o/r', 'a'.repeat(40), { status: 'complete', totalIssues: 0, duration: 1, engine: 'runTier', modules: [] }, 't', 'strict'),
      hosted.buildMarkdownComment('o/r', 'a'.repeat(40), { status: 'complete', totalIssues: 1, duration: 1, modules: [], autoFixPrUrl: 'https://x/pr/1' }, 't', 'strict'),
      hosted.buildMarkdownComment('o/r', 'a'.repeat(40), { error: 'clone failed' }, 't', 'strict'),
      new HostBridge()._formatGateResultMarkdown({ status: 'failed', totalChecks: 2, passed: 1, failed: 1, skipped: 1, duration: 5, modules: [{ name: 'a', status: 'passed', duration: 1 }, { name: 'b', status: 'failed', duration: 1 }, { name: 'c', status: 'skipped', duration: 1 }] }),
    ];
    for (const body of bodies) {
      assert.deepStrictEqual(findHueBreaches(body).glyphs, [], body.split('\n')[0]);
    }
  });

  it('the App server writes the shared marker and the shape marks, and no longer POSTs blind', () => {
    const src = read('src/app-server.js');
    assert.match(src, /upsertPrComment\(\{/);
    assert.doesNotMatch(src, /githubApi\('POST', `\/repos\/\$\{owner\}\/\$\{name\}\/issues\/\$\{pr\.number\}\/comments`/);
    assert.match(src, /\$\{PR_COMMENT_MARKER\}`;/);
    assert.deepStrictEqual(findHueBreaches(src.slice(src.indexOf('function formatPrComment'), src.indexOf('//  HTTP Server'))).glyphs, []);
  });

  it('the glyphs are the owner console\'s mark table (website/app/admin/_ui/marks.ts)', () => {
    const marks = read('website/app/admin/_ui/marks.ts');
    const glyph = (kind) => (marks.match(new RegExp(`${kind}: \\{ glyph: "(.)"`)) || [])[1];
    assert.strictEqual(lib.FINDING_MARKS.blocking.glyph, glyph('blocker'));
    assert.strictEqual(lib.FINDING_MARKS.held.glyph, glyph('high'));
    assert.strictEqual(lib.FINDING_MARKS.warning.glyph, glyph('medium'));
    assert.strictEqual(lib.FINDING_MARKS.info.glyph, glyph('low'));
    assert.strictEqual(lib.STATE_MARKS.passed, glyph('pass'));
    assert.strictEqual(lib.STATE_MARKS.cannotTell, glyph('notrun'));
  });
});

// ── HostBridge ───────────────────────────────────────────────────────────────
describe('HostBridge.postGateResult updates in place (it POSTed a new comment every call)', () => {
  const { HostBridge } = require('../src/core/host-bridge');
  class MemBridge extends HostBridge {
    constructor(comments) { super(); this.comments = comments; this.posted = 0; this.updated = 0; }
    async listPrComments(_o, _r, _n, { page, perPage }) { return this.comments.slice((page - 1) * perPage, page * perPage); }
    async updatePrComment(_o, _r, id, body) { this.updated += 1; this.comments.find((c) => c.id === id).body = body; return {}; }
    async addPrComment(_o, _r, _n, body) { this.posted += 1; const c = { id: 99, body, user: GT }; this.comments.push(c); return c; }
  }
  const summary = { status: 'passed', totalChecks: 1, passed: 1, failed: 0, skipped: 0, duration: 1 };

  it('second call updates the first comment', async () => {
    const b = new MemBridge([]);
    const first = await b.postGateResult('o', 'r', 1, summary);
    const second = await b.postGateResult('o', 'r', 1, { ...summary, status: 'failed', failed: 1, passed: 0 });
    assert.strictEqual(first.action, 'created');
    assert.strictEqual(second.action, 'updated');
    assert.strictEqual(b.posted, 1);
    assert.strictEqual(b.comments.length, 1);
    assert.match(b.comments[0].body, /FAILED/);
  });
});

// ── /api/scan/fix ────────────────────────────────────────────────────────────
describe('/api/scan/fix writes ONE fix report (it posted up to four, never updated)', () => {
  const { renderFixReport, verificationSection } = require('../website/app/lib/fix-report-comment');

  it('the route writes the report once, through the shared upsert, and no longer POSTs per section', () => {
    const src = read('website/app/api/scan/fix/route.ts');
    assert.strictEqual((src.match(/postPrComment\(/g) || []).length, 0);
    assert.strictEqual((src.match(/await upsertPrComment\(/g) || []).length, 1);
    assert.match(src, /upsertPrComment\(owner, repo, prNumber, renderFixReport\(fixReport\), token, FIX_REPORT_MARKER\)/);
  });

  it('every section prints one of three states — ok, failed, not checked — and none is silently missing', () => {
    const body = renderFixReport({
      verification: verificationSection(3, []),
      architecture: { state: 'failed', reason: 'model timed out' },
      pairReview: { state: 'not-checked', reason: 'not part of this tier' },
    });
    assert.ok(body.startsWith(lib.FIX_REPORT_MARKER));
    assert.ok(!body.includes(lib.PR_COMMENT_MARKER), 'a gate scan of the fix PR never overwrites the fix report');
    assert.match(body, /### Verification\n\n● \*\*Passed\*\* — all 3 fixes/);
    assert.match(body, /### Architecture notes\n\n■ \*\*Failed\*\* — timed out before finishing/);
    assert.match(body, /### Pair review\n\n◌ Not checked — not part of this tier/);
    assert.match(body, /### Confidence\n\n◌ Not checked — this run produced no result for it\./);
    assert.deepStrictEqual(findHueBreaches(body).glyphs, []);
  });

  it('remaining issues after verification are listed, never reported as a pass', () => {
    const s = verificationSection(2, ['**a.js**: eval']);
    assert.match(s.markdown, /^◐ \*\*1 file may still have issues\*\*/);
    assert.match(s.markdown, /- \*\*a\.js\*\*: eval/);
  });
});

// ── Whose comment it is: author and source (move-7 review, 2026-10-16) ───────
// Finding 2: any comment carrying the marker was adopted or overwritten,
// whoever wrote it — a human comment quoting the marker was replaced by the
// verdict (Forbidden #14), and a PR author could plant the marker and later
// edit the "verdict" into a fake pass. Only a comment GateTest's own identity
// wrote is ever written to.
// Finding 3: the App and the Action shared one comment, so the last writer
// won — the Action's diff-scoped pass replaced the App's whole-repo BLOCKED
// verdict while the App's check stayed red. Each gate now owns its own
// comment; neither writes to the other's.
describe('author and source: only GateTest\'s own comment, only this gate\'s', () => {
  const BOT = { login: 'gatetest[bot]', type: 'Bot' };
  const ACTIONS_BOT = { login: 'github-actions[bot]', type: 'Bot' };
  const ALICE = { login: 'alice', type: 'User' };
  const ghPort = (gh) => lib.githubCommentPort({ request: gh.request, owner: 'o', repo: 'r', prNumber: 3 });

  it('a human comment quoting the marker is never written; the bot\'s own comment is updated', async () => {
    const gh = fakeGithub([
      { id: 2, user: ALICE, body: `FYI the bot looks for ${lib.PR_COMMENT_MARKER} — please keep it` },
      { id: 1003, user: BOT, body: `## App verdict BLOCKED\n${lib.PR_COMMENT_MARKER}` },
    ]);
    const r = await lib.upsertPrComment({ port: ghPort(gh), body: `## fresh\n${lib.PR_COMMENT_MARKER}` });
    assert.strictEqual(r.action, 'updated');
    assert.strictEqual(r.commentId, 1003);
    assert.match(gh.comments[0].body, /^FYI the bot looks for/, 'alice\'s words are untouched');
    assert.strictEqual(gh.calls.filter((c) => c.method === 'PATCH' && c.apiPath.endsWith('/comments/2')).length, 0);
    assert.strictEqual(r.ignored, 1);
    assert.match(lib.describeUpsert(r), /1 comment by another author ignored/);
  });

  it('a marker planted by the PR author is never adopted — a fresh comment is posted instead', async () => {
    const gh = fakeGithub([{ id: 5, user: ALICE, body: `## ● GateTest — Passed\n${lib.PR_COMMENT_MARKER}` }]);
    const r = await lib.upsertPrComment({ port: ghPort(gh), body: `## ■ Blocked\n${lib.PR_COMMENT_MARKER}` });
    assert.strictEqual(r.action, 'created');
    assert.match(gh.comments[0].body, /Passed/, 'the planted comment is left as written, not adopted');
    assert.strictEqual(gh.comments.length, 2);
  });

  it('a token that posts as a user (a PAT) still finds its own comment, by login', async () => {
    const PAT_USER = { login: 'ci-user', type: 'User' };
    const gh = fakeGithub([{ id: 8, user: PAT_USER, body: `old\n${lib.PR_COMMENT_MARKER}\n${lib.sourceMarker('action')}` }], { self: PAT_USER });
    const r = await lib.upsertPrComment({ port: ghPort(gh), body: `new\n${lib.PR_COMMENT_MARKER}`, source: 'action' });
    assert.strictEqual(r.action, 'updated');
    assert.strictEqual(r.commentId, 8);
  });

  it('the Action never overwrites the App\'s BLOCKED verdict — each gate keeps its own comment', async () => {
    const gh = fakeGithub([{ id: 1003, user: BOT, body: `## App verdict BLOCKED\n${lib.PR_COMMENT_MARKER}` }]);
    const r = await action.postSummary({ owner: 'o', repo: 'r', prNumber: 3, body: `## ● Grade B\n${lib.PR_COMMENT_MARKER}`, request: gh.request });
    assert.strictEqual(r.action, 'created');
    assert.match(gh.comments.find((c) => c.id === 1003).body, /App verdict BLOCKED/, 'the App\'s red verdict is still on the PR');
    assert.strictEqual(r.otherSource, 1);
    assert.match(lib.describeUpsert(r), /1 comment from the other GateTest gate left as is/);
  });

  it('the App never overwrites the Action\'s comment either, and each updates its own on the next run', async () => {
    const gh = fakeGithub([
      { id: 1, user: ACTIONS_BOT, body: `<!-- gatetest-scan-summary -->\n## Action verdict (pre-2026-10-15 marker)` },
      { id: 2, user: BOT, body: `## App verdict\n${lib.PR_COMMENT_MARKER}` },
    ]);
    const app = await lib.upsertPrComment({ port: ghPort(gh), body: `## App fresh\n${lib.PR_COMMENT_MARKER}` });
    assert.strictEqual(app.commentId, 2, 'the App adopts its own untagged comment');
    assert.strictEqual(app.superseded, 0, 'and supersedes nothing of the Action\'s');
    const act = await action.postSummary({ owner: 'o', repo: 'r', prNumber: 3, body: `## Action fresh\n${lib.PR_COMMENT_MARKER}`, request: gh.request });
    assert.strictEqual(act.commentId, 1, 'the Action adopts its own old-marker comment');
    assert.match(gh.comments[0].body, /## Action fresh/);
    assert.match(gh.comments[1].body, /## App fresh/);
    assert.strictEqual(gh.comments.length, 2);
  });

  it('duplicates are collapsed only among this gate\'s own comments', async () => {
    const gh = fakeGithub([
      { id: 1, user: ACTIONS_BOT, body: `a\n${lib.PR_COMMENT_MARKER}\n${lib.sourceMarker('action')}` },
      { id: 2, user: BOT, body: `b\n${lib.PR_COMMENT_MARKER}` },
      { id: 3, user: ACTIONS_BOT, body: `c\n${lib.PR_COMMENT_MARKER}\n${lib.sourceMarker('action')}` },
    ]);
    const r = await lib.upsertPrComment({ port: ghPort(gh), body: `d\n${lib.PR_COMMENT_MARKER}`, source: 'action' });
    assert.strictEqual(r.commentId, 1);
    assert.strictEqual(r.superseded, 1);
    assert.ok(gh.comments[2].body.includes(lib.SUPERSEDED_MARKER));
    assert.match(gh.comments[1].body, /^b/, 'the App\'s comment is not a duplicate of the Action\'s');
  });
});

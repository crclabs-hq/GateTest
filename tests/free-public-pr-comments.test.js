// =============================================================================
// FREE PUBLIC-REPO PR COMMENTS — GT-D.7, decision D-AL (Craig 2026-10-27)
// =============================================================================
// "Free for public repos on every PR through the App and the Action": one
// sticky comment, updated in place, only new findings in the diff, silent when
// clean, a footer inviting installs with a ?ref= link.
//
// Every rule here has a control pair (Doctrine #3): the case that fires it and
// the case beside it that must stay as it was.
//   public + new findings           -> one comment        | private -> today's comment
//   public + clean PR               -> NO comment         | private clean -> today's "all passed"
//   visibility missing / garbage    -> not public         | visibility "public" -> public path
//   second run                      -> PATCH the same one | never a second POST
//   in-diff finding listed          -> yes                | pre-existing finding listed -> never
// Nothing here touches the network: GitHub is an in-memory fake behind an
// injected fetch.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { makeTempDir } = require('./helpers/tmp-dir-standing-off'); // pins standing OFF, see the helper

const ROOT = path.resolve(__dirname, '..');
const callback = require(path.join(ROOT, 'website', 'app', 'lib', 'github-callback.js'));
const events = require(path.join(ROOT, 'website', 'app', 'lib', 'github-events.js'));
const worker = require(path.join(ROOT, 'website', 'app', 'lib', 'scan-worker.js'));
const policy = require(path.join(ROOT, 'lib', 'public-pr-comment.js'));
const prComment = require(path.join(ROOT, 'lib', 'pr-comment.js'));
const action = require(path.join(ROOT, 'scripts', 'post-scan-summary-comment.js'));
const { FREE_PUBLIC_REPOS_LINE } = require(path.join(ROOT, 'website', 'app', 'lib', 'free-public-repos.js'));

const { tierExcludedModules } = require(path.join(ROOT, 'website', 'app', 'lib', 'tier-exclusions.js'));

const SHA = 'a'.repeat(40);
const MARKER = prComment.PR_COMMENT_MARKER;

// ---------------------------------------------------------------------------
// An in-memory GitHub: statuses, repo config, and the PR's comment thread.
// ---------------------------------------------------------------------------
function fakeGitHub({ comments = [] } = {}) {
  const state = { comments: comments.map((c) => ({ ...c })), nextId: 900, log: [] };
  const fetchImpl = async (url, init = {}) => {
    const method = init.method || 'GET';
    const p = new URL(url).pathname;
    state.log.push({ method, path: p });
    const body = init.body ? JSON.parse(init.body) : null;
    let status = 200;
    let data = {};
    if (/\/contents\/\.gatetest\.json$/.test(p)) status = 404;
    else if (/\/statuses\//.test(p)) status = 201;
    else if (method === 'GET' && /\/issues\/\d+\/comments$/.test(p)) data = state.comments;
    else if (method === 'POST' && /(\/issues|\/pulls)\/\d+\/comments$/.test(p)) {
      const c = { id: state.nextId++, body: body.body, user: { type: 'Bot', login: 'gatetest-hq[bot]' } };
      state.comments.push(c);
      status = 201;
      data = c;
    } else if (method === 'PATCH' && /\/issues\/comments\/\d+$/.test(p)) {
      const c = state.comments.find((x) => String(x.id) === p.split('/').pop());
      if (c) { c.body = body.body; data = c; } else status = 404;
    } else if (/\/user$/.test(p)) status = 403;
    return { status, ok: status >= 200 && status < 300, json: async () => data, text: async () => JSON.stringify(data) };
  };
  state.fetchImpl = fetchImpl;
  state.writes = (kind) => state.log.filter((l) => l.method === kind && /\/(issues|pulls)\//.test(l.path));
  return state;
}

function finding(over = {}) {
  return {
    id: 'secrets:key', module: 'secrets', rule: 'secrets/hardcoded-key', severity: 'error', confidence: 1,
    blocking: true, file: 'src/a.js', line: 10, message: 'hardcoded API key', inDiff: true, inChangedFile: true,
    ...over,
  };
}

// A real hosted result always carries the standing by-design gaps: the engine
// verdict, `mutation` deferred by the `full` suite, and the hosted-unsafe
// modules reported skipped. Silence must survive them.
function scan(findings, over = {}) {
  const blocking = findings.some((f) => f.blocking === true);
  return {
    status: 'complete',
    totalIssues: findings.length,
    duration: 1500,
    modules: [
      { name: 'secrets', status: findings.length ? 'failed' : 'passed', checks: 4, issues: findings.length, details: [] },
      { name: 'lint', status: 'skipped', checks: 0, issues: 0, details: [] },
      { name: 'syntax', status: 'skipped', checks: 0, issues: 0, details: [] },
    ],
    findings,
    findingSummary: { duplicatesCollapsed: 0, hiddenLowConfidence: 0 },
    changedFiles: 2,
    engine: 'cli',
    engineMeta: { gateStatus: blocking ? 'BLOCKED' : 'PASSED', deferred: [{ module: 'mutation', reason: 'minutes', runsIn: 'nightly CI' }], budget: null },
    ...over,
  };
}

function run(gh, scanResult, extra = {}) {
  return callback.sendGithubCallback({
    repository: 'alice/webapp',
    sha: SHA,
    pullRequestNumber: 7,
    scanResult,
    token: 'ghs_install',
    env: {},
    fetchImpl: gh.fetchImpl,
    ...extra,
  });
}

const OLD = finding({ id: 'lint:old', rule: 'lint/old-thing', severity: 'warning', blocking: false, message: 'ancient warning', file: 'src/old.js', line: 3, inDiff: false, inChangedFile: false });
const NEW = finding({ message: 'hardcoded API key in this change' });

// ---------------------------------------------------------------------------
describe('public repo, new findings: one comment, only what the change introduced', () => {
  it('posts exactly one comment listing the in-diff finding and not the pre-existing one', async () => {
    const gh = fakeGitHub();
    const r = await run(gh, scan([OLD, NEW]), { repoVisibility: 'public' });
    assert.strictEqual(gh.writes('POST').length, 1, 'one comment created');
    assert.strictEqual(gh.writes('PATCH').length, 0);
    const body = gh.comments[0].body;
    assert.match(body, /1 new finding in this change/);
    assert.match(body, /hardcoded API key in this change/);
    assert.doesNotMatch(body, /ancient warning/, 'a pre-existing finding is never listed as new');
    assert.strictEqual(r.commentSent, true);
    assert.strictEqual(r.commentMode, 'public');
    assert.strictEqual(r.visibility, 'public');
  });

  it('carries the hidden marker and an install footer whose link names its channel', async () => {
    const gh = fakeGitHub();
    await run(gh, scan([NEW]), { repoVisibility: 'public' });
    const body = gh.comments[0].body;
    assert.ok(body.includes(MARKER), 'the shared sticky marker');
    assert.match(body, /free on public repositories/i);
    assert.match(body, /\[Install it on your own repositories\]\(https?:\/\/[^)\s]+\/github\/setup\?ref=pr-comment\)/);
  });

  it('is vendor-neutral: never names a model or its maker', async () => {
    const gh = fakeGitHub();
    await run(gh, scan([NEW]), { repoVisibility: 'public' });
    assert.doesNotMatch(gh.comments[0].body, /claude|anthropic|fable|opus|sonnet|gpt|openai/i);
  });

  it('a second run PATCHes the same comment and never posts another', async () => {
    const gh = fakeGitHub();
    await run(gh, scan([NEW]), { repoVisibility: 'public' });
    const firstId = gh.comments[0].id;
    await run(gh, scan([NEW, finding({ id: 'x:2', rule: 'x/two', message: 'second new thing', line: 20 })]), { repoVisibility: 'public' });
    assert.strictEqual(gh.comments.length, 1, 'still one comment on the PR');
    assert.strictEqual(gh.comments[0].id, firstId);
    assert.strictEqual(gh.writes('POST').length, 1, 'created once');
    assert.strictEqual(gh.writes('PATCH').length, 1, 'updated in place');
    assert.match(gh.comments[0].body, /2 new findings in this change/);
  });

  it('control: an unchanged re-run writes nothing at all', async () => {
    const gh = fakeGitHub();
    await run(gh, scan([NEW]), { repoVisibility: 'public' });
    await run(gh, scan([NEW]), { repoVisibility: 'public' });
    assert.strictEqual(gh.writes('POST').length + gh.writes('PATCH').length, 1);
  });
});

describe('public repo, clean PR: silent', () => {
  it('a PR with nothing new creates NO comment (only a pre-existing finding is not new)', async () => {
    const gh = fakeGitHub();
    const r = await run(gh, scan([OLD]), { repoVisibility: 'public' });
    assert.strictEqual(gh.writes('POST').length, 0);
    assert.strictEqual(gh.writes('PATCH').length, 0);
    assert.strictEqual(gh.comments.length, 0);
    assert.strictEqual(r.commentSent, false);
    assert.strictEqual(r.commentReason, 'clean-pr-no-comment');
    assert.strictEqual(r.statusSent, true, 'the commit status still reports');
  });

  it('a PR with no findings at all creates NO comment', async () => {
    const gh = fakeGitHub();
    await run(gh, scan([]), { repoVisibility: 'public' });
    assert.strictEqual(gh.comments.length, 0);
  });

  it('info-level notes never break the silence', async () => {
    const gh = fakeGitHub();
    await run(gh, scan([finding({ severity: 'info', blocking: false })]), { repoVisibility: 'public' });
    assert.strictEqual(gh.comments.length, 0);
  });

  it('a stale comment from an earlier run is rewritten to one line, not left showing findings that are gone', async () => {
    const gh = fakeGitHub();
    await run(gh, scan([NEW]), { repoVisibility: 'public' });
    assert.match(gh.comments[0].body, /hardcoded API key/);
    await run(gh, scan([OLD]), { repoVisibility: 'public' });
    assert.strictEqual(gh.comments.length, 1);
    assert.match(gh.comments[0].body, /no new findings in this change/);
    assert.doesNotMatch(gh.comments[0].body, /hardcoded API key/);
    assert.ok(gh.comments[0].body.includes(MARKER), 'still the sticky comment');
    assert.strictEqual(gh.writes('POST').length, 1, 'no second comment');
  });

  it('control: a comment a HUMAN wrote that quotes the marker is never edited', async () => {
    const gh = fakeGitHub({ comments: [{ id: 5, body: `quoting ${MARKER}`, user: { type: 'User', login: 'alice' } }] });
    await run(gh, scan([OLD]), { repoVisibility: 'public' });
    assert.strictEqual(gh.writes('PATCH').length, 0);
    assert.strictEqual(gh.comments[0].body, `quoting ${MARKER}`);
  });
});

describe('private or unknown visibility: today\'s behaviour, unchanged', () => {
  it('private + clean: the full comment is still posted ("All checks passed")', async () => {
    const gh = fakeGitHub();
    const r = await run(gh, scan([]), { repoVisibility: 'private' });
    assert.strictEqual(gh.comments.length, 1);
    assert.match(gh.comments[0].body, /All checks passed/);
    assert.doesNotMatch(gh.comments[0].body, /free on public repositories/i, 'no public footer on a private repo');
    assert.strictEqual(r.commentMode, undefined, 'private repos return exactly what they returned before');
  });

  it('private + findings: the full comment lists pre-existing findings too, as before', async () => {
    const gh = fakeGitHub();
    await run(gh, scan([OLD, NEW]), { repoVisibility: 'private' });
    assert.match(gh.comments[0].body, /ancient warning/);
    assert.match(gh.comments[0].body, /What matters/);
  });

  for (const [label, value] of [['missing', undefined], ['"not checked"', 'not checked'], ['garbage', 'yes please'], ['boolean true', true], ['the string "Public"', 'Public']]) {
    it(`visibility ${label} is NOT public: a clean PR still gets the full comment, and the result says "not checked"`, async () => {
      const gh = fakeGitHub();
      const r = await run(gh, scan([]), { repoVisibility: value });
      assert.strictEqual(gh.comments.length, 1, 'fail closed to today\'s comment');
      assert.match(gh.comments[0].body, /All checks passed/);
      assert.strictEqual(r.visibility, 'not checked');
      assert.notStrictEqual(r.commentMode, 'public');
    });
  }

  it('control: the same clean scan with visibility "public" is silent', async () => {
    const gh = fakeGitHub();
    await run(gh, scan([]), { repoVisibility: 'public' });
    assert.strictEqual(gh.comments.length, 0);
  });
});

describe('public repo, a scan the free comment may not speak for', () => {
  it('a scan error is not a clean PR: it gets the full comment saying so', async () => {
    const gh = fakeGitHub();
    await run(gh, { status: 'failed', error: 'scan crashed: boom', modules: [], totalIssues: 0 }, { repoVisibility: 'public' });
    assert.strictEqual(gh.comments.length, 1);
    assert.match(gh.comments[0].body, /Scan error/);
  });

  it('a scan the in-memory fallback ran is not a clean PR', async () => {
    const gh = fakeGitHub();
    await run(gh, scan([], { engine: 'in-memory' }), { repoVisibility: 'public' });
    assert.strictEqual(gh.comments.length, 1);
    assert.match(gh.comments[0].body, /not a pass|not checked/i);
  });

  it('a truncated scan (file cap) is not a clean PR', async () => {
    const gh = fakeGitHub();
    await run(gh, scan([], { coverageTruncated: true, filesAnalysed: 10, filesInRepo: 99 }), { repoVisibility: 'public' });
    assert.strictEqual(gh.comments.length, 1);
    assert.match(gh.comments[0].body, /not read/);
  });

  it('an unknown base commit cannot separate new from old: findings are listed under an explicit "not checked"', async () => {
    const gh = fakeGitHub();
    await run(gh, scan([{ ...OLD, inDiff: undefined }], { changedFiles: null }), { repoVisibility: 'public' });
    assert.strictEqual(gh.comments.length, 1);
    assert.match(gh.comments[0].body, /Not checked: this run could not tell which findings are new/);
    assert.match(gh.comments[0].body, /not separated into new and old/);
  });

  it('control: an unknown base commit with no findings at all is still silent', async () => {
    const gh = fakeGitHub();
    await run(gh, scan([], { changedFiles: null }), { repoVisibility: 'public' });
    assert.strictEqual(gh.comments.length, 0);
  });
});

describe('Doctrine #1: a scan with a gap the public form cannot show is never silent and never "clean"', () => {
  const GAPS = [
    ['a crashed module', { modules: [{ name: 'secrets', status: 'failed', checks: 0, issues: 0, error: 'TypeError: boom' }] }],
    ['a crashed module with no error text, failed and no finding behind it', { modules: [{ name: 'secrets', status: 'failed', checks: 0, issues: 0 }] }],
    ['a timed-out module', { modules: [{ name: 'crossFileTaint', status: 'skipped', checks: 0, issues: 0, timedOut: true }] }],
    ['a module skipped with a reason that is not by design', { modules: [{ name: 'ssrf', status: 'skipped', checks: 0, issues: 0, skipped: 'ran out of memory' }] }],
    ['a module the engine deferred that is not a standing deferral', { engineMeta: { gateStatus: 'PASSED', deferred: [{ module: 'security', reason: 'cut', runsIn: 'later' }], budget: null } }],
    ['a report-only engine verdict', { engineMeta: { gateStatus: 'REPORT_ONLY', deferred: [], budget: null } }],
    ['an engine BLOCKED gate with zero findings', { engineMeta: { gateStatus: 'BLOCKED', deferred: [], budget: null } }],
    ['a result with no engine verdict at all', { engineMeta: undefined }],
  ];
  for (const [label, over] of GAPS) {
    it(`${label}: today's full comment, not silence`, async () => {
      const gh = fakeGitHub();
      const r = await run(gh, scan([], over), { repoVisibility: 'public' });
      assert.strictEqual(gh.comments.length, 1, 'not quiet');
      assert.notStrictEqual(r.commentMode, 'public', 'not the public form');
      assert.doesNotMatch(gh.comments[0].body, /no new findings in this change/);
    });
    it(`${label}: never overwrites a standing findings comment with the clean line`, async () => {
      const gh = fakeGitHub();
      await run(gh, scan([NEW]), { repoVisibility: 'public' });
      await run(gh, scan([], over), { repoVisibility: 'public' });
      assert.doesNotMatch(gh.comments[0].body, /no new findings in this change/);
    });
  }

  it('control: the same gaps with findings also keep the full comment (the public form cannot show a crash)', async () => {
    const gh = fakeGitHub();
    await run(gh, scan([NEW], { modules: [{ name: 'secrets', status: 'failed', checks: 0, issues: 0, error: 'boom' }] }), { repoVisibility: 'public' });
    assert.match(gh.comments[0].body, /What matters/);
  });

  it('control: a truly clean PASSED run, with only the standing gaps, stays silent', async () => {
    const gh = fakeGitHub();
    await run(gh, scan([]), { repoVisibility: 'public' });
    assert.strictEqual(gh.comments.length, 0);
  });

  it('control: an engine BLOCKED gate explained by a PRE-EXISTING blocking finding is still a clean PR for the diff', async () => {
    const gh = fakeGitHub();
    await run(gh, scan([finding({ inDiff: false, inChangedFile: false, message: 'old blocker' })]), { repoVisibility: 'public' });
    assert.strictEqual(gh.comments.length, 0);
  });
});

// ---------------------------------------------------------------------------
// REAL engine output. Hand-built shapes passed a review that the real engine
// then failed twice (a crash arrived as a reasonless skip; every hosted scan
// carries history deferrals), so these cases feed what runFullEngine actually
// returns into the planner. Only the diff attribution (`inDiff`, which the
// queue worker adds from the base commit in scan-executor.ts) is applied here.
// ---------------------------------------------------------------------------
describe('real hosted engine output (runFullEngine, suite full)', () => {
  const engineRunner = require(path.join(ROOT, 'website', 'app', 'lib', 'cli-engine-runner.js'));
  const syntaxModule = require(path.join(ROOT, 'src', 'modules', 'syntax.js'));
  const CLEAN = 'module.exports = 1;\n';
  const BAD = 'const aws = "AKIAIOSFODNN7EXAMPLE1";\nconst k = "sk_live_4eC39HqLyjWDarjtT1zdp7dc";\nmodule.exports = 1;\n';

  async function realScan({ source, throws = false, newOnLine = null }) {
    const original = syntaxModule.prototype.run;
    if (throws) syntaxModule.prototype.run = async function run() { throw new Error('boom from syntax'); };
    let res;
    try {
      res = await engineRunner.runFullEngine({
        fileContents: [{ path: 'package.json', content: '{"name":"x","version":"1.0.0"}' }, { path: 'src/a.js', content: source }],
        suite: 'full',
        // What production runs: the deterministic tier's own skip list (tier-exclusions.js).
        skipModules: tierExcludedModules('deterministic'),
        workspaceParent: makeTempDir('gt-d7-real-'),
      });
    } finally {
      syntaxModule.prototype.run = original;
    }
    const findings = res.findings.map((f) => ({
      ...f,
      inDiff: newOnLine !== null && f.file === 'src/a.js' && f.line === newOnLine,
      inChangedFile: f.file === 'src/a.js',
    }));
    // The dispatcher stamps the tier on engineMeta (scan-engine-dispatch.ts); this harness calls the runner directly.
    return { ...res, engineMeta: { ...res.engineMeta, tier: 'deterministic' }, status: 'complete', findings, changedFiles: 1 };
  }
  const plan = (scanResult) => callback.planPublicPrComment('alice/webapp', SHA, scanResult, 'https://gatetest.io/scan/status', 'advisory');

  it('control: a clean PASSED run, with the standing by-design gaps real scans carry, is quiet', async () => {
    const res = await realScan({ source: CLEAN });
    assert.strictEqual(res.engineMeta.gateStatus, 'PASSED');
    assert.ok(res.engineMeta.deferred.some((d) => d.kind === 'needs-history'), 'the real run defers the history checks');
    assert.ok(res.engineMeta.deferred.some((d) => d.module === 'mutation'));
    assert.ok(res.engineMeta.deferred.some((d) => d.module === 'aiReview' && /skip-module/.test(d.reason)), 'the real run defers the tier-excluded AI modules');
    assert.strictEqual(plan(res).action, 'quiet');
  });

  it('a module that throws, alone: the stamp is on the envelope and the public path steps aside', async () => {
    const res = await realScan({ source: CLEAN, throws: true });
    const syntax = res.modules.find((m) => m.name === 'syntax');
    assert.match(syntax.crashed, /boom from syntax/);
    assert.strictEqual(syntax.status, 'skipped', 'status is not reshaped');
    assert.strictEqual(plan(res), null);
  });

  it('a crash beside a PRE-EXISTING blocking finding is not quiet: the full comment says the module did not complete', async () => {
    const res = await realScan({ source: BAD, throws: true });
    assert.strictEqual(res.engineMeta.gateStatus, 'BLOCKED');
    assert.ok(res.findings.some((f) => f.blocking === true && f.inDiff === false), 'a real pre-existing blocking finding');
    assert.strictEqual(plan(res), null);
    const gh = fakeGitHub();
    await run(gh, res, { repoVisibility: 'public' });
    assert.strictEqual(gh.comments.length, 1);
    assert.match(gh.comments[0].body, /Did not complete:\*\* Syntax validation \(/);
    assert.match(gh.comments[0].body, /could not complete on this scan/);
    assert.doesNotMatch(gh.comments[0].body, /boom from syntax/);
    const passedList = gh.comments[0].body.split('modules passed</summary>')[1] || '';
    assert.ok(passedList.length > 0 && !passedList.includes('`syntax`'), 'a module that did not complete is not listed as passed');
    assert.doesNotMatch(gh.comments[0].body, /no new findings in this change/);
  });

  it('control: the same pre-existing blocking finding WITHOUT a crash is a clean PR for the diff (quiet)', async () => {
    const res = await realScan({ source: BAD });
    assert.strictEqual(res.engineMeta.gateStatus, 'BLOCKED');
    assert.strictEqual(plan(res).action, 'quiet');
  });

  it('a new finding in the diff gives the public post, listing only it', async () => {
    const res = await realScan({ source: BAD, newOnLine: 2 });
    const p = plan(res);
    assert.strictEqual(p.action, 'post');
    assert.strictEqual(p.findings.length, 1);
    assert.match(p.body, /1 new finding in this change/);
    assert.match(p.body, /src\/a\.js:2/);
    assert.doesNotMatch(p.body, /src\/a\.js:1\b/, 'the pre-existing secret on line 1 is not listed as new');
  });

  it('the full comment for a crashed module also says so on a private repo', async () => {
    const res = await realScan({ source: CLEAN, throws: true });
    const gh = fakeGitHub();
    await run(gh, res, { repoVisibility: 'private' });
    assert.match(gh.comments[0].body, /Did not complete:\*\* Syntax validation \(/);
  });

  describe('translateResult stamps a thrown module and nothing else', () => {
    const { translateResult } = engineRunner;
    it('a module that threw (failed, no error check) is stamped crashed, with a skip reason in words', () => {
      const m = translateResult({ module: 'x', status: 'failed', errors: 0, passedChecks: 0, error: 'Error: boom', checks: [] });
      assert.strictEqual(m.crashed, 'Error: boom');
      assert.strictEqual(m.status, 'skipped');
      assert.match(m.skipped, /did not complete/);
    });
    it('no error text still stamps it', () => {
      assert.match(translateResult({ module: 'x', status: 'failed', errors: 0, error: null, checks: [] }).crashed, /did not complete/);
    });
    it('control: a by-design zero-check skip is NOT stamped', () => {
      const m = translateResult({ module: 'cacheHeaders', status: 'passed', errors: 0, passedChecks: 0, checks: [], error: null });
      assert.strictEqual(m.crashed, undefined);
      assert.strictEqual(m.status, 'skipped');
    });
    it('control: a module that failed ON FINDINGS is not a crash', () => {
      const m = translateResult({ module: 'secrets', status: 'failed', errors: 2, passedChecks: 1, error: '2 error(s): a, b', checks: [] });
      assert.strictEqual(m.crashed, undefined);
      assert.strictEqual(m.status, 'failed');
    });
    it('control: an explicit engine skip keeps its own reason and is not a crash', () => {
      const m = translateResult({ module: 'x', status: 'skipped', skipped: 'needs a site', errors: 0, checks: [] });
      assert.strictEqual(m.crashed, undefined);
      assert.strictEqual(m.skipped, 'needs a site');
    });
  });
});

describe('a public push (no pull request) is untouched', () => {
  it('posts a commit status and no comment, as before', async () => {
    const gh = fakeGitHub();
    const r = await run(gh, scan([NEW]), { repoVisibility: 'public', pullRequestNumber: null });
    assert.strictEqual(r.statusSent, true);
    assert.strictEqual(gh.comments.length, 0);
  });
});

// ---------------------------------------------------------------------------
describe('visibility comes from the signed webhook, once, and fails closed', () => {
  it('policy.visibilityOf: only a real boolean counts', () => {
    assert.strictEqual(policy.visibilityOf({ private: false }), 'public');
    assert.strictEqual(policy.visibilityOf({ private: true }), 'private');
    for (const v of [undefined, null, 'false', 0, 'public', {}]) {
      assert.strictEqual(policy.visibilityOf({ private: v }), 'not checked', JSON.stringify(v));
    }
    assert.strictEqual(policy.visibilityOf(null), 'not checked');
    assert.strictEqual(policy.visibilityOf(undefined), 'not checked');
    assert.strictEqual(policy.isPublicRepository({ private: false }), true);
    assert.strictEqual(policy.isPublicRepository({ private: 'false' }), false);
  });

  function signed(payload) {
    const raw = JSON.stringify(payload);
    return { raw, sig: `sha256=${crypto.createHmac('sha256', 'sekret').update(raw).digest('hex')}` };
  }
  async function enqueue(repository) {
    const calls = [];
    const { raw, sig } = signed({
      action: 'opened',
      number: 7,
      pull_request: { number: 7, head: { sha: 'b'.repeat(40), ref: 'feat' }, base: { sha: 'c'.repeat(40) } },
      repository: { full_name: 'alice/webapp', ...repository },
    });
    await events.processGitHubEvent({
      rawBody: raw, eventType: 'pull_request', delivery: '11111111-2222-3333-4444-555555555555', signatureHeader: sig,
      env: { GITHUB_WEBHOOK_SECRET: 'sekret' }, sql: async () => [],
      queueStore: { getQueueDepth: async () => 0, enqueueScan: async (a) => { calls.push(a); return { duplicate: false, id: 1 }; } },
    });
    return calls[0];
  }

  it('private:false on the signed PR event is recorded as public on the queue row', async () => {
    // `reason` rides the row too (the queue's claim tiers read it); visibility is still stated by the signed payload alone.
    assert.deepStrictEqual((await enqueue({ private: false })).metadata, { baseSource: 'pr-base', reason: 'pull_request', repoVisibility: 'public' });
  });
  it('control: private:true is recorded as private', async () => {
    assert.deepStrictEqual((await enqueue({ private: true })).metadata, { baseSource: 'pr-base', reason: 'pull_request', repoVisibility: 'private' });
  });
  it('control: a payload with no `private` records nothing, so the row is not public', async () => {
    const call = await enqueue({});
    assert.deepStrictEqual(call.metadata, { baseSource: 'pr-base', reason: 'pull_request' }, 'no visibility key, so the row is not public');
    assert.ok(!('repoVisibility' in call.metadata));
  });
  it('control: private as the string "false" records nothing', async () => {
    const call = await enqueue({ private: 'false' });
    assert.deepStrictEqual(call.metadata, { baseSource: 'pr-base', reason: 'pull_request' });
    assert.ok(!('repoVisibility' in call.metadata));
  });

  it('a signed push event records baseSource push-before on the row; a push with no previous tip records none', async () => {
    async function enqueuePush(before) {
      const calls = [];
      const { raw, sig } = signed({
        ref: 'refs/heads/feat', after: 'b'.repeat(40), before,
        repository: { full_name: 'alice/webapp', private: false },
      });
      await events.processGitHubEvent({
        rawBody: raw, eventType: 'push', delivery: '11111111-2222-3333-4444-555555555556', signatureHeader: sig,
        env: { GITHUB_WEBHOOK_SECRET: 'sekret' }, sql: async () => [],
        queueStore: { getQueueDepth: async () => 0, enqueueScan: async (a) => { calls.push(a); return { duplicate: false, id: 1 }; } },
      });
      return calls[0];
    }
    const withBefore = await enqueuePush('a'.repeat(40));
    assert.strictEqual(withBefore.metadata.baseSource, 'push-before');
    assert.strictEqual(withBefore.metadata.reason, 'push');
    // control: a branch-creating push (all-zero before) has no previous tip, so no base source is recorded
    const created = await enqueuePush('0'.repeat(40));
    assert.ok(!('baseSource' in (created.metadata || {})), JSON.stringify(created.metadata));
  });

  it('the worker hands the recorded visibility to the callback, and "not checked" when the row has none', async () => {
    const seen = [];
    async function tick(metadata) {
      const qs = {
        reclaimStuck: async () => ({ requeued: 0, deadLettered: [] }),
        claimNextJob: async () => ({ id: 1, event_id: 'e', repository: 'alice/webapp', sha: SHA, ref: 'refs/heads/f', pull_request_number: 7, host: 'github', attempts: 1, ...(metadata === undefined ? {} : { metadata }) }),
        markDone: async () => ({ updated: true, stale: false }),
        markFailed: async () => ({ updated: true, stale: false }),
      };
      await worker.runWorkerTick({ sql: () => [], queueStore: qs, runScan: async () => scan([]), sendCallback: async (a) => { seen.push(a.repoVisibility); } });
    }
    await tick({ repoVisibility: 'public' });
    await tick(JSON.stringify({ repoVisibility: 'private' }));
    await tick(undefined);
    await tick({ repoVisibility: 'everyone' });
    assert.deepStrictEqual(seen, ['public', 'private', 'not checked', 'not checked']);
  });
});

// ---------------------------------------------------------------------------
describe('lib/pr-comment createIfMissing: false (the clean-PR primitive)', () => {
  const port = (existing, { listThrows = false, updateOk = true } = {}) => {
    const calls = { update: [], create: [] };
    return {
      calls,
      listPage: async () => { if (listThrows) throw new Error('boom'); return existing; },
      update: async (id, body) => { calls.update.push({ id, body }); return { ok: updateOk, status: updateOk ? 200 : 403 }; },
      create: async (body) => { calls.create.push(body); return { ok: true, status: 201, id: 1 }; },
    };
  };
  const mine = { id: 3, body: `old ${MARKER}\n${prComment.sourceMarker('app')}`, user: { type: 'Bot', login: 'b[bot]' } };

  it('no comment of ours and nothing to say: nothing is written, and that is ok', async () => {
    const p = port([]);
    const r = await prComment.upsertPrComment({ port: p, body: 'clean', createIfMissing: false });
    assert.strictEqual(r.action, 'skipped');
    assert.strictEqual(r.ok, true);
    assert.strictEqual(p.calls.create.length + p.calls.update.length, 0);
  });
  it('control: the default still creates', async () => {
    const p = port([]);
    const r = await prComment.upsertPrComment({ port: p, body: 'hello' });
    assert.strictEqual(r.action, 'created');
    assert.strictEqual(p.calls.create.length, 1);
  });
  it('one of ours exists: it is updated, never skipped', async () => {
    const p = port([mine]);
    const r = await prComment.upsertPrComment({ port: p, body: 'clean', createIfMissing: false });
    assert.strictEqual(r.action, 'updated');
    assert.strictEqual(p.calls.update.length, 1);
  });
  it('a failed lookup is NOT ok: a stale comment may still be standing', async () => {
    const r = await prComment.upsertPrComment({ port: port([], { listThrows: true }), body: 'clean', createIfMissing: false });
    assert.strictEqual(r.action, 'skipped');
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.lookup, 'failed');
  });
  it('a partial lookup (more pages than were read) is NOT ok, with a reason: a stale comment may sit on an unread page', async () => {
    const fullPage = Array.from({ length: 100 }, (_, i) => ({ id: i + 1, body: 'unrelated', user: { type: 'User', login: 'x' } }));
    const r = await prComment.upsertPrComment({ port: port(fullPage), body: 'clean', createIfMissing: false, maxPages: 2 });
    assert.strictEqual(r.action, 'skipped');
    assert.strictEqual(r.lookup, 'partial');
    assert.strictEqual(r.ok, false);
    assert.match(r.reason, /not read/);
  });
  it('a comment we could not edit is NOT ok', async () => {
    const r = await prComment.upsertPrComment({ port: port([mine], { updateOk: false }), body: 'clean', createIfMissing: false });
    assert.strictEqual(r.action, 'skipped');
    assert.strictEqual(r.ok, false);
  });
});

// ---------------------------------------------------------------------------
// The Action: the same promise, from the CI job.
// ---------------------------------------------------------------------------
describe('the Action: free on public repositories, from the CI job', () => {
  function workspace({ report, repository }) {
    const dir = makeTempDir('gt-d7-action-');
    fs.mkdirSync(path.join(dir, '.gatetest', 'reports'), { recursive: true });
    fs.writeFileSync(path.join(dir, '.gatetest', 'reports', 'gatetest-report-latest.json'), JSON.stringify(report));
    const eventPath = path.join(dir, 'event.json');
    fs.writeFileSync(eventPath, JSON.stringify({ pull_request: { number: 7 }, ...(repository === undefined ? {} : { repository }) }));
    return { dir, eventPath };
  }
  function actionReport(findings, { scoped = true } = {}) {
    const errors = findings.filter((f) => f.severity === 'error').length;
    return {
      summary: { modules: { total: 3, passed: 3 - (findings.length ? 1 : 0) }, checks: { errors, warnings: findings.length - errors, blockingErrors: errors } },
      gatetest: { gateStatus: errors ? 'BLOCKED' : 'PASSED' },
      provenance: { scope: { diffOnly: scoped, baseline: null } },
      findings,
    };
  }
  const aFinding = (over = {}) => ({ id: 'secrets:k', module: 'secrets', severity: 'error', blocking: true, message: 'hardcoded key', file: 'src/a.js', line: 4, ...over });

  async function runAction({ report, repository, gh }) {
    const { dir, eventPath } = workspace({ report, repository });
    const out = await action.main([], {
      cwd: dir,
      fetchImpl: gh.fetchImpl,
      env: {
        GITHUB_EVENT_NAME: 'pull_request', GITHUB_TOKEN: 't', GITHUB_REPOSITORY: 'alice/webapp',
        GITHUB_EVENT_PATH: eventPath, GITHUB_WORKSPACE: dir, GITHUB_API_URL: 'https://api.github.com',
        GITHUB_SERVER_URL: 'https://github.com',
      },
    });
    return out;
  }

  it('public + a new finding: one comment, with the install footer', async () => {
    const gh = fakeGitHub();
    const out = await runAction({ report: actionReport([aFinding()]), repository: { private: false }, gh });
    assert.strictEqual(out.posted, true);
    assert.strictEqual(gh.comments.length, 1);
    assert.match(gh.comments[0].body, /1 new finding in this change/);
    assert.match(gh.comments[0].body, /github\/setup\?ref=pr-comment/);
  });

  it('public + clean: no comment at all', async () => {
    const gh = fakeGitHub();
    const out = await runAction({ report: actionReport([]), repository: { private: false }, gh });
    assert.strictEqual(out.posted, false);
    assert.strictEqual(gh.comments.length, 0);
    assert.strictEqual(gh.writes('POST').length, 0);
  });

  it('public + clean after a run that reported: the one comment is rewritten, no second comment', async () => {
    const gh = fakeGitHub();
    await runAction({ report: actionReport([aFinding()]), repository: { private: false }, gh });
    await runAction({ report: actionReport([]), repository: { private: false }, gh });
    assert.strictEqual(gh.comments.length, 1);
    assert.match(gh.comments[0].body, /no new findings in this change/);
    assert.strictEqual(gh.writes('PATCH').length, 1);
  });

  it('a BLOCKED gate with no finding behind it (a crashed or timed-out module) never prints the green "no new findings" line', async () => {
    const gh = fakeGitHub();
    const report = actionReport([]);
    report.gatetest.gateStatus = 'BLOCKED';
    const out = await runAction({ report, repository: { private: false }, gh });
    assert.strictEqual(out.posted, true, 'the full comment, not silence');
    assert.doesNotMatch(gh.comments[0].body, /no new findings in this change/);
    assert.match(gh.comments[0].body, /Blocked/);
  });

  it('a BLOCKED gate with no finding does not overwrite an earlier findings comment with the clean line', async () => {
    const gh = fakeGitHub();
    await runAction({ report: actionReport([aFinding()]), repository: { private: false }, gh });
    const report = actionReport([]);
    report.gatetest.gateStatus = 'BLOCKED';
    await runAction({ report, repository: { private: false }, gh });
    assert.doesNotMatch(gh.comments[0].body, /no new findings in this change/);
    assert.strictEqual(gh.comments.length, 1);
  });

  it('buildPublicSummary: only a PASSED gate may be quiet', () => {
    const env = {};
    const ctx = { env, owner: 'a', repo: 'b' };
    assert.strictEqual(action.buildPublicSummary(actionReport([]), ctx).action, 'quiet');
    const blocked = actionReport([]);
    blocked.gatetest.gateStatus = 'BLOCKED';
    assert.strictEqual(action.buildPublicSummary(blocked, ctx), null);
  });

  it('a Gluecron-hosted job keeps today\'s comment even when its event file says private:false', async () => {
    const gh = fakeGitHub();
    const { dir, eventPath } = workspace({ report: actionReport([]), repository: { private: false } });
    const out = await action.main([], {
      cwd: dir,
      fetchImpl: gh.fetchImpl,
      env: {
        GITHUB_EVENT_NAME: 'pull_request', GITHUB_TOKEN: 't', GITHUB_REPOSITORY: 'alice/webapp',
        GITHUB_EVENT_PATH: eventPath, GITHUB_WORKSPACE: dir,
        GITHUB_API_URL: 'https://gluecron.com/api/v3', GITHUB_SERVER_URL: 'https://gluecron.com',
      },
    });
    assert.strictEqual(out.posted, true, 'the full comment, not silence');
    assert.strictEqual(gh.comments.length, 1);
    assert.match(gh.comments[0].body, /modules passed/);
  });

  it('control: private + clean keeps the full comment (the grade card)', async () => {
    const gh = fakeGitHub();
    const out = await runAction({ report: actionReport([]), repository: { private: true }, gh });
    assert.strictEqual(out.posted, true);
    assert.strictEqual(gh.comments.length, 1);
    assert.match(gh.comments[0].body, /modules passed/);
  });

  it('control: no `repository` in the event is not public: the full comment', async () => {
    const gh = fakeGitHub();
    await runAction({ report: actionReport([]), repository: undefined, gh });
    assert.strictEqual(gh.comments.length, 1);
    assert.match(gh.comments[0].body, /modules passed/);
  });

  it('a run that was not scoped to the change says "not checked" instead of calling its findings new', async () => {
    const gh = fakeGitHub();
    await runAction({ report: actionReport([aFinding()], { scoped: false }), repository: { private: false }, gh });
    assert.match(gh.comments[0].body, /Not checked: this run could not tell which findings are new/);
    assert.doesNotMatch(gh.comments[0].body, /new finding in this change/);
  });

  it('control: a scoped run via a committed baseline counts as scoped', () => {
    const report = actionReport([aFinding()], { scoped: false });
    report.provenance.scope.baseline = { fingerprints: 12 };
    assert.strictEqual(action.findingsAreScoped(report), true);
  });

  it('a report-only run is not a clean PR: it keeps the full comment', async () => {
    const gh = fakeGitHub();
    const report = actionReport([]);
    report.summary.enforcing = false;
    await runAction({ report, repository: { private: false }, gh });
    assert.strictEqual(gh.comments.length, 1);
  });
});

// ---------------------------------------------------------------------------
// Sync Rule: the pricing page, the CLAUDE.md pricing table and the listing agree.
// ---------------------------------------------------------------------------
describe('the pricing page, the CLAUDE.md pricing table and the Marketplace listing agree', () => {
  const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

  it('the pricing component renders the one sentence, imported', () => {
    const src = read('website/app/components/v2/Pricing.tsx');
    assert.match(src, /import \{ FREE_PUBLIC_REPOS_LINE \} from "\.\.\/\.\.\/lib\/free-public-repos"/);
    assert.match(src, /\{FREE_PUBLIC_REPOS_LINE\}/);
  });

  it('the Marketplace listing states the same sentence', () => {
    assert.ok(read('integrations/marketplace/listing.md').includes(FREE_PUBLIC_REPOS_LINE));
  });

  it('the CLAUDE.md pricing table has the free public-repos row with the same facts', () => {
    const row = read('CLAUDE.md').split('\n').find((l) => l.startsWith('| Public repos |'));
    assert.ok(row, 'a Public repos row');
    assert.match(row, /\| Free \|/);
    assert.match(row, /sticky comment/);
    assert.match(row, /only new findings in the diff/);
    assert.match(row, /silent when clean/);
    assert.match(row, /repository\.private === false/);
  });

  it('the sentence names no price and no vendor, and promises only what the code does', () => {
    assert.doesNotMatch(FREE_PUBLIC_REPOS_LINE, /\$\d|claude|anthropic/i);
    assert.match(FREE_PUBLIC_REPOS_LINE, /Private repositories are unchanged/);
  });

  it('no other price changed: the tier table the page renders is the Stripe definition', () => {
    // Prices have one home now (GT-C.3): the tier table reads them from the product catalog.
    const tiers = read('website/app/lib/checkout-tiers.ts');
    assert.match(tiers, /from "\.\/product-catalog\.ts"/);
    const { TIERS } = require('../website/app/lib/checkout-tiers.ts');
    const cat = require('../website/app/lib/product-catalog.ts');
    for (const [key, t] of Object.entries(TIERS)) {
      const owner = cat.ALL_SKUS.find((x) => x.checkoutTier === key);
      assert.ok(owner && owner.priceCents === t.priceInCents, `${key} price is the catalog price`);
    }
  });
});

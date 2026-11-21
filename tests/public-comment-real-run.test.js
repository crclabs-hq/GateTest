// =============================================================================
// THE FREE PUBLIC-REPO COMMENT ON A REAL deterministic-tier RUN
// =============================================================================
// The tier that every pull request runs at skips the AI modules, so a real
// result carries them in engineMeta.deferred as "excluded with --skip-module".
// The free comment was suppressed on every real run because that deferral was
// not recognised as the tier's own design, while the synthetic-result tests
// stayed green. This drives the real executor path exactly as the worker does
// (only the database and the repo-file loader are stubbed) and judges the
// comment from what it returns.
// Control pairs: a new finding posts, a clean PR is quiet; every gap that a
// silent or one-line comment could hide still steps aside.
// =============================================================================
const { describe, it, before } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const { loadTsTree } = require('./helpers/load-ts-tree');
const callback = require(path.join(ROOT, 'website', 'app', 'lib', 'github-callback.js'));
const { licensedModulesForRun } = require(path.join(ROOT, 'website', 'app', 'lib', 'licensed-entitlement.js'));
const { tierExcludedModules, AI_ENGINE_MODULES } = require(path.join(ROOT, 'website', 'app', 'lib', 'tier-exclusions.js'));

const BASE = 'b'.repeat(40);
const HEAD = 'c'.repeat(40);
// Deliberate scanner-fixture values, not credentials (the host's documented marker on each line).
const OLD_SECRET = 'const old = "AKIAJ3Q7XK2NPR5TWVBD";\n'; // gluecron:allow-secret
const NEW_SECRET = 'const fresh = "AKIAXQ4M8ZP2LRT6NYWC";\n'; // gluecron:allow-secret

function repoFiles(ref, mode) {
  const files = [
    { path: 'package.json', content: '{"name":"demo","version":"1.0.0","scripts":{"test":"node t.js"}}\n' },
    { path: 'README.md', content: '# demo\n' },
    { path: 'src/old.js', content: `${OLD_SECRET}module.exports = old;\n` },
    { path: 'src/app.js', content: 'module.exports = 1;\n' },
  ];
  if (ref === HEAD) {
    if (mode === 'new') files.push({ path: 'src/new.js', content: `${NEW_SECRET}module.exports = fresh;\n` });
    else files[3].content = 'module.exports = 2;\n';
  }
  return files;
}

function executorFor(mode) {
  const loader = async (_o, _r, ref) => {
    const all = repoFiles(ref, mode);
    return { paths: all.map((x) => x.path), fileContents: all, truncated: false, warning: null };
  };
  return loadTsTree('app/lib/scan-executor.ts', {
    './db': { getDb: () => { throw new Error('no db'); } },
    './gluecron-client': {
      loadRepoFiles: loader,
      loadGitlabRepoFiles: async () => { throw new Error('not used'); },
      resolveRepoAuth: async () => ({ token: '', source: 'none' }),
      isRepoNotFound: () => false,
    },
  });
}

async function realRun(mode) {
  const licensedModules = licensedModulesForRun({ tier: 'deterministic', continuous: false });
  return executorFor(mode).runScan('github.com/acme/demo', 'deterministic', {
    ref: HEAD, branchRef: 'refs/pull/1/head', baseRef: BASE,
    diffScope: { eligible: true, decidedBy: 'pull_request' }, licensedModules, trust: 'untrusted',
  });
}

const plan = (res) => callback.planPublicPrComment('acme/demo', HEAD, res, 'https://gatetest.io/scan/status', 'advisory', {});
const clone = (x) => JSON.parse(JSON.stringify(x));

function fakeGitHub() {
  const state = { comments: [], log: [] };
  state.fetchImpl = async (url, init = {}) => {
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
      const c = { id: 900 + state.comments.length, body: body.body, user: { type: 'Bot', login: 'gatetest-hq[bot]' } };
      state.comments.push(c); status = 201; data = c;
    } else if (/\/user$/.test(p)) status = 403;
    return { status, ok: status >= 200 && status < 300, json: async () => data, text: async () => JSON.stringify(data) };
  };
  return state;
}
const send = (gh, scanResult, repoVisibility) => callback.sendGithubCallback({
  repository: 'acme/demo', sha: HEAD, pullRequestNumber: 1, scanResult, token: 't', env: {}, fetchImpl: gh.fetchImpl, repoVisibility,
});

describe('free public comment, real deterministic-tier run', () => {
  let withNew;
  let clean;
  before(async () => {
    withNew = await realRun('new');
    clean = await realRun('clean');
  });

  it('the real result carries the AI modules as skip-module deferrals and the tier it ran at', () => {
    const dm = withNew.engineMeta.deferred.map((d) => d.module);
    for (const m of ['fakeFixDetector', 'aiReview', 'agentic']) assert.ok(dm.includes(m), `${m} deferred`);
    assert.strictEqual(withNew.engineMeta.tier, 'deterministic');
    assert.deepStrictEqual(tierExcludedModules('deterministic'), [...AI_ENGINE_MODULES]);
  });

  it('a new finding in the diff: action post, only the new finding, free footer, AI review named as not checked', () => {
    const p = plan(withNew);
    assert.ok(p, 'the free path speaks for a real run');
    assert.strictEqual(p.action, 'post');
    assert.strictEqual(p.findings.length, 1);
    assert.match(p.body, /1 new finding in this change/);
    assert.match(p.body, /src\/new\.js/);
    assert.doesNotMatch(p.body, /src\/old\.js/, 'the pre-existing secret is not listed');
    assert.match(p.body, /GateTest is free on public repositories/);
    assert.match(p.body, /Not checked:\*\*.*`aiReview`/);
  });

  it('a clean PR is quiet', () => {
    const p = plan(clean);
    assert.ok(p);
    assert.strictEqual(p.action, 'quiet');
  });

  it('sendGithubCallback: public posts the free comment and not the standard one', async () => {
    const gh = fakeGitHub();
    const r = await send(gh, withNew, 'public');
    assert.strictEqual(r.commentMode, 'public');
    assert.strictEqual(gh.comments.length, 1);
    assert.match(gh.comments[0].body, /1 new finding in this change/);
    assert.doesNotMatch(gh.comments[0].body, /advisory\)/);
  });

  it('sendGithubCallback: a clean public PR creates no comment', async () => {
    const gh = fakeGitHub();
    await send(gh, clean, 'public');
    assert.strictEqual(gh.comments.length, 0);
  });

  for (const vis of ['private', undefined, 'not checked']) {
    it(`control: visibility ${String(vis)} does not use the free path`, async () => {
      const gh = fakeGitHub();
      const r = await send(gh, clean, vis);
      assert.notStrictEqual(r.commentMode, 'public');
      assert.strictEqual(gh.comments.length, 1, 'the standard comment');
    });
  }

  describe('controls: every gap still steps aside (the free path returns null, so the standard comment speaks)', () => {
    const cases = [
      ['a crashed module', (r) => { r.modules.push({ name: 'syntax', status: 'skipped', checks: 0, issues: 0, crashed: 'boom' }); }],
      ['a budget cut', (r) => { r.engineMeta.gateStatus = 'PARTIAL'; r.engineMeta.budget = { exhausted: true }; }],
      ['an engine fallback', (r) => { r.engine = 'runTier'; }],
      ['an unread changed file', (r) => { r.changedAllRead = false; r.changedUnread = { count: 1, paths: ['src/new.js'] }; }],
      ['files the git host refused to serve', (r) => { r.readCoverage = { unread: 1, intended: 5, statuses: { 429: 1 } }; }],
      ['a deferral for a module outside the tier exclusion list', (r) => { r.engineMeta.deferred.push({ module: 'security', reason: 'excluded with --skip-module', runsIn: 'a run without --skip-module' }); }],
      ['a tier-excluded module deferred for another reason', (r) => { r.engineMeta.deferred.find((d) => d.module === 'aiReview').reason = 'ran out of time'; }],
      ['a tier-excluded module deferred with a kind', (r) => { r.engineMeta.deferred.find((d) => d.module === 'aiReview').kind = 'other'; }],
      ['a result that does not say its tier', (r) => { delete r.engineMeta.tier; }],
      ['a result from a different tier', (r) => { r.engineMeta.tier = 'full'; }],
    ];
    for (const [label, mutate] of cases) {
      it(label, () => {
        for (const base of [withNew, clean]) {
          const r = clone(base);
          mutate(r);
          assert.strictEqual(plan(r), null);
        }
      });
    }
    it('control: the unmutated clones still speak', () => {
      assert.strictEqual(plan(clone(withNew)).action, 'post');
      assert.strictEqual(plan(clone(clean)).action, 'quiet');
    });
  });
});

'use strict';

// =============================================================================
// The Action's helper steps post to the git host the job runs on — GitHub OR
// Gluecron — never to a typed-in GitHub URL.
// =============================================================================
// Until 2026-10-16 every helper (PR summary comment, inline suggestions,
// tracking issues, the CI fixer) carried `https://api.github.com` as a
// constant. Gluecron runs the same composite action and gives the job a
// Gluecron token with GITHUB_API_URL=<gluecron>/api/v3 (Gluecron
// src/lib/workflow-token.ts), so on Gluecron every call went to GitHub with a
// token GitHub never issued and nothing was posted. Each step below is run
// through its real entry point with a recording fetch / transport, once per
// host, and once with no host at all (must send nothing and say why).
// =============================================================================

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { gitHostApiBase, gitHostServerUrl, repoWebUrl, API_HOST_UNKNOWN } = require('../src/core/git-host-api');

const GITHUB = { GITHUB_SERVER_URL: 'https://github.com', GITHUB_API_URL: 'https://api.github.com' };
const GLUECRON = { GITHUB_SERVER_URL: 'https://gluecron.com', GITHUB_API_URL: 'https://gluecron.com/api/v3' };
// `prCommentCreate`: where lib/pr-comment.js creates the PR summary comment on
// that host. Gluecron numbers PRs and issues separately, so its port creates
// on /api/v2's PR route and lists / edits on the GitHub-compatible /api/v3.
const HOSTS = [
  { name: 'GitHub', env: GITHUB, api: 'https://api.github.com', hostname: 'api.github.com', prefix: '',
    prCommentCreate: 'https://api.github.com/repos/o/r/issues/7/comments' },
  { name: 'Gluecron', env: GLUECRON, api: 'https://gluecron.com/api/v3', hostname: 'gluecron.com', prefix: '/api/v3',
    prCommentCreate: 'https://gluecron.com/api/v2/repos/o/r/pulls/7/comments' },
];

describe('gitHostApiBase — which REST API the job talks to', () => {
  it('follows GITHUB_API_URL on GitHub and on Gluecron', () => {
    assert.equal(gitHostApiBase(GITHUB), 'https://api.github.com');
    assert.equal(gitHostApiBase(GLUECRON), 'https://gluecron.com/api/v3');
  });
  it('drops a trailing slash so `${base}/repos/…` is never doubled', () => {
    assert.equal(gitHostApiBase({ GITHUB_API_URL: 'https://gluecron.com/api/v3/' }), 'https://gluecron.com/api/v3');
  });
  it('derives the API from GITHUB_SERVER_URL when GITHUB_API_URL is absent', () => {
    assert.equal(gitHostApiBase({ GITHUB_SERVER_URL: 'https://gluecron.com' }), 'https://gluecron.com/api/v3');
    assert.equal(gitHostApiBase({ GITHUB_SERVER_URL: 'https://ghe.example.com/' }), 'https://ghe.example.com/api/v3');
    assert.equal(gitHostApiBase({ GITHUB_SERVER_URL: 'https://github.com' }), 'https://api.github.com');
  });
  it('GITHUB_API_URL wins over a server URL that would derive something else', () => {
    assert.equal(gitHostApiBase({ GITHUB_SERVER_URL: 'https://github.com', GITHUB_API_URL: 'https://gluecron.com/api/v3' }), 'https://gluecron.com/api/v3');
  });
  it('is null — never a guessed host — when the job names no host, or names it badly', () => {
    assert.equal(gitHostApiBase({}), null);
    assert.equal(gitHostApiBase({ GITHUB_API_URL: 'not a url' }), null);
    assert.equal(gitHostApiBase({ GITHUB_API_URL: 'ftp://gluecron.com/api/v3' }), null);
    assert.equal(gitHostApiBase({ GITHUB_SERVER_URL: '' }), null);
  });
  it('a github.com path prefix is not mistaken for the github.com root', () => {
    assert.equal(gitHostApiBase({ GITHUB_SERVER_URL: 'https://github.com/enterprises/x' }), 'https://github.com/enterprises/x/api/v3');
  });
  it('server and repo links come from the same host', () => {
    assert.equal(gitHostServerUrl(GLUECRON), 'https://gluecron.com');
    assert.equal(repoWebUrl(GLUECRON, 'o/r'), 'https://gluecron.com/o/r');
    assert.equal(repoWebUrl({}, 'o/r'), null);
    assert.equal(repoWebUrl(GLUECRON, 'not a slug'), null);
  });
});

/** A fetch that records every call and answers from `reply(url, init)`. */
function recordingFetch(reply = () => ({ status: 201, body: {} })) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method || 'GET', body: init.body });
    const r = reply(url, init) || { status: 200, body: [] };
    const text = JSON.stringify(r.body === undefined ? [] : r.body);
    return { status: r.status, text: async () => text, json: async () => JSON.parse(text) };
  };
  return { calls, fetchImpl };
}

function prWorkspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-host-'));
  fs.mkdirSync(path.join(dir, '.gatetest', 'reports'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.gatetest', 'reports', 'gatetest-report-latest.json'), JSON.stringify({
    summary: { modules: { total: 4, passed: 3 }, checks: { errors: 1, warnings: 0 } },
    results: [{ module: 'secrets', checks: [
      { name: 'hardcoded-key', passed: false, severity: 'error', file: 'src/k.js', line: 2, message: 'live key in source' },
    ] }],
  }));
  fs.writeFileSync(path.join(dir, '.gatetest', 'fix-patches.json'), JSON.stringify([
    { file: 'src/k.js', originalContent: 'a\nconst k = "sk_live_x";\nb\n', newContent: 'a\nconst k = process.env.K;\nb\n', reason: 'move the key to env' },
  ]));
  const event = path.join(dir, 'event.json');
  fs.writeFileSync(event, JSON.stringify({ pull_request: { number: 7, head: { sha: 'f'.repeat(40) } } }));
  return { dir, event };
}

function jobEnv(host, ws) {
  return {
    ...host.env,
    GITHUB_ACTIONS: 'true',
    GITHUB_TOKEN: 'job-token',
    GITHUB_REPOSITORY: 'o/r',
    GITHUB_RUN_ID: '123',
    GITHUB_EVENT_NAME: 'pull_request',
    GITHUB_EVENT_PATH: ws.event,
    GITHUB_WORKSPACE: ws.dir,
  };
}

describe('each Action step posts to the job\'s own host', () => {
  let ws;
  beforeEach(() => { ws = prWorkspace(); });
  afterEach(() => { fs.rmSync(ws.dir, { recursive: true, force: true }); });

  for (const host of HOSTS) {
    it(`comment-summary → ${host.name}`, async () => {
      const { main } = require('../scripts/post-scan-summary-comment');
      const { calls, fetchImpl } = recordingFetch((url, init) => (init.method === 'GET' ? { status: 200, body: [] } : { status: 201, body: { id: 1 } }));
      const r = await main([], { env: jobEnv(host, ws), fetchImpl });
      assert.equal(r.posted, true, r.reason);
      // One lookup page (the fake PR has no comments), then the create on the
      // host's own route: the paging and the port are lib/pr-comment.js's.
      assert.deepEqual(calls.map((c) => `${c.method} ${c.url}`), [
        `GET ${host.api}/repos/o/r/issues/7/comments?per_page=100&page=1`,
        `POST ${host.prCommentCreate}`,
      ]);
      // The run link points at the same host as the PR.
      assert.match(JSON.parse(calls[1].body).body, new RegExp(`\\(${host.env.GITHUB_SERVER_URL.replace(/[.]/g, '\\.')}/o/r/actions/runs/123\\)`));
    });

    it(`suggestions → ${host.name}`, async () => {
      const { main } = require('../scripts/post-suggestions-from-snapshot');
      const { calls, fetchImpl } = recordingFetch(() => ({ status: 201, body: {} }));
      const r = await main([], { env: jobEnv(host, ws), fetchImpl });
      assert.equal(r.posted, 1, r.reason);
      assert.deepEqual(calls.map((c) => `${c.method} ${c.url}`), [`POST ${host.api}/repos/o/r/pulls/7/comments`]);
      assert.equal(JSON.parse(calls[0].body).commit_id, 'f'.repeat(40));
    });

    it(`track-non-fixable → ${host.name}`, async () => {
      const { main } = require('../scripts/track-non-fixable');
      // The fixture's patch covers the finding's file, which the tracker
      // (rightly) skips — an empty snapshot leaves one finding to file.
      fs.writeFileSync(path.join(ws.dir, '.gatetest', 'fix-patches.json'), '[]');
      const { calls, fetchImpl } = recordingFetch((url, init) => (init.method === 'POST' ? { status: 201, body: { number: 3 } } : { status: 200, body: [] }));
      const r = await main([], { env: jobEnv(host, ws), fetchImpl });
      assert.equal(r.opened, 1, JSON.stringify(r));
      assert.ok(calls.length >= 2);
      for (const c of calls) assert.ok(c.url.startsWith(`${host.api}/repos/o/r/issues`), c.url);
    });

    it(`ci-fix → ${host.name}`, async () => {
      const fixer = require('../scripts/ai-ci-fixer');
      const seen = [];
      const transport = {
        request(opts, cb) {
          seen.push({ hostname: opts.hostname, path: opts.path, auth: opts.headers.Authorization });
          setImmediate(() => cb({
            statusCode: 429, headers: { 'content-type': 'application/json' },
            on(ev, fn) { if (ev === 'data') fn(Buffer.from('{"message":"rate limited"}')); if (ev === 'end') fn(); },
          }));
          return { on() {}, write() {}, end() {}, destroy() {} };
        },
      };
      const env = { ...jobEnv(host, ws), ANTHROPIC_API_KEY: 'k', WORKFLOW_RUN_ID: '55' };
      const r = await fixer.runFixer({ env, transport, repoRoot: ws.dir });
      assert.equal(r.status, 'rate-limited');
      assert.deepEqual(seen, [{ hostname: host.hostname, path: `${host.prefix}/repos/o/r/actions/runs/55`, auth: 'Bearer job-token' }]);
    });
  }

  it('with no GITHUB_API_URL / GITHUB_SERVER_URL every step sends nothing and says "not checked"', async () => {
    const bare = { ...jobEnv(HOSTS[0], ws) };
    delete bare.GITHUB_API_URL;
    delete bare.GITHUB_SERVER_URL;
    for (const script of ['post-scan-summary-comment', 'post-suggestions-from-snapshot', 'track-non-fixable']) {
      const { calls, fetchImpl } = recordingFetch();
      const r = await require(`../scripts/${script}`).main([], { env: bare, fetchImpl });
      assert.equal(r.reason, API_HOST_UNKNOWN, script);
      assert.equal(calls.length, 0, `${script} must not call any host`);
    }
    const fixer = require('../scripts/ai-ci-fixer');
    let dialled = 0;
    const r = await fixer.runFixer({ env: { ...bare, ANTHROPIC_API_KEY: 'k', WORKFLOW_RUN_ID: '1' }, transport: { request() { dialled++; throw new Error('must not dial'); } } });
    assert.equal(r.status, 'disabled');
    assert.match(r.reason, /not checked/);
    assert.equal(dialled, 0);
  });
});

describe('no Action helper carries its own host', () => {
  it('none of the shipped helper scripts names api.github.com', () => {
    const pkg = require('../package.json');
    const files = [...pkg.files.filter((f) => /^scripts\/.+\.js$/.test(f)), 'lib/ai-ci-fixer-core.js'];
    const offenders = files.filter((f) => /api\.github\.com/.test(fs.readFileSync(path.join(__dirname, '..', f), 'utf8')));
    assert.deepEqual(offenders, [], 'read the host from src/core/git-host-api.js instead');
  });
});

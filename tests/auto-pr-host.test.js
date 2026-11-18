'use strict';
/**
 * `gatetest --auto-pr` host parity (src/core/auto-pr-host.js).
 *
 * Before: the fix branch was pushed and the PR was always opened with `gh`,
 * so on a Gluecron remote the PR step failed. Control pairs (Doctrine #3):
 *   - a github.com remote still routes to gh (spawn mocked), never to Gluecron
 *   - a gluecron.com remote POSTs the Gluecron create-PR request — asserted
 *     against a real local HTTP server, not a stub of our own code
 *   - gluecron.com.evil.com / evilgluecron.com are NOT Gluecron (Doctrine #5)
 *   - no token / any other host -> "not opened" with a reason, zero network
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { spawnSync } = require('child_process');
const { parseGitRemote, classifyRemote, describeRemote, openPullRequest } = require('../src/core/auto-pr-host');

const PR = { base: 'main', head: 'gatetest/auto-fix-1', title: 'GateTest auto-fix', body: 'body text' };

function ghSpy(url = 'https://github.com/o/r/pull/7') {
  const calls = [];
  const runGh = (...a) => { calls.push(a); return `Creating pull request...\n${url}\n`; };
  return { calls, runGh };
}

describe('parseGitRemote / classifyRemote', () => {
  it('parses https, ssh:// and scp-like remotes', () => {
    assert.deepEqual(parseGitRemote('https://gluecron.com/ccantynz/gatetest.git'), { host: 'gluecron.com', owner: 'ccantynz', repo: 'gatetest' });
    assert.deepEqual(parseGitRemote('git@github.com:crclabs-hq/GateTest.git'), { host: 'github.com', owner: 'crclabs-hq', repo: 'GateTest' });
    assert.deepEqual(parseGitRemote('ssh://git@gluecron.com:2222/o/r'), { host: 'gluecron.com', owner: 'o', repo: 'r' });
    assert.equal(parseGitRemote('https://user:tok@GitHub.com/o/r/'.toLowerCase()).host, 'github.com');
    assert.equal(parseGitRemote(''), null);
    assert.equal(parseGitRemote('/local/path/repo'), null);
  });

  it('classifies by whole hostname, not substring', () => {
    const k = (u, env = {}) => classifyRemote(parseGitRemote(u), env);
    assert.equal(k('https://gluecron.com/o/r'), 'gluecron');
    assert.equal(k('https://merjax.com/o/r'), 'gluecron');
    // deliberate tightening: a subdomain of the git host is not the host the token is held for
    assert.equal(k('https://git.gluecron.com/o/r'), 'other');
    assert.equal(k('https://foo.merjax.com/o/r'), 'other');
    assert.equal(k('https://merjax.com.evil.io/o/r'), 'other');
    assert.equal(k('https://github.com/o/r'), 'github');
    assert.equal(k('git@github.com:o/r.git'), 'github');
    // negative controls: lookalikes are neither
    assert.equal(k('https://gluecron.com.evil.com/x/y'), 'other');
    assert.equal(k('https://evilgluecron.com/x/y'), 'other');
    assert.equal(k('https://github.com.evil.com/x/y'), 'other');
    assert.equal(k('https://gitlab.com/o/r'), 'other');
    assert.equal(classifyRemote(null, {}), 'other');
  });

  it('honours a self-hosted Gluecron (GLUECRON_BASE_URL) and GitHub Enterprise (GITHUB_SERVER_URL)', () => {
    assert.equal(classifyRemote(parseGitRemote('https://git.acme.test/o/r'), { GLUECRON_BASE_URL: 'https://git.acme.test' }), 'gluecron');
    assert.equal(classifyRemote(parseGitRemote('https://ghe.acme.test/o/r'), { GITHUB_SERVER_URL: 'https://ghe.acme.test' }), 'github');
    assert.equal(classifyRemote(parseGitRemote('https://git.acme.test/o/r'), {}), 'other');
  });
});

describe('openPullRequest — GitHub path unchanged', () => {
  it('a github.com remote runs gh and returns its URL; Gluecron is never touched', async () => {
    const { calls, runGh } = ghSpy();
    let bridgeBuilt = false;
    const r = await openPullRequest({
      remoteUrl: 'git@github.com:o/r.git', ...PR, runGh, env: {},
      BridgeClass: class { constructor() { bridgeBuilt = true; } },
    });
    assert.deepEqual(r, { opened: true, host: 'github', prUrl: 'https://github.com/o/r/pull/7' });
    assert.deepEqual(calls, [[PR.base, PR.head, PR.title, PR.body]]);
    assert.equal(bridgeBuilt, false);
  });
});

describe('openPullRequest — Gluecron path', () => {
  let server; let requests; let baseUrl; let respond;
  beforeEach(async () => {
    requests = [];
    respond = (res) => { res.writeHead(201, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ number: 42 })); };
    server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        requests.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString() || '{}') });
        respond(res);
      });
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });
  afterEach(async () => { await new Promise((resolve) => server.close(resolve)); });

  it('a remote on the configured git host (the test server stands in for it) POSTs owner/repo/head/base/title with the token and never runs gh', async () => {
    const { calls, runGh } = ghSpy();
    const r = await openPullRequest({
      remoteUrl: 'https://127.0.0.1/ccantynz/gatetest.git', ...PR, runGh,
      env: { GLUECRON_API_TOKEN: 'glc_test', GLUECRON_BASE_URL: baseUrl },
    });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].method, 'POST');
    assert.equal(requests[0].url, '/api/v2/repos/ccantynz/gatetest/pulls');
    assert.equal(requests[0].auth, 'Bearer glc_test');
    assert.equal(requests[0].body.headBranch, PR.head);
    assert.equal(requests[0].body.baseBranch, PR.base);
    assert.equal(requests[0].body.title, PR.title);
    assert.equal(requests[0].body.body, PR.body);
    assert.deepEqual(r, { opened: true, host: 'gluecron', prUrl: `${baseUrl}/ccantynz/gatetest/pulls/42` });
    assert.equal(calls.length, 0);
  });

  it('no token: not opened, reason names the env var, no network call', async () => {
    const { calls, runGh } = ghSpy();
    const r = await openPullRequest({
      remoteUrl: 'https://127.0.0.1/o/r', ...PR, runGh, env: { GLUECRON_BASE_URL: baseUrl },
    });
    assert.equal(r.opened, false);
    assert.equal(r.host, 'gluecron');
    assert.match(r.reason, /MERJAX_API_TOKEN \(or GLUECRON_API_TOKEN\) is not set/);
    assert.equal(requests.length, 0);
    assert.equal(calls.length, 0);
  });

  it('gluecron.com.evil.com is not Gluecron: no request, no token leak, not opened', async () => {
    const { calls, runGh } = ghSpy();
    const r = await openPullRequest({
      remoteUrl: 'https://gluecron.com.evil.com/x/y', ...PR, runGh,
      env: { GLUECRON_API_TOKEN: 'glc_secret', GLUECRON_BASE_URL: baseUrl },
    });
    assert.equal(r.opened, false);
    assert.equal(r.host, 'other');
    assert.match(r.reason, /gluecron\.com\.evil\.com/);
    assert.equal(requests.length, 0);
    assert.equal(calls.length, 0);
  });

  it('a Gluecron refusal is "not opened" with the status, never a success', async () => {
    respond = (res) => { res.writeHead(403, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'forbidden' })); };
    const r = await openPullRequest({
      remoteUrl: 'https://127.0.0.1/o/r', ...PR, runGh: ghSpy().runGh,
      env: { GLUECRON_API_TOKEN: 'glc_test', GLUECRON_BASE_URL: baseUrl },
    });
    assert.equal(r.opened, false);
    assert.match(r.reason, /Gluecron refused the pull request/);
  });
});

describe('openPullRequest — the token goes only to the exact git host (subdomains tightened)', () => {
  let server; let requests; let baseUrl;
  beforeEach(async () => {
    requests = [];
    server = http.createServer((req, res) => {
      requests.push({ url: req.url, auth: req.headers.authorization || '', host: req.headers.host });
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ number: 7 }));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${server.address().port}`;
  });
  afterEach(async () => { await new Promise((resolve) => server.close(resolve)); });

  for (const remoteUrl of ['https://git.gluecron.com/o/r', 'https://foo.merjax.com/o/r', 'https://merjax.com.evil.io/o/r']) {
    it(`${remoteUrl}: not attempted, with the reason, and no request carries the token`, async () => {
      const { calls, runGh } = ghSpy();
      const r = await openPullRequest({ remoteUrl, ...PR, runGh, env: { MERJAX_API_TOKEN: 'glc_secret', MERJAX_BASE_URL: baseUrl } });
      assert.equal(r.opened, false);
      assert.equal(r.host, 'other');
      assert.match(r.reason, /open the PR from branch/);
      if (!remoteUrl.includes('evil')) assert.match(r.reason, /subdomain of the git host.*token is not sent/);
      assert.equal(requests.length, 0, 'nothing was sent anywhere');
      assert.ok(requests.every((q) => !q.auth));
      assert.equal(calls.length, 0);
    });
  }

  it('control: merjax.com and gluecron.com remotes (host set as the configured exact host) open the PR with the token', async () => {
    // The base URL is a local test server, so the exact-host rule is exercised with that host configured.
    const host = '127.0.0.1';
    const r = await openPullRequest({
      remoteUrl: `https://${host}/o/r`, ...PR, runGh: ghSpy().runGh,
      env: { MERJAX_API_TOKEN: 'glc_test', MERJAX_BASE_URL: baseUrl },
    });
    assert.equal(r.opened, true);
    assert.equal(requests[0].auth, 'Bearer glc_test');
    for (const remoteUrl of ['https://merjax.com/o/r', 'https://gluecron.com/o/r']) {
      assert.equal(classifyRemote(parseGitRemote(remoteUrl), {}), 'gluecron', remoteUrl);
    }
  });

  it('a self-hosted instance works by setting the base URL to that exact hostname', () => {
    const env = { MERJAX_BASE_URL: 'https://git.acme.test' };
    assert.equal(classifyRemote(parseGitRemote('https://git.acme.test/o/r'), env), 'gluecron');
    assert.equal(classifyRemote(parseGitRemote('https://x.git.acme.test/o/r'), env), 'other');
    // with a third host configured, the default names are not the git host any more
    assert.equal(classifyRemote(parseGitRemote('https://merjax.com/o/r'), env), 'other');
  });
});

describe('openPullRequest — any other host', () => {
  it('says not opened, names host and branch, calls nothing', async () => {
    const { calls, runGh } = ghSpy();
    const r = await openPullRequest({ remoteUrl: 'https://gitlab.com/o/r.git', ...PR, runGh, env: {} });
    assert.equal(r.opened, false);
    assert.match(r.reason, /gitlab\.com/);
    assert.match(r.reason, /gatetest\/auto-fix-1/);
    assert.equal(calls.length, 0);
  });
});

describe('bin wiring', () => {
  const bin = path.join(__dirname, '..', 'bin', 'gatetest.js');
  const src = fs.readFileSync(bin, 'utf8');

  it('--help says "git host" and names both hosts\' credentials', () => {
    const out = spawnSync(process.execPath, [bin, '--help'], { encoding: 'utf8', env: { ...process.env, GATETEST_NO_TELEMETRY: '1' } }).stdout;
    const block = out.slice(out.indexOf('--auto-pr '), out.indexOf('--auto-pr-base'));
    assert.match(block, /git host/);
    assert.match(block, /GLUECRON_API_TOKEN/);
    assert.doesNotMatch(block, /Requires gh CLI/);
  });

  it('runAutoPr opens the PR only through openPullRequest (gh lives behind runGh)', () => {
    assert.match(src, /require\('\.\.\/src\/core\/auto-pr-host'\)/);
    // One `gh pr create` site, and it is an argv (PR #6639: no value is ever
    // interpolated into a shell string — the body quotes finding text).
    assert.equal((src.match(/\['pr', 'create'/g) || []).length, 1);
    assert.match(src, /runGh: \(base, head, title, body\) => sh\('gh', \['pr', 'create', '--base', base, '--head', head, '--title', title, '--body', body\]\)/);
    assert.doesNotMatch(src, /gh pr create/, 'gh is never built as a shell string');
    assert.match(src, /PR not opened: \$\{pr\.reason\}/);
  });
});

describe('describeRemote — what may be printed', () => {
  it('never echoes credentials embedded in a remote URL', () => {
    const out = describeRemote('https://user:ghp_SECRETtoken123@gluecron.com/o/r.git');
    assert.equal(out, 'gluecron.com/o/r');
    assert.doesNotMatch(out, /SECRET|user|ghp_/);
    assert.equal(describeRemote('https://x-access-token:tok@github.com/o/r'), 'github.com/o/r');
  });
  it('names scp and ssh remotes by host/owner/repo, and an unparseable remote without echoing it', () => {
    assert.equal(describeRemote('git@github.com:crclabs-hq/GateTest.git'), 'github.com/crclabs-hq/GateTest');
    assert.equal(describeRemote('ssh://git@gluecron.com:2222/o/r'), 'gluecron.com/o/r');
    assert.equal(describeRemote('https://tok@weird'), 'an unrecognised remote');
  });
  it('bin/gatetest.js prints describeRemote(remoteUrl), never the raw remote URL', () => {
    const src = require('fs').readFileSync(require('path').join(__dirname, '..', 'bin', 'gatetest.js'), 'utf8');
    assert.match(src, /pushed to origin \(\$\{describeRemote\(remoteUrl\)\}\)/);
    assert.doesNotMatch(src, /pushed to origin \(\$\{remoteUrl\}\)/);
  });
});

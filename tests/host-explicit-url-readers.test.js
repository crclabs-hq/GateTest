'use strict';
/**
 * The two loose repository-URL readers now use repo-url.js (the one definition:
 * the PARSED hostname, never a substring). Each row records what the OLD reader
 * did (the old code is reproduced below, verbatim in logic) and what the new one
 * does, so a reviewer can see which inputs changed and which legitimate ones did not.
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { parseHostedRepoUrl } = require('../website/app/lib/repo-url');
const { loadRoute } = require('./helpers/route-harness');

const ROOT = path.resolve(__dirname, '..');

// ── repo-url.js: the one reader ────────────────────────────────────────────
describe('repo-url.js: exact host, owner and repo from the first two segments', () => {
  const rows = [
    ['https://github.com/o/r', 'github', 'o', 'r'],
    ['https://gluecron.com/o/r.git', 'gluecron', 'o', 'r'],
    ['github.com/o/r', 'github', 'o', 'r'],
    ['https://github.com/o/r/tree/main/src', 'github', 'o', 'r'],
    ['https://gluecron.com/o/r/issues/3?x=1#y', 'gluecron', 'o', 'r'],
  ];
  for (const [url, host, owner, repo] of rows) {
    it(`${url}`, () => assert.deepEqual(parseHostedRepoUrl(url), { host, owner, repo }));
  }
  for (const bad of ['https://evil.test/github.com/o/r', 'https://github.com.evil.test/o/r', 'https://gluecron.com@github.com/o/r', 'https://github.com:8443/o/r', 'git@github.com:o/r.git', 'ssh://git@github.com/o/r', 'https://github.com/o', 'https://github.com/', 'https://github.com/o/%2e%2e', '']) {
    it(`refuses ${JSON.stringify(bad)}`, () => assert.equal(parseHostedRepoUrl(bad), null));
  }
  it('control: a host name inside the path is the path of the real host, not the host', () => {
    assert.deepEqual(parseHostedRepoUrl('https://github.com/gluecron.com/y'), { host: 'github', owner: 'gluecron.com', repo: 'y' });
  });
});

// ── repo-ownership.js parseRepo: deliberately NOT replaced ─────────────────
// paid-session.js binds a paid session to a host-qualified key for ANY host, so a
// repository on another host reads as a mismatch (target_mismatch), not an invalid
// URL; and the only authorising consumer (customerOwnsRepo) accepts keys that start
// with "github.com/" alone. A foreign host therefore authorises nothing. Pinned here
// so a change to either side is visible.
describe('repo-ownership parseRepo stays the identity key for the paid-session binding', () => {
  it('any host yields a host-qualified key; only a github.com key can be owned', async () => {
    const { parseRepo, customerOwnsRepo } = require('../website/app/lib/repo-ownership');
    assert.equal(parseRepo('https://evil.test/github.com/alice/widgets').key, 'evil.test/github.com/alice');
    assert.equal(parseRepo('https://github.com/Alice/Widgets/').key, 'github.com/alice/widgets');
    let asked = false;
    const sql = async () => [];
    const out = await customerOwnsRepo({ sql, email: 'a@b.co', repoUrl: 'https://evil.test/github.com/alice/widgets', userToken: 't', githubApi: async () => { asked = true; return { status: 200, data: {} }; } });
    assert.equal(out.state, 'not_checked');
    assert.equal(asked, false, 'GitHub is not asked about a repository on another host');
  });
});

// ── checkout ──────────────────────────────────────────────────────────────
describe('checkout repoUrl check: before and after', () => {
  const oldAccepts = (t) => Boolean(t) && (t.includes('github.com') || t.includes('gluecron.com'));
  // [input, old accepts, new accepts]
  const rows = [
    ['https://github.com/o/r', true, true],
    ['https://gluecron.com/o/r', true, true],
    ['github.com/o/r', true, true],
    ['gluecron.com/o/r', true, true],
    ['http://github.com/o/r', true, true],
    ['https://www.github.com/o/r', true, true],
    ['https://github.com/o/r.git', true, true],
    ['https://github.com/o/r/', true, true],
    ['https://github.com/o/r/tree/main', true, true], // the paid scan's reader reads o/r from a deep link
    ['https://github.com/o', true, false],
    ['https://evil.test/github.com/o/r', true, false],
    ['https://github.com.evil.test/o/r', true, false],
    ['please scan my github.com thing', true, false],
    ['git@github.com:o/r.git', true, false],
    ['https://gitlab.com/o/r', false, false],
    ['', false, false],
  ];
  for (const [input, was, now] of rows) {
    it(`${JSON.stringify(input)}  old=${was}  new=${now}`, () => {
      assert.equal(oldAccepts(input), was);
      assert.equal(Boolean(parseHostedRepoUrl(input)), now);
    });
  }

  describe('the route', () => {
    let savedKey;
    before(() => { savedKey = process.env.STRIPE_SECRET_KEY; process.env.STRIPE_SECRET_KEY = 'sk_test_' + 'x'.repeat(24); });
    after(() => { if (savedKey === undefined) delete process.env.STRIPE_SECRET_KEY; else process.env.STRIPE_SECRET_KEY = savedKey; });
    const post = (body) => {
      const { POST } = loadRoute('website/app/api/checkout/route.ts', {
        '@/app/lib/adoption-track': { trackFunnel: async () => {} },
        '@/app/lib/sales-pause': { salesPaused: () => false, salesPausedBody: () => ({}) },
        '@/app/lib/db-rate-limit': { dbLimiter: () => ({ guard: async () => ({ allowed: true }) }) },
      });
      return POST({ json: async () => body, headers: new Map() }).then(async (r) => ({ status: r.status, body: await r.json() }));
    };
    for (const bad of ['https://evil.test/github.com/o/r', 'please scan my github.com thing', 'https://github.com/o']) {
      it(`refuses ${JSON.stringify(bad)} with the existing validation error, before any Stripe call`, async () => {
        const res = await post({ tier: 'quick', repoUrl: bad });
        assert.equal(res.status, 400);
        assert.equal(res.body.error, 'A valid GitHub or Gluecron repository URL is required');
      });
    }
    it('pin: the check is the strict parser, not a substring', () => {
      const src = fs.readFileSync(path.join(ROOT, 'website/app/api/checkout/route.ts'), 'utf8');
      assert.match(src, /!input\.repoUrl \|\| !parseHostedRepoUrl\(input\.repoUrl\)/);
      assert.doesNotMatch(src, /repoUrl\.includes\("github\.com"\)/);
    });
  });
});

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
const { parseHostedRepoUrl, parseHostedRepoLink } = require('../website/app/lib/repo-url');
const { parseRepo, customerOwnsRepo } = require('../website/app/lib/repo-ownership');
const { loadRoute } = require('./helpers/route-harness');

const ROOT = path.resolve(__dirname, '..');

// ── repo-url.js: strict vs link ────────────────────────────────────────────
describe('repo-url.js: the link form keeps a pasted deep link, with the same host rules', () => {
  const rows = [
    ['https://github.com/o/r', 'github', 'o', 'r', true],
    ['https://gluecron.com/o/r.git', 'gluecron', 'o', 'r', true],
    ['github.com/o/r', 'github', 'o', 'r', true],
    ['https://github.com/o/r/tree/main/src', 'github', 'o', 'r', false],
    ['https://gluecron.com/o/r/issues/3?x=1#y', 'gluecron', 'o', 'r', false],
  ];
  for (const [url, host, owner, repo, strictOk] of rows) {
    it(`${url}`, () => {
      assert.deepEqual(parseHostedRepoLink(url), { host, owner, repo });
      assert.deepEqual(parseHostedRepoUrl(url), strictOk ? { host, owner, repo } : null);
    });
  }
  for (const bad of ['https://evil.test/github.com/o/r', 'https://github.com.evil.test/o/r', 'https://gluecron.com@github.com/o/r', 'https://github.com:8443/o/r', 'git@github.com:o/r.git', 'ssh://git@github.com/o/r', 'https://github.com/o', 'https://github.com/', 'https://github.com/o/%2e%2e', '']) {
    it(`both refuse ${JSON.stringify(bad)}`, () => {
      assert.equal(parseHostedRepoLink(bad), null);
      assert.equal(parseHostedRepoUrl(bad), null);
    });
  }
  it('control: a host name inside the path is the path of the real host, not the host', () => {
    assert.deepEqual(parseHostedRepoLink('https://github.com/gluecron.com/y'), { host: 'github', owner: 'gluecron.com', repo: 'y' });
  });
});

// ── repo-ownership.js parseRepo ────────────────────────────────────────────
function oldParseRepo(repoUrl) {
  if (typeof repoUrl !== 'string' || repoUrl.length > 300) return null;
  let u;
  try { u = new URL(repoUrl.trim()); } catch { return null; }
  if (u.protocol !== 'https:') return null;
  const parts = u.pathname.replace(/\.git$/i, '').split('/').filter(Boolean);
  if (parts.length < 2) return null;
  const owner = parts[0].toLowerCase();
  return { owner, key: `${u.hostname.toLowerCase()}/${owner}/${parts[1].toLowerCase()}` };
}

describe('repo-ownership parseRepo: before and after', () => {
  // [input, old key (or null), new key (or null)]
  const rows = [
    ['https://github.com/Alice/Widgets', 'github.com/alice/widgets', 'github.com/alice/widgets'],
    ['https://GitHub.com/Alice/Widgets/', 'github.com/alice/widgets', 'github.com/alice/widgets'],
    ['https://github.com/alice/widgets.git', 'github.com/alice/widgets', 'github.com/alice/widgets'],
    ['https://github.com/alice/widgets/tree/main', 'github.com/alice/widgets', 'github.com/alice/widgets'],
    ['https://gluecron.com/alice/widgets', 'gluecron.com/alice/widgets', 'gluecron.com/alice/widgets'],
    ['https://www.github.com/alice/widgets', 'www.github.com/alice/widgets', 'github.com/alice/widgets'], // old: a different key, never matched stored rows
    ['http://github.com/alice/widgets', null, null], // https only, as before
    ['github.com/alice/widgets', null, null], // scheme-less: refused before and after
    ['https://evil.test/alice/widgets', 'evil.test/alice/widgets', null], // old: any host parsed; now not a known git host
    ['https://github.com.evil.test/alice/widgets', 'github.com.evil.test/alice/widgets', null],
    ['https://evil.test/github.com/alice/widgets', 'evil.test/github.com/alice', null],
    ['https://gitlab.com/alice/widgets', 'gitlab.com/alice/widgets', null],
    ['https://github.com/alice', null, null],
  ];
  for (const [input, oldKey, newKey] of rows) {
    it(`${input}  old=${oldKey}  new=${newKey}`, () => {
      const o = oldParseRepo(input);
      assert.equal(o && o.key, oldKey, 'the recorded old behaviour');
      const n = parseRepo(input);
      assert.equal(n && n.key, newKey);
    });
  }
  it('keeps the repo name\'s own case for the host permission call (GET /repos/{owner}/{name})', () => {
    assert.equal(parseRepo('https://github.com/Alice/Widgets').name, 'Widgets');
  });
  it('a URL naming another host is not_owned, never asked of GitHub', async () => {
    let asked = false;
    const sql = async () => [];
    const out = await customerOwnsRepo({ sql, email: 'a@b.co', repoUrl: 'https://evil.test/github.com/alice/widgets', userToken: 't', githubApi: async () => { asked = true; return { status: 200, data: { permissions: { admin: true } } }; } });
    assert.equal(out.state, 'not_owned');
    assert.equal(asked, false);
  });
  it('control: the real GitHub URL is asked, with the parsed owner and name', async () => {
    const calls = [];
    const sql = async () => [];
    const out = await customerOwnsRepo({ sql, email: 'a@b.co', repoUrl: 'https://github.com/Alice/Widgets/', userToken: 't', githubApi: async (m, p) => { calls.push(p); return { status: 200, data: { permissions: { push: true } } }; } });
    assert.equal(out.state, 'owned');
    assert.deepEqual(calls, ['/repos/alice/Widgets']);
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
    ['https://github.com/o/r/tree/main', true, false], // the worker's strict reader refuses it after payment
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

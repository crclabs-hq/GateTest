'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  checkSla,
  fetchOpenFalsePositiveIssuesMerjax,
  fetchOpenFalsePositiveIssues,
  checkLiveFalsePositiveSla,
  validateRepoSlug,
  resolveBaseUrl,
  DEFAULT_REPO,
} = require('../src/core/fp-sla-guard');

const NOW = new Date('2026-12-08T00:00:00Z');
const OLD_DATE = '2026-11-20T00:00:00Z';
const FRESH_DATE = '2026-12-05T00:00:00Z';
const BOUNDARY_DATE = '2026-12-01T00:00:00Z'; // exactly 7.0 days

function jsonRes(status, body) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return { ok: status >= 200 && status < 300, status, text: async () => text, json: async () => JSON.parse(text) };
}

describe('[GT-S.0] fp-sla-guard — pure checkSla control pairs', () => {
  it('positive control: flags open false-positive issue older than 7 days (camelCase & snake_case)', () => {
    const res = checkSla([
      { number: 11, createdAt: OLD_DATE, labels: [{ name: 'false-positive' }] },
      { number: 12, created_at: OLD_DATE, labels: ['false-positive'] },
    ], NOW);
    assert.equal(res.ok, false);
    assert.deepEqual(res.breaches.map((b) => b.number), [11, 12]);
    assert.deepEqual(res.invalidDates, []);
  });

  it('quiet control: allows <= 7d issues and issues labelled retracted or not-a-false-positive', () => {
    const res = checkSla([
      { number: 21, createdAt: FRESH_DATE, labels: [{ name: 'false-positive' }] },
      { number: 22, createdAt: BOUNDARY_DATE, labels: [{ name: 'false-positive' }] },
      { number: 23, createdAt: OLD_DATE, labels: [{ name: 'false-positive' }, { name: 'retracted' }] },
      { number: 24, createdAt: OLD_DATE, labels: [{ name: 'false-positive' }, { name: 'not-a-false-positive' }] },
    ], NOW);
    assert.equal(res.ok, true);
    assert.deepEqual(res.breaches, []);
    assert.deepEqual(res.invalidDates, []);
  });

  it('honesty control: invalid or missing createdAt is never silently treated as clean', () => {
    const res = checkSla([
      { number: 31, createdAt: 'not-a-date', labels: [{ name: 'false-positive' }] },
      { number: 32, labels: [{ name: 'false-positive' }] },
    ], NOW);
    assert.equal(res.ok, false);
    assert.equal(res.breaches.length, 0);
    assert.equal(res.invalidDates.length, 2);
    assert.deepEqual(res.invalidDates.map((d) => d.number), [31, 32]);
    assert.throws(() => checkSla([], new Date('invalid')), TypeError);
  });
});

describe('[GT-S.0] fp-sla-guard — Merjax REST live SLA control pairs', () => {
  it('positive control: detects open >7d breach via Merjax REST API with safe fetch options', async () => {
    const seen = [];
    const fetchFn = async (url, init) => {
      seen.push({ url, init });
      return jsonRes(200, [{ number: 401, created_at: OLD_DATE, labels: [{ name: 'false-positive' }] }]);
    };
    const res = await checkLiveFalsePositiveSla(DEFAULT_REPO, {
      env: { MERJAX_TOKEN: 'mjx_test_token', MERJAX_BASE_URL: 'https://merjax.com' },
      fetchFn,
      now: NOW,
    });
    assert.equal(res.status, 'breach');
    assert.equal(res.checked, true);
    assert.equal(res.issuesChecked, 1);
    assert.equal(res.breaches.length, 1);
    assert.equal(res.breaches[0].number, 401);
    assert.equal(seen.length, 1);
    assert.match(seen[0].url, /^https:\/\/merjax\.com\/api\/v3\/repos\/ccantynz\/gatetest\/issues\?/);
    assert.equal(seen[0].init.headers.Authorization, 'Bearer mjx_test_token');
    assert.equal(seen[0].init.redirect, 'error');
    assert.ok(seen[0].init.signal, 'expected AbortSignal timeout');
  });

  it('quiet control: returns ok for fresh, retracted, not-a-false-positive issues and skips PRs', async () => {
    const fetchFn = async () => jsonRes(200, [
      { number: 501, created_at: FRESH_DATE, labels: [{ name: 'false-positive' }] },
      { number: 502, created_at: OLD_DATE, labels: [{ name: 'false-positive' }, { name: 'retracted' }] },
      { number: 503, created_at: OLD_DATE, labels: [{ name: 'false-positive' }, { name: 'not-a-false-positive' }] },
      { number: 504, created_at: OLD_DATE, labels: [{ name: 'false-positive' }], pull_request: { url: 'x' } },
    ]);
    const res = await checkLiveFalsePositiveSla(DEFAULT_REPO, { token: 'mjx_tok', fetchFn, now: NOW });
    assert.equal(res.status, 'ok');
    assert.equal(res.checked, true);
    assert.equal(res.reason, null);
    assert.deepEqual(res.breaches, []);
    assert.equal(res.issuesChecked, 3);
  });

  it('three-state honesty: missing/invalid token returns not_checked without calling fetch', async () => {
    let calls = 0;
    const fetchFn = async () => { calls++; return jsonRes(200, []); };
    for (const env of [{}, { MERJAX_TOKEN: '   ' }, { MERJAX_TOKEN: '${{ secrets.MERJAX_TOKEN }}' }, { MERJAX_TOKEN: 'a\nb' }]) {
      const res = await checkLiveFalsePositiveSla(DEFAULT_REPO, { env, fetchFn, now: NOW });
      assert.equal(res.status, 'not_checked');
      assert.equal(res.checked, false);
      assert.ok(res.reason && res.reason.length > 0);
    }
    assert.equal(calls, 0);
  });

  it('three-state honesty: HTTP 4xx/5xx, network error, invalid JSON, and bad payload all return not_checked', async () => {
    const cases = [
      async () => jsonRes(401, { message: 'bad token' }),
      async () => jsonRes(403, { message: 'forbidden' }),
      async () => jsonRes(404, { message: 'not found' }),
      async () => jsonRes(500, 'internal error'),
      async () => jsonRes(200, '{not-valid-json'),
      async () => jsonRes(200, { unexpected: true }),
      async () => { throw new Error('ETIMEDOUT'); },
    ];
    for (const fetchFn of cases) {
      const res = await checkLiveFalsePositiveSla(DEFAULT_REPO, { token: 'mjx_tok', fetchFn, now: NOW });
      assert.equal(res.status, 'not_checked');
      assert.equal(res.checked, false);
      assert.ok(res.reason && res.reason.length > 0);
      assert.deepEqual(res.breaches, []);
    }
  });

  it('three-state honesty: rejects invalid repo slugs and non-HTTPS base URLs', async () => {
    let calls = 0;
    const fetchFn = async () => { calls++; return jsonRes(200, []); };
    for (const badRepo of ['../etc/passwd', 'a/..', 'owner/repo?q=1', 'owner/repo#h', 'owner/repo\r\n', 'noslash', 'a/b/c', '']) {
      assert.equal(validateRepoSlug(badRepo).ok, false, badRepo);
      const res = await checkLiveFalsePositiveSla(badRepo, { token: 'mjx_tok', fetchFn, now: NOW });
      assert.equal(res.status, 'not_checked');
      assert.equal(res.checked, false);
      assert.ok(res.reason);
    }
    for (const badBase of ['http://merjax.com', 'http://127.0.0.1:8787', 'file:///tmp', 'https://u:p@merjax.com', 'https://merjax.com?x=1']) {
      const res = await checkLiveFalsePositiveSla(DEFAULT_REPO, { baseUrl: badBase, token: 'mjx_tok', fetchFn, now: NOW });
      assert.equal(res.status, 'not_checked');
      assert.equal(res.checked, false);
      assert.ok(res.reason);
    }
    assert.equal(calls, 0);

    // Explicit test mode allows localhost HTTP only
    const localOk = await checkLiveFalsePositiveSla(DEFAULT_REPO, {
      baseUrl: 'http://127.0.0.1:8787',
      allowInsecureLocalhost: true,
      token: 'mjx_tok',
      fetchFn: async () => jsonRes(200, []),
      now: NOW,
    });
    assert.equal(localOk.status, 'ok');
    assert.equal(resolveBaseUrl({ baseUrl: 'http://merjax.com', allowInsecureLocalhost: true }).ok, false);
  });

  it('three-state honesty: unparseable created_at in Merjax response returns not_checked (never ok)', async () => {
    const fetchFn = async () => jsonRes(200, [{ number: 601, created_at: 'garbage-date', labels: [{ name: 'false-positive' }] }]);
    const res = await checkLiveFalsePositiveSla(DEFAULT_REPO, { token: 'mjx_tok', fetchFn, now: NOW });
    assert.equal(res.status, 'not_checked');
    assert.equal(res.checked, false);
    assert.match(res.reason, /invalid or missing createdAt/);
  });

  it('pagination control: merges multi-page responses and catches a breach on page 2', async () => {
    const pagesSeen = [];
    const fetchFn = async (url) => {
      const page = Number(new URL(url).searchParams.get('page'));
      pagesSeen.push(page);
      if (page === 1) {
        return jsonRes(200, [
          { number: 701, created_at: FRESH_DATE, labels: [{ name: 'false-positive' }] },
          { number: 702, created_at: FRESH_DATE, labels: [{ name: 'false-positive' }] },
        ]);
      }
      return jsonRes(200, [
        { number: 703, created_at: OLD_DATE, labels: [{ name: 'false-positive' }] },
      ]);
    };
    const res = await checkLiveFalsePositiveSla(DEFAULT_REPO, { token: 'mjx_tok', fetchFn, perPage: 2, now: NOW });
    assert.deepEqual(pagesSeen, [1, 2]);
    assert.equal(res.status, 'breach');
    assert.equal(res.checked, true);
    assert.equal(res.issuesChecked, 3);
    assert.deepEqual(res.breaches.map((b) => b.number), [703]);
  });

  it('pagination honesty: hitting maxPages cap with no breaches returns not_checked instead of ok', async () => {
    const fetchFn = async () => jsonRes(200, [
      { number: 801, created_at: FRESH_DATE, labels: [{ name: 'false-positive' }] },
      { number: 802, created_at: FRESH_DATE, labels: [{ name: 'false-positive' }] },
    ]);
    const res = await checkLiveFalsePositiveSla(DEFAULT_REPO, { token: 'mjx_tok', fetchFn, perPage: 2, maxPages: 1, now: NOW });
    assert.equal(res.status, 'not_checked');
    assert.equal(res.checked, false);
    assert.match(res.reason, /pagination cap/);
  });

  it('normalizes /api and /api/v1..v3 base URLs, prefers MERJAX_* over legacy aliases, and removes retired gh CLI', async () => {
    assert.equal(fetchOpenFalsePositiveIssues, fetchOpenFalsePositiveIssuesMerjax);
    for (const raw of ['https://merjax.com', 'https://merjax.com/api', 'https://merjax.com/api/v1', 'https://merjax.com/api/v2', 'https://merjax.com/api/v3']) {
      assert.deepEqual(resolveBaseUrl({ baseUrl: raw }), { ok: true, apiRoot: 'https://merjax.com/api/v3' }, raw);
    }
    let capturedAuth = '';
    let capturedUrl = '';
    const fetchFn = async (url, init) => { capturedUrl = url; capturedAuth = init.headers.Authorization; return jsonRes(200, []); };
    const envNewWins = { MERJAX_BASE_URL: 'https://merjax.com/api/v2', MERJAX_API_TOKEN: 'new', GLUECRON_TOKEN: 'stale' }; // retired-ok: compatibility env name
    assert.equal((await fetchOpenFalsePositiveIssuesMerjax(DEFAULT_REPO, { env: envNewWins, fetchFn })).ok, true);
    assert.equal(capturedAuth, 'Bearer new');
    assert.match(capturedUrl, /^https:\/\/merjax\.com\/api\/v3\/repos\/ccantynz\/gatetest\/issues\?/);

    const envLegacy = { GLUECRON_TOKEN: 'legacy_tok' }; // retired-ok: compatibility env name
    assert.equal((await fetchOpenFalsePositiveIssuesMerjax(DEFAULT_REPO, { env: envLegacy, fetchFn })).ok, true);
    assert.equal(capturedAuth, 'Bearer legacy_tok');

    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'core', 'fp-sla-guard.js'), 'utf8');
    assert.equal(src.includes('child_process'), false, 'fp-sla-guard must not spawn subprocesses');
    assert.equal(src.includes('execFileSync'), false, 'fp-sla-guard must not shell out to retired gh CLI');
  });

  it('rejects array items as malformed and ignores closed or unlabelled rows from unfiltered server responses', async () => {
    const badRes = await checkLiveFalsePositiveSla(DEFAULT_REPO, {
      token: 'mjx_tok',
      fetchFn: async () => jsonRes(200, [[]]),
      now: NOW,
    });
    assert.equal(badRes.status, 'not_checked');
    assert.equal(badRes.checked, false);
    assert.match(badRes.reason, /malformed issue entry/);

    const filteredRes = await checkLiveFalsePositiveSla(DEFAULT_REPO, {
      token: 'mjx_tok',
      fetchFn: async () => jsonRes(200, [
        { number: 901, state: 'closed', created_at: OLD_DATE, labels: [{ name: 'false-positive' }] },
        { number: 902, state: 'CLOSED', created_at: OLD_DATE, labels: [{ name: 'false-positive' }] },
        { number: 903, state: 'open', created_at: OLD_DATE, labels: [{ name: 'bug' }] },
        { number: 904, state: 'open', created_at: FRESH_DATE, labels: [{ name: 'false-positive' }] },
      ]),
      now: NOW,
    });
    assert.equal(filteredRes.status, 'ok');
    assert.equal(filteredRes.checked, true);
    assert.equal(filteredRes.issuesChecked, 1);
  });
});

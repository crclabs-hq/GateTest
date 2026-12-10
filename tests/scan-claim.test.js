'use strict';

// "Save this scan" (onboarding audit 05-synthesis.md PR 6):
// website/app/lib/scan-claim.js. Before this, signing in from a free-scan
// result started an empty account and the result the visitor had just read
// was gone; nothing wrote a scans row for anything but a Stripe checkout.

const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const SECRET = 'scan-claim-test-secret-0123456789abcdef';
before(() => {
  process.env.SESSION_SECRET = SECRET;
  delete process.env.GATETEST_SHARE_SIGNING_KEY;
});

const claim = require('../website/app/lib/scan-claim');
const share = require('../website/app/lib/share-token');

const WEB = path.join(__dirname, '..', 'website');
const read = (rel) => fs.readFileSync(path.join(WEB, rel), 'utf8').replace(/\r\n?/g, '\n');

const SCANNED_AT = '2026-10-08T09:00:00.000Z';
const NOW = Date.parse('2026-10-08T10:00:00.000Z');
// The shape /api/playground/scan/stream signs (completePayload minus viewer).
const RESULT = {
  status: 'complete',
  repo_url: 'https://github.com/expressjs/express',
  tier: 'quick',
  modules: [
    { name: 'syntax', status: 'passed', checks: 40, issues: 0, duration: 120 },
    { name: 'lint', status: 'failed', checks: 40, issues: 3, duration: 300, details: ['a', 'b', 'c'] },
  ],
  totalModules: 122,
  totalIssues: 3,
  duration: 420,
  healthScore: 88,
  grade: 'B',
  blockingCount: 0,
  warningCount: 3,
  countLabel: '0 blocking · 3 warnings',
  gradeSummary: '0 blocking, 3 warnings in 40 of 40 files',
  scanId: 'scn_0123456789abcdef01',
  scannedAt: SCANNED_AT,
  commitSha: 'a1b2c3d4e5f6',
  coverage: { wallMs: 900 },
  topFindings: [],
  upgradeNote: '',
};

describe('claimFromResult: the compact claim keeps only what a scans row needs', () => {
  it('a signed playground result becomes a small claim', () => {
    const c = claim.claimFromResult(RESULT);
    assert.equal(c.kind, 'claim');
    assert.equal(c.scanId, RESULT.scanId);
    assert.equal(c.repoUrl, RESULT.repo_url);
    assert.equal(c.scannedAt, SCANNED_AT);
    assert.equal(c.score, 88);
    assert.deepEqual(c.modulesRun, ['syntax', 'lint']);
    assert.equal(c.durationMs, 900, 'server wall time, not engine time');
    assert.equal(c.summary, RESULT.gradeSummary);
    assert.equal(c.details, undefined, 'finding text never rides the claim');
    // It must fit a cookie with room to spare, even for a long repository URL.
    const big = { ...RESULT, repo_url: `https://github.com/${'o'.repeat(100)}/${'r'.repeat(100)}` };
    assert.ok(claim.signClaim(claim.claimFromResult(big), SECRET).length < 2048);
  });

  it('control: a result without a real scan id, repository or scan time is not claimable', () => {
    assert.equal(claim.claimFromResult({ ...RESULT, scanId: 'scn_short' }), null);
    assert.equal(claim.claimFromResult({ ...RESULT, scanId: undefined }), null);
    assert.equal(claim.claimFromResult({ ...RESULT, repo_url: '' }), null);
    assert.equal(claim.claimFromResult({ ...RESULT, scannedAt: 'not a date' }), null);
    assert.equal(claim.claimFromResult(null), null);
  });
});

describe('signClaim / readClaim: a claim is signed apart from share links', () => {
  const c = claim.claimFromResult(RESULT);

  it('round trip under the session secret, inside the 48 hour window', () => {
    const t = claim.signClaim(c, SECRET);
    assert.deepEqual(claim.readClaim(t, SECRET, { now: NOW }).claim, c);
  });

  it('control: another secret, a tampered body, garbage and an expired claim are refused', () => {
    const t = claim.signClaim(c, SECRET);
    assert.equal(claim.readClaim(t, 'another-secret', { now: NOW }).error, 'invalid');
    const [body, mac] = t.split('.');
    assert.equal(claim.readClaim(`${body}x.${mac}`, SECRET, { now: NOW }).error, 'invalid');
    assert.equal(claim.readClaim('', SECRET, { now: NOW }).error, 'invalid');
    assert.equal(claim.readClaim(undefined, SECRET, { now: NOW }).error, 'invalid');
    assert.equal(claim.readClaim(t, SECRET, { now: Date.parse(SCANNED_AT) + share.SHARE_MAX_AGE_MS + 1 }).error, 'expired');
    assert.equal(claim.readClaim(t, '', { now: NOW }).error, 'unsigned');
    assert.equal(claim.signClaim(c, ''), null, 'no secret: nothing is signed');
  });

  it('a share link is never a claim, and a claim is never a share link (separate keys)', () => {
    const shareToken = share.signShare(RESULT); // default key: derived from SESSION_SECRET for shares
    assert.ok(shareToken, 'the share key is configured in this test');
    assert.ok(share.verifyShare(shareToken, { now: NOW }).result, 'control: the share token itself verifies');
    assert.equal(claim.readClaim(shareToken, SECRET, { now: NOW }).error, 'invalid');
    assert.equal(share.verifyShare(claim.signClaim(c, SECRET), { now: NOW }).error, 'invalid');
  });

  it('a signed object that is not a claim is refused', () => {
    const notAClaim = claim.signClaim({ ...c, kind: 'result' }, SECRET);
    assert.equal(claim.readClaim(notAClaim, SECRET, { now: NOW }).error, 'invalid');
  });
});

describe('claimRowId: one row per scan and account', () => {
  it('is stable, case-insensitive on the email, and different per account', () => {
    const a = claim.claimRowId(RESULT.scanId, 'Octo@Example.com');
    assert.equal(a, claim.claimRowId(RESULT.scanId, ' octo@example.com '));
    assert.notEqual(a, claim.claimRowId(RESULT.scanId, 'other@example.com'));
    assert.match(a, /^claim_scn_0123456789abcdef01_[0-9a-f]{12}$/);
    assert.doesNotMatch(a, /octo/, 'the email is not readable from the id');
  });
});

/** A tagged-template `sql` that records each query and answers from `reply`. */
function fakeSql(reply) {
  const calls = [];
  const scopeCalls = [];
  const sql = (strings, ...values) => {
    const text = strings.join('$?');
    if (text.includes('set_config')) {
      scopeCalls.push({ text, values });
      return Promise.resolve([]);
    }
    calls.push({ text, values });
    return reply(text, values);
  };
  sql.transaction = async (queriesOrFn) => {
    const queries = typeof queriesOrFn === 'function' ? queriesOrFn(sql) : queriesOrFn;
    return Promise.all(queries);
  };
  return { sql, calls, scopeCalls };
}

describe('createClaimStore: three answers, never a thrown error', () => {
  const c = claim.claimFromResult(RESULT);

  it('save writes one free, completed row for the account, idempotently', async () => {
    const { sql, calls, scopeCalls } = fakeSql(async () => []);
    const out = await claim.createClaimStore(sql).save(c, 'Octo@Example.com');
    assert.equal(out.ok, true);
    assert.equal(scopeCalls.length, 1);
    assert.deepEqual(scopeCalls[0].values, ['octo@example.com', 'strict']);
    assert.equal(calls.length, 1);
    const { text, values } = calls[0];
    assert.match(text, /^INSERT INTO scans \(id, session_id, customer_email, repo_url, tier, status,/);
    assert.match(text, /ON CONFLICT \(id\) DO NOTHING/);
    assert.match(text, /'completed'/);
    assert.equal(values[0], claim.claimRowId(c.scanId, 'octo@example.com'));
    assert.equal(values[2], 'octo@example.com');
    assert.equal(values[3], RESULT.repo_url);
    assert.equal(values[4], claim.FREE_TIER);
    assert.equal(claim.FREE_TIER, 'free');
    assert.equal(JSON.parse(values[6]).source, 'claim');
  });

  it('control: a database failure is db_unavailable, and no email writes nothing', async () => {
    const { sql } = fakeSql(async () => { throw new Error('connect ECONNREFUSED'); });
    assert.deepEqual(await claim.createClaimStore(sql).save(c, 'a@b.co'), { ok: false, reason: 'db_unavailable' });
    const quiet = fakeSql(async () => []);
    assert.deepEqual(await claim.createClaimStore(quiet.sql).save(c, ''), { ok: false, reason: 'no_email' });
    assert.equal(quiet.calls.length, 0);
  });

  it('state: saved, not_saved, or cannot_tell when the database does not answer', async () => {
    assert.equal(await claim.createClaimStore(fakeSql(async () => [{ id: 'x' }]).sql).state(c.scanId, 'a@b.co'), 'saved');
    assert.equal(await claim.createClaimStore(fakeSql(async () => []).sql).state(c.scanId, 'a@b.co'), 'not_saved');
    assert.equal(await claim.createClaimStore(fakeSql(async () => { throw new Error('down'); }).sql).state(c.scanId, 'a@b.co'), 'cannot_tell');
    assert.equal(await claim.createClaimStore(fakeSql(async () => [{ id: 'x' }]).sql).state('not-an-id', 'a@b.co'), 'not_saved');
  });
});

describe('a saved free scan never moves a badge or a public count', () => {
  // GT-C.26: both badge routes read through lib/badge-verdict.js, the one query; it carries the free-tier filter.
  it('lib/badge-verdict.js reads only account scans', () => {
    const src = read('app/lib/badge-verdict.js');
    assert.match(src, /require\(["'](?:@\/app\/lib\/|\.\/)scan-claim["']\)/, 'imports the one definition of the free tier');
    assert.match(src, /AND tier <> \$\{FREE_TIER\}/);
  });
  for (const rel of ['app/api/badge/[repo]/route.ts', 'app/badge/[owner]/[repo]/route.ts']) {
    it(`${rel} reads scans only through lib/badge-verdict.js`, () => {
      const src = read(rel);
      assert.match(src, /require\("@\/app\/lib\/badge-verdict\.js"\)/);
      assert.doesNotMatch(src, /FROM scans/);
    });
  }
  it('/api/stats/public reads no `scans` row, so a saved free scan can not move a public count', () => {
    const src = read('app/api/stats/public/route.ts');
    assert.doesNotMatch(src, /FROM scans/);
  });
  it('control: no paid tier is called "free", so the filter never hides a paid scan', () => {
    const tiers = read('app/lib/checkout-tiers.ts');
    const names = [...tiers.matchAll(/^  ([a-z_]+): \{$/gm)].map((m) => m[1]);
    assert.ok(names.includes('quick') && names.includes('scan_fix'), `parsed tiers: ${names}`);
    assert.ok(!names.includes(claim.FREE_TIER));
  });
});

describe('the claim route and the playground wiring', () => {
  const route = read('app/api/scans/claim/route.ts');

  it('POST verifies the share token, checks the origin, and lands sign-in back on the result', () => {
    assert.match(route, /if \(!csrfOk\(req\)\) return answer\(403/);
    assert.match(route, /shareToken\.verifyShare\(token\)/);
    assert.match(route, /`\/login\?next=\$\{encodeURIComponent\(`\/playground\?saved=\$\{scanId\}`\)\}`/);
    assert.match(route, /claimCookieHeader\(signed\)/);
  });

  it('the landing next fits safeNext, which caps next at 512 characters', () => {
    const { safeNext } = require('../website/app/lib/session-gate.js');
    assert.equal(safeNext(`/playground?saved=${RESULT.scanId}`), `/playground?saved=${RESULT.scanId}`);
    // Control: the share token itself never fits, which is why the claim exists.
    const t = share.signShare(RESULT);
    assert.equal(safeNext(`/playground?s=${t}`), null);
  });

  it('the claim cookie is httpOnly, Lax and an hour long', () => {
    const server = read('app/lib/scan-claim-server.ts');
    assert.match(server, /"HttpOnly",\s*"SameSite=Lax"/);
    assert.equal(claim.CLAIM_MAX_AGE_SECONDS, 3600);
    // Cleared with cookieStore.delete (Expires in 1970). A raw "Max-Age=0"
    // Set-Cookie appended to the response is re-serialised by Next without
    // its Max-Age and leaves an empty cookie behind (seen in the e2e run).
    assert.doesNotMatch(server, /Max-Age=0/);
  });

  it('/playground renders Save after the result header and restores ?saved= from this tab', () => {
    const page = read('app/playground/page.tsx');
    assert.match(page, /<SaveScan scanId=\{result\.scanId\} shareToken=\{result\.shareToken\} \/>/);
    assert.match(page, /params\.get\("s"\) \?\? savedShareToken\(params\)/);
    assert.match(page, /\{!result && <SavedWithoutResult \/>\}/);
  });
});
